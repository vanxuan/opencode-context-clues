import assert from "node:assert/strict"
import { test } from "node:test"
import { silentLogger } from "../src/logger.js"
import {
  createRetrievalState,
  type RetrievalState,
} from "../src/retrieval.js"
import {
  createRetrievalStore,
  hydrateRetrieval,
  parseRetrieval,
  retrievalKey,
  serializeRetrieval,
  type RetrievalStore,
} from "../src/retrieval-store.js"
import type { PluginStorage, RequestMessage } from "../src/types.js"

function call(id: string): RequestMessage {
  return {
    role: "assistant",
    content: [{ type: "tool-call", id, name: "read", input: { path: "a.ts" } }],
  }
}

function text(value: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text: value }] }
}

function stateWithChunk(callId = "call-1", messageCount = 1): RetrievalState {
  const state = createRetrievalState(callId, messageCount)
  state.chunks.push({
    id: `${callId}:0`,
    callId,
    tool: "read",
    paths: ["src/a.ts"],
    text: "checkout discount logic",
    tokens: 6,
    seq: 0,
  })
  state.nextSequence = 1
  return state
}

function memoryStorage(): PluginStorage & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
    async get(key) {
      return values.get(key)
    },
    async set(key, value) {
      values.set(key, value)
    },
    async remove(key) {
      values.delete(key)
    },
  }
}

function noopStore(overrides: Partial<RetrievalStore> = {}): RetrievalStore {
  return {
    load: async () => undefined,
    save: () => {},
    clear: () => {},
    ...overrides,
  }
}

test("serializeRetrieval and parseRetrieval round-trip", () => {
  const source = stateWithChunk("call-9", 42)
  const parsed = parseRetrieval(serializeRetrieval(source))

  assert.notEqual(parsed, undefined)
  assert.equal(parsed?.firstCallId, "call-9")
  assert.equal(parsed?.messageCount, 42)
  assert.equal(parsed?.nextSequence, 1)
  assert.deepEqual(parsed?.chunks[0], {
    id: "call-9:0",
    callId: "call-9",
    tool: "read",
    paths: ["src/a.ts"],
    text: "checkout discount logic",
    tokens: 6,
    seq: 0,
  })
})

test("serializeRetrieval round-trips shadow-seen state separately from inject-seen state", () => {
  const source = stateWithChunk("call-shadow", 3)
  source.shadowSeenChunkIds.push("call-shadow:0")
  source.shadowSeenHashes.push("a".repeat(64))
  const parsed = parseRetrieval(serializeRetrieval(source))

  assert.notEqual(parsed, undefined)
  assert.deepEqual(parsed?.seenChunkIds, [])
  assert.deepEqual(parsed?.seenHashes, [])
  assert.deepEqual(parsed?.shadowSeenChunkIds, ["call-shadow:0"])
  assert.deepEqual(parsed?.shadowSeenHashes, ["a".repeat(64)])
})

test("parseRetrieval rejects wrong versions and malformed entries", () => {
  assert.equal(parseRetrieval(undefined), undefined)
  assert.equal(parseRetrieval({ version: 2, chunks: [] }), undefined)
  assert.equal(parseRetrieval({ version: 1, chunks: "no" }), undefined)

  const parsed = parseRetrieval({
    version: 1,
    nextSequence: 4,
    messageCount: 7,
    chunks: [
      { id: "a:0", callId: "a", tool: "read", paths: ["a.ts"], text: "keep", tokens: 1, seq: 0 },
      { id: "", callId: "b", tool: "read", paths: [], text: "drop", tokens: 1, seq: 1 },
      { id: "c:0", callId: "c", tool: "read", paths: [], text: "", tokens: 1, seq: 2 },
      "not-an-object",
    ],
  })

  assert.equal(parsed?.chunks.length, 1)
  assert.equal(parsed?.chunks[0]?.id, "a:0")
  assert.equal(parsed?.messageCount, 7)
})

test("serializeRetrieval and parseRetrieval round-trip seen ids and content hashes", () => {
  const source = stateWithChunk("call-1", 3)
  source.seenChunkIds = ["call-1:0", "call-2:1"]
  source.seenHashes = ["a".repeat(64), "b".repeat(64)]

  const parsed = parseRetrieval(serializeRetrieval(source))

  assert.deepEqual(parsed?.seenChunkIds, ["call-1:0", "call-2:1"])
  assert.deepEqual(parsed?.seenHashes, ["a".repeat(64), "b".repeat(64)])
})

