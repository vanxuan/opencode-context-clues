import { firstToolCallId } from "./ledger.js"
import {
  createRetrievalState,
  MAX_SEEN_CHUNK_IDS,
  MAX_SEEN_HASHES,
  RETRIEVAL_KEY_PREFIX,
  RETRIEVAL_VERSION,
  trimState,
  type RetrievalChunk,
  type RetrievalState,
} from "./retrieval.js"
import type { Logger, PluginStorage, RequestMessage } from "./types.js"

const DEFAULT_MAX_SESSIONS = 16
const MAX_PERSISTED_CHUNKS = 2_000
const MAX_CHUNK_TEXT = 20_000
const MAX_PATHS = 20
const MAX_ID_CHARS = 300
const MAX_TOOL_CHARS = 100
const MAX_PATH_CHARS = 500
const MAX_HASH_CHARS = 128

interface PersistedChunk {
  readonly id: string
  readonly callId: string
  readonly tool: string
  readonly paths: readonly string[]
  readonly text: string
  readonly tokens: number
  readonly seq: number
}

interface PersistedRetrieval {
  readonly version: number
  readonly nextSequence: number
  readonly firstCallId?: string
  readonly messageCount: number
  readonly chunks: readonly PersistedChunk[]
  readonly seenChunkIds?: readonly string[]
  readonly seenHashes?: readonly string[]
  readonly shadowSeenChunkIds?: readonly string[]
  readonly shadowSeenHashes?: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function stringValue(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) return undefined
  return value
}

function integerValue(value: unknown, min = 0): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) return undefined
  return value
}

