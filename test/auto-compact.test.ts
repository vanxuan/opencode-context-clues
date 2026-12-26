import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin from "../src/index.js"
import type { SessionContextEvent } from "../src/types.js"

interface CompactBehavior {
  readonly kind: "ok" | "fail" | "unavailable"
}

interface FakeHost {
  readonly contextHook: (event: SessionContextEvent) => Promise<void>
  readonly compactCalls: string[]
  dispose: () => Promise<void>
}

async function setupHost(
  options: Record<string, unknown>,
  behavior: CompactBehavior = { kind: "ok" },
): Promise<{ host: FakeHost; cleanup: () => Promise<void> }> {
  const canonical = mkdtempSync(join(tmpdir(), "context-clues-auto-compact-"))
  let contextHook: ((event: SessionContextEvent) => Promise<void>) | undefined
  const compactCalls: string[] = []
  const compact = behavior.kind === "ok"
    ? async (input: { sessionID: string }) => {
        compactCalls.push(input.sessionID)
        return {}
      }
    : behavior.kind === "fail"
      ? async (input: { sessionID: string }) => {
          compactCalls.push(input.sessionID)
          throw new Error("compaction rejected")
        }
      : undefined
  const ctx = {
    options,
    location: { directory: canonical, project: { id: "project-test", canonical } },
    model: {
      list: async () => ({ data: [{ providerID: "prov", id: "model-a", limit: { input: 200_000 } }] }),
    },
    session: {
      hook: async (name: string, callback: (event: SessionContextEvent) => Promise<void>) => {
        assert.equal(name, "context")
        contextHook = callback
        return { dispose: async () => {} }
      },
      ...(compact ? { compact } : {}),
    },
  }
  const cleanupRegistration = await (plugin.setup(ctx as never) as Promise<() => Promise<void>>)
  assert.ok(contextHook)
  return {
    host: { contextHook: contextHook!, compactCalls, dispose: cleanupRegistration },
    cleanup: async () => {
      await cleanupRegistration()
      rmSync(canonical, { recursive: true, force: true })
    },
  }
}

function eventFor(sessionID: string, text: string): SessionContextEvent {
  return {
    sessionID,
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    tools: {},
    options: {},
  }
}

function toolEvent(sessionID: string, text: string): SessionContextEvent {
  return {
    ...eventFor(sessionID, ""),
    messages: [
      { role: "assistant", content: [{ type: "tool-call", id: "call_1", name: "shell", input: { command: "cat big" } }] },
      { role: "tool", content: [{ type: "tool-result", id: "call_1", name: "shell", result: { type: "text", value: text } }] },
      { role: "user", content: [{ type: "text", text: "continue" }] },
    ],
  }
}

test("advisory soft ceiling leaves context intact between soft and hard limits", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "advisory",
    logLevel: "silent",
    softCeiling: 1_000,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    autoCompactAfterCalls: 2,
    autoCompactCooldownSeconds: 300,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })
  t.after(cleanup)

  const big = "y".repeat(20_000)
  for (let index = 0; index < 3; index += 1) {
    const event = toolEvent("ses_advisory", big)
    await host.contextHook(event)
    const result = (event.messages[1]!.content as { result: { value: string } }[])[0]!
    assert.equal(result.result.value, big)
    assert.equal((event.messages[2]!.content as { text: string }[])[0]!.text, "continue")
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, [])
})

test("advisory soft ceiling still enforces the hard model limit", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "advisory",
    logLevel: "silent",
    softCeiling: 1_000,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    truncateToolResults: true,
  })
  t.after(cleanup)

  const huge = "z".repeat(900_000)
  const event = toolEvent("ses_advisory_hard", huge)
  await host.contextHook(event)
  const result = (event.messages[1]!.content as { result: { value: string } }[])[0]!
  assert.notEqual(result.result.value, huge)
  assert.match(result.result.value, /context-clues/)
})

test("caps the compaction wait at three calls when trimming cannot fit the enforced ceiling", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    softBurstRatio: 0,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    autoCompactAfterCalls: 20,
    autoCompactCooldownSeconds: 300,
    truncateToolResults: false,
  })
  t.after(cleanup)

  // Every call is structurally over the ceiling after trimming; the 20-call
  // threshold is capped at three instead of waiting for loop detection.
  await host.contextHook(eventFor("ses_post_trim", "x".repeat(20_000)))
  await host.contextHook(eventFor("ses_post_trim", "x".repeat(20_000)))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, [])

  await host.contextHook(eventFor("ses_post_trim", "x".repeat(20_000)))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_post_trim"])

  // Cooldown still prevents a duplicate request on the next oversized call.
  await host.contextHook(eventFor("ses_post_trim", "x".repeat(20_000)))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_post_trim"])
})

