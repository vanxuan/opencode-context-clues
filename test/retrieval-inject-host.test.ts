import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { DEFAULT_OPTIONS, estimateMessages, estimateSystem, estimateTools } from "../src/index.js"
import plugin from "../src/index.js"
import type { PluginStorage, RequestMessage, SessionContextEvent } from "../src/types.js"

interface TestStorage extends PluginStorage {
  readonly values: Map<string, unknown>
  throwOnRead?: boolean
  throwOnWrite?: boolean
}

interface Host {
  readonly contextHook: (event: SessionContextEvent) => Promise<void>
  readonly compactCalls: string[]
}

interface LogLine {
  readonly level?: string
  readonly message?: string
  readonly sessionID?: string
  readonly [key: string]: unknown
}

function memoryStorage(initial: Record<string, unknown> = {}): TestStorage {
  const values = new Map<string, unknown>(Object.entries(initial))
  const storage: TestStorage = {
    values,
    async get(key) {
      if (storage.throwOnRead) throw new Error("storage read failed")
      return values.get(key)
    },
    async set(key, value) {
      if (storage.throwOnWrite) throw new Error("storage write failed")
      values.set(key, value)
    },
    async remove(key) {
      if (storage.throwOnWrite) throw new Error("storage write failed")
      values.delete(key)
    },
  }
  return storage
}

async function setupHost(
  options: Record<string, unknown>,
  storage: TestStorage = memoryStorage(),
): Promise<{
  host: Host
  storage: TestStorage
  logPath: string
  readLog: () => Promise<LogLine[]>
  cleanup: () => Promise<void>
}> {
  const canonical = mkdtempSync(join(tmpdir(), "context-clues-inject-"))
  const logPath = join(canonical, "context-clues.log")
  let contextHook: ((event: SessionContextEvent) => Promise<void>) | undefined
  const compactCalls: string[] = []
  const ctx = {
    options: { ...options, logFile: options.logFile ?? logPath, logMaxBytes: 0 },
    location: { directory: canonical, project: { id: "project-test", canonical } },
    storage,
    model: {
      list: async () => ({ data: [{ providerID: "prov", id: "model-a", limit: { input: 200_000 } }] }),
    },
    session: {
      hook: async (name: string, callback: (event: SessionContextEvent) => Promise<void>) => {
        assert.equal(name, "context")
        contextHook = callback
        return { dispose: async () => {} }
      },
      compact: async (input: { sessionID: string }) => {
        compactCalls.push(input.sessionID)
        return {}
      },
    },
  }
  const cleanupRegistration = await (plugin.setup(ctx as never) as Promise<() => Promise<void>>)
  assert.ok(contextHook)

  const readLog = async (): Promise<LogLine[]> => {
    try {
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as LogLine)
    } catch {
      return []
    }
  }

  return {
    host: { contextHook: contextHook!, compactCalls },
    storage,
    logPath,
    readLog,
    cleanup: async () => {
      await cleanupRegistration()
      // The file logger appends asynchronously and cleanupRegistration does
      // not await its final line; let the append settle and retry transient
      // ENOTEMPTY on busy CI filesystems (seen on Node 22 Linux).
      await new Promise((resolve) => setTimeout(resolve, 10))
      for (let attempt = 0; ; attempt += 1) {
        try {
          rmSync(canonical, { recursive: true, force: true })
          return
        } catch (error) {
          if (attempt >= 4) throw error
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }
    },
  }
}