/** Keep at most `maxItems` recent, unique, plausible strings from a persisted list. */
function recentStrings(value: unknown, maxChars: number, maxItems: number): string[] {
  if (!Array.isArray(value)) return []
  const recent = value.length > maxItems ? value.slice(-maxItems) : value
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of recent) {
    if (typeof item !== "string" || item.length === 0 || item.length > maxChars) continue
    if (seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  return result
}

export function retrievalKey(sessionID: string): string {
  return `${RETRIEVAL_KEY_PREFIX}.${sessionID}`
}

export function serializeRetrieval(state: RetrievalState): PersistedRetrieval {
  return {
    version: RETRIEVAL_VERSION,
    nextSequence: state.nextSequence,
    ...(state.firstCallId !== undefined ? { firstCallId: state.firstCallId } : {}),
    messageCount: state.messageCount,
    chunks: state.chunks.map((chunk) => ({
      id: chunk.id,
      callId: chunk.callId,
      tool: chunk.tool,
      paths: [...chunk.paths],
      text: chunk.text,
      tokens: chunk.tokens,
      seq: chunk.seq,
    })),
    ...(state.seenChunkIds.length > 0 ? { seenChunkIds: [...state.seenChunkIds] } : {}),
    ...(state.seenHashes.length > 0 ? { seenHashes: [...state.seenHashes] } : {}),
    ...(state.shadowSeenChunkIds.length > 0 ? { shadowSeenChunkIds: [...state.shadowSeenChunkIds] } : {}),
    ...(state.shadowSeenHashes.length > 0 ? { shadowSeenHashes: [...state.shadowSeenHashes] } : {}),
  }
}

/** Defensive parse: a corrupt or older store must never break a model call. */
export function parseRetrieval(value: unknown): RetrievalState | undefined {
  if (!isRecord(value) || value.version !== RETRIEVAL_VERSION) return undefined
  if (!Array.isArray(value.chunks)) return undefined

  const chunks: RetrievalChunk[] = []

  for (const entry of value.chunks) {
    if (chunks.length >= MAX_PERSISTED_CHUNKS) break
    if (!isRecord(entry)) continue

    const id = stringValue(entry.id, MAX_ID_CHARS)
    const callId = stringValue(entry.callId, MAX_ID_CHARS)
    const tool = stringValue(entry.tool, MAX_TOOL_CHARS)
    const text = stringValue(entry.text, MAX_CHUNK_TEXT)
    const tokens = integerValue(entry.tokens)
    const seq = integerValue(entry.seq)
    if (!id || !callId || !tool || !text || tokens === undefined || seq === undefined) continue

    const paths = Array.isArray(entry.paths)
      ? entry.paths
          .filter((path): path is string => typeof path === "string" && path.length > 0 && path.length <= MAX_PATH_CHARS)
          .slice(0, MAX_PATHS)
      : []

    chunks.push({ id, callId, tool, paths, text, tokens, seq })
  }

  const messageCount = integerValue(value.messageCount) ?? 0
  const nextSequence = integerValue(value.nextSequence)
    ?? chunks.reduce((max, chunk) => Math.max(max, chunk.seq + 1), 0)
  const firstCallId = stringValue(value.firstCallId, MAX_ID_CHARS)
  const seenChunkIds = recentStrings(value.seenChunkIds, MAX_ID_CHARS, MAX_SEEN_CHUNK_IDS)
  const seenHashes = recentStrings(value.seenHashes, MAX_HASH_CHARS, MAX_SEEN_HASHES)
  const shadowSeenChunkIds = recentStrings(value.shadowSeenChunkIds, MAX_ID_CHARS, MAX_SEEN_CHUNK_IDS)
  const shadowSeenHashes = recentStrings(value.shadowSeenHashes, MAX_HASH_CHARS, MAX_SEEN_HASHES)

  return {
    chunks,
    nextSequence,
    messageCount,
    seenChunkIds,
    seenHashes,
    shadowSeenChunkIds,
    shadowSeenHashes,
    ...(firstCallId !== undefined ? { firstCallId } : {}),
  }
}

export interface RetrievalStore {
  load(sessionID: string): Promise<RetrievalState | undefined>
  save(sessionID: string, state: RetrievalState): void
  clear(sessionID: string): void
}

const EMPTY_STORE: RetrievalStore = {
  load: async () => undefined,
  save: () => {},
  clear: () => {},
}

/**
 * Durable retrieval storage. Writes are serialized per session and never block
 * the model call; a failed write only costs a rebuild after the next restart.
 */
export function createRetrievalStore(storage: PluginStorage | undefined, logger: Logger): RetrievalStore {
  if (!storage) return EMPTY_STORE

  const pending = new Map<string, Promise<void>>()
  let warned = false

  const report = (action: "read" | "write", sessionID: string, error: unknown): void => {
    if (warned) return
    warned = true
    logger.warn("failed to persist retrieval store", {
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
        return parseRetrieval(await storage.get(retrievalKey(sessionID)))
      } catch (error) {
        report("read", sessionID, error)
        return undefined
      }
    },
    save(sessionID, state) {
      const value = serializeRetrieval(state)
      enqueue(sessionID, () => storage.set(retrievalKey(sessionID), value))
    },
    clear(sessionID) {
      enqueue(sessionID, () => storage.remove(retrievalKey(sessionID)))
    },
  }
}

/** A compaction or rewind makes older captured evidence unsafe to replay. */
function needsReset(state: RetrievalState, firstCallId: string | undefined, messageCount: number): boolean {
  if (state.firstCallId !== undefined && state.firstCallId !== firstCallId) return true
  return state.messageCount > messageCount
}

/**
 * Load a session's retrieval store once, apply reset detection, enforce the
 * option caps, and evict the least recently used session beyond the cap.
 */
export async function hydrateRetrieval(
  store: RetrievalStore,
  states: Map<string, RetrievalState>,
  hydrated: Set<string>,
  sessionID: string,
  messages: readonly RequestMessage[],
  maxChunks: number,
  maxBytes: number,
  maxSessions = DEFAULT_MAX_SESSIONS,
): Promise<RetrievalState> {
  if (!hydrated.has(sessionID)) {
    hydrated.add(sessionID)
    const persisted = await store.load(sessionID)
    if (persisted) states.set(sessionID, persisted)
  }

  const firstCallId = firstToolCallId(messages)
  const existing = states.get(sessionID)

  let state: RetrievalState
  if (!existing) {
    state = createRetrievalState(firstCallId, messages.length)
  } else if (needsReset(existing, firstCallId, messages.length)) {
    state = createRetrievalState(firstCallId, messages.length)
    store.clear(sessionID)
  } else {
    state = existing
    state.messageCount = messages.length
    if (state.firstCallId === undefined && firstCallId !== undefined) state.firstCallId = firstCallId
  }

  trimState(state, maxChunks, maxBytes)

  states.delete(sessionID)
  states.set(sessionID, state)
  hydrated.delete(sessionID)
  hydrated.add(sessionID)

  while (states.size > Math.max(1, maxSessions)) {
    const oldest = states.keys().next()
    if (oldest.done) break
    states.delete(oldest.value)
    hydrated.delete(oldest.value)
  }

  return state
}