test("requests host compaction after sustained over-budget calls and respects cooldown", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    autoCompactAfterCalls: 3,
    autoCompactCooldownSeconds: 300,
    truncateToolResults: false,
  })
  t.after(cleanup)

  const big = "x".repeat(20_000)
  // Calls 1 and 2 open and extend the episode without compacting.
  await host.contextHook(eventFor("ses_auto", big))
  await host.contextHook(eventFor("ses_auto", big))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, [])

  // Call 3 crosses the threshold and asks once.
  await host.contextHook(eventFor("ses_auto", big))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_auto"])

  // Call 4 is still inside the cooldown, so it does not ask again.
  await host.contextHook(eventFor("ses_auto", big))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_auto"])
})

test("enforce soft ceiling compacts tool-only pressure even when trimming fits", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    autoCompactAfterCalls: 20,
    autoCompactLoopAfterCalls: 2,
    autoCompactLoopToolTurns: 2,
    autoCompactCooldownSeconds: 300,
    truncateToolResults: true,
  })
  t.after(cleanup)

  const giantOld = "x".repeat(20_000)
  const pressureEvent = (): SessionContextEvent => {
    const event = eventFor("ses_soft_pressure", "")
    return {
      ...event,
      messages: [
        { role: "assistant", content: [{ type: "tool-call", id: "old", name: "shell", input: { command: "cat big" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "old", name: "shell", result: { type: "text", value: giantOld } }] },
        { role: "assistant", content: [{ type: "tool-call", id: "a", name: "read", input: { path: "a" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "a", name: "read", result: { type: "text", value: "ok" } }] },
        { role: "assistant", content: [{ type: "tool-call", id: "b", name: "read", input: { path: "b" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "b", name: "read", result: { type: "text", value: "ok" } }] },
      ],
    }
  }

  const first = pressureEvent()
  await host.contextHook(first)
  const oldResult = (first.messages[1]!.content as { result: { value: string } }[])[0]!
  assert.match(oldResult.result.value, /context-clues/)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, [])

  await host.contextHook(pressureEvent())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_soft_pressure"])

  // Still under pressure and inside the cooldown: do not ask again.
  await host.contextHook(pressureEvent())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_soft_pressure"])
})

test("enforce soft ceiling allows bounded burst before trimming", async (t) => {
  const baseOptions = {
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    softBurstTokens: 500,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    truncateHeadroomRatio: 0.2,
    truncateHeadroomTokens: 40_000,
    autoCompactAfterCalls: 0,
    truncateToolResults: true,
  }
  const event = (): SessionContextEvent => ({
    ...eventFor("ses_burst", ""),
    messages: [
      { role: "assistant", content: [{ type: "tool-call", id: "old", name: "shell", input: { command: "cat big" } }] },
      { role: "tool", content: [{ type: "tool-result", id: "old", name: "shell", result: { type: "text", value: "x".repeat(4_500) } }] },
      { role: "user", content: [{ type: "text", text: "continue" }] },
    ],
  })

  const burst = await setupHost({ ...baseOptions, softBurstRatio: 0.5 })
  t.after(burst.cleanup)
  const burstEvent = event()
  await burst.host.contextHook(burstEvent)
  const burstResult = (burstEvent.messages[1]!.content as { result: { value: string } }[])[0]!
  assert.equal(burstResult.result.value.length, 4_500)

  const strict = await setupHost({ ...baseOptions, softBurstRatio: 0 })
  t.after(strict.cleanup)
  const strictEvent = event()
  await strict.host.contextHook(strictEvent)
  const strictResult = (strictEvent.messages[1]!.content as { result: { value: string } }[])[0]!
  assert.match(strictResult.result.value, /context-clues/)
})

