import assert from "node:assert/strict"
import { test } from "node:test"
import { estimateMessages, fitContext } from "../src/budget.js"
import type { LedgerRewrite } from "../src/ledger.js"
import { indexToolCalls } from "../src/protect.js"
import type { RequestMessage, ToolResultPart, ToolResultValue } from "../src/types.js"

function toolMessage(id: string, name: string, value: unknown): RequestMessage {
  const result: ToolResultValue = { type: "text", value }
  return {
    role: "tool",
    content: [{ type: "tool-result", id, name, result }],
  }
}

function callMessage(id: string, name: string, input: unknown): RequestMessage {
  return {
    role: "assistant",
    content: [{ type: "tool-call", id, name, input }],
  }
}

function textMessage(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

function resultText(messages: RequestMessage[], index: number): string {
  const part = (messages[index]!.content as ToolResultPart[])[0]!
  return String(part.result.value)
}

function fitOptions(
  messages: RequestMessage[],
  availableTokens: number,
  utilityEviction: boolean,
  extra: Record<string, unknown> = {},
) {
  return {
    messages,
    availableTokens,
    ...extra,
    keepRecentMessages: 2,
    keepRecentTokens: 0,
    minToolResultTokens: 10,
    placeholderTokens: 64,
    truncateHeadroomRatio: 0,
    truncateHeadroomTokens: 0,
    trimReasoning: "off" as const,
    maxRecentToolResultTokens: 0,
    maxToolInputTokens: 0,
    stubOldToolInputs: false,
    smallResultLastResort: false,
    charsPerToken: 4,
    denseCharsPerToken: 2.8,
    truncateToolResults: true,
    deduplicate: false,
    toolCalls: indexToolCalls(messages),
    ledger: new Map<string, LedgerRewrite>(),
    utilityEviction,
  }
}

test("utility eviction preserves pinned active paths ahead of stale outputs", () => {
  const activeText = "a".repeat(4_000)
  const staleText = "b".repeat(4_000)
  const messages: RequestMessage[] = [
    callMessage("active_old", "read", { path: "/repo/active.ts" }),
    toolMessage("active_old", "read", activeText),
    callMessage("stale_old", "shell", { command: "cat /tmp/stale.log" }),
    toolMessage("stale_old", "shell", staleText),
    callMessage("recent_edit", "edit", { path: "/repo/active.ts" }),
    toolMessage("recent_edit", "edit", "ok"),
  ]
  const total = estimateMessages(messages, 4, 2.8)
  const result = fitContext(fitOptions(messages, total - 500, true))

  assert.equal(result.truncated, 1)
  assert.equal(resultText(messages, 1), activeText)
  assert.match(resultText(messages, 3), /context-clues/)

  // Disabling utility eviction restores oldest-first truncation.
  const oldestFirst: RequestMessage[] = [
    callMessage("active_old", "read", { path: "/repo/active.ts" }),
    toolMessage("active_old", "read", activeText),
    callMessage("stale_old", "shell", { command: "cat /tmp/stale.log" }),
    toolMessage("stale_old", "shell", staleText),
    callMessage("recent_edit", "edit", { path: "/repo/active.ts" }),
    toolMessage("recent_edit", "edit", "ok"),
  ]
  const oldResult = fitContext(fitOptions(oldestFirst, total - 500, false))
  assert.equal(oldResult.truncated, 1)
  assert.match(resultText(oldestFirst, 1), /context-clues/)
  assert.equal(resultText(oldestFirst, 3), staleText)
})

test("utility eviction collapses an older near-duplicate output into a pointer", () => {
  const body = "line alpha beta gamma delta epsilon zeta eta theta\n".repeat(120)
  const older = `preamble A\n${body}`
  const newer = `preamble B\n${body}\nfooter B`
  const messages: RequestMessage[] = [
    callMessage("dup_older", "shell", { command: "wc -l report.log" }),
    toolMessage("dup_older", "shell", older),
    callMessage("dup_newer", "shell", { command: "wc -l report.log" }),
    toolMessage("dup_newer", "shell", newer),
    textMessage("continue"),
  ]
  const total = estimateMessages(messages, 4, 2.8)
  const result = fitContext(fitOptions(messages, total - 500, true))

  assert.equal(result.nearDuplicated, 1)
  assert.match(resultText(messages, 1), /similar output kept in call dup_newer/)
  assert.equal(resultText(messages, 3), newer)
})

test("utility eviction de-prioritizes a superseded read before a stale shell output", () => {
  const oldRead = "r".repeat(4_000)
  const staleShell = "s".repeat(4_000)
  const messages: RequestMessage[] = [
    callMessage("read_old", "read", { path: "/repo/a.ts" }),
    toolMessage("read_old", "read", oldRead),
    callMessage("shell_old", "shell", { command: "cat /tmp/stale.log" }),
    toolMessage("shell_old", "shell", staleShell),
    callMessage("read_new", "read", { path: "/repo/a.ts" }),
    toolMessage("read_new", "read", "fresh"),
  ]
  const total = estimateMessages(messages, 4, 2.8)
  const result = fitContext(fitOptions(messages, total - 500, true))

  assert.equal(result.truncated, 1)
  assert.match(resultText(messages, 1), /context-clues/)
  assert.equal(resultText(messages, 3), staleShell)
})

test("utility eviction does not collapse outputs that only share a long prefix", () => {
  const header = "header alpha beta gamma delta ".repeat(100)
  const older = `${header}${"unique body one ".repeat(300)}`
  const newer = `${header}${"completely other body ".repeat(300)}`
  const messages: RequestMessage[] = [
    callMessage("prefix_older", "shell", { command: "cat old.log" }),
    toolMessage("prefix_older", "shell", older),
    callMessage("prefix_newer", "shell", { command: "cat new.log" }),
    toolMessage("prefix_newer", "shell", newer),
    textMessage("continue"),
  ]
  const total = estimateMessages(messages, 4, 2.8)
  const result = fitContext(fitOptions(messages, total - 500, true))

  assert.equal(result.nearDuplicated, 0)
  assert.doesNotMatch(resultText(messages, 1), /similar output kept/)
  assert.match(resultText(messages, 1), /Truncated shell/)
  assert.equal(resultText(messages, 3), newer)
})

test("utility eviction respects protected tools when collapsing near-duplicates", () => {
  const body = "line alpha beta gamma delta epsilon zeta eta theta\n".repeat(120)
  const older = `preamble A\n${body}`
  const newer = `preamble B\n${body}\nfooter B`
  const messages: RequestMessage[] = [
    callMessage("protected_older", "shell", { command: "wc -l report.log" }),
    toolMessage("protected_older", "shell", older),
    callMessage("protected_newer", "shell", { command: "wc -l report.log" }),
    toolMessage("protected_newer", "shell", newer),
    textMessage("continue"),
  ]
  const total = estimateMessages(messages, 4, 2.8)
  const result = fitContext(
    fitOptions(messages, total - 500, true, {
      protection: { tools: ["shell"], files: [] },
    }),
  )

  assert.equal(result.nearDuplicated, 0)
  assert.equal(resultText(messages, 1), older)
  assert.equal(resultText(messages, 3), newer)
})
