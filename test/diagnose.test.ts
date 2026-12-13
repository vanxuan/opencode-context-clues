import assert from "node:assert/strict"
import { test } from "node:test"
import { breakdown, diagnose } from "../src/budget.js"
import { indexToolCalls } from "../src/protect.js"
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

test("diagnose counts results and ranks the largest with flags", () => {
  const messages: RequestMessage[] = [
    callMessage("a", "read", { path: "src/a.ts" }),
    toolMessage("a", "read", "a".repeat(400)),
    callMessage("b", "write", { path: "src/b.ts" }),
    toolMessage("b", "write", "b".repeat(4_000)),
    callMessage("d", "read", { path: "src/d.ts" }),
    toolMessage("d", "read", "d".repeat(2_000)),
    callMessage("c", "shell", { command: "ls" }),
    toolMessage("c", "shell", "c".repeat(1_200)),
  ]

  const result = diagnose(
    messages,
    6,
    4,
    indexToolCalls(messages),
    { tools: ["write"], files: [] },
    new Set(["a"]),
  )

  assert.equal(result.messages, 8)
  assert.equal(result.protectedMessages, 2)
  assert.equal(result.results, 4)
  assert.equal(result.rewrittenResults, 1)
  assert.equal(result.protectedResults, 1)
  assert.deepEqual(result.top.map((item) => item.id), ["b", "d", "c", "a"])

  const [b, d, c, a] = result.top
  assert.equal(b?.protected, true)
  assert.equal(b?.eligible, false)
  assert.equal(d?.eligible, true)
  assert.equal(d?.recent, false)
  assert.equal(c?.recent, true)
  assert.equal(c?.eligible, false)
  assert.equal(a?.rewritten, true)
  assert.equal(a?.eligible, false)
})

test("diagnose caps the ranking", () => {
  const messages: RequestMessage[] = [
    toolMessage("a", "read", "a".repeat(400)),
    toolMessage("b", "read", "b".repeat(3_000)),
  ]
  const result = diagnose(messages, messages.length, 4, indexToolCalls(messages), undefined, undefined, 1)

  assert.equal(result.top.length, 1)
  assert.equal(result.top[0]?.id, "b")
})

test("diagnose separates structural envelope from non-text payload", () => {
  const messages: RequestMessage[] = [
    { role: "user", content: "u".repeat(400) },
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", data: "x".repeat(4_000) },
      ],
    },
  ]

  const result = diagnose(messages, messages.length, 4, indexToolCalls(messages), undefined, undefined)
  const residual = breakdown(messages, messages.length, 4)

  assert.ok(result.envelope > 0)
  assert.ok(result.otherPayload > 0)
  assert.equal(result.envelope + result.otherPayload, residual.other)
  assert.deepEqual(result.otherParts.map((part) => part.type), ["image"])
})

test("diagnose groups non-text parts that make up the other residual", () => {
  const messages: RequestMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", data: "x".repeat(4_000) },
        { type: "file", path: "a.pdf", data: "y".repeat(2_000) },
      ],
    },
  ]
  const result = diagnose(messages, messages.length, 4, indexToolCalls(messages), undefined, undefined)

  assert.deepEqual(result.otherParts.map((part) => part.type), ["image", "file"])
  assert.equal(result.otherParts[0]?.count, 1)
  assert.ok((result.otherParts[0]?.tokens ?? 0) > (result.otherParts[1]?.tokens ?? 0))
})