async function waitForLog(
  readLog: () => Promise<LogLine[]>,
  predicate: (lines: LogLine[]) => boolean,
  timeoutMs = 1_000,
): Promise<LogLine[]> {
  const started = Date.now()
  for (;;) {
    const lines = await readLog()
    if (predicate(lines) || Date.now() - started >= timeoutMs) return lines
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function injectOptions(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: "enforce",
    softCeilingMode: "enforce",
    retrievalMode: "inject",
    softCeiling: 1_200,
    softBurstRatio: 0,
    softBurstTokens: 0,
    outputReserve: 0,
    safetyTokens: 0,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    truncateHeadroomRatio: 0.5,
    truncateHeadroomTokens: 600,
    retrievalMinScore: 0,
    retrievalTopK: 2,
    autoCompactAfterCalls: 0,
    logLevel: "info",
    logMaxBytes: 0,
    ...overrides,
  }
}

function userMessage(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

function callMessage(id: string, name: string, input: unknown): RequestMessage {
  return { role: "assistant", content: [{ type: "tool-call", id, name, input }] }
}

function toolMessage(id: string, name: string, value: string): RequestMessage {
  return {
    role: "tool",
    content: [{ type: "tool-result", id, name, result: { type: "text", value } }],
  }
}

const RELEVANT_TEXT =
  "checkout discount order total applyDiscount logic. ".repeat(16)
  + "MID-CHUNK-MARKER-A1 "
  + "trailing neutral note about logging output and formatting. ".repeat(8)
  + "MID-CHUNK-MARKER-B2 "
  + "neutral closing section without any task vocabulary at all. ".repeat(3)

const PADDING_TEXT =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor. ".repeat(150)

const BIG_RESULT = `${RELEVANT_TEXT}\n${PADDING_TEXT}`

function pressureEvent(sessionID: string): SessionContextEvent {
  return {
    sessionID,
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [],
    messages: [
      userMessage("fix checkout discount in src/checkout.ts"),
      callMessage("call_1", "shell", { command: "cat /tmp/checkout.log" }),
      toolMessage("call_1", "shell", BIG_RESULT),
      userMessage("continue"),
    ],
    tools: {},
    options: {},
  }
}

function textOfMessage(message: RequestMessage | undefined): string {
  if (!message || !Array.isArray(message.content)) return ""
  return message.content
    .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
    .join("\n")
}

function messageResultValue(message: RequestMessage | undefined): string {
  if (!message || !Array.isArray(message.content)) return ""
  const part = message.content[0] as { result?: { value?: unknown } } | undefined
  return typeof part?.result?.value === "string" ? part.result.value : ""
}

function retrievalOf(line: LogLine | undefined): Record<string, unknown> | undefined {
  return line?.retrieval as Record<string, unknown> | undefined
}

test("inject mode captures and injects matching pruned output under pressure without debug logging", async (t) => {
  const { host, storage, readLog, cleanup } = await setupHost(injectOptions())
  t.after(cleanup)

  const event = pressureEvent("ses_inject")
  await host.contextHook(event)

  assert.equal(event.messages.length, 5)
  const injected = event.messages[4]
  assert.equal(injected?.role, "user")
  const text = textOfMessage(injected)
  assert.match(text, /^<retrieval-evidence\b/)
  assert.ok(text.includes("</retrieval-evidence>"))
  assert.ok(text.includes("MID-CHUNK-MARKER-A1"))
  assert.ok(text.includes("MID-CHUNK-MARKER-B2"))
  assert.ok(text.includes("id=call_1:0"))
  assert.ok(text.includes("tool=shell"))

  const stub = messageResultValue(event.messages[2])
  assert.notEqual(stub, BIG_RESULT)
  assert.match(stub, /context-clues/)
  assert.equal(stub.includes("MID-CHUNK-MARKER-B2"), false)

  await tick()
  const saved = storage.values.get("retrieval.v1.ses_inject") as
    | { seenChunkIds?: string[]; seenHashes?: string[]; chunks?: unknown[] }
    | undefined
  assert.ok(saved)
  assert.ok(saved.chunks && saved.chunks.length > 0)
  assert.deepEqual(saved.seenChunkIds, ["call_1:0"])
  assert.equal(saved.seenHashes?.length, 1)

  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.message === "tightened old tool results" && line.sessionID === "ses_inject"),
  )
  const enabled = lines.find((line) => line.message === "enabled")
  assert.equal(enabled?.retrievalMode, "inject")
  assert.equal(enabled?.retrievalMaxInjectTokens, 800)

  const requestLine = lines.find(
    (line) => line.message === "tightened old tool results" && line.sessionID === "ses_inject",
  )
  assert.ok(requestLine)
  const retrieval = retrievalOf(requestLine)
  assert.ok(retrieval)
  assert.equal(retrieval.mode, "inject")
  assert.equal(retrieval.pressure, true)
  assert.ok((retrieval.injectedTokens as number) > 0)
  assert.ok((retrieval.injectedTokens as number) <= 800)
  const selected = retrieval.selected as { id: string; tool: string }[]
  assert.deepEqual(selected.map((entry) => entry.id), ["call_1:0"])
  assert.equal(selected[0]?.tool, "shell")
  assert.equal(
    requestLine.afterTokens,
    estimateMessages(event.messages, DEFAULT_OPTIONS.charsPerToken, DEFAULT_OPTIONS.denseCharsPerToken),
  )
  assert.equal(requestLine.fixedCharsPerToken, DEFAULT_OPTIONS.fixedCharsPerToken)
  assert.equal(requestLine.totalTokens, (requestLine.fixed as number) + (requestLine.afterTokens as number))
  assert.ok((requestLine.totalTokens as number) <= (requestLine.ceiling as number))
  assert.equal(JSON.stringify(retrieval).includes("MID-CHUNK-MARKER"), false)
})

