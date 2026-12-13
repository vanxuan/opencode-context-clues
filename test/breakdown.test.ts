import assert from "node:assert/strict"
import { test } from "node:test"
import { breakdown, estimateMessages } from "../src/budget.js"
import type { RequestMessage } from "../src/types.js"

function toolMessage(id: string, name: string, value: string): RequestMessage {
  return {
    role: "tool",
    content: [{ type: "tool-result", id, name, result: { type: "text", value } }],
  }
}

function callMessage(id: string, name: string, input: unknown): RequestMessage {
  return { role: "assistant", content: [{ type: "tool-call", id, name, input }] }
}

function textMessage(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

function sum(value: ReturnType<typeof breakdown>): number {
  return Object.values(value).reduce((total, item) => total + item, 0)
}

test("breakdown attributes cost by source and sums to the message estimate", () => {
  const big = "x".repeat(4_000)
  const messages: RequestMessage[] = [
    textMessage("user prompt"),
    { role: "assistant", content: [{ type: "text", text: "assistant reply" }] },
    callMessage("call-1", "read", { path: "src/a.ts" }),
    toolMessage("call-1", "read", big),
    toolMessage("call-2", "read", big),
    { role: "assistant", content: [{ type: "reasoning", text: "weighing options" }] },
    toolMessage("call-3", "read", big),
  ]

  const result = breakdown(
    messages,
    5,
    4,
    new Map([["call-2", { kind: "truncated", text: "placeholder" }]]),
  )

  assert.ok(result.oldToolResults > 0)
  assert.ok(result.recentToolResults > 0)
  assert.ok(result.placeholders > 0)
  assert.ok(result.toolCallInputs > 0)
  assert.ok(result.userText > 0)
  assert.ok(result.assistantText > 0)
  assert.ok(result.reasoning > 0)
  assert.equal(sum(result), estimateMessages(messages, 4))
})

test("breakdown attributes string content to its role instead of other", () => {
  const messages: RequestMessage[] = [
    { role: "user", content: "u".repeat(400) },
    { role: "assistant", content: "a".repeat(400) },
    { role: "tool", content: "t".repeat(400) },
  ]

  const result = breakdown(messages, 2, 4)

  assert.equal(result.userText, 100)
  assert.equal(result.assistantText, 100)
  assert.equal(result.recentToolResults, 100)
  assert.equal(result.other, 24)
  assert.equal(sum(result), estimateMessages(messages, 4))
})

test("breakdown treats every result as old when the protected tail is empty", () => {
  const big = "x".repeat(400)
  const messages = [toolMessage("a", "read", big), toolMessage("b", "read", big)]
  const result = breakdown(messages, messages.length, 4)

  assert.equal(result.recentToolResults, 0)
  assert.equal(result.placeholders, 0)
  assert.ok(result.oldToolResults > 0)
  assert.equal(sum(result), estimateMessages(messages, 4))
})