test("parseRetrieval handles legacy and malformed seen state", () => {
  const legacy = parseRetrieval({
    version: 1,
    nextSequence: 1,
    messageCount: 3,
    chunks: [{ id: "a:0", callId: "a", tool: "read", paths: [], text: "keep", tokens: 1, seq: 0 }],
  })
  assert.deepEqual(legacy?.seenChunkIds, [])
  assert.deepEqual(legacy?.seenHashes, [])

  const malformed = parseRetrieval({
    version: 1,
    nextSequence: 1,
    messageCount: 3,
    chunks: [],
    seenChunkIds: "nope",
    seenHashes: [1, "", "ok", "x".repeat(500), "ok"],
  })
  assert.deepEqual(malformed?.seenChunkIds, [])
  assert.deepEqual(malformed?.seenHashes, ["ok"])

  const bounded = parseRetrieval({
    version: 1,
    nextSequence: 1,
    messageCount: 3,
    chunks: [],
    seenChunkIds: Array.from({ length: 800 }, (_, index) => `c:${index}`),
    seenHashes: Array.from({ length: 1_500 }, (_, index) => `h${index}`),
  })
  assert.equal(bounded?.seenChunkIds.length, 500)
  assert.equal(bounded?.seenChunkIds[0], "c:300")
  assert.equal(bounded?.seenHashes.length, 1_000)
  assert.equal(bounded?.seenHashes[0], "h500")
})

test("retrieval store saves, loads, and clears by session", async () => {
  const storage = memoryStorage()
  const store = createRetrievalStore(storage, silentLogger)

  store.save("s1", stateWithChunk())
  const loaded = await store.load("s1")
  assert.equal(storage.values.has(retrievalKey("s1")), true)
  assert.equal(loaded?.chunks.length, 1)

  store.clear("s1")
  assert.equal(await store.load("s1"), undefined)
  assert.equal(storage.values.has(retrievalKey("s1")), false)
})

test("hydrateRetrieval loads once and reuses the in-memory state", async () => {
  const persisted = stateWithChunk("call-1", 2)
  let loads = 0
  const store = noopStore({
    load: async () => {
      loads += 1
      return persisted
    },
  })
  const states = new Map<string, RetrievalState>()
  const hydrated = new Set<string>()

  const first = await hydrateRetrieval(store, states, hydrated, "s1", [call("call-1"), text("x")], 10, 100_000)
  const second = await hydrateRetrieval(
    store,
    states,
    hydrated,
    "s1",
    [call("call-1"), text("x"), text("y")],
    10,
    100_000,
  )

  assert.equal(first, persisted)
  assert.equal(second, first)
  assert.equal(loads, 1)
})

test("hydrateRetrieval resets on prefix change or rewind", async () => {
  let cleared = 0
  const store = noopStore({
    load: async () => {
      const state = stateWithChunk("old-call", 10)
      state.seenChunkIds = ["old-call:0"]
      state.seenHashes = ["c".repeat(64)]
      return state
    },
    clear: () => {
      cleared += 1
    },
  })

  const byPrefix = new Map<string, RetrievalState>()
  const changed = await hydrateRetrieval(store, byPrefix, new Set(), "s1", [call("new-call")], 10, 100_000)
  assert.equal(changed.chunks.length, 0)
  assert.deepEqual(changed.seenChunkIds, [])
  assert.deepEqual(changed.seenHashes, [])
  assert.equal(cleared, 1)

  const byCount = new Map<string, RetrievalState>()
  const rewound = await hydrateRetrieval(store, byCount, new Set(), "s1", [call("old-call")], 10, 100_000)
  assert.equal(rewound.chunks.length, 0)
  assert.deepEqual(rewound.seenChunkIds, [])
  assert.deepEqual(rewound.seenHashes, [])
  assert.equal(cleared, 2)
})

test("hydrateRetrieval evicts the least recently used session", async () => {
  const states = new Map<string, RetrievalState>()
  const hydrated = new Set<string>()
  const store = noopStore()

  await hydrateRetrieval(store, states, hydrated, "a", [call("a1")], 10, 100_000, 2)
  await hydrateRetrieval(store, states, hydrated, "b", [call("b1")], 10, 100_000, 2)
  await hydrateRetrieval(store, states, hydrated, "a", [call("a1")], 10, 100_000, 2)
  await hydrateRetrieval(store, states, hydrated, "c", [call("c1")], 10, 100_000, 2)

  assert.equal(states.has("a"), true)
  assert.equal(states.has("b"), false)
  assert.equal(states.has("c"), true)
  assert.equal(hydrated.has("b"), false)
})