test("seen chunks are persisted and not injected again on the next pressure request", async (t) => {
  const { host, storage, readLog, cleanup } = await setupHost(injectOptions({ logLevel: "debug" }))
  t.after(cleanup)

  const first = pressureEvent("ses_repeat")
  await host.contextHook(first)
  assert.equal(first.messages.length, 5)
  await tick()
  assert.ok(storage.values.has("retrieval.v1.ses_repeat"))

  const second = pressureEvent("ses_repeat")
  await host.contextHook(second)
  assert.equal(second.messages.length, 4)
  assert.equal(textOfMessage(second.messages[3]).includes("retrieval-evidence"), false)

  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.message === "context budget checked" && line.sessionID === "ses_repeat"),
  )
  const debugLine = lines.find(
    (line) => line.message === "context budget checked" && line.sessionID === "ses_repeat",
  )
  const retrieval = retrievalOf(debugLine)
  assert.ok(retrieval)
  assert.equal(retrieval.mode, "inject")
  assert.equal(retrieval.pressure, true)
  assert.ok((retrieval.skippedSeen as number) >= 1)
  assert.deepEqual(retrieval.selected, [])
  assert.equal(retrieval.injectedTokens, 0)
})

test("fitting requests are never mutated or injected in inject mode", async (t) => {
  const state = {
    version: 1,
    nextSequence: 1,
    messageCount: 1,
    chunks: [{
      id: "old:0",
      callId: "old",
      tool: "shell",
      paths: [],
      text: "checkout discount important pruned evidence",
      tokens: 10,
      seq: 0,
    }],
  }
  const storage = memoryStorage({ "retrieval.v1.ses_fit": state })
  const { host, readLog, cleanup } = await setupHost(
    injectOptions({
      softCeiling: 100_000,
      logLevel: "debug",
    }),
    storage,
  )
  t.after(cleanup)

  const event: SessionContextEvent = {
    sessionID: "ses_fit",
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [],
    messages: [userMessage("fix checkout discount")],
    tools: {},
    options: {},
  }
  await host.contextHook(event)

  assert.equal(event.messages.length, 1)
  assert.equal(textOfMessage(event.messages[0]).includes("retrieval-evidence"), false)

  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.message === "context budget checked" && line.sessionID === "ses_fit"),
  )
  const line = lines.find((entry) => entry.message === "context budget checked" && entry.sessionID === "ses_fit")
  const retrieval = retrievalOf(line)
  assert.ok(retrieval)
  assert.equal(retrieval.pressure, false)
  assert.equal(retrieval.reason, "no-pressure")
  assert.deepEqual(retrieval.selected, [])
  assert.equal(retrieval.injectedTokens, 0)
  const stored = storage.values.get("retrieval.v1.ses_fit") as { seenChunkIds?: string[] }
  assert.equal(stored.seenChunkIds, undefined)
})

test("injected token cap prevents oversized evidence from being appended", async (t) => {
  const { host, readLog, cleanup } = await setupHost(injectOptions({ retrievalMaxInjectTokens: 1 }))
  t.after(cleanup)

  const event = pressureEvent("ses_cap")
  await host.contextHook(event)

  assert.equal(event.messages.length, 4)
  assert.equal(textOfMessage(event.messages[3]).includes("retrieval-evidence"), false)
  const stub = messageResultValue(event.messages[2])
  assert.notEqual(stub, BIG_RESULT)

  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.message === "tightened old tool results" && line.sessionID === "ses_cap"),
  )
  const line = lines.find((entry) => entry.message === "tightened old tool results" && entry.sessionID === "ses_cap")
  const retrieval = retrievalOf(line)
  assert.ok(retrieval)
  assert.equal(retrieval.reason, "token-cap")
  assert.equal(retrieval.injectedTokens, 0)
  assert.ok((retrieval.skippedCap as number) >= 1)
  assert.deepEqual(retrieval.selected, [])
})

