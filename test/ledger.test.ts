import assert from "node:assert/strict"
import { test } from "node:test"
import { firstToolCallId, ledgerFor } from "../src/ledger.js"
import type { RequestMessage } from "../src/types.js"

function call(id: string): RequestMessage {
  return {
    role: "assistant",
    content: [{ type: "tool-call", id, name: "read", input: { path: "a.ts" } }],
  }
}

function text(value: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text: value }] }
}

test("firstToolCallId returns the first call in request order", () => {
  assert.equal(firstToolCallId([text("hi")]), undefined)
  assert.equal(firstToolCallId([text("hi"), call("call-1"), call("call-2")]), "call-1")
  assert.equal(
    firstToolCallId([{ role: "tool", content: [{ type: "tool-result", id: "x", name: "read", result: { type: "text", value: "ok" } }] }]),
    undefined,
  )
})

test("ledgerFor keeps committed rewrites across normal growth", () => {
  const ledgers = new Map()
  const first = ledgerFor(ledgers, "s1", [call("a1")])
  first.rewrites.set("a1", { kind: "truncated", text: "later" })

  const second = ledgerFor(ledgers, "s1", [call("a1"), text("more")])
  assert.equal(second, first)
  assert.deepEqual(second.rewrites.get("a1"), { kind: "truncated", text: "later" })
  assert.equal(second.messageCount, 2)
})

test("ledgerFor resets when the prefix changes or the request rewinds", () => {
  const ledgers = new Map()
  const first = ledgerFor(ledgers, "s1", [call("a1"), text("x")])
  first.rewrites.set("a1", { kind: "truncated", text: "later" })

  const changed = ledgerFor(ledgers, "s1", [call("b1"), text("x")])
  assert.notEqual(changed, first)
  assert.equal(changed.rewrites.size, 0)

  changed.rewrites.set("b1", { kind: "truncated", text: "later" })
  const rewound = ledgerFor(ledgers, "s1", [call("b1")])
  assert.notEqual(rewound, changed)
  assert.equal(rewound.rewrites.size, 0)
})

test("ledgerFor records the first call id when a call is appended later", () => {
  const ledgers = new Map()
  const first = ledgerFor(ledgers, "s1", [text("hi")])
  assert.equal(first.firstCallId, undefined)

  const second = ledgerFor(ledgers, "s1", [text("hi"), call("a1")])
  assert.equal(second, first)
  assert.equal(second.firstCallId, "a1")
})
