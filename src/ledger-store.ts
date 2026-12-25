import { ledgerFor, type LedgerRewrite, type SessionLedger } from "./ledger.js"
import type { Logger, PluginStorage, RequestMessage } from "./types.js"

export const LEDGER_VERSION = 1
export const LEDGER_KEY_PREFIX = `ledger.v${LEDGER_VERSION}`

const DEFAULT_MAX_SESSIONS = 64
const MAX_ENTRIES = 5_000
const MAX_ID_CHARS = 200
const MAX_TEXT_CHARS = 16_384
const MAX_INPUT_TEXT_CHARS = 262_144
const MAX_TOTAL_TEXT_CHARS = 4_000_000
export const MAX_INPUT_REWRITE_CHARS = MAX_INPUT_TEXT_CHARS

interface PersistedRewrite {
  readonly id: string
  readonly kind: LedgerRewrite["kind"]
  readonly text: string
}

interface PersistedLedger {
  readonly version: number
  readonly firstCallId?: string
  readonly messageCount: number
  readonly rewrites: PersistedRewrite[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function ledgerKey(sessionID: string): string {
  return `${LEDGER_KEY_PREFIX}.${sessionID}`
}

export function serializeLedger(ledger: SessionLedger): PersistedLedger {
  return {
    version: LEDGER_VERSION,
    ...(ledger.firstCallId !== undefined ? { firstCallId: ledger.firstCallId } : {}),
    messageCount: ledger.messageCount,
    rewrites: [...ledger.rewrites].map(([id, rewrite]) => ({
      id,
      kind: rewrite.kind,
      text: rewrite.text,
    })),
  }
}

/**
 * Defensive parse: a corrupt or older file must never break a model call.
 * Invalid entries are dropped, caps bound the memory a bad file can claim.
 */
export function parseLedger(value: unknown): SessionLedger | undefined {
  if (!isRecord(value) || value.version !== LEDGER_VERSION) return undefined
  if (!Array.isArray(value.rewrites)) return undefined

  const rewrites = new Map<string, LedgerRewrite>()
  let totalChars = 0

  for (const entry of value.rewrites) {
    if (rewrites.size >= MAX_ENTRIES || totalChars >= MAX_TOTAL_TEXT_CHARS) break
    if (!isRecord(entry)) continue

    const { id, kind, text } = entry
    if (typeof id !== "string" || id.length === 0 || id.length > MAX_ID_CHARS) continue
    if (kind !== "truncated" && kind !== "duplicate" && kind !== "input") continue
    if (typeof text !== "string" || text.length === 0) continue
    if (text.length > (kind === "input" ? MAX_INPUT_TEXT_CHARS : MAX_TEXT_CHARS)) continue
    if (kind === "input") {
      try {
        JSON.parse(text)
      } catch {
        continue
      }
    }

    rewrites.set(id, { kind, text })
    totalChars += text.length
  }

  const firstCallId =
    typeof value.firstCallId === "string" && value.firstCallId.length > 0 && value.firstCallId.length <= MAX_ID_CHARS
      ? value.firstCallId
      : undefined

  const messageCount =
    typeof value.messageCount === "number" && Number.isInteger(value.messageCount) && value.messageCount >= 0
      ? value.messageCount
      : 0

  return {
    rewrites,
    messageCount,
    ...(firstCallId !== undefined ? { firstCallId } : {}),
  }
}

export interface LedgerStore {
  load(sessionID: string): Promise<SessionLedger | undefined>
  save(sessionID: string, ledger: SessionLedger): void
  clear(sessionID: string): void
}

const EMPTY_STORE: LedgerStore = {
  load: async () => undefined,
  save: () => {},
  clear: () => {},
}

/**
 * Durable ledger storage. Writes are serialized per session so an older save
 * can never overwrite a newer one, and they never block the model request.
 * A failed write only costs a rebuild after the next restart.
 */
export function createLedgerStore(storage: PluginStorage | undefined, logger: Logger): LedgerStore {
  if (!storage) return EMPTY_STORE

  const pending = new Map<string, Promise<void>>()
  let warned = false

  const report = (action: "read" | "write", sessionID: string, error: unknown): void => {
    if (warned) return
    warned = true
    logger.warn("failed to persist context ledger", {
      action,
      sessionID,
      error: String(error),
    })
  }

  const enqueue = (sessionID: string, task: () => Promise<void>): void => {
    const previous = pending.get(sessionID) ?? Promise.resolve()
    const next = previous.then(task).catch((error) => report("write", sessionID, error))
    pending.set(sessionID, next)
  }

  return {
    async load(sessionID) {
      const previous = pending.get(sessionID)
      if (previous) await previous

      try {
        return parseLedger(await storage.get(ledgerKey(sessionID)))
      } catch (error) {
        report("read", sessionID, error)
        return undefined
      }
    },
    save(sessionID, ledger) {
      const value = serializeLedger(ledger)
      enqueue(sessionID, () => storage.set(ledgerKey(sessionID), value))
    },
    clear(sessionID) {
      enqueue(sessionID, () => storage.remove(ledgerKey(sessionID)))
    },
  }
}

/**
 * Load a session's ledger once, then apply compaction/reset detection. A reset
 * removes the durable copy so a stale ledger cannot revive after a restart.
 * The cross-session cap evicts the least recently used session from both maps.
 */
export async function hydrateLedger(
  store: LedgerStore,
  ledgers: Map<string, SessionLedger>,
  hydrated: Set<string>,
  sessionID: string,
  messages: readonly RequestMessage[],
  maxSessions = DEFAULT_MAX_SESSIONS,
): Promise<SessionLedger> {
  if (!hydrated.has(sessionID)) {
    hydrated.add(sessionID)
    const persisted = await store.load(sessionID)
    if (persisted) ledgers.set(sessionID, persisted)
  }

  const previous = ledgers.get(sessionID)
  const ledger = ledgerFor(ledgers, sessionID, messages)
  if (previous !== undefined && ledger !== previous) store.clear(sessionID)

  hydrated.delete(sessionID)
  hydrated.add(sessionID)

  while (ledgers.size > Math.max(1, maxSessions)) {
    const oldest = ledgers.keys().next()
    if (oldest.done) break
    ledgers.delete(oldest.value)
    hydrated.delete(oldest.value)
  }

  return ledger
}