test("post-trim over-budget requests have no headroom and skip injection", async (t) => {
  const storage = memoryStorage({
    "retrieval.v1.ses_noheadroom": {
      version: 1,
      nextSequence: 1,
      messageCount: 2,
      chunks: [{
        id: "old:0",
        callId: "old",
        tool: "shell",
        paths: [],
        text: "checkout discount important pruned evidence",
        tokens: 10,
        seq: 0,
      }],
    },
  })
  const { host, readLog, cleanup } = await setupHost(
    injectOptions({
      truncateToolResults: false,
      logLevel: "debug",
      softCeiling: 100,
    }),
    storage,
  )
  t.after(cleanup)

  const event: SessionContextEvent = {
    sessionID: "ses_noheadroom",
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [],
    messages: [userMessage(`fix checkout discount ${"x".repeat(2_000)}`), userMessage("continue")],
    tools: {},
    options: {},
  }
  await host.contextHook(event)

  assert.equal(event.messages.length, 2)
  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.sessionID === "ses_noheadroom" && line.retrieval !== undefined),
  )
  const line = lines.find((entry) => entry.sessionID === "ses_noheadroom" && entry.retrieval !== undefined)
  const retrieval = retrievalOf(line)
  assert.ok(retrieval)
  assert.equal(retrieval.pressure, true)
  assert.equal(retrieval.reason, "no-headroom")
  assert.equal(retrieval.injectedTokens, 0)
})

test("chunks whose text is already present in messages are skipped", async (t) => {
  const evidenceText = "checkout discount evidence-present-marker unique phrase"
  const storage = memoryStorage({
    "retrieval.v1.ses_present": {
      version: 1,
      nextSequence: 1,
      firstCallId: "call_1",
      messageCount: 4,
      chunks: [{
        id: "old:0",
        callId: "old",
        tool: "shell",
        paths: [],
        text: evidenceText,
        tokens: 20,
        seq: 0,
      }],
    },
  })
  const { host, readLog, cleanup } = await setupHost(injectOptions({ logLevel: "debug" }), storage)
  t.after(cleanup)

  const event: SessionContextEvent = {
    sessionID: "ses_present",
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [],
    messages: [
      userMessage("fix checkout discount"),
      callMessage("call_1", "shell", { command: "cat /tmp/big.log" }),
      toolMessage("call_1", "shell", PADDING_TEXT),
      userMessage(`reference ${evidenceText} for context`),
    ],
    tools: {},
    options: {},
  }
  await host.contextHook(event)

  assert.equal(event.messages.length, 4)
  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.message === "tightened old tool results" && line.sessionID === "ses_present"),
  )
  const line = lines.find((entry) => entry.message === "tightened old tool results" && entry.sessionID === "ses_present")
  const retrieval = retrievalOf(line)
  assert.ok(retrieval)
  assert.equal(retrieval.pressure, true)
  assert.ok((retrieval.skippedPresent as number) >= 1)
  assert.deepEqual(retrieval.selected, [])
  assert.equal(retrieval.injectedTokens, 0)
})

test("content hashes prevent re-injecting identical text captured under another call id", async (t) => {
  const reusedText = "checkout discount reused-content-marker unique phrase"
  const hash = createHash("sha256").update(reusedText).digest("hex")
  const storage = memoryStorage({
    "retrieval.v1.ses_hash": {
      version: 1,
      nextSequence: 1,
      firstCallId: "call_1",
      messageCount: 4,
      chunks: [{
        id: "new-call:0",
        callId: "new-call",
        tool: "shell",
        paths: [],
        text: reusedText,
        tokens: 20,
        seq: 0,
      }],
      seenChunkIds: [],
      seenHashes: [hash],
    },
  })
  const { host, readLog, cleanup } = await setupHost(injectOptions({ logLevel: "debug" }), storage)
  t.after(cleanup)

  const event: SessionContextEvent = {
    sessionID: "ses_hash",
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [],
    messages: [
      userMessage("fix checkout discount and reused content marker"),
      callMessage("call_1", "shell", { command: "cat /tmp/big.log" }),
      toolMessage("call_1", "shell", PADDING_TEXT),
      userMessage("continue"),
    ],
    tools: {},
    options: {},
  }
  await host.contextHook(event)

  assert.equal(event.messages.length, 4)
  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.message === "tightened old tool results" && line.sessionID === "ses_hash"),
  )
  const line = lines.find((entry) => entry.message === "tightened old tool results" && entry.sessionID === "ses_hash")
  const retrieval = retrievalOf(line)
  assert.ok(retrieval)
  assert.ok((retrieval.skippedSeen as number) >= 1)
  assert.deepEqual(retrieval.selected, [])
  assert.equal(retrieval.injectedTokens, 0)
})

