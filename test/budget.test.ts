import assert from "node:assert/strict"
import { test } from "node:test"
import { estimateMessages, estimateTokens, fitContext, protectedFromIndex } from "../src/budget.js"
import type { LedgerRewrite } from "../src/ledger.js"
import { indexToolCalls } from "../src/protect.js"
import type { RequestMessage, ToolResultPart, ToolResultValue } from "../src/types.js"

function toolMessage(
  id: string,
  name: string,
  value: unknown,
  type: ToolResultValue["type"] = "text",
): RequestMessage {
  const result: ToolResultValue = type === "content"
    ? { type: "content", value: [{ type: "text", text: String(value) }] }
    : type === "json"
      ? { type: "json", value }
      : type === "error"
        ? { type: "error", value }
        : { type: "text", value }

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

function partOf(message: RequestMessage): ToolResultPart {
  return (message.content as ToolResultPart[])[0]!
}

function big(times = 4_000): string {
  return "x".repeat(times)
}

test("estimateTokens handles strings, structures, and empty values", () => {
  assert.equal(estimateTokens("abcd", 4), 1)
  assert.equal(estimateTokens("abcde", 4), 2)
  assert.equal(estimateTokens(null), 0)
  assert.equal(estimateTokens(undefined), 0)
  assert.ok(estimateTokens({ key: "abcd" }, 4) >= 2)
  assert.ok(estimateTokens(["abcd", "efgh"], 4) >= 2)
})

test("counts screenshots and attachments as media, not as base64 text", () => {
  const uri = `data:image/png;base64,${"A".repeat(400_000)}`
  const result: ToolResultValue = {
    type: "content",
    value: [
      { type: "text", text: "Image read successfully" },
      { type: "file", uri, mime: "image/png", name: "screen.png" },
    ],
  }
  const messages: RequestMessage[] = [
    { role: "tool", content: [{ type: "tool-result", id: "img", name: "read", result }] },
  ]

  // The URI alone is 100k estimated tokens; the part is one screenshot.
  assert.ok(estimateTokens(uri, 4) > 90_000)
  assert.ok(estimateMessages(messages, 4) < 3_000)
  assert.ok(estimateTokens({ type: "file", uri, mime: "image/png" }, 4) < 3_000)

  const media = {
    type: "media",
    media: { source: { type: "base64", data: "A".repeat(200_000), mediaType: "image/jpeg" } },
  }
  assert.ok(estimateTokens(media, 4) < 3_000)

  const pdf = { type: "file", uri: `data:application/pdf;base64,${"A".repeat(400_000)}`, mime: "application/pdf" }
  assert.ok(estimateTokens(pdf, 4) <= 32_000)
})

test("ignores host replay metadata, control flags, and undefined fields", () => {
  const metadata = { openresponses: { itemId: "fc_e0037aa0a92e4f63ac4a7059faa15218" } }
  const call = {
    type: "tool-call",
    id: "call_1",
    name: "shell",
    input: { command: "ls" },
    providerExecuted: false,
    providerMetadata: metadata,
    namespace: undefined,
    cache: undefined,
  }
  const plainCall = { type: "tool-call", id: "call_1", name: "shell", input: { command: "ls" } }
  assert.equal(estimateTokens(call, 4), estimateTokens(plainCall, 4))

  const result = {
    type: "tool-result",
    id: "call_1",
    name: "shell",
    result: { type: "text", value: "ok" },
    providerExecuted: false,
    providerMetadata: metadata,
    namespace: undefined,
    cache: undefined,
  }
  const plainResult = { type: "tool-result", id: "call_1", name: "shell", result: { type: "text", value: "ok" } }
  assert.equal(estimateTokens(result, 4), estimateTokens(plainResult, 4))

  const reasoning = {
    type: "reasoning",
    text: "plain reasoning",
    providerMetadata: {
      native: { itemId: "rs_9ddae4cba43840a9bba74dd9de94df95", reasoningEncryptedContent: null },
    },
  }
  assert.equal(
    estimateTokens(reasoning, 4),
    estimateTokens({ type: "reasoning", text: "plain reasoning" }, 4),
  )

  // Explicit undefined fields are schema artifacts, not serialized prompt text.
  assert.equal(estimateTokens({ kept: "abcd", dropped: undefined }, 4), estimateTokens({ kept: "abcd" }, 4))
})

test("does not count encrypted reasoning metadata as text", () => {
  const encrypted = {
    type: "reasoning",
    text: "short plain reasoning",
    providerMetadata: {
      native: {
        reasoningField: "reasoning_content",
        reasoningDetails: [{
          type: "reasoning.encrypted",
          data: "A".repeat(400_000),
          format: "openai-responses-v1",
        }],
      },
    },
  }
  const before = estimateTokens(encrypted, 4)

  // The blob alone would be 100k tokens at charsPerToken 4; a reasoning part
  // with a short text should stay tiny. It is replayed as opaque metadata, not
  // text (2026-12-15 big-pickle session: 244k estimated vs ~85k actual).
  assert.ok(before < 200, `estimate ${before}`)
  assert.ok(estimateMessages([{ role: "assistant", content: [encrypted] }], 4) < 220)

  // A top-level encrypted field on a reasoning part is opaque too.
  const topLevel = { type: "reasoning", text: "short", encrypted: "A".repeat(200_000) }
  assert.ok(estimateTokens(topLevel, 4) < 100)
})

test("still counts text replayed through reasoning metadata and ignores signatures", () => {
  const metadataText = {
    type: "reasoning",
    text: "",
    providerMetadata: {
      openrouter: {
        reasoningDetails: [
          { type: "reasoning.text", text: "t".repeat(40_000), signature: "s".repeat(100_000) },
        ],
      },
    },
  }
  const tokens = estimateTokens(metadataText, 4)
  // The 40k-char text is 10k tokens; the 100k-char signature is not.
  assert.ok(tokens >= 10_000, `estimate ${tokens}`)
  assert.ok(tokens < 11_000, `estimate ${tokens}`)

  const signatures = {
    type: "reasoning",
    text: "short",
    providerMetadata: {
      anthropic: { signature: "s".repeat(100_000) },
      google: { thoughtSignature: "g".repeat(100_000) },
      native: { reasoningEncryptedContent: "c".repeat(100_000), reasoningOpaque: "o".repeat(100_000) },
    },
  }
  assert.ok(estimateTokens(signatures, 4) < 200)
})

test("does not truncate a request whose size comes from encrypted reasoning metadata", () => {
  const old = Array.from({ length: 20 }, (_, index) =>
    toolMessage(`old-${index}`, "shell", "x".repeat(4_000)))
  const encrypted = reasoningMessage("short reasoning", {
    providerMetadata: {
      native: {
        reasoningField: "reasoning_content",
        reasoningDetails: [{ type: "reasoning.encrypted", data: "A".repeat(400_000) }],
      },
    },
  })
  const recent = textMessage("current task")
  const messages = [...old, encrypted, recent]
  const result = fitContext({
    messages,
    availableTokens: 60_000,
    keepRecentMessages: 2,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.overBudget, false)
  assert.equal(result.truncated, 0)
  assert.equal(result.reasoningTrimmed, 0)
  assert.equal(partOf(old[0]!).result.value, "x".repeat(4_000))
})

test("does not truncate a request whose size is an image attachment", () => {
  const uri = `data:image/png;base64,${"A".repeat(400_000)}`
  const result: ToolResultValue = {
    type: "content",
    value: [{ type: "file", uri, mime: "image/png", name: "screen.png" }],
  }
  const image: RequestMessage = {
    role: "tool",
    content: [{ type: "tool-result", id: "img", name: "read", result }],
  }
  const messages = [image, textMessage("current task")]
  const result2 = fitContext({
    messages,
    availableTokens: 100_000,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.equal(result2.overBudget, false)
  assert.equal(result2.truncated, 0)
  assert.equal(messages[0], image)
})

test("leaves messages unchanged when they fit", () => {
  const messages = [toolMessage("old", "shell", "small"), textMessage("hello")]
  const before = estimateMessages(messages, 4)
  const result = fitContext({
    messages,
    availableTokens: before + 100,
    keepRecentMessages: 8,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.equal(result.beforeTokens, before)
  assert.equal(result.afterTokens, before)
  assert.equal(result.truncated, 0)
  assert.equal(result.overBudget, false)
  assert.equal(partOf(messages[0]!).result.value, "small")
})

test("truncates the oldest tool result and leaves recent messages alone", () => {
  const old = toolMessage("old", "shell", big())
  const recent = toolMessage("recent", "read", big())
  const messages = [old, textMessage("middle"), recent]
  const before = estimateMessages(messages, 4)
  const result = fitContext({
    messages,
    availableTokens: Math.floor(before * 0.6),
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.equal(result.truncated, 1)
  assert.ok(result.afterTokens < before)
  assert.equal(result.beforeTokens, before)

  const truncated = partOf(old)
  assert.equal(truncated.id, "old")
  assert.equal(truncated.name, "shell")
  assert.equal(truncated.result.type, "text")
  assert.match(String(truncated.result.value), /context-clues/)
  assert.match(String(truncated.result.value), /shell/)

  const kept = partOf(recent)
  assert.equal(kept.id, "recent")
  assert.equal(kept.result.value, big())
})

test("truncates a batch below the budget instead of one result per request", () => {
  const old = Array.from({ length: 20 }, (_, index) =>
    toolMessage(`old-${index}`, "shell", "x".repeat(1_000)))
  const recent = textMessage("current task")
  const messages = [...old, recent]
  const before = estimateMessages(messages, 4)
  const available = before - 50
  const result = fitContext({
    messages,
    availableTokens: available,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.ok(result.truncated >= 2)
  assert.ok(result.afterTokens <= available)
  // The pass leaves headroom for the next requests instead of stopping at the
  // exact deficit, and it still takes the oldest results first.
  assert.ok(result.afterTokens <= available - 100)
  assert.match(String(partOf(old[0]!).result.value), /context-clues/)
  assert.match(String(partOf(old[1]!).result.value), /context-clues/)
  assert.equal(partOf(old.at(-1)!).result.value, "x".repeat(1_000))
  assert.equal(messages.at(-1), recent)
})

test("fills about a fifth of the available budget in one batch", () => {
  const old = Array.from({ length: 120 }, (_, index) =>
    toolMessage(`old-${index}`, "shell", "x".repeat(4_000)))
  const recent = textMessage("current task")
  const messages = [...old, recent]
  const available = 80_000
  const result = fitContext({
    messages,
    availableTokens: available,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  // 120 old results are ~121k tokens; a 20% headroom should land near 64k,
  // while the old 10% target stopped near 72k.
  assert.equal(result.overBudget, false)
  assert.equal(result.headroomTokens, 16_000)
  assert.ok(result.truncated >= 55)
  assert.ok(result.afterTokens <= available - 15_000, `after ${result.afterTokens}`)
  assert.equal(partOf(old.at(-1)!).result.value, "x".repeat(4_000))
  assert.equal(messages.at(-1), recent)
})

test("allows tuning the truncation batch headroom", () => {
  const old = Array.from({ length: 120 }, (_, index) =>
    toolMessage(`old-${index}`, "shell", "x".repeat(4_000)))
  const recent = textMessage("current task")
  const messages = [...old, recent]
  const available = 80_000
  const wider = fitContext({
    messages,
    availableTokens: available,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    truncateHeadroomRatio: 0.5,
    truncateHeadroomTokens: 100_000,
  })

  assert.equal(wider.headroomTokens, 40_000)
  assert.equal(wider.overBudget, false)
  assert.ok(wider.afterTokens <= 40_000, `after ${wider.afterTokens}`)

  const capped = fitContext({
    messages: [...Array.from({ length: 120 }, (_, index) =>
      toolMessage(`cap-${index}`, "shell", "x".repeat(4_000))), textMessage("current task")],
    availableTokens: available,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    truncateHeadroomRatio: 1,
    truncateHeadroomTokens: 10_000,
  })
  assert.equal(capped.headroomTokens, 10_000)
  assert.equal(capped.overBudget, false)
  assert.ok(capped.afterTokens <= 70_000, `after ${capped.afterTokens}`)
})

test("preserves a content result envelope while replacing its value", () => {
  const message = toolMessage("content-1", "read", big(), "content")
  const result = fitContext({
    messages: [message],
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.equal(result.truncated, 1)
  const part = partOf(message)
  assert.equal(part.id, "content-1")
  assert.equal(part.result.type, "content")
  assert.ok(Array.isArray(part.result.value))
  assert.match(String((part.result.value as { text: string }[])[0]!.text), /context-clues/)
})

test("truncates json and error results without losing their type", () => {
  for (const type of ["json", "error"] as const) {
    const message = toolMessage(`id-${type}`, "tool", { data: big() }, type)
    const result = fitContext({
      messages: [message],
      availableTokens: 1,
      keepRecentMessages: 0,
      minToolResultTokens: 10,
      charsPerToken: 4,
      truncateToolResults: true,
    })

    assert.equal(result.truncated, 1)
    const part = partOf(message)
    assert.equal(part.result.type, type)
    assert.equal(typeof part.result.value, "string")
    assert.match(String(part.result.value), /context-clues/)
  }
})

test("reports overBudget when only non-trimmable messages remain", () => {
  const messages = [textMessage(big())]
  const result = fitContext({
    messages,
    availableTokens: 10,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.equal(result.truncated, 0)
  assert.equal(result.overBudget, true)
})

test("does not mutate when truncation is disabled", () => {
  const message = toolMessage("old", "shell", big())
  const result = fitContext({
    messages: [message],
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: false,
  })

  assert.equal(result.truncated, 0)
  assert.equal(result.overBudget, true)
  assert.equal(partOf(message).result.value, big())
})

test("never truncates a result below the configured minimum", () => {
  const message = toolMessage("small", "shell", "tiny")
  const result = fitContext({
    messages: [message],
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 1_000,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.equal(result.truncated, 0)
  assert.equal(partOf(message).result.value, "tiny")
})

function duplicatePair(args: unknown, secondArgs: unknown = args): RequestMessage[] {
  return [
    callMessage("call-1", "read", args),
    toolMessage("call-1", "read", big()),
    callMessage("call-2", "read", secondArgs),
    toolMessage("call-2", "read", big()),
  ]
}

test("collapses later identical calls and keeps the earliest output", () => {
  const messages = duplicatePair({ path: "src/a.ts" })
  const before = estimateMessages(messages)
  const result = fitContext({
    messages,
    availableTokens: Math.floor(before * 0.6),
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    toolCalls: indexToolCalls(messages),
  })

  assert.equal(result.deduplicated, 1)
  assert.equal(result.truncated, 0)
  assert.ok(result.afterTokens < result.beforeTokens)
  assert.equal(partOf(messages[1]!).result.value, big())
  assert.match(String(partOf(messages[3]!).result.value), /Duplicate read/)
  assert.equal(partOf(messages[3]!).id, "call-2")
  assert.equal(partOf(messages[3]!).name, "read")
})

test("does not collapse identical arguments when the outputs differ", () => {
  const messages: RequestMessage[] = [
    callMessage("call-1", "read", { path: "src/a.ts" }),
    toolMessage("call-1", "read", `first-${big()}`),
    callMessage("call-2", "read", { path: "src/a.ts" }),
    toolMessage("call-2", "read", `second-${big()}`),
  ]
  const result = fitContext({
    messages,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    toolCalls: indexToolCalls(messages),
  })

  assert.equal(result.deduplicated, 0)
  assert.equal(String(partOf(messages[1]!).result.value), `first-${big()}`)
  assert.equal(String(partOf(messages[3]!).result.value), `second-${big()}`)
})

test("does not collapse calls with different arguments or tools outside the allowlist", () => {
  const different = duplicatePair({ path: "src/a.ts" }, { path: "src/b.ts" })
  const first = fitContext({
    messages: different,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    toolCalls: indexToolCalls(different),
  })
  assert.equal(first.deduplicated, 0)
  assert.equal(partOf(different[1]!).result.value, big())

  const shellCalls: RequestMessage[] = [
    callMessage("call-1", "shell", { command: "git status" }),
    toolMessage("call-1", "shell", big()),
    callMessage("call-2", "shell", { command: "git status" }),
    toolMessage("call-2", "shell", big()),
  ]
  const second = fitContext({
    messages: shellCalls,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    toolCalls: indexToolCalls(shellCalls),
  })
  assert.equal(second.deduplicated, 0)
  assert.equal(partOf(shellCalls[1]!).result.value, big())
})

test("skips deduplication without call metadata or when disabled", () => {
  const noMetadata = duplicatePair({ path: "src/a.ts" })
  const first = fitContext({
    messages: noMetadata,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
  })
  assert.equal(first.deduplicated, 0)

  const disabled = duplicatePair({ path: "src/a.ts" })
  const second = fitContext({
    messages: disabled,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: false,
    dedupeTools: ["read"],
    toolCalls: indexToolCalls(disabled),
  })
  assert.equal(second.deduplicated, 0)
})

test("protection rules exclude tool calls from deduplication and truncation", () => {
  const protectedTool = duplicatePair({ path: "src/a.ts" })
  const byName = fitContext({
    messages: protectedTool,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    protection: { tools: ["read"], files: [] },
    toolCalls: indexToolCalls(protectedTool),
  })
  assert.equal(byName.deduplicated, 0)

  const protectedFile = duplicatePair({ path: "docs/AGENTS.md" })
  const byFile = fitContext({
    messages: protectedFile,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    protection: { tools: [], files: ["docs/**"] },
    toolCalls: indexToolCalls(protectedFile),
  })
  assert.equal(byFile.deduplicated, 0)

  const truncate = [callMessage("call-1", "task", {}), toolMessage("call-1", "task", big())]
  const byToolName = fitContext({
    messages: truncate,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    protection: { tools: ["task"], files: [] },
    toolCalls: indexToolCalls(truncate),
  })
  assert.equal(byToolName.truncated, 0)
  assert.equal(byToolName.overBudget, true)
  assert.equal(partOf(truncate[1]!).result.value, big())

  const byFilePath = [
    callMessage("call-1", "read", { path: "docs/AGENTS.md" }),
    toolMessage("call-1", "read", big()),
  ]
  const protectedRead = fitContext({
    messages: byFilePath,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    protection: { tools: [], files: ["docs/**"] },
    toolCalls: indexToolCalls(byFilePath),
  })
  assert.equal(protectedRead.truncated, 0)
  assert.equal(partOf(byFilePath[1]!).result.value, big())
})

function shellPair(command: string): RequestMessage[] {
  return [callMessage("shell-1", "shell", { command }), toolMessage("shell-1", "shell", big())]
}

test("restores committed rewrites even when the request is later under budget", () => {
  const ledger = new Map<string, LedgerRewrite>()

  const first = shellPair("git status")
  const trimmed = fitContext({
    messages: first,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    ledger,
  })
  assert.equal(trimmed.truncated, 1)
  assert.equal(trimmed.reapplied, 0)
  const committed = String(partOf(first[1]!).result.value)

  const second = shellPair("git status")
  const restored = fitContext({
    messages: second,
    availableTokens: 1_000_000,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    ledger,
  })

  assert.equal(restored.reapplied, 1)
  assert.equal(restored.truncated, 0)
  assert.equal(restored.overBudget, false)
  assert.equal(String(partOf(second[1]!).result.value), committed)
})

test("grows the truncation frontier without changing earlier rewrites", () => {
  const ledger = new Map<string, LedgerRewrite>()

  const first = shellPair("git status")
  fitContext({
    messages: first,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    ledger,
  })
  const committed = String(partOf(first[1]!).result.value)

  const second: RequestMessage[] = [
    callMessage("shell-1", "shell", { command: "git status" }),
    toolMessage("shell-1", "shell", big()),
    textMessage("next"),
    callMessage("shell-2", "shell", { command: "git diff" }),
    toolMessage("shell-2", "shell", big()),
  ]
  const grown = fitContext({
    messages: second,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    ledger,
  })

  assert.equal(grown.reapplied, 1)
  assert.equal(grown.truncated, 1)
  assert.equal(String(partOf(second[1]!).result.value), committed)
  assert.match(String(partOf(second[4]!).result.value), /Truncated shell/)
})

test("never re-truncates a minimal committed rewrite", () => {
  const ledger = new Map<string, LedgerRewrite>()

  const first = shellPair("git status")
  fitContext({
    messages: first,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    ledger,
  })
  const committed = String(partOf(first[1]!).result.value)

  const second = shellPair("git status")
  const result = fitContext({
    messages: second,
    availableTokens: 0,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    ledger,
  })

  assert.equal(result.reapplied, 1)
  assert.equal(result.truncated, 0)
  assert.equal(result.reshrunk, 0)
  assert.equal(result.overBudget, true)
  assert.equal(String(partOf(second[1]!).result.value), committed)
})

test("compacts an oversized committed placeholder after it leaves the tail", () => {
  const longText = "y".repeat(2_000)
  const ledger = new Map<string, LedgerRewrite>([
    ["old", { kind: "truncated", text: longText }],
  ])
  const messages = [toolMessage("old", "shell", "irrelevant"), textMessage("now")]
  const result = fitContext({
    messages,
    availableTokens: 100,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    placeholderTokens: 32,
    charsPerToken: 4,
    truncateToolResults: true,
    ledger,
  })

  assert.equal(result.reapplied, 1)
  assert.equal(result.truncated, 0)
  assert.equal(result.reshrunk, 1)
  const text = String(partOf(messages[0]!).result.value)
  assert.match(text, /Truncated shell/)
  assert.ok(estimateTokens(text, 4) <= 64, `placeholder was ${estimateTokens(text, 4)} tokens`)
  assert.equal(ledger.get("old")?.text, text)
  assert.ok(result.afterTokens < 500)
})

test("does not compact a committed placeholder still inside the protected tail", () => {
  const longText = "y".repeat(2_000)
  const ledger = new Map<string, LedgerRewrite>([
    ["recent", { kind: "truncated", text: longText }],
  ])
  const messages = [textMessage("start"), toolMessage("recent", "shell", "irrelevant")]
  const result = fitContext({
    messages,
    availableTokens: 10,
    keepRecentMessages: 2,
    minToolResultTokens: 10,
    placeholderTokens: 32,
    charsPerToken: 4,
    truncateToolResults: true,
    ledger,
  })

  assert.equal(result.reapplied, 1)
  assert.equal(result.reshrunk, 0)
  assert.equal(result.overBudget, true)
  assert.equal(String(partOf(messages[1]!).result.value), longText)
})

test("commits deduplication decisions and keeps them on later requests", () => {
  const ledger = new Map<string, LedgerRewrite>()

  const first = duplicatePair({ path: "src/a.ts" })
  const initial = fitContext({
    messages: first,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    toolCalls: indexToolCalls(first),
    ledger,
  })
  assert.equal(initial.deduplicated, 1)
  const pointer = String(partOf(first[3]!).result.value)

  const second = duplicatePair({ path: "src/a.ts" })
  const restored = fitContext({
    messages: second,
    availableTokens: 1_000_000,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    toolCalls: indexToolCalls(second),
    ledger,
  })
  assert.equal(restored.reapplied, 1)
  assert.equal(restored.deduplicated, 0)
  assert.equal(partOf(second[1]!).result.value, big())
  assert.equal(String(partOf(second[3]!).result.value), pointer)

  const third: RequestMessage[] = [
    ...duplicatePair({ path: "src/a.ts" }),
    callMessage("call-3", "read", { path: "src/a.ts" }),
    toolMessage("call-3", "read", big()),
  ]
  const before = estimateMessages(third)
  const grown = fitContext({
    messages: third,
    availableTokens: Math.floor(before * 0.5),
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    toolCalls: indexToolCalls(third),
    ledger,
  })

  assert.equal(grown.reapplied, 1)
  assert.equal(grown.deduplicated, 1)
  assert.equal(partOf(third[1]!).result.value, big())
  assert.equal(String(partOf(third[3]!).result.value), pointer)
  assert.match(String(partOf(third[5]!).result.value), /Duplicate read/)
})

test("protectedFromIndex keeps the count-only window when the token budget is off", () => {
  const messages = [textMessage("a"), textMessage("b"), textMessage("c")]

  assert.equal(protectedFromIndex(messages, 2, 0), 1)
  assert.equal(protectedFromIndex(messages, 0, 0), 3)
  assert.equal(protectedFromIndex(messages, 10, 0), 0)
})

test("token budget shrinks the protected tail", () => {
  const messages = [
    toolMessage("old", "shell", big()),
    toolMessage("recent", "read", big()),
    textMessage("now"),
  ]

  assert.equal(protectedFromIndex(messages, 3, 1_200), 1)
  assert.equal(protectedFromIndex(messages, 3, 1), 2)
  assert.equal(protectedFromIndex(messages, 1, 1_000_000), 2)
})

test("truncates inside the recent window when the token budget requires it", () => {
  const old = toolMessage("old", "shell", big())
  const recent = toolMessage("recent", "read", big())
  const last = textMessage("now")
  const messages = [old, recent, last]

  const result = fitContext({
    messages,
    availableTokens: 600,
    keepRecentMessages: 3,
    keepRecentTokens: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.equal(result.protectedFrom, 2)
  assert.equal(result.truncated, 2)
  assert.match(String(partOf(old).result.value), /Truncated shell/)
  assert.match(String(partOf(recent).result.value), /Truncated read/)
  assert.equal((last.content as { text: string }[])[0]!.text, "now")
})

test("never rewrites the newest message even when it exceeds the token budget", () => {
  const message = toolMessage("only", "shell", big())
  const result = fitContext({
    messages: [message],
    availableTokens: 1,
    keepRecentMessages: 0,
    keepRecentTokens: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.equal(result.protectedFrom, 0)
  assert.equal(result.truncated, 0)
  assert.equal(partOf(message).result.value, big())
})

test("reports the original text before truncating", () => {
  const rewrites: { id: string; text: string; kind: string }[] = []
  const messages = shellPair("git status")

  const result = fitContext({
    messages,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    onRewrite: (part, originalText, kind) => {
      rewrites.push({ id: part.id, text: originalText, kind })
    },
  })

  assert.equal(result.truncated, 1)
  assert.equal(rewrites.length, 1)
  assert.equal(rewrites[0]?.id, "shell-1")
  assert.equal(rewrites[0]?.text, big())
  assert.equal(rewrites[0]?.kind, "truncated")
})

test("reports the original text before collapsing a duplicate", () => {
  const rewrites: { id: string; text: string; kind: string }[] = []
  const messages = duplicatePair({ path: "src/a.ts" })

  fitContext({
    messages,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 100_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    dedupeTools: ["read"],
    toolCalls: indexToolCalls(messages),
    onRewrite: (part, originalText, kind) => {
      rewrites.push({ id: part.id, text: originalText, kind })
    },
  })

  assert.equal(rewrites.length, 1)
  assert.equal(rewrites[0]?.id, "call-2")
  assert.equal(rewrites[0]?.text, big())
  assert.equal(rewrites[0]?.kind, "duplicate")
})

test("a failing rewrite callback does not break truncation", () => {
  const messages = shellPair("git status")
  const result = fitContext({
    messages,
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    onRewrite: () => {
      throw new Error("boom")
    },
  })

  assert.equal(result.truncated, 1)
})

test("uses a compact placeholder with a short head excerpt and call metadata", () => {
  const call = callMessage("call-1", "read", { path: "src/a.ts" })
  const message = toolMessage("call-1", "read", big(40_000))
  const result = fitContext({
    messages: [call, message],
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    placeholderTokens: 64,
    charsPerToken: 4,
    truncateToolResults: true,
    toolCalls: indexToolCalls([call, message]),
  })

  assert.equal(result.truncated, 1)
  const text = String(partOf(message).result.value)
  assert.ok(estimateTokens(text, 4) <= 90, `placeholder was ${estimateTokens(text, 4)} tokens`)
  assert.match(text, /Truncated read/)
  assert.match(text, /src\/a\.ts/)
  assert.match(text, /call-1/)
  assert.match(text, /Re-run a narrower command/)
})

test("placeholder size follows placeholderTokens", () => {
  const small = toolMessage("small", "shell", big(40_000))
  const large = toolMessage("large", "shell", big(40_000))
  const base = {
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
  }

  fitContext({ ...base, messages: [small], placeholderTokens: 32 })
  fitContext({ ...base, messages: [large], placeholderTokens: 128 })

  const smallTokens = estimateTokens(String(partOf(small).result.value), 4)
  const largeTokens = estimateTokens(String(partOf(large).result.value), 4)
  assert.ok(smallTokens < largeTokens)
  assert.ok(smallTokens <= 50)
})

function reasoningMessage(text: string, extra: Record<string, unknown> = {}): RequestMessage {
  return { role: "assistant", content: [{ type: "reasoning", text, ...extra }] }
}

test("trims old reasoning only as a last resort", () => {
  const reasoning = reasoningMessage("r".repeat(40_000))
  const newest = toolMessage("newest", "read", big(40_000))
  const result = fitContext({
    messages: [reasoning, newest],
    availableTokens: 100,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 1)
  assert.equal(result.reasoningEligible, 1)
  assert.equal(result.reasoningSkipped, 0)
  assert.match(String((reasoning.content as { text: string }[])[0]!.text), /reasoning omitted/)
})

test("trims reasoning whose provider metadata only names the reasoning field", () => {
  const metadata = { opencode: { reasoningField: "reasoning_content" } }
  const reasoning = reasoningMessage("p".repeat(40_000), { providerMetadata: metadata })
  const result = fitContext({
    messages: [reasoning, textMessage("now")],
    availableTokens: 1,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 1)
  assert.equal(result.reasoningEligible, 1)
  const part = (reasoning.content as Record<string, unknown>[])[0]!
  assert.match(String(part.text), /reasoning omitted/)
  assert.deepEqual(part.providerMetadata, metadata)
})

test("trims reasoning with routing metadata but no opaque payload", () => {
  const metadata = {
    native: { itemId: "rs_123", reasoningEncryptedContent: null },
  }
  const reasoning = reasoningMessage("n".repeat(40_000), { providerMetadata: metadata })
  const result = fitContext({
    messages: [reasoning, textMessage("now")],
    availableTokens: 1,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 1)
  assert.equal(result.reasoningEligible, 1)
  assert.equal(result.reasoningSkipped, 0)
  assert.deepEqual(result.reasoningSkipReasons, { signed: 0, encrypted: 0, metadata: 0, other: 0 })
  const part = (reasoning.content as Record<string, unknown>[])[0]!
  assert.match(String(part.text), /reasoning omitted/)
  assert.deepEqual(part.providerMetadata, metadata)
})

test("trims reasoning whose only signature metadata is empty", () => {
  const reasoning = reasoningMessage("e".repeat(40_000), {
    providerMetadata: { native: { signature: "" } },
  })
  const result = fitContext({
    messages: [reasoning, textMessage("now")],
    availableTokens: 1,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 1)
  assert.equal(result.reasoningSkipped, 0)
})

test("never trims encrypted reasoning or metadata with extra keys", () => {
  const encrypted = reasoningMessage("e".repeat(40_000), { encrypted: "ciphertext" })
  const signedMetadata = reasoningMessage("m".repeat(40_000), {
    providerMetadata: { anthropic: { signature: "sig" } },
  })
  const result = fitContext({
    messages: [encrypted, signedMetadata, textMessage("now")],
    availableTokens: 1,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 0)
  assert.equal(result.reasoningSkipped, 2)
  assert.deepEqual(result.reasoningSkipReasons, { signed: 1, encrypted: 1, metadata: 0, other: 0 })
  assert.equal((encrypted.content as { text: string }[])[0]!.text, "e".repeat(40_000))
  assert.equal((signedMetadata.content as { text: string }[])[0]!.text, "m".repeat(40_000))
})

test("never trims non-null encrypted content or unknown metadata", () => {
  const encryptedContent = reasoningMessage("c".repeat(40_000), {
    providerMetadata: { native: { itemId: "rs_1", reasoningEncryptedContent: "ciphertext" } },
  })
  const unknownKey = reasoningMessage("u".repeat(40_000), {
    providerMetadata: { native: { itemId: "rs_2", traceId: "t" } },
  })
  const result = fitContext({
    messages: [encryptedContent, unknownKey, textMessage("now")],
    availableTokens: 1,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 0)
  assert.equal(result.reasoningSkipped, 2)
  assert.deepEqual(result.reasoningSkipReasons, { signed: 0, encrypted: 1, metadata: 1, other: 0 })
})

test("trims every eligible old reasoning part so the frontier is monotonic", () => {
  const first = reasoningMessage("a".repeat(40_000))
  const second = reasoningMessage("b".repeat(40_000))
  const messages = [first, second, textMessage("now")]
  const before = estimateMessages(messages, 4)
  const result = fitContext({
    messages,
    availableTokens: before - 5_000,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  // The first part alone covers the deficit, but trimming only it would move
  // the trim frontier back on the next request and invalidate the provider's
  // cached prefix. The pass takes the whole eligible prefix in one go.
  assert.equal(result.reasoningTrimmed, 2)
  assert.equal(result.reasoningEligible, 2)
  assert.equal(result.overBudget, false)
  assert.match(String((second.content as { text: string }[])[0]!.text), /reasoning omitted/)
})

test("leaves reasoning alone when tool results can fit", () => {
  const reasoning = reasoningMessage("r".repeat(40_000))
  const old = toolMessage("old", "shell", big(40_000))
  const messages = [reasoning, old, textMessage("now")]
  const result = fitContext({
    messages,
    availableTokens: 12_000,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.truncated, 1)
  assert.equal(result.reasoningTrimmed, 0)
  assert.equal((reasoning.content as { text: string }[])[0]!.text, "r".repeat(40_000))
})

test("trims reasoning first when old results cannot fit the request", () => {
  // Reasoning is ~10k; the one old result is ~2k. The deficit is ~6k, so even
  // rewriting every eligible old result leaves the request over budget.
  const reasoning = reasoningMessage("r".repeat(40_000))
  const old = toolMessage("old", "shell", "x".repeat(8_000))
  const messages = [reasoning, old, textMessage("now")]
  const before = estimateMessages(messages, 4)
  const result = fitContext({
    messages,
    availableTokens: before - 6_000,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  // The reasoning pass is unavoidable, so it runs before the old-result sweep;
  // the result stays intact because the trimmed request already fits.
  assert.equal(result.reasoningTrimmed, 1)
  assert.equal(result.truncated, 0)
  assert.equal(result.overBudget, false)
  assert.match(String((reasoning.content as { text: string }[])[0]!.text), /reasoning omitted/)
  assert.equal(partOf(old).result.value, "x".repeat(8_000))
})

test("never trims signed, redacted, or protected-tail reasoning", () => {
  const signed = reasoningMessage("s".repeat(40_000), { signature: "sig" })
  const redacted: RequestMessage = {
    role: "assistant",
    content: [{ type: "redacted-reasoning", data: "d".repeat(40_000) }],
  }
  const newest = reasoningMessage("n".repeat(40_000))
  const messages = [signed, redacted, textMessage("now"), newest]

  const result = fitContext({
    messages,
    availableTokens: 1,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 0)
  assert.equal(result.reasoningSkipped, 2)
  assert.equal((signed.content as { text: string }[])[0]!.text, "s".repeat(40_000))
  assert.equal((redacted.content as { data: string }[])[0]!.data, "d".repeat(40_000))
  assert.equal((newest.content as { text: string }[])[0]!.text, "n".repeat(40_000))
})

test("trims plain thinking parts", () => {
  const thinking: RequestMessage = {
    role: "assistant",
    content: [{ type: "thinking", text: "t".repeat(40_000) }],
  }
  const result = fitContext({
    messages: [thinking, textMessage("now")],
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 1)
})

test("does not replace short reasoning with a larger marker", () => {
  const reasoning = reasoningMessage("why")
  const result = fitContext({
    messages: [reasoning, textMessage("now")],
    availableTokens: 1,
    keepRecentMessages: 0,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 0)
  assert.equal((reasoning.content as { text: string }[])[0]!.text, "why")
})

test("caps a protected-tail result only when the request is still over", () => {
  const message = toolMessage("newest", "shell", big(40_000))
  const base = {
    messages: [message],
    availableTokens: 1_000,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    maxRecentToolResultTokens: 100,
  }

  const capped = fitContext(base)
  assert.equal(capped.recentCapped, 1)
  const text = String(partOf(message).result.value)
  assert.match(text, /Capped shell/)
  assert.ok(estimateTokens(text, 4) <= 150)

  const roomy = toolMessage("roomy", "shell", big(40_000))
  const untouched = fitContext({ ...base, messages: [roomy], availableTokens: 1_000_000 })
  assert.equal(untouched.recentCapped, 0)
  assert.equal(partOf(roomy).result.value, big(40_000))
})

test("caps a recent result by the deficit even when it is below the configured cap", () => {
  const message = toolMessage("newest", "shell", big(160_000))
  const result = fitContext({
    messages: [message],
    availableTokens: 30_000,
    keepRecentMessages: 1,
    minToolResultTokens: 200,
    charsPerToken: 4,
    truncateToolResults: true,
    maxRecentToolResultTokens: 50_000,
  })

  assert.equal(result.recentCapped, 1)
  assert.equal(result.overBudget, false)
  assert.match(String(partOf(message).result.value), /Capped shell/)
  assert.ok(result.afterTokens <= 30_000, `afterTokens was ${result.afterTokens}`)
})

test("caps the oldest recent results just enough to cover a burst", () => {
  const older = toolMessage("older", "shell", big(80_000))
  const newer = toolMessage("newer", "read", big(80_000))
  const result = fitContext({
    messages: [older, newer],
    availableTokens: 25_000,
    keepRecentMessages: 2,
    minToolResultTokens: 200,
    charsPerToken: 4,
    truncateToolResults: true,
    maxRecentToolResultTokens: 50_000,
  })

  assert.equal(result.recentCapped, 1)
  assert.equal(result.overBudget, false)
  assert.match(String(partOf(older).result.value), /Capped shell/)
  assert.equal(partOf(newer).result.value, big(80_000))
})

test("newest-result capping respects protection rules", () => {
  const message = toolMessage("newest", "write", big(40_000))
  const result = fitContext({
    messages: [message],
    availableTokens: 1_000,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    maxRecentToolResultTokens: 100,
    protection: { tools: ["write"], files: [] },
  })

  assert.equal(result.recentCapped, 0)
  assert.equal(partOf(message).result.value, big(40_000))
})

test("skips shaving fresh recent results when even a floor cap cannot fit the request", () => {
  const original = `must keep this tool output\n${"r".repeat(1_600)}`
  const recent = toolMessage("newest", "read", original)
  const ledger = new Map<string, LedgerRewrite>()
  const result = fitContext({
    messages: [textMessage(big(40_000)), recent],
    availableTokens: 5_000,
    keepRecentMessages: 1,
    minToolResultTokens: 200,
    charsPerToken: 4,
    truncateToolResults: true,
    maxRecentToolResultTokens: 50_000,
    ledger,
  })

  // The 10k-token user text alone exceeds the 5k budget, so capping the fresh
  // read cannot fit the request; shaving it to the 200-token floor would only
  // give the model an unusable fragment and commit it to the ledger.
  assert.equal(result.overBudget, true)
  assert.equal(result.recentCapped, 0)
  assert.equal(partOf(recent).result.value, original)
  assert.equal(ledger.size, 0)
})

test("still enforces the maximum on an oversized recent result when the request cannot fit", () => {
  const recent = toolMessage("newest", "read", big(400_000))
  const result = fitContext({
    messages: [textMessage(big(40_000)), recent],
    availableTokens: 5_000,
    keepRecentMessages: 1,
    minToolResultTokens: 200,
    charsPerToken: 4,
    truncateToolResults: true,
    maxRecentToolResultTokens: 50_000,
  })

  assert.equal(result.overBudget, true)
  assert.equal(result.recentCapped, 1)
  const text = String(partOf(recent).result.value)
  assert.match(text, /Capped read output/)
  assert.ok(estimateTokens(text, 4) > 40_000, `capped result was too small: ${estimateTokens(text, 4)}`)
})

test("caps the oldest protected-tail result first and leaves newer small results alone", () => {
  const older = toolMessage("older", "shell", big(240_000))
  const newer = toolMessage("newer", "shell", big(400))
  const result = fitContext({
    messages: [older, newer],
    availableTokens: 51_000,
    keepRecentMessages: 2,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    maxRecentToolResultTokens: 50_000,
  })

  assert.equal(result.recentCapped, 1)
  assert.match(String(partOf(older).result.value), /Capped shell/)
  assert.equal(partOf(newer).result.value, big(400))
})

test("reasoning runs before the newest-result cap", () => {
  const reasoning = reasoningMessage("r".repeat(40_000))
  const newest = toolMessage("newest", "shell", big(8_000))
  const result = fitContext({
    messages: [reasoning, newest],
    availableTokens: 3_000,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
    maxRecentToolResultTokens: 100,
  })

  assert.equal(result.reasoningTrimmed, 1)
  assert.equal(result.recentCapped, 0)
  assert.equal(partOf(newest).result.value, big(8_000))
})

test("counts reasoning parts whose marker would not shrink", () => {
  const tiny = reasoningMessage("ok")
  const result = fitContext({
    messages: [tiny, textMessage(big(4_000)), textMessage("now")],
    availableTokens: 100,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    trimReasoning: "last-resort",
  })

  assert.equal(result.reasoningTrimmed, 0)
  assert.equal(result.reasoningEligible, 1)
  assert.equal(result.reasoningNoGain, 1)
  assert.equal(result.reasoningSkipped, 0)
  assert.equal(result.reasoningEligible, result.reasoningTrimmed + result.reasoningNoGain)
  assert.equal((tiny.content as { text: string }[])[0]!.text, "ok")
})

test("caps long strings in an old tool-call input whose result is committed", () => {
  const command = `Set-Content ${"x".repeat(4_000)}`
  const note = "y".repeat(66)
  const call = callMessage("call_1", "shell", { command, timeout: 120_000, workdir: "C:\\repo", note })
  const result = toolMessage("call_1", "shell", "ok")
  const ledger = new Map<string, LedgerRewrite>([["call_1", { kind: "truncated", text: "[stub]" }]])
  const outcome = fitContext({
    messages: [call, result, textMessage("now")],
    availableTokens: 40,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    maxToolInputTokens: 16,
    ledger,
  })

  assert.equal(outcome.inputsTrimmed, 1)
  const input = (call.content as { input: Record<string, unknown> }[])[0]!.input
  assert.match(String(input.command), /^\S[\s\S]*\.\.\.[\s\S]*\S$/)
  assert.ok(String(input.command).length <= 69)
  assert.equal(input.timeout, 120_000)
  assert.equal(input.workdir, "C:\\repo")
  assert.equal(input.note, note)
})

test("leaves uncommitted and recent tool-call inputs alone", () => {
  const oldCall = callMessage("old", "shell", { command: big(4_000) })
  const recentCall = callMessage("recent", "shell", { command: big(4_000) })
  const ledger = new Map<string, LedgerRewrite>([["recent", { kind: "truncated", text: "[stub]" }]])
  const outcome = fitContext({
    messages: [oldCall, recentCall, textMessage("now")],
    availableTokens: 40,
    keepRecentMessages: 2,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    maxToolInputTokens: 16,
    ledger,
  })

  assert.equal(outcome.inputsTrimmed, 0)
  assert.equal((oldCall.content as { input: { command: string } }[])[0]!.input.command, big(4_000))
  assert.equal((recentCall.content as { input: { command: string } }[])[0]!.input.command, big(4_000))
})

test("does not cap tool-call inputs when the request fits", () => {
  const call = callMessage("call_1", "shell", { command: big(4_000) })
  const result = toolMessage("call_1", "shell", "ok")
  const ledger = new Map<string, LedgerRewrite>([["call_1", { kind: "truncated", text: "[stub]" }]])
  const outcome = fitContext({
    messages: [call, result, textMessage("now")],
    availableTokens: 1_000_000,
    keepRecentMessages: 1,
    minToolResultTokens: 10,
    charsPerToken: 4,
    truncateToolResults: true,
    maxToolInputTokens: 16,
    ledger,
  })

  assert.equal(outcome.inputsTrimmed, 0)
  assert.equal((call.content as { input: { command: string } }[])[0]!.input.command, big(4_000))
})

test("leaves sub-threshold old results alone unless smallResultLastResort is enabled", () => {
  const text = "s".repeat(600)
  const messages = [
    callMessage("call_1", "shell", { command: "ls" }),
    toolMessage("call_1", "shell", text),
    textMessage("now"),
  ]
  const before = estimateMessages(messages)
  const outcome = fitContext({
    messages,
    availableTokens: before - 40,
    keepRecentMessages: 1,
    minToolResultTokens: 200,
    charsPerToken: 4,
    truncateToolResults: true,
  })

  assert.equal(outcome.truncated, 0)
  assert.equal(outcome.smallResultsTrimmed, 0)
  assert.equal(partOf(messages[1]!).result.value, text)
})

test("stubs sub-threshold old results as a last resort and commits the stub", () => {
  const text = "s".repeat(600)
  const makeMessages = () => [
    callMessage("call_1", "shell", { command: "ls" }),
    toolMessage("call_1", "shell", text),
    textMessage("now"),
  ]
  const messages = makeMessages()
  const before = estimateMessages(messages)
  const ledger = new Map<string, LedgerRewrite>()
  const outcome = fitContext({
    messages,
    availableTokens: before - 40,
    keepRecentMessages: 1,
    minToolResultTokens: 200,
    charsPerToken: 4,
    truncateToolResults: true,
    smallResultLastResort: true,
    ledger,
  })

  assert.equal(outcome.smallResultsTrimmed, 1)
  assert.equal(outcome.truncated, 0)
  assert.ok(outcome.afterTokens <= before - 40)
  const value = String(partOf(messages[1]!).result.value)
  assert.match(value, /^\[context-clues\] Truncated shell output/)
  assert.equal(value.includes("s".repeat(20)), false)
  assert.equal(ledger.get("call_1")?.kind, "truncated")

  const repeated = makeMessages()
  const again = fitContext({
    messages: repeated,
    availableTokens: before - 40,
    keepRecentMessages: 1,
    minToolResultTokens: 200,
    charsPerToken: 4,
    truncateToolResults: true,
    smallResultLastResort: true,
    ledger,
  })
  assert.equal(again.reapplied, 1)
  assert.equal(again.smallResultsTrimmed, 0)
  assert.match(String(partOf(repeated[1]!).result.value), /^\[context-clues\] Truncated shell output/)
})

test("the small-result sweep skips growing stubs, protected tools, and the recent tail", () => {
  const tiny = toolMessage("tiny", "shell", "tiny")
  const text = "s".repeat(600)
  const protectedResult = toolMessage("protected", "write", text)
  const recentResult = toolMessage("recent", "shell", text)
  const messages = [
    callMessage("tiny", "shell", {}),
    tiny,
    callMessage("protected", "write", {}),
    protectedResult,
    callMessage("recent", "shell", {}),
    recentResult,
    textMessage("now"),
  ]
  const outcome = fitContext({
    messages,
    availableTokens: 1,
    keepRecentMessages: 2,
    minToolResultTokens: 200,
    charsPerToken: 4,
    truncateToolResults: true,
    smallResultLastResort: true,
    protection: { tools: ["write"], files: [] },
  })

  assert.equal(outcome.smallResultsTrimmed, 0)
  assert.equal(partOf(tiny).result.value, "tiny")
  assert.equal(partOf(protectedResult).result.value, text)
  assert.equal(partOf(recentResult).result.value, text)
})

test("the small-result sweep commits results so their call inputs can be capped in the same pass", () => {
  const command = `echo ${"x".repeat(4_000)}`
  const call = callMessage("call_1", "shell", { command })
  const result = toolMessage("call_1", "shell", "r".repeat(600))
  const ledger = new Map<string, LedgerRewrite>()
  const outcome = fitContext({
    messages: [call, result, textMessage("now")],
    availableTokens: 40,
    keepRecentMessages: 1,
    minToolResultTokens: 200,
    charsPerToken: 4,
    truncateToolResults: true,
    smallResultLastResort: true,
    maxToolInputTokens: 16,
    ledger,
  })

  assert.equal(outcome.smallResultsTrimmed, 1)
  assert.equal(outcome.inputsTrimmed, 1)
  assert.equal(ledger.has("call_1"), true)
  const input = (call.content as { input: Record<string, unknown> }[])[0]!.input
  assert.match(String(input.command), /^\S[\s\S]*\.\.\.[\s\S]*\S$/)
  assert.ok(String(input.command).length <= 69)
  assert.equal(outcome.overBudget, true)
})

