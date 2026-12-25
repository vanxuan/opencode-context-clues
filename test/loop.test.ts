import assert from "node:assert/strict"
import { test } from "node:test"
import {
  autoCompactCooldownMs,
  trackPressureEpisode,
  trailingToolOnlyTurns,
} from "../src/loop.js"
import type { RequestMessage } from "../src/types.js"

function assistant(content: unknown[]): RequestMessage {
  return { role: "assistant", content }
}

function toolResult(id: string): RequestMessage {
  return {
    role: "tool",
    content: [{ type: "tool-result", id, name: "read", result: { type: "text", value: "ok" } }],
  }
}

test("trailingToolOnlyTurns counts consecutive tool-call-only assistant messages", () => {
  const messages: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: "review the code" }] },
    assistant([{ type: "text", text: "done reviewing" }]),
    assistant([{ type: "tool-call", id: "a", name: "read", input: {} }]),
    toolResult("a"),
    assistant([{ type: "tool-call", id: "b", name: "shell", input: {} }]),
    toolResult("b"),
    assistant([{ type: "tool-call", id: "c", name: "read", input: {} }]),
    toolResult("c"),
  ]
  assert.equal(trailingToolOnlyTurns(messages), 3)
})

test("trailingToolOnlyTurns stops at an assistant text reply or user prompt", () => {
  const withText: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: "review" }] },
    assistant([
      { type: "tool-call", id: "a", name: "read", input: {} },
      { type: "text", text: "Here is the result." },
    ]),
  ]
  assert.equal(trailingToolOnlyTurns(withText), 0)

  const withUser: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: "review" }] },
    assistant([{ type: "tool-call", id: "a", name: "read", input: {} }]),
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ]
  assert.equal(trailingToolOnlyTurns(withUser), 0)
})

test("trackPressureEpisode increments, resets, and restarts a pressure streak", () => {
  const episodes = new Map<string, { since: number; calls: number }>()
  assert.deepEqual(trackPressureEpisode(episodes, "s", true, 100), { since: 100, calls: 1 })
  assert.deepEqual(trackPressureEpisode(episodes, "s", true, 200), { since: 100, calls: 2 })
  assert.equal(trackPressureEpisode(episodes, "s", false, 300), undefined)
  assert.equal(episodes.has("s"), false)
  assert.deepEqual(trackPressureEpisode(episodes, "s", true, 400), { since: 400, calls: 1 })
})

test("autoCompactCooldownMs doubles per attempt up to its cap", () => {
  assert.equal(autoCompactCooldownMs(300, 0, 3600), 0)
  assert.equal(autoCompactCooldownMs(300, 1, 3600), 300_000)
  assert.equal(autoCompactCooldownMs(300, 2, 3600), 600_000)
  assert.equal(autoCompactCooldownMs(300, 3, 3600), 1_200_000)
  assert.equal(autoCompactCooldownMs(300, 10, 3600), 3_600_000)
  assert.equal(autoCompactCooldownMs(0, 3, 3600), 0)
})