test("observe mode never captures or injects retrieval evidence", async (t) => {
  const { host, storage, cleanup } = await setupHost(injectOptions({ mode: "observe" }))
  t.after(cleanup)

  const event = pressureEvent("ses_observe")
  await host.contextHook(event)

  assert.equal(event.messages.length, 4)
  assert.equal(messageResultValue(event.messages[2]), BIG_RESULT)
  await tick()
  assert.deepEqual([...storage.values.keys()].filter((key) => key.startsWith("retrieval.")), [])
})

test("shadow mode stays observation-only and never injects", async (t) => {
  const { host, storage, readLog, cleanup } = await setupHost(
    injectOptions({ retrievalMode: "shadow", logLevel: "debug" }),
  )
  t.after(cleanup)

  const event = pressureEvent("ses_shadow")
  await host.contextHook(event)

  assert.equal(event.messages.length, 4)
  assert.equal(textOfMessage(event.messages[3]).includes("retrieval-evidence"), false)
  await tick()
  assert.ok(storage.values.has("retrieval.v1.ses_shadow"))

  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.message === "tightened old tool results" && line.sessionID === "ses_shadow"),
  )
  const line = lines.find((entry) => entry.message === "tightened old tool results" && entry.sessionID === "ses_shadow")
  const retrieval = retrievalOf(line)
  assert.ok(retrieval)
  assert.equal(retrieval.mode, "shadow")
  assert.equal(retrieval.pressure, true)
  const selected = retrieval.selected as { tokens: number }[]
  assert.ok(selected.length > 0)
  // Evidence wrapper and message envelope count toward the inject budget.
  assert.ok((retrieval.wouldInjectTokens as number) > selected.reduce((sum, hit) => sum + hit.tokens, 0))
  assert.ok((retrieval.wouldInjectTokens as number) <= 800)
})

test("shadow mode reports capped evidence tokens that inject mode would actually send", async (t) => {
  const { host, storage, readLog, cleanup } = await setupHost(
    injectOptions({
      retrievalMode: "shadow",
      retrievalMaxInjectTokens: 100,
      logLevel: "debug",
    }),
  )
  t.after(cleanup)

  const event = pressureEvent("ses_shadow_cap")
  await host.contextHook(event)

  assert.equal(event.messages.length, 4)
  assert.equal(textOfMessage(event.messages[3]).includes("retrieval-evidence"), false)
  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.message === "tightened old tool results" && line.sessionID === "ses_shadow_cap"),
  )
  const line = lines.find(
    (entry) => entry.message === "tightened old tool results" && entry.sessionID === "ses_shadow_cap",
  )
  const retrieval = retrievalOf(line)
  assert.ok(retrieval)
  assert.equal(retrieval.mode, "shadow")
  assert.equal(retrieval.pressure, true)
  assert.equal(retrieval.wouldInjectTokens, 0)
  assert.deepEqual(retrieval.selected, [])
  const saved = storage.values.get("retrieval.v1.ses_shadow_cap") as
    | { seenChunkIds?: string[]; seenHashes?: string[]; chunks?: unknown[] }
    | undefined
  assert.ok(saved)
  assert.ok(saved.chunks && saved.chunks.length > 0)
  assert.deepEqual(saved.seenChunkIds ?? [], [])
  assert.deepEqual(saved.seenHashes ?? [], [])
})

