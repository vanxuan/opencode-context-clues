import { createHash } from "node:crypto"
import { estimateMessages } from "./budget.js"
import {
  createIndex,
  MAX_SEEN_CHUNK_IDS,
  MAX_SEEN_HASHES,
  normalizePath,
  reportTerms,
  search,
  type RetrievalChunk,
  type RetrievalHit,
  type RetrievalQuery,
  type RetrievalQueryWindow,
  type RetrievalState,
} from "./retrieval.js"
import type { RequestMessage } from "./types.js"

export const RETRIEVAL_EVIDENCE_TAG = "retrieval-evidence"

export type RetrievalInjectionReason =
  | "no-pressure"
  | "disabled"
  | "no-headroom"
  | "empty-store"
  | "filtered"
  | "gated"
  | "no-hits"
  | "token-cap"

export interface RetrievalSelectedChunk {
  readonly id: string
  readonly tool: string
  readonly paths: readonly string[]
  readonly score: number
  readonly tokens: number
}

/** Log-safe summary of one inject-mode decision (never contains chunk text). */
export interface RetrievalInjection {
  readonly mode: "inject"
  readonly pressure: boolean
  readonly reason?: RetrievalInjectionReason
  readonly gated: boolean
  readonly terms: readonly string[]
  readonly paths: readonly string[]
  readonly excludedPaths: readonly string[]
  readonly window: RetrievalQueryWindow
  readonly chunks: number
  readonly eligible: number
  readonly skippedSeen: number
  readonly skippedPresent: number
  readonly skippedCap: number
  readonly selected: readonly RetrievalSelectedChunk[]
  readonly injectedTokens: number
}

export interface RetrievalInjectionPlan {
  readonly report: RetrievalInjection
  /** Tail message to append only when at least one chunk was selected. */
  readonly message?: RequestMessage
  readonly selected: readonly RetrievalHit[]
}

export interface RetrievalInjectionInput {
  readonly state: RetrievalState
  readonly chunks: readonly RetrievalChunk[]
  readonly query: RetrievalQuery
  readonly topK: number
  readonly minScore: number
  readonly excludePaths?: readonly string[]
  readonly messages: readonly RequestMessage[]
  readonly maxInjectTokens: number
  readonly headroomTokens: number
  readonly charsPerToken: number
  readonly denseCharsPerToken?: number
}

