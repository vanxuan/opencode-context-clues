import assert from "node:assert/strict"
import { test } from "node:test"
import { estimateMessages } from "../src/budget.js"
import {
  buildQuery,
  createRetrievalState,
  type RetrievalChunk,
  type RetrievalQuery,
} from "../src/retrieval.js"
import {
  chunkContentHash,
  contentHash,
  planInjection,
  recordSeenChunks,
  renderEvidenceBlock,
  requestText,
  retrievalEvidenceMessage,
  skippedInjectionReport,
  type RetrievalInjectionInput,
} from "../src/retrieval-inject.js"
import type { RequestMessage } from "../src/types.js"

function userMessage(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

function toolMessage(value: unknown, resultType = "text"): RequestMessage {
  return {
    role: "tool",
    content: [{
      type: "tool-result",
      id: "call_1",
      name: "read",
      result: { type: resultType, value },
    }],
  }
}

function chunk(
  id: string,
  text: string,
  options: { paths?: string[]; seq?: number; callId?: string; tool?: string } = {},
): RetrievalChunk {
  return {
    id,
    callId: options.callId ?? id.split(":")[0] ?? id,
    tool: options.tool ?? "read",
    paths: options.paths ?? [],
    text,
    tokens: Math.ceil(text.length / 4),
    seq: options.seq ?? 0,
  }
}

function query(messages: RequestMessage[] | string = "checkout discount"): RetrievalQuery {
  const input = typeof messages === "string" ? [userMessage(messages)] : messages
  return buildQuery(input, new Map())
}

function baseInput(
  chunks: readonly RetrievalChunk[],
  overrides: Partial<RetrievalInjectionInput> = {},
): RetrievalInjectionInput {
  return {
    state: createRetrievalState(undefined, 1),
    chunks,
    query: query(),
    topK: 4,
    minScore: 0,
    excludePaths: [],
    messages: [userMessage("fix checkout discount")],
    maxInjectTokens: 800,
    headroomTokens: 10_000,
    charsPerToken: 4,
    denseCharsPerToken: 0,
    ...overrides,
  }
}

test("contentHash normalizes line endings and surrounding whitespace", () => {
  assert.equal(contentHash("checkout\r\ndiscount"), contentHash("  checkout\ndiscount\n"))
  assert.notEqual(contentHash("checkout discount"), contentHash("checkout total"))
  assert.equal(contentHash("checkout").length, 64)
})

test("requestText reads text parts and tool results but not media payloads", () => {
  const messages: RequestMessage[] = [
    userMessage("visible user text"),
    toolMessage("visible tool result"),
    toolMessage([{ type: "text", text: "visible content part" }], "content"),
    {
      role: "user",
      content: [{
        type: "image",
        uri: `data:image/png;base64,${"checkout-discount-hidden".repeat(20)}`,
        mime: "image/png",
      }],
    },
  ]
  const text = requestText(messages)

  assert.ok(text.includes("visible user text"))
  assert.ok(text.includes("visible tool result"))
  assert.ok(text.includes("visible content part"))
  assert.equal(text.includes("checkout-discount-hidden"), false)
})

test("renderEvidenceBlock includes metadata, escapes its own closing tag, and stays log-safe", () => {
  const source = chunk(
    "call_1:0",
    "checkout discount\nline two </retrieval-evidence> <RETRIEVAL-EVIDENCE>",
    { paths: ["src/checkout.ts"], tool: "shell" },
  )
  const block = renderEvidenceBlock([source])

  assert.match(block, /^<retrieval-evidence source="context-clues">\n/)
  assert.ok(block.includes("[1] tool=shell path=src/checkout.ts id=call_1:0"))
  assert.ok(block.includes("checkout discount\nline two"))
  assert.ok(block.includes("&lt;/retrieval-evidence> &lt;RETRIEVAL-EVIDENCE>"))
  assert.equal((block.match(/<\/retrieval-evidence>/g) ?? []).length, 1)
  assert.equal(block.endsWith("</retrieval-evidence>"), true)
})

test("recordSeenChunks tracks ids and hashes and enforces bounded caps", () => {
  const state = createRetrievalState(undefined, 1)
  const one = chunk("call_1:0", "checkout discount one")
  assert.equal(recordSeenChunks(state, [one, one]), true)
  assert.deepEqual(state.seenChunkIds, ["call_1:0"])
  assert.deepEqual(state.seenHashes, [chunkContentHash(one)])
  assert.equal(recordSeenChunks(state, [one]), false)

  const many = Array.from({ length: 1_100 }, (_, index) =>
    chunk(`call_${index}:0`, `checkout discount entry ${index}`, { seq: index }),
  )
  const manyState = createRetrievalState(undefined, 1)
  assert.equal(recordSeenChunks(manyState, many), true)
  assert.equal(manyState.seenChunkIds.length, 500)
  assert.equal(manyState.seenChunkIds[0], "call_600:0")
  assert.equal(manyState.seenHashes.length, 1_000)
  assert.equal(manyState.seenHashes[0], chunkContentHash(many[100]!))
  assert.equal(manyState.seenHashes[999], chunkContentHash(many[1_099]!))
})

test("planInjection selects unseen matching chunks without mutating state", () => {
  const source = chunk("call_1:0", "checkout discount applyDiscount logic", {
    paths: ["src/checkout.ts"],
    tool: "shell",
  })
  const state = createRetrievalState(undefined, 1)
  const plan = planInjection(baseInput([source], { state }))

  assert.ok(plan.message)
  assert.equal(plan.selected.length, 1)
  assert.equal(plan.report.mode, "inject")
  assert.equal(plan.report.pressure, true)
  assert.equal(plan.report.reason, undefined)
  assert.equal(plan.report.chunks, 1)
  assert.equal(plan.report.eligible, 1)
  assert.equal(plan.report.skippedSeen, 0)
  assert.equal(plan.report.skippedPresent, 0)
  assert.deepEqual(plan.report.selected.map((entry) => entry.id), ["call_1:0"])
  assert.equal(plan.report.selected[0]?.tool, "shell")
  assert.ok(plan.report.injectedTokens > 0)
  assert.ok(plan.report.injectedTokens <= 800)
  assert.equal(plan.report.injectedTokens, estimateMessages([plan.message], 4, 0))

  const rendered = plan.message.content as { text: string }[]
  assert.ok(rendered[0]?.text.includes("checkout discount applyDiscount logic"))
  assert.equal(JSON.stringify(plan.report).includes("applyDiscount"), false)
  // Recording is the caller's job, after the message is appended.
  assert.deepEqual(state.seenChunkIds, [])
  assert.equal(recordSeenChunks(state, plan.selected.map((hit) => hit.chunk)), true)
  assert.deepEqual(state.seenChunkIds, ["call_1:0"])
})

test("planInjection marks the selected message at the exact token cap boundary", () => {
  const source = chunk("call_1:0", "checkout discount alpha")
  const state = createRetrievalState(undefined, 1)
  const inputs = baseInput([source], { state })
  const expected = estimateMessages(
    [retrievalEvidenceMessage(renderEvidenceBlock([source]))],
    4,
    0,
  )

  const exact = planInjection({ ...inputs, maxInjectTokens: expected, headroomTokens: 10_000 })
  assert.ok(exact.message)
  assert.equal(exact.report.injectedTokens, expected)

  const short = planInjection({ ...inputs, maxInjectTokens: expected - 1, headroomTokens: 10_000 })
  assert.equal(short.message, undefined)
  assert.equal(short.report.reason, "token-cap")
  assert.equal(short.report.injectedTokens, 0)
  assert.equal(short.report.skippedCap, 1)

  const exactHeadroom = planInjection({ ...inputs, maxInjectTokens: 800, headroomTokens: expected })
  assert.ok(exactHeadroom.message)
  assert.equal(exactHeadroom.report.injectedTokens, expected)

  const shortHeadroom = planInjection({ ...inputs, maxInjectTokens: 800, headroomTokens: expected - 1 })
  assert.equal(shortHeadroom.message, undefined)
  assert.equal(shortHeadroom.report.reason, "token-cap")
  assert.equal(shortHeadroom.report.skippedCap, 1)
})

test("planInjection skips an oversized top hit and selects a smaller lower hit", () => {
  const big = chunk("call_big:0", `checkout discount ${"x".repeat(3_000)}`, {
    paths: ["src/big.ts"],
    seq: 0,
  })
  const small = chunk("call_small:0", "checkout discount small", {
    paths: ["src/small.ts"],
    seq: 1,
  })
  const smallCost = estimateMessages(
    [retrievalEvidenceMessage(renderEvidenceBlock([small]))],
    4,
    0,
  )
  const plan = planInjection(baseInput([big, small], {
    query: query("fix checkout discount in src/big.ts"),
    topK: 2,
    maxInjectTokens: smallCost,
  }))

  assert.ok(plan.message)
  assert.deepEqual(plan.report.selected.map((entry) => entry.id), ["call_small:0"])
  assert.equal(plan.report.skippedCap, 1)
  assert.ok(plan.report.injectedTokens <= smallCost)
})

test("planInjection filters seen ids, seen content hashes, and present message text", () => {
  const seenById = chunk("call_1:0", "checkout discount by id")
  const seenByHash = chunk("call_2:0", "checkout discount by hash")
  const present = chunk("call_3:0", "checkout discount present text")
  const eligible = chunk("call_4:0", "checkout discount eligible text")
  const state = createRetrievalState(undefined, 1)
  state.seenChunkIds = ["call_1:0"]
  state.seenHashes = [chunkContentHash(seenByHash)]
  const messages = [userMessage("changing task"), userMessage("see checkout discount present text here")]
  const plan = planInjection(baseInput([seenById, seenByHash, present, eligible], {
    state,
    messages,
  }))

  assert.ok(plan.message)
  assert.equal(plan.report.chunks, 4)
  assert.equal(plan.report.eligible, 1)
  assert.equal(plan.report.skippedSeen, 2)
  assert.equal(plan.report.skippedPresent, 1)
  assert.deepEqual(plan.report.selected.map((entry) => entry.id), ["call_4:0"])
})

test("planInjection sees content present in JSON tool-result payloads but not media payloads", () => {
  const contentValue = [{ type: "text", text: "checkout discount content payload" }]
  const serialized = JSON.stringify(contentValue)
  const state = createRetrievalState(undefined, 1)
  const presentPlan = planInjection(baseInput([chunk("call_1:0", serialized)], {
    state,
    messages: [userMessage("fix checkout discount"), toolMessage(contentValue, "content")],
  }))
  assert.equal(presentPlan.message, undefined)
  assert.equal(presentPlan.report.skippedPresent, 1)

  const mediaMessage: RequestMessage = {
    role: "user",
    content: [{
      type: "image",
      uri: `data:image/png;base64,${"checkout discount media-only-marker ".repeat(20)}`,
      mime: "image/png",
    }],
  }
  const mediaPlan = planInjection(baseInput([chunk("call_2:0", "checkout discount media-only-marker")], {
    state,
    messages: [userMessage("fix checkout and discount issues"), mediaMessage],
  }))
  assert.ok(mediaPlan.message)
  assert.equal(mediaPlan.report.skippedPresent, 0)
})

test("planInjection deduplicates identical content within one store", () => {
  const first = chunk("call_1:0", "checkout discount duplicated text")
  const second = chunk("call_2:0", "checkout discount duplicated text")
  const plan = planInjection(baseInput([first, second]))

  assert.ok(plan.message)
  assert.equal(plan.report.eligible, 1)
  assert.equal(plan.report.skippedSeen, 1)
  assert.equal(plan.report.selected.length, 1)
  assert.equal((plan.message.content as { text: string }[])[0]!.text.split("checkout discount duplicated text").length, 2)
})

test("planInjection reports why nothing was injected", () => {
  const state = createRetrievalState(undefined, 1)
  const source = chunk("call_1:0", "checkout discount text")

  assert.equal(planInjection(baseInput([source], { maxInjectTokens: 0 })).report.reason, "disabled")
  assert.equal(planInjection(baseInput([source], { headroomTokens: 0 })).report.reason, "no-headroom")
  assert.equal(planInjection(baseInput([], { state })).report.reason, "empty-store")
  assert.equal(planInjection(baseInput([source], {
    state: { ...state, seenChunkIds: ["call_1:0"] },
  })).report.reason, "filtered")
  assert.equal(planInjection(baseInput([source], {
    query: { ...query(), gated: true },
  })).report.reason, "gated")
  assert.equal(planInjection(baseInput([source], {
    query: query("unrelated words"),
  })).report.reason, "no-hits")
  assert.equal(planInjection(baseInput([source], { maxInjectTokens: 1 })).report.reason, "token-cap")
})

test("planInjection respects excluded current paths and reports path metadata", () => {
  const source = chunk("call_1:0", "different words entirely", { paths: ["src/alpha.ts"] })
  const queryForPath = query("fix checkout discount in src/alpha.ts")
  const included = planInjection(baseInput([source], {
    query: queryForPath,
    minScore: 3,
  }))
  assert.ok(included.message)

  const plan = planInjection(baseInput([source], {
    query: queryForPath,
    minScore: 3,
    excludePaths: ["src/alpha.ts"],
  }))

  assert.equal(plan.message, undefined)
  assert.equal(plan.report.reason, "no-hits")
  assert.deepEqual(plan.report.excludedPaths, ["src/alpha.ts"])
})

test("requestText and planInjection tolerate circular tool-result values", () => {
  const circular: Record<string, unknown> = { label: "checkout discount circular" }
  circular.self = circular
  const messages = [userMessage("fix checkout discount"), toolMessage(circular, "json")]
  const text = requestText(messages)
  assert.ok(text.includes("fix checkout discount"))

  const plan = planInjection(baseInput([chunk("call_1:0", "checkout discount circular")], {
    messages,
  }))
  assert.ok(plan.message)
})

test("skippedInjectionReport builds a fitting-request report", () => {
  const report = skippedInjectionReport("no-pressure", 3)
  assert.equal(report.mode, "inject")
  assert.equal(report.pressure, false)
  assert.equal(report.reason, "no-pressure")
  assert.equal(report.chunks, 3)
  assert.equal(report.eligible, 0)
  assert.deepEqual(report.selected, [])
  assert.equal(report.injectedTokens, 0)
})