test("shadow repeats report no tokens once the simulated injection was seen", async (t) => {
  const { host, storage, readLog, cleanup } = await setupHost(
    injectOptions({ retrievalMode: "shadow", logLevel: "debug" }),
  )
  t.after(cleanup)

  const first = pressureEvent("ses_shadow_repeat")
  await host.contextHook(first)
  await tick()
  const saved = storage.values.get("retrieval.v1.ses_shadow_repeat") as
    | {
      seenChunkIds?: string[]
      seenHashes?: string[]
      shadowSeenChunkIds?: string[]
      shadowSeenHashes?: string[]
    }
    | undefined
  assert.ok(saved)
  assert.deepEqual(saved.seenChunkIds ?? [], [])
  assert.deepEqual(saved.seenHashes ?? [], [])
  assert.ok((saved.shadowSeenChunkIds?.length ?? 0) > 0)
  assert.ok((saved.shadowSeenHashes?.length ?? 0) > 0)

  const second = pressureEvent("ses_shadow_repeat")
  await host.contextHook(second)
  assert.equal(second.messages.length, 4)
  const lines = await waitForLog(readLog, (entries) =>
    entries.filter((line) =>
      line.sessionID === "ses_shadow_repeat" && line.retrieval !== undefined
    ).length >= 2,
  )
  const shadowLines = lines.filter(
    (entry) => entry.sessionID === "ses_shadow_repeat" && entry.retrieval !== undefined,
  )
  const firstReport = retrievalOf(shadowLines[0])
  const secondReport = retrievalOf(shadowLines[1])
  assert.ok(firstReport)
  assert.ok(secondReport)
  assert.ok((firstReport.wouldInjectTokens as number) > 0)
  assert.equal(secondReport.pressure, true)
  assert.equal(secondReport.wouldInjectTokens, 0)
  assert.deepEqual(secondReport.selected, [])
})

test("shadow on a fitting request reports zero would-inject tokens", async (t) => {
  const storage = memoryStorage({
    "retrieval.v1.ses_shadow_fit": {
      version: 1,
      nextSequence: 1,
      messageCount: 1,
      chunks: [{
        id: "old:0",
        callId: "old",
        tool: "shell",
        paths: [],
        text: "checkout discount important pruned evidence",
        tokens: 10,
        seq: 0,
      }],
    },
  })
  const { host, readLog, cleanup } = await setupHost(
    injectOptions({
      retrievalMode: "shadow",
      softCeiling: 100_000,
      logLevel: "debug",
    }),
    storage,
  )
  t.after(cleanup)

  const event: SessionContextEvent = {
    sessionID: "ses_shadow_fit",
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [],
    messages: [userMessage("fix checkout discount")],
    tools: {},
    options: {},
  }
  await host.contextHook(event)

  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.message === "context budget checked" && line.sessionID === "ses_shadow_fit"),
  )
  const line = lines.find(
    (entry) => entry.message === "context budget checked" && entry.sessionID === "ses_shadow_fit",
  )
  const retrieval = retrievalOf(line)
  assert.ok(retrieval)
  assert.equal(retrieval.mode, "shadow")
  assert.equal(retrieval.pressure, false)
  assert.equal(retrieval.wouldInjectTokens, 0)
})

test("shadow mode at non-debug level remains inactive and stores nothing", async (t) => {
  const { host, storage, cleanup } = await setupHost(
    injectOptions({ retrievalMode: "shadow", logLevel: "info" }),
  )
  t.after(cleanup)

  const event = pressureEvent("ses_shadow_info")
  await host.contextHook(event)

  assert.equal(event.messages.length, 4)
  await tick()
  assert.deepEqual([...storage.values.keys()].filter((key) => key.startsWith("retrieval.")), [])
})

test("a compaction-like prefix change resets seen state and clears the durable store", async (t) => {
  const storage = memoryStorage({
    "retrieval.v1.ses_reset": {
      version: 1,
      nextSequence: 1,
      firstCallId: "old_call",
      messageCount: 5,
      chunks: [{
        id: "old:0",
        callId: "old",
        tool: "shell",
        paths: [],
        text: "checkout discount old evidence",
        tokens: 10,
        seq: 0,
      }],
      seenChunkIds: ["old:0"],
      seenHashes: [createHash("sha256").update("checkout discount old evidence").digest("hex")],
    },
  })
  const { host, cleanup } = await setupHost(
    injectOptions({ softCeiling: 100_000 }),
    storage,
  )
  t.after(cleanup)

  const event: SessionContextEvent = {
    sessionID: "ses_reset",
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [],
    messages: [
      userMessage("fix checkout discount"),
      callMessage("new_call", "read", { path: "src/checkout.ts" }),
    ],
    tools: {},
    options: {},
  }
  await host.contextHook(event)

  assert.equal(event.messages.length, 2)
  const started = Date.now()
  while (storage.values.has("retrieval.v1.ses_reset") && Date.now() - started < 1_000) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(storage.values.has("retrieval.v1.ses_reset"), false)
})