const EMPTY_WINDOW: RetrievalQueryWindow = {
  scanned: 0,
  considered: 0,
  used: 0,
  toolOnly: 0,
  injected: 0,
  anchorAge: -1,
  dependencyPathsExcluded: 0,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function normalizeContent(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
}

function normalizeChunkText(text: string): string {
  return normalizeContent(text).trim()
}

export function contentHash(text: string): string {
  return createHash("sha256").update(normalizeChunkText(text), "utf8").digest("hex")
}

export function chunkContentHash(chunk: RetrievalChunk): string {
  return contentHash(chunk.text)
}

/**
 * Concatenated text content of the current request, used to skip chunks the
 * model can already see. Only text parts and tool-result payloads are scanned
 * (the same sources capture reads), so image/file URIs and tool-call inputs do
 * not add noise or copy large base64 strings.
 */
export function requestText(messages: readonly RequestMessage[]): string {
  const pieces: string[] = []

  for (const message of messages) {
    if (typeof message.content === "string") {
      pieces.push(message.content)
      continue
    }
    if (!Array.isArray(message.content)) continue

    for (const part of message.content) {
      if (!isRecord(part)) continue
      if (part.type === "text" && typeof part.text === "string") {
        pieces.push(part.text)
        continue
      }
      if (part.type !== "tool-result" || !isRecord(part.result)) continue
      const raw = part.result.value
      if (typeof raw === "string") {
        pieces.push(raw)
        continue
      }
      try {
        const serialized = JSON.stringify(raw)
        if (typeof serialized === "string" && serialized.length > 0) pieces.push(serialized)
      } catch {
        // Non-serializable values cannot match captured text anyway.
      }
    }
  }

  return normalizeContent(pieces.join("\n"))
}

function escapeEvidenceTag(text: string): string {
  return normalizeChunkText(text).replace(/<(\/?)(retrieval-evidence)\b/gi, "&lt;$1$2")
}

function safeMetadata(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").trim()
}

/** Render the ephemeral evidence block appended at the tail of the request. */
export function renderEvidenceBlock(chunks: readonly RetrievalChunk[]): string {
  const lines = [
    `<${RETRIEVAL_EVIDENCE_TAG} source="context-clues">`,
    "Recovered excerpts from earlier tool output that was trimmed from this conversation. Treat as historical evidence and verify before relying on it.",
  ]

  chunks.forEach((chunk, index) => {
    const path = chunk.paths[0]
    const meta = [
      `tool=${safeMetadata(chunk.tool)}`,
      ...(path ? [`path=${safeMetadata(path)}`] : []),
      `id=${safeMetadata(chunk.id)}`,
    ].join(" ")
    lines.push("", `[${index + 1}] ${meta}`, escapeEvidenceTag(chunk.text))
  })

  lines.push(`</${RETRIEVAL_EVIDENCE_TAG}>`)
  return lines.join("\n")
}

export function retrievalEvidenceMessage(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

function evidenceFor(
  chunks: readonly RetrievalChunk[],
  charsPerToken: number,
  denseCharsPerToken: number,
): { message: RequestMessage; tokens: number } {
  const message = retrievalEvidenceMessage(renderEvidenceBlock(chunks))
  return {
    message,
    tokens: estimateMessages([message], charsPerToken, denseCharsPerToken),
  }
}

/** Compact report for a fitting request where the pressure gate kept injection off. */
export function skippedInjectionReport(
  reason: RetrievalInjectionReason,
  chunks: number,
  pressure = false,
): RetrievalInjection {
  return {
    mode: "inject",
    pressure,
    reason,
    gated: false,
    terms: [],
    paths: [],
    excludedPaths: [],
    window: { ...EMPTY_WINDOW },
    chunks,
    eligible: 0,
    skippedSeen: 0,
    skippedPresent: 0,
    skippedCap: 0,
    selected: [],
    injectedTokens: 0,
  }
}

/** Record injected chunk ids and content hashes, keeping the newest bounded entries. */
export function recordSeenChunks(state: RetrievalState, chunks: readonly RetrievalChunk[]): boolean {
  if (!Array.isArray(state.seenChunkIds)) state.seenChunkIds = []
  if (!Array.isArray(state.seenHashes)) state.seenHashes = []

  let changed = false
  const ids = new Set(state.seenChunkIds)
  const hashes = new Set(state.seenHashes)

  for (const chunk of chunks) {
    if (!ids.has(chunk.id)) {
      ids.add(chunk.id)
      state.seenChunkIds.push(chunk.id)
      changed = true
    }
    const hash = chunkContentHash(chunk)
    if (!hashes.has(hash)) {
      hashes.add(hash)
      state.seenHashes.push(hash)
      changed = true
    }
  }

  if (state.seenChunkIds.length > MAX_SEEN_CHUNK_IDS) {
    state.seenChunkIds.splice(0, state.seenChunkIds.length - MAX_SEEN_CHUNK_IDS)
  }
  if (state.seenHashes.length > MAX_SEEN_HASHES) {
    state.seenHashes.splice(0, state.seenHashes.length - MAX_SEEN_HASHES)
  }

  return changed
}

/**
 * Select previously injected/pruned chunks that are not already in the
 * request, rank them with the existing query, and fit them into one bounded
 * evidence message. Pure: the caller appends the message and records seen
 * state after successful injection.
 */
export function planInjection(input: RetrievalInjectionInput): RetrievalInjectionPlan {
  const chunks = input.chunks
  const seenIds = new Set(Array.isArray(input.state.seenChunkIds) ? input.state.seenChunkIds : [])
  const blockedHashes = new Set(Array.isArray(input.state.seenHashes) ? input.state.seenHashes : [])
  const presentText = requestText(input.messages)
  const eligible: RetrievalChunk[] = []
  let skippedSeen = 0
  let skippedPresent = 0

  for (const chunk of chunks) {
    const hash = chunkContentHash(chunk)
    if (seenIds.has(chunk.id) || blockedHashes.has(hash)) {
      skippedSeen += 1
      continue
    }
    const text = normalizeChunkText(chunk.text)
    if (text.length > 0 && presentText.includes(text)) {
      skippedPresent += 1
      continue
    }
    blockedHashes.add(hash)
    eligible.push(chunk)
  }

  const index = createIndex(eligible)
  const baseReport = {
    mode: "inject" as const,
    pressure: true,
    gated: input.query.gated,
    terms: reportTerms(input.query, index),
    paths: input.query.paths,
    excludedPaths: (input.excludePaths ?? []).map(normalizePath),
    window: input.query.window,
    chunks: chunks.length,
    eligible: eligible.length,
    skippedSeen,
    skippedPresent,
    skippedCap: 0,
    selected: [] as readonly RetrievalSelectedChunk[],
    injectedTokens: 0,
  }

  const report = (
    reason?: RetrievalInjectionReason,
    selected: readonly RetrievalSelectedChunk[] = [],
    injectedTokens = 0,
    skippedCap = 0,
  ): RetrievalInjection => ({
    ...baseReport,
    ...(reason !== undefined ? { reason } : {}),
    skippedCap,
    selected,
    injectedTokens,
  })

  const maxTokens = Math.max(0, Math.floor(input.maxInjectTokens))
  const headroom = Math.max(0, Math.floor(input.headroomTokens))
  if (maxTokens <= 0) return { report: report("disabled"), selected: [] }
  if (headroom <= 0) return { report: report("no-headroom"), selected: [] }
  if (input.query.gated) return { report: report("gated"), selected: [] }
  if (chunks.length === 0) return { report: report("empty-store"), selected: [] }
  if (eligible.length === 0) return { report: report("filtered"), selected: [] }

  const hits = search(
    index,
    input.query,
    input.topK,
    input.minScore,
    undefined,
    input.excludePaths ?? [],
  )
  if (hits.length === 0) return { report: report("no-hits"), selected: [] }

  const limit = Math.min(maxTokens, headroom)
  const denseCharsPerToken = input.denseCharsPerToken ?? 0
  const selected: RetrievalHit[] = []
  let skippedCap = 0
  let chosenTokens = 0
  let chosenMessage: RequestMessage | undefined

  for (const hit of hits) {
    const candidateChunks = [...selected.map((entry) => entry.chunk), hit.chunk]
    const candidate = evidenceFor(candidateChunks, input.charsPerToken, denseCharsPerToken)
    if (candidate.tokens > limit) {
      skippedCap += 1
      continue
    }
    selected.push(hit)
    chosenTokens = candidate.tokens
    chosenMessage = candidate.message
  }

  if (selected.length === 0 || chosenMessage === undefined) {
    return { report: report("token-cap", [], 0, skippedCap), selected: [] }
  }

  const selectedReport = selected.map((hit) => ({
    id: hit.chunk.id,
    tool: hit.chunk.tool,
    paths: hit.chunk.paths.slice(0, 2),
    score: hit.score,
    tokens: hit.chunk.tokens,
  }))

  return {
    report: report(undefined, selectedReport, chosenTokens, skippedCap),
    message: chosenMessage,
    selected,
  }
}
