import assert from "node:assert/strict"
import { test } from "node:test"
import { estimateMessages, rotDiagnostics } from "../src/budget.js"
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

function textMessage(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

test("rot reports age, shares, duplicates, and superseded reads", () => {
  const big = "x".repeat(4_000)
  const messages: RequestMessage[] = [
    textMessage("one"),
    textMessage("two"),
    textMessage("three"),
    textMessage("four"),
    textMessage("five"),
    textMessage("six"),
    textMessage("seven"),
    { role: "assistant", content: [{ type: "reasoning", text: "r".repeat(400) }] },
    callMessage("read-1", "read", { path: "src/a.ts" }),
    toolMessage("read-1", "read", "old content"),
    callMessage("read-2", "read", { path: "src/a.ts" }),
    toolMessage("read-2", "read", "new content"),
    callMessage("grep-1", "grep", { pattern: "foo" }),
    toolMessage("grep-1", "grep", big),
    callMessage("grep-2", "grep", { pattern: "foo" }),
    toolMessage("grep-2", "grep", big),
    callMessage("old-1", "shell", { command: "ls" }),
    toolMessage("old-1", "shell", big),
  ]

  const result = rotDiagnostics(messages, 4, indexToolCalls(messages), new Set(["old-1"]))

  assert.equal(result.age.last2 + result.age.last8 + result.age.older, estimateMessages(messages, 4))
  assert.ok(result.age.last2 > 0)
  assert.ok(result.age.last8 > 0)
  assert.ok(result.age.older > 0)
  assert.ok(result.reasoningShare > 0)
  assert.ok(result.placeholderShare > 0)
  assert.equal(result.duplicates.groups, 1)
  assert.equal(result.duplicates.copies, 1)
  assert.ok(result.duplicates.tokens > 500)
  assert.equal(result.superseded.results, 1)
  assert.ok(result.superseded.tokens > 0)
})

test("identical reads count as duplicates, not superseded", () => {
  const messages: RequestMessage[] = [
    callMessage("read-1", "read", { path: "src/a.ts" }),
    toolMessage("read-1", "read", "same"),
    callMessage("read-2", "read", { path: "src/a.ts" }),
    toolMessage("read-2", "read", "same"),
  ]

  const result = rotDiagnostics(messages, 4, indexToolCalls(messages), undefined)

  assert.equal(result.duplicates.groups, 1)
  assert.equal(result.duplicates.copies, 1)
  assert.equal(result.superseded.results, 0)
})

test("dedupe eligibility separates collapsible groups from other duplicates", () => {
  const big = "x".repeat(4_000)
  const messages: RequestMessage[] = [
    callMessage("read-1", "read", { path: "src/a.ts" }),
    toolMessage("read-1", "read", big),
    callMessage("read-2", "read", { path: "src/a.ts" }),
    toolMessage("read-2", "read", big),
    callMessage("shell-1", "shell", { command: "ls" }),
    toolMessage("shell-1", "shell", big),
    callMessage("shell-2", "shell", { command: "ls" }),
    toolMessage("shell-2", "shell", big),
  ]

  const result = rotDiagnostics(messages, 4, indexToolCalls(messages), undefined, ["read"])

  assert.equal(result.duplicates.groups, 2)
  assert.equal(result.duplicates.copies, 2)
  assert.equal(result.duplicates.dedupeGroups, 1)
  assert.equal(result.duplicates.dedupeCopies, 1)
  assert.equal(result.duplicates.dedupeTokens, result.duplicates.tokens / 2)
})

test("rewritten results do not count as superseded", () => {
  const messages: RequestMessage[] = [
    callMessage("read-1", "read", { path: "src/a.ts" }),
    toolMessage("read-1", "read", "old"),
    callMessage("read-2", "read", { path: "src/a.ts" }),
    toolMessage("read-2", "read", "new"),
  ]

  const result = rotDiagnostics(messages, 4, indexToolCalls(messages), new Set(["read-1"]))

  assert.ok(result.placeholderShare > 0)
  assert.equal(result.superseded.results, 0)
})

test("different read arguments are not superseded", () => {
  const messages: RequestMessage[] = [
    callMessage("read-1", "read", { path: "src/a.ts", offset: 1 }),
    toolMessage("read-1", "read", "part one"),
    callMessage("read-2", "read", { path: "src/a.ts", offset: 100 }),
    toolMessage("read-2", "read", "part two"),
  ]

  const result = rotDiagnostics(messages, 4, indexToolCalls(messages), undefined)

  assert.equal(result.duplicates.groups, 0)
  assert.equal(result.superseded.results, 0)
})