test("adaptive controller compacts earlier when repeated tool-only calls raise urgency", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    softBurstRatio: 0,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    autoCompactAfterCalls: 20,
    autoCompactLoopAfterCalls: 5,
    autoCompactLoopToolTurns: 2,
    autoCompactCooldownSeconds: 300,
    truncateToolResults: true,
  })
  t.after(cleanup)

  const giantOld = "x".repeat(20_000)
  const adaptiveEvent = (): SessionContextEvent => ({
    ...eventFor("ses_adaptive", ""),
    messages: [
      { role: "assistant", content: [{ type: "tool-call", id: "old", name: "shell", input: { command: "cat big" } }] },
      { role: "tool", content: [{ type: "tool-result", id: "old", name: "shell", result: { type: "text", value: giantOld } }] },
      { role: "assistant", content: [{ type: "tool-call", id: "r1", name: "read", input: { path: "/repo/a.ts" } }] },
      { role: "tool", content: [{ type: "tool-result", id: "r1", name: "read", result: { type: "text", value: "alpha" } }] },
      { role: "assistant", content: [{ type: "tool-call", id: "r2", name: "read", input: { path: "/repo/a.ts" } }] },
      { role: "tool", content: [{ type: "tool-result", id: "r2", name: "read", result: { type: "text", value: "beta" } }] },
      { role: "assistant", content: [{ type: "tool-call", id: "r3", name: "read", input: { path: "/repo/a.ts" } }] },
      { role: "tool", content: [{ type: "tool-result", id: "r3", name: "read", result: { type: "text", value: "gamma" } }] },
      { role: "assistant", content: [{ type: "tool-call", id: "r4", name: "read", input: { path: "/repo/a.ts" } }] },
      { role: "tool", content: [{ type: "tool-result", id: "r4", name: "read", result: { type: "text", value: "delta" } }] },
    ],
  })

  await host.contextHook(adaptiveEvent())
  await host.contextHook(adaptiveEvent())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, [])

  // Fixed threshold logic waits for 5 pressure calls; adaptive urgency lowers it to 3.
  await host.contextHook(adaptiveEvent())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_adaptive"])
})

test("growth forecast compacts before the configured call threshold when pressure keeps growing", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    softBurstRatio: 0,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    autoCompactAfterCalls: 6,
    autoCompactForecastCalls: 5,
    autoCompactCooldownSeconds: 300,
    truncateToolResults: false,
  })
  t.after(cleanup)

  const growingEvent = (extra: number): SessionContextEvent => ({
    ...eventFor("ses_forecast", ""),
    messages: [
      { role: "user", content: [{ type: "text", text: "x".repeat(20_000 + extra) }] },
    ],
  })

  await host.contextHook(growingEvent(0))
  await host.contextHook(growingEvent(2_000))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, [])

  // Growth is observed on call 2, which halves the 6-call threshold to 3.
  await host.contextHook(growingEvent(4_000))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_forecast"])
})

test("requests compaction earlier when trailing assistant turns are all tool calls", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 2,
    autoCompactAfterCalls: 20,
    autoCompactLoopAfterCalls: 2,
    autoCompactLoopToolTurns: 2,
    autoCompactCooldownSeconds: 300,
    truncateToolResults: false,
  })
  t.after(cleanup)

  const big = "x".repeat(20_000)
  const loopEvent = (): SessionContextEvent => {
    const event = eventFor("ses_loop", big)
    return {
      ...event,
      messages: [
        ...event.messages,
        { role: "assistant", content: [{ type: "tool-call", id: "a", name: "read", input: { filePath: "/repo/a.ts" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "a", name: "read", result: { type: "text", value: "ok" } }] },
        { role: "assistant", content: [{ type: "tool-call", id: "b", name: "read", input: { filePath: "/repo/b.ts" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "b", name: "read", result: { type: "text", value: "ok" } }] },
      ],
    }
  }

  await host.contextHook(loopEvent())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, [])

  // Call 2 crosses the tool-only loop threshold (2), far below the 20-call fallback.
  await host.contextHook(loopEvent())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_loop"])
})

test("does not request compaction when the setting is zero", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    autoCompactAfterCalls: 0,
    autoCompactCooldownSeconds: 0,
    truncateToolResults: false,
  })
  t.after(cleanup)

  const big = "x".repeat(20_000)
  for (let index = 0; index < 5; index += 1) await host.contextHook(eventFor("ses_disabled", big))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, [])
})

test("honors the cooldown when a compaction request fails", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    autoCompactAfterCalls: 2,
    autoCompactCooldownSeconds: 300,
    truncateToolResults: false,
  }, { kind: "fail" })
  t.after(cleanup)

  const big = "x".repeat(20_000)
  for (let index = 0; index < 6; index += 1) await host.contextHook(eventFor("ses_failing", big))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, ["ses_failing"])
})

test("degrades cleanly when the host cannot compact", async (t) => {
  const { host, cleanup } = await setupHost({
    mode: "enforce",
    softCeilingMode: "enforce",
    logLevel: "silent",
    softCeiling: 1_000,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    autoCompactAfterCalls: 2,
    autoCompactCooldownSeconds: 300,
    truncateToolResults: false,
  }, { kind: "unavailable" })
  t.after(cleanup)

  const big = "x".repeat(20_000)
  for (let index = 0; index < 6; index += 1) await host.contextHook(eventFor("ses_unavailable", big))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(host.compactCalls, [])
})