test("retrieval failures are caught and never block the request", async (t) => {
  const storage = memoryStorage()
  storage.throwOnRead = true
  storage.throwOnWrite = true
  const { host, readLog, cleanup } = await setupHost(
    injectOptions({ logLevel: "error" }),
    storage,
  )
  t.after(cleanup)

  const event = pressureEvent("ses_failopen")
  await host.contextHook(event)

  assert.equal(event.messages.length, 5)
  assert.match(textOfMessage(event.messages[4]), /<retrieval-evidence/)
  assert.notEqual(messageResultValue(event.messages[2]), BIG_RESULT)

  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.level === "warn" && line.message === "failed to persist retrieval store"),
  )
  assert.ok(lines.some((line) => line.level === "warn" && line.message === "failed to persist retrieval store"))
  assert.equal(lines.some((line) => line.message === "context budget hook failed"), false)
})

test("fixed system and tool definitions use fixedCharsPerToken", async (t) => {
  const { host, readLog, cleanup } = await setupHost(
    injectOptions({
      logLevel: "debug",
      retrievalMode: "off",
      softCeiling: 150_000,
      outputReserve: 0,
      safetyTokens: 0,
    }),
  )
  t.after(cleanup)

  const event: SessionContextEvent = {
    sessionID: "ses_fixed_ratio",
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [{ type: "text", text: "s".repeat(1_100) }],
    messages: [userMessage("hello")],
    tools: { demo: { description: "t".repeat(1_100), input: { type: "object" } } },
    options: {},
  }
  await host.contextHook(event)

  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.sessionID === "ses_fixed_ratio" && line.recordType === "request"),
  )
  const line = lines.find((entry) => entry.sessionID === "ses_fixed_ratio" && entry.recordType === "request")
  assert.ok(line)
  assert.equal(line.charsPerToken, DEFAULT_OPTIONS.charsPerToken)
  assert.equal(line.fixedCharsPerToken, DEFAULT_OPTIONS.fixedCharsPerToken)
  assert.equal(
    line.fixed,
    estimateSystem(event.system, DEFAULT_OPTIONS.fixedCharsPerToken)
      + estimateTools(event.tools, DEFAULT_OPTIONS.fixedCharsPerToken),
  )
  assert.notEqual(
    line.fixed,
    estimateSystem(event.system, DEFAULT_OPTIONS.charsPerToken)
      + estimateTools(event.tools, DEFAULT_OPTIONS.charsPerToken),
  )
})

test("fixedCharsPerToken zero inherits the effective model ratio", async (t) => {
  const { host, readLog, cleanup } = await setupHost(
    injectOptions({
      logLevel: "debug",
      retrievalMode: "off",
      softCeiling: 150_000,
      outputReserve: 0,
      safetyTokens: 0,
      charsPerToken: 4,
      fixedCharsPerToken: 0,
      charsPerTokens: { "prov/model-a": 4.8 },
    }),
  )
  t.after(cleanup)

  const event: SessionContextEvent = {
    sessionID: "ses_inherit_ratio",
    agent: "build",
    model: { providerID: "prov", id: "model-a" },
    system: [{ type: "text", text: "s".repeat(1_100) }],
    messages: [userMessage("hello")],
    tools: { demo: { description: "t".repeat(1_100), input: { type: "object" } } },
    options: {},
  }
  await host.contextHook(event)

  const lines = await waitForLog(readLog, (entries) =>
    entries.some((line) => line.sessionID === "ses_inherit_ratio" && line.recordType === "request"),
  )
  const line = lines.find((entry) => entry.sessionID === "ses_inherit_ratio" && entry.recordType === "request")
  assert.ok(line)
  assert.equal(line.charsPerToken, 4.8)
  assert.equal(line.fixedCharsPerToken, 4.8)
  assert.equal(
    line.fixed,
    estimateSystem(event.system, 4.8) + estimateTools(event.tools, 4.8),
  )
})
