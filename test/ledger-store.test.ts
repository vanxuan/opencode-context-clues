import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { silentLogger } from "../src/logger.js"
import type { SessionLedger } from "../src/ledger.js"
import {
  createLedgerStore,
  hydrateLedger,
  ledgerKey,
  parseLedger,
  serializeLedger,
  type LedgerStore,
} from "../src/ledger-store.js"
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

function ledger(id = "call-1", messageCount = 1): SessionLedger {
  return {
    rewrites: new Map([[id, { kind: "truncated", text: "[context-clues] truncated" }]]),
    firstCallId: id,
    messageCount,
  }
}

function memoryStorage(seed?: Record<string, unknown>): PluginStorage & {
  values: Map<string, unknown>
  calls: { get: number; set: number; remove: number }
} {
  const values = new Map(Object.entries(seed ?? {}))
  const calls = { get: 0, set: 0, remove: 0 }

  return {
    values,
    calls,
    async get(key) {
      calls.get += 1
      return values.get(key)
    },
    async set(key, value) {
      calls.set += 1
      values.set(key, value)
    },
    async remove(key) {
      calls.remove += 1
      values.delete(key)
    },
  }
}

function noopStore(overrides: Partial<LedgerStore> = {}): LedgerStore {
  return {
    load: async () => undefined,
    save: () => {},
    clear: () => {},
    ...overrides,
  }
}

test("serializeLedger and parseLedger round-trip", () => {
  const source = ledger("call-9", 42)
  const parsed = parseLedger(serializeLedger(source))

  assert.notEqual(parsed, undefined)
  assert.equal(parsed?.firstCallId, "call-9")
  assert.equal(parsed?.messageCount, 42)
  assert.deepEqual(parsed?.rewrites.get("call-9"), {
    kind: "truncated",
    text: "[context-clues] truncated",
  })
})

test("parseLedger rejects wrong versions, shapes, and unusable entries", () => {
  assert.equal(parseLedger(undefined), undefined)
  assert.equal(parseLedger({ version: 2, rewrites: [] }), undefined)
  assert.equal(parseLedger({ version: 1, rewrites: "no" }), undefined)

  const parsed = parseLedger({
    version: 1,
    firstCallId: "call-1",
    messageCount: 7,
    rewrites: [
      { id: "call-1", kind: "truncated", text: "keep" },
      { id: "call-2", kind: "other", text: "drop" },
      { id: "", kind: "truncated", text: "drop" },
      { id: "call-3", kind: "duplicate", text: "" },
      { id: "call-4", kind: "duplicate" },
      "not-an-object",
    ],
  })

  assert.equal(parsed?.rewrites.size, 1)
  assert.deepEqual(parsed?.rewrites.get("call-1"), { kind: "truncated", text: "keep" })
  assert.equal(parsed?.messageCount, 7)
})

test("ledger store saves, loads, and clears by session", async () => {
  const storage = memoryStorage()
  const store = createLedgerStore(storage, silentLogger)

  store.save("s1", ledger("call-1", 3))
  const loaded = await store.load("s1")
  assert.equal(storage.values.has(ledgerKey("s1")), true)
  assert.equal(loaded?.messageCount, 3)
  assert.equal(loaded?.rewrites.size, 1)

  store.clear("s1")
  assert.equal(await store.load("s1"), undefined)
  assert.equal(storage.values.has(ledgerKey("s1")), false)
})

test("ledger store serializes writes so the newest save wins", async () => {
  let count = 0
  const writes: unknown[] = []
  const storage: PluginStorage = {
    async get() {
      return undefined
    },
    async set(_key, value) {
      const current = ++count
      await delay(current === 1 ? 20 : 0)
      writes.push(value)
    },
    async remove() {},
  }
  const store = createLedgerStore(storage, silentLogger)

  store.save("s1", ledger("call-1", 1))
  store.save("s1", ledger("call-2", 2))
  await store.load("s1")

  assert.equal(writes.length, 2)
  assert.equal((writes[1] as { messageCount: number }).messageCount, 2)
})

test("a missing storage capability degrades to memory", async () => {
  const store = createLedgerStore(undefined, silentLogger)
  const memory = ledger("call-1", 1)

  store.save("s1", memory)
  store.clear("s1")
  assert.equal(await store.load("s1"), undefined)
})

test("hydrateLedger loads once and reuses the in-memory ledger", async () => {
  const persisted = ledger("call-1", 2)
  let loads = 0
  const store = noopStore({
    load: async () => {
      loads += 1
      return persisted
    },
  })
  const ledgers = new Map<string, SessionLedger>()
  const hydrated = new Set<string>()

  const first = await hydrateLedger(store, ledgers, hydrated, "s1", [call("call-1"), text("x")])
  const second = await hydrateLedger(store, ledgers, hydrated, "s1", [call("call-1"), text("x"), text("y")])

  assert.equal(first, persisted)
  assert.equal(second, first)
  assert.equal(loads, 1)
})

test("hydrateLedger clears storage when the prefix changed or the request rewound", async () => {
  const persisted = ledger("old-call", 10)
  let cleared = 0
  const store = noopStore({
    load: async () => persisted,
    clear: () => {
      cleared += 1
    },
  })

  const byPrefix = new Map<string, SessionLedger>()
  const changed = await hydrateLedger(store, byPrefix, new Set(), "s1", [call("new-call")])
  assert.notEqual(changed, persisted)
  assert.equal(changed.rewrites.size, 0)
  assert.equal(cleared, 1)

  const byCount = new Map<string, SessionLedger>()
  const rewound = await hydrateLedger(store, byCount, new Set(), "s1", [call("old-call")])
  assert.notEqual(rewound, persisted)
  assert.equal(rewound.rewrites.size, 0)
  assert.equal(cleared, 2)
})

test("hydrateLedger evicts the least recently used session", async () => {
  const ledgers = new Map<string, SessionLedger>()
  const hydrated = new Set<string>()
  const store = noopStore()

  await hydrateLedger(store, ledgers, hydrated, "a", [call("a1")], 2)
  await hydrateLedger(store, ledgers, hydrated, "b", [call("b1")], 2)
  await hydrateLedger(store, ledgers, hydrated, "a", [call("a1")], 2)
  await hydrateLedger(store, ledgers, hydrated, "c", [call("c1")], 2)

  assert.equal(ledgers.has("a"), true)
  assert.equal(ledgers.has("b"), false)
  assert.equal(ledgers.has("c"), true)
  assert.equal(hydrated.has("b"), false)
})
