import type { RequestMessage } from "./types.js"

/**
 * A committed rewrite. The text is stored verbatim so re-applying it on a later
 * request is byte-identical even if the estimation options changed.
 */
export interface LedgerRewrite {
  readonly kind: "truncated" | "duplicate" | "input"
  readonly text: string
}

export interface SessionLedger {
  /** Call id -> the replacement already applied to that result. */
  readonly rewrites: Map<string, LedgerRewrite>
  /** First tool-call id seen for this session; changes when compaction replaces the prefix. */
  firstCallId?: string
  /** Message count at the last request; a drop means the host rewound or compacted. */
  messageCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
/** First `tool-call` part id in request order, if any. */
export function firstToolCallId(messages: readonly RequestMessage[]): string | undefined {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!isRecord(part) || part.type !== "tool-call") continue
      if (typeof part.id === "string" && part.id.length > 0) return part.id
    }
  }
  return undefined
}

function createLedger(firstCallId: string | undefined, messageCount: number): SessionLedger {
  return {
    rewrites: new Map(),
    messageCount,
    ...(firstCallId !== undefined ? { firstCallId } : {}),
  }
}

/**
 * Get the ledger for a session, resetting it when the request no longer
 * extends the same history. Normal growth keeps the first call id and a
 * non-decreasing message count, so the committed prefix survives.
 */
export function ledgerFor(
  ledgers: Map<string, SessionLedger>,
  sessionID: string,
  messages: readonly RequestMessage[],
): SessionLedger {
  const firstCallId = firstToolCallId(messages)
  const existing = ledgers.get(sessionID)

  let ledger: SessionLedger
  if (!existing) {
    ledger = createLedger(firstCallId, messages.length)
  } else {
    const prefixChanged = existing.firstCallId !== undefined && existing.firstCallId !== firstCallId
    const rewound = existing.messageCount > messages.length

    if (prefixChanged || rewound) {
      ledger = createLedger(firstCallId, messages.length)
    } else {
      ledger = existing
      ledger.messageCount = messages.length
      if (existing.firstCallId === undefined && firstCallId !== undefined) {
        existing.firstCallId = firstCallId
      }
    }
  }

  // Touch so the cross-session cap can evict the least recently used entry.
  ledgers.delete(sessionID)
  ledgers.set(sessionID, ledger)

  return ledger
}
