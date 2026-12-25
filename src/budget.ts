import { getFilePaths, isToolCallProtected, matchesToolName, stableSignature } from "./protect.js"
import type { LedgerRewrite } from "./ledger.js"
import {
  analyzeUtility,
  collectUtilityMetadata,
  rankByUtility,
  type UtilityAnalysis,
  type UtilityCandidate,
} from "./utility.js"
import type {
  ProtectionRules,
  ReasoningTrimMode,
  RequestMessage,
  ToolCallInfo,
  ToolResultPart,
  ToolResultValue,
} from "./types.js"

export interface FitContextInput {
  readonly messages: readonly RequestMessage[]
  /**
   * Trigger budget for the message estimate. In enforce mode the index passes
   * the high-water mark (soft ceiling plus bounded burst); crossing it starts
   * one trim batch aimed at `targetTokens`.
   */
  readonly availableTokens: number
  /**
   * Batch target after trimming starts. Defaults to
   * `availableTokens - headroom` so direct callers keep the old behavior.
   */
  readonly targetTokens?: number
  readonly keepRecentMessages: number
  /**
   * Token budget for the protected tail. `0` keeps the count-only behavior;
   * a positive value caps the tail by both message count and tokens.
   */
  readonly keepRecentTokens?: number
  readonly minToolResultTokens: number
  /** Target size of a truncation placeholder, in estimated tokens. */
  readonly placeholderTokens?: number
  /** Share of `availableTokens` left as headroom after a truncation batch. */
  readonly truncateHeadroomRatio?: number
  /** Upper bound on the truncation headroom, in estimated tokens. */
  readonly truncateHeadroomTokens?: number
  /**
   * Replace old reasoning with a marker when eligible old tool results cannot
   * fit the request. `off` (the default) leaves reasoning untouched. If even
   * rewriting every eligible old result would not fit the request,
   * `last-resort` trims reasoning first and skips those result rewrites.
   */
  readonly trimReasoning?: ReasoningTrimMode
  /**
   * Cap a protected-tail tool result when the request is still over budget.
   * `0` or absent disables the pass.
   */
  readonly maxRecentToolResultTokens?: number
  /**
   * Cap each string value inside an old tool-call input whose result is
   * already committed to the ledger. `0` or absent disables the pass.
   */
  readonly maxToolInputTokens?: number
  /**
   * Last-resort sweep of old tool results at or below `minToolResultTokens`.
   * Off or absent leaves them alone.
   */
  readonly smallResultLastResort?: boolean
  readonly charsPerToken: number
  /**
   * Lower ratio for dense strings (JSON, minified source maps, code-like
   * output). Zero or omitted disables density detection.
   */
  readonly denseCharsPerToken?: number
  /**
   * When enabled, fully stub old tool-call inputs whose results are already
   * committed in the ledger when the request is still over budget.
   */
  readonly stubOldToolInputs?: boolean
  readonly truncateToolResults: boolean
  /** Tool-call index for argument-aware protection and deduplication. */
  readonly toolCalls?: ReadonlyMap<string, ToolCallInfo>
  readonly protection?: ProtectionRules
  /** Collapse identical calls before size truncation. Opt-in at this layer. */
  readonly deduplicate?: boolean
  /** Tool names or globs eligible for deduplication. */
  readonly dedupeTools?: readonly string[]
  /**
   * Use utility-ranked eviction and near-duplicate collapsing. Opt-in at this
   * layer so direct budget callers keep oldest-first unless they ask for it.
   */
  readonly utilityEviction?: boolean
  /**
   * Session ledger of committed rewrites. Entries are re-applied verbatim and
   * new rewrites are appended; the set never shrinks except on compaction.
   */
  readonly ledger?: Map<string, LedgerRewrite>
  /**
   * Called with the original text before a result is replaced. Used by the
   * retrieval capture layer; failures are swallowed so a diagnostic can never
   * break the rewrite pass.
   */
  readonly onRewrite?: (part: ToolResultPart, originalText: string, kind: "truncated" | "duplicate") => void
}

export interface FitContextResult {
  readonly beforeTokens: number
  readonly afterTokens: number
  /** Room the truncation pass tried to leave below `availableTokens`. */
  readonly headroomTokens: number
  readonly truncated: number
  readonly deduplicated: number
  /** Older near-duplicate outputs collapsed into pointers by utility eviction. */
  readonly nearDuplicated: number
  /** Old reasoning parts replaced with a marker on this request. */
  readonly reasoningTrimmed: number
  /** Old reasoning parts the last-resort pass could safely replace. */
  readonly reasoningEligible: number
  /**
   * Eligible reasoning parts left as-is because the marker would not be
   * smaller than the original text. `eligible = trimmed + noGain`.
   */
  readonly reasoningNoGain: number
  /** Old reasoning parts skipped because they are signed, encrypted, or redacted. */
  readonly reasoningSkipped: number
  /** Why `reasoningSkipped` parts were refused, for tuning and log triage. */
  readonly reasoningSkipReasons: ReasoningSkipCounts
  /** Protected-tail tool results capped on this request. */
  readonly recentCapped: number
  /**
   * Old committed placeholders compacted further on this request. This only
   * happens when a protected-tail cap aged out of the tail but its larger
   * ledger text still keeps the session over budget.
   */
  readonly reshrunk: number
  /**
   * Old sub-threshold tool results stubbed on this request by the last-resort
   * small-result sweep. Zero unless `smallResultLastResort` is enabled.
   */
  readonly smallResultsTrimmed: number
  /** Old tool-call inputs whose long string values were capped on this request. */
  readonly inputsTrimmed: number
  /** Old ledger-backed tool-call inputs fully stubbed on this request. */
  readonly inputsStubbed: number
  /** Rewrites restored from the ledger on this request. */
  readonly reapplied: number
  /** Index where the protected tail starts; messages before it were eligible. */
  readonly protectedFrom: number
  readonly overBudget: boolean
}

/**
 * Estimated token cost of the residual request, split by source. The numbers
 * are approximations, but they sum to `estimateMessages` for the same request:
 * structural overhead (message envelope, array and part keys) lands in `other`.
 */
export interface BudgetBreakdown {
  readonly oldToolResults: number
  readonly recentToolResults: number
  readonly toolCallInputs: number
  readonly assistantText: number
  readonly userText: number
  readonly reasoning: number
  /** Tool results already replaced by a committed rewrite. */
  readonly placeholders: number
  readonly other: number
}

export type BudgetBucket = keyof BudgetBreakdown

const RESIDUAL_BUCKET_ORDER: readonly BudgetBucket[] = [
  "oldToolResults",
  "recentToolResults",
  "toolCallInputs",
  "assistantText",
  "userText",
  "reasoning",
  "placeholders",
  "other",
]

/** Name of the largest positive residual bucket, or undefined for an empty breakdown. */
export function dominantResidualBucket(residual: BudgetBreakdown | undefined): BudgetBucket | undefined {
  if (!residual) return undefined
  let dominant: BudgetBucket | undefined
  let largest = 0
  for (const key of RESIDUAL_BUCKET_ORDER) {
    const value = residual[key]
    if (value > largest) {
      largest = value
      dominant = key
    }
  }
  return dominant
}

/**
 * A media part is charged by the provider's image/file pricing, not by the
 * length of its base64 URI. Counting a 400 KB screenshot as text added about
 * 100k estimated tokens — more than twice the real prompt — and made the
 * budgeter truncate the screenshots themselves (2026-12-14 Magento container
 * window: 9 batches at a 42% cache hit).
 */
const MEDIA_PART_TOKENS = 2_000
const ATTACHMENT_TOKENS_PER_CHAR = 50
const ATTACHMENT_TOKENS_MIN = 500
const ATTACHMENT_TOKENS_MAX = 32_000

function firstString(...values: readonly unknown[]): string | undefined {
  for (const value of values) if (typeof value === "string" && value.length > 0) return value
  return undefined
}

/**
 * Bounded cost for an image or file attachment. Images are priced by the
 * provider from their dimensions, so their base64 URI is not text. Other
 * files use a conservative length-based cap because their page count is
 * unknown. Returns `undefined` for anything that is not a media part.
 */
function mediaCost(value: Record<string, unknown>): number | undefined {
  const type = value.type
  if (type !== "file" && type !== "image" && type !== "image_url" && type !== "media") {
    return undefined
  }
  const media = isRecord(value.media) ? value.media : undefined
  const source = isRecord(media?.source) ? media.source : isRecord(value.source) ? value.source : undefined
  const imageUrl = isRecord(value.image_url) ? value.image_url : undefined
  const mime = firstString(
    value.mime,
    value.mediaType,
    value.media_type,
    source?.mediaType,
    source?.media_type,
    imageUrl?.mediaType,
  )
  const payload = firstString(
    value.uri,
    value.data,
    value.url,
    source?.data,
    source?.url,
    imageUrl?.url,
  )
  if (payload === undefined) return undefined
  const image = type === "image"
    || type === "image_url"
    || mime?.startsWith("image/") === true
    || payload.startsWith("data:image/")
  if (image) return MEDIA_PART_TOKENS
  return Math.min(
    ATTACHMENT_TOKENS_MAX,
    Math.max(ATTACHMENT_TOKENS_MIN, Math.ceil(payload.length / ATTACHMENT_TOKENS_PER_CHAR)),
  )
}

/**
 * Opaque provider-owned replay fields are not prompt text. Providers attach
 * encrypted reasoning blobs, signatures, and redacted data to reasoning parts;
 * they are replayed verbatim but are not billed as text tokens. Counting them
 * at `charsPerToken` added ~140k phantom tokens to a 2026-12-15 big-pickle
 * session (244k estimated against an ~85k actual prompt), which forced false
 * truncation and 140 false over-budget requests. Text-bearing metadata
 * (`reasoningDetails[].text` / `.summary`) is still counted; only the opaque
 * fields are skipped. The 2026-12-14 media bound is the same idea.
 *
 * The 2026-12-15/16 Magento window added the same class of error through
 * OpenCode's model-message conversion: outgoing parts carry provider replay
 * metadata (`providerMetadata.openresponses.itemId` etc.), client control
 * fields (`providerExecuted`, `cache`), and optional keys left as explicit
 * `undefined` (`namespace`, `cache`, `providerMetadata`). Counting those
 * added ~66k estimated tokens to a 299k request whose real prompt was 238k;
 * the model id and item ids were not prompt text. Opaque metadata containers,
 * undefined properties, and the boolean `providerExecuted` flag are now
 * ignored so the estimate tracks real prompt text again.
 */
const OPAQUE_METADATA_KEYS = new Set([
  "signature",
  "reasoningEncryptedContent",
  "reasoningOpaque",
  "thoughtSignature",
  "redactedData",
  "encrypted",
  "itemId",
  "reasoningField",
  "format",
])

function isOpaqueMetadataField(container: Record<string, unknown>, key: string): boolean {
  if (OPAQUE_METADATA_KEYS.has(key)) return true
  return key === "data" && container.type === "reasoning.encrypted"
}

/**
 * True when a `providerMetadata` subtree contains any text-bearing value, so
 * text-bearing fields such as `reasoningDetails[].text` are still counted
 * while pure routing/replay metadata can be skipped whole.
 */
function metadataHasText(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return value.length > 0
  if (value === null || value === undefined) return false
  if (typeof value !== "object") return false
  if (depth > 20) return true
  if (Array.isArray(value)) {
    return value.some((item) => metadataHasText(item, depth + 1))
  }

  const record = value as Record<string, unknown>
  const encrypted = record.type === "reasoning.encrypted"
  for (const [key, item] of Object.entries(record)) {
    if (encrypted && (key === "type" || key === "data" || key === "format")) continue
    if (isOpaqueMetadataField(record, key)) continue
    if (metadataHasText(item, depth + 1)) return true
  }
  return false
}

/**
 * Estimate tokens without a tokenizer. It is deliberately conservative for
 * mixed prose and code: string length divided by `charsPerToken`, plus small
 * structural overhead. Media and file parts get a bounded cost instead of the
 * base64 URI length; opaque reasoning metadata is skipped for the same reason.
 * Cycles are ignored.
 */
const DENSE_STRING_MIN_LENGTH = 200
const DENSE_SAMPLE_CHARS = 4_096
const DENSE_PUNCTUATION = /[{}[\]":,;=<>\\/|+_()#$%^&*~`]/g
const DENSE_DIGIT = /[0-9]/g

function isDenseString(text: string): boolean {
  if (text.length < DENSE_STRING_MIN_LENGTH) return false
  const sample = text.length > DENSE_SAMPLE_CHARS * 2
    ? text.slice(0, DENSE_SAMPLE_CHARS) + text.slice(-DENSE_SAMPLE_CHARS)
    : text
  let whitespace = 0
  let longestRun = 0
  let run = 0
  for (let index = 0; index < sample.length; index += 1) {
    const code = sample.charCodeAt(index)
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      whitespace += 1
      run = 0
    } else {
      run += 1
      if (run > longestRun) longestRun = run
    }
  }
  const punctuation = sample.match(DENSE_PUNCTUATION)?.length ?? 0
  const digits = sample.match(DENSE_DIGIT)?.length ?? 0
  const symbolRatio = (punctuation + digits) / sample.length
  const whitespaceRatio = whitespace / sample.length
  return longestRun >= 600 && symbolRatio >= 0.2 && whitespaceRatio <= 0.12
}

function stringTokens(text: string, ratio: number, denseRatio: number): number {
  if (denseRatio > 0 && denseRatio < ratio && isDenseString(text)) {
    return Math.ceil(text.length / denseRatio)
  }
  return Math.ceil(text.length / ratio)
}

export function estimateTokens(
  value: unknown,
  charsPerToken = 4,
  denseCharsPerToken = 0,
): number {
  const ratio = charsPerToken > 0 ? charsPerToken : 4
  const denseRatio =
    denseCharsPerToken > 0 && denseCharsPerToken < ratio ? denseCharsPerToken : 0
  const seen = new WeakSet<object>()

  const walk = (current: unknown, depth: number, inMetadata = false): number => {
    if (typeof current === "string") return stringTokens(current, ratio, denseRatio)
    if (current === null || current === undefined) return 0
    if (typeof current === "number" || typeof current === "boolean" || typeof current === "bigint") {
      return 1
    }
    if (typeof current !== "object") return 0
    if (depth > 20 || seen.has(current)) return 0

    seen.add(current)
    if (Array.isArray(current)) {
      return 2 + current.reduce<number>((total, item) => total + walk(item, depth + 1, inMetadata), 0)
    }

    const record = current as Record<string, unknown>
    const media = mediaCost(record)
    if (media !== undefined) return media + 8

    const reasoning = isReasoningPart(record)
    let total = 2
    for (const [key, item] of Object.entries(record)) {
      // The host's message schema keeps optional keys with `undefined` values
      // on outgoing parts; adapters drop them before serialization.
      if (item === undefined) continue
      if (key === "providerExecuted" && typeof item === "boolean") continue
      if (key === "providerMetadata" && !metadataHasText(item)) continue
      const keyCost = Math.ceil(key.length / ratio)
      if (typeof item === "string" && item.length > 0) {
        if (inMetadata && isOpaqueMetadataField(record, key)) {
          total += keyCost
          continue
        }
        if (!inMetadata && reasoning && (key === "encrypted" || key === "signature")) {
          total += keyCost
          continue
        }
      }
      total += keyCost + walk(item, depth + 1, inMetadata || key === "providerMetadata")
    }
    return total
  }

  return walk(value, 0)
}

export function estimateSystem(
  system: readonly unknown[],
  charsPerToken = 4,
  denseCharsPerToken = 0,
): number {
  return estimateTokens(system, charsPerToken, denseCharsPerToken)
}

export function estimateTools(
  tools: Record<string, unknown>,
  charsPerToken = 4,
  denseCharsPerToken = 0,
): number {
  return estimateTokens(tools, charsPerToken, denseCharsPerToken)
}

export function estimateMessages(
  messages: readonly RequestMessage[],
  charsPerToken = 4,
  denseCharsPerToken = 0,
): number {
  return messages.reduce(
    (total, message) =>
      total + 8 + estimateTokens(message.content, charsPerToken, denseCharsPerToken),
    0,
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Enough of a set or map to ask whether a tool-call id was rewritten. */
export interface RewrittenIds {
  has(id: string): boolean
}

/**
 * First index of the protected tail.
 *
 * With `keepRecentTokens <= 0` this is the historical count-only window. With a
 * positive budget the tail is capped by both limits: the newest message always
 * stays, so the trigger of the current turn is never rewritten, and older
 * messages join only while `keepRecentMessages` and `keepRecentTokens` allow.
 */
export function protectedFromIndex(
  messages: readonly RequestMessage[],
  keepRecentMessages: number,
  keepRecentTokens = 0,
  charsPerToken = 4,
  denseCharsPerToken = 0,
): number {
  const countLimit = Math.max(0, Math.floor(keepRecentMessages))

  if (!(keepRecentTokens > 0)) {
    return Math.max(0, messages.length - countLimit)
  }
  if (messages.length === 0) return 0

  let index = messages.length - 1
  let count = 1
  let tokens = 8 + estimateTokens(messages[index]?.content, charsPerToken, denseCharsPerToken)

  while (index > 0 && count < countLimit) {
    const next = messages[index - 1]
    if (!next) break
    const nextTokens = 8 + estimateTokens(next.content, charsPerToken, denseCharsPerToken)
    if (tokens + nextTokens > keepRecentTokens) break
    index -= 1
    count += 1
    tokens += nextTokens
  }

  return index
}

/**
 * Split the estimated request cost by source so an over-budget log can say
 * where the residual lives. Structural overhead is folded into `other`, which
 * makes the categories sum to `estimateMessages` for the same messages.
 */
export function breakdown(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  charsPerToken = 4,
  rewritten?: RewrittenIds,
  denseCharsPerToken = 0,
): BudgetBreakdown {
  let oldToolResults = 0
  let recentToolResults = 0
  let toolCallInputs = 0
  let assistantText = 0
  let userText = 0
  let reasoning = 0
  let placeholders = 0
  let other = 0

  messages.forEach((message, index) => {
    const content = message.content
    other += 8

    if (!Array.isArray(content)) {
      // User and assistant turns are plain strings in the OpenCode request
      // shape. They are text payload, not structural overhead; treating them as
      // `other` hid most of the user's prompt in the residual breakdown.
      const tokens = estimateTokens(content, charsPerToken, denseCharsPerToken)
      if (typeof content === "string") {
        if (message.role === "user") userText += tokens
        else if (message.role === "assistant") assistantText += tokens
        else if (message.role === "tool") {
          if (index >= protectedFrom) recentToolResults += tokens
          else oldToolResults += tokens
        } else other += tokens
      } else {
        other += tokens
      }
      return
    }

    other += 2

    for (const part of content) {
      const total = estimateTokens(part, charsPerToken, denseCharsPerToken)
      if (!isRecord(part)) {
        other += total
        continue
      }

      if (part.type === "tool-result") {
        const payload = estimateTokens(part.result, charsPerToken, denseCharsPerToken)
        const id = part.id
        if (typeof id === "string" && rewritten?.has(id)) placeholders += payload
        else if (index >= protectedFrom) recentToolResults += payload
        else oldToolResults += payload
        other += total - payload
        continue
      }

      if (part.type === "tool-call") {
        const payload = estimateTokens(part.input, charsPerToken, denseCharsPerToken)
        toolCallInputs += payload
        other += total - payload
        continue
      }

      if (part.type === "text") {
        const payload = estimateTokens(part.text, charsPerToken, denseCharsPerToken)
        if (message.role === "user") userText += payload
        else assistantText += payload
        other += total - payload
        continue
      }

      if (part.type === "reasoning" || part.type === "thinking" || part.type === "redacted-reasoning") {
        const payload = estimateTokens(part.text ?? part.reasoning ?? part.data, charsPerToken, denseCharsPerToken)
        reasoning += payload
        other += total - payload
        continue
      }

      other += total
    }
  })

  return {
    oldToolResults,
    recentToolResults,
    toolCallInputs,
    assistantText,
    userText,
    reasoning,
    placeholders,
    other,
  }
}

/** One tool result in the debug ranking. */
export interface ResultDiagnostic {
  readonly name: string
  readonly id: string
  readonly tokens: number
  readonly recent: boolean
  readonly rewritten: boolean
  readonly protected: boolean
  /** The truncation pass could rewrite this result on the next request. */
  readonly eligible: boolean
}

/** A non-text part type that contributes to the residual `other` bucket. */
export interface OtherPartGroup {
  readonly type: string
  readonly count: number
  readonly tokens: number
}

/**
 * Debug-only view of the request: counts plus the largest tool results, so a
 * log reader can tune protection, deduplication, and the recent window without
 * reconstructing the message list.
 */
export interface BudgetDiagnostics {
  readonly messages: number
  readonly protectedMessages: number
  readonly results: number
  readonly rewrittenResults: number
  readonly protectedResults: number
  readonly top: readonly ResultDiagnostic[]
  /**
   * Largest non-text part groups (images, files, step markers, and so on).
   * These explain the payload side of the `other` residual; message and part
   * envelopes are not included.
   */
  readonly otherParts: readonly OtherPartGroup[]
  /**
   * Structural cost of the message and part envelopes. After string content is
   * attributed to its role, `envelope + otherPayload` equals the `other` field
   * of `breakdown` for the same request.
   */
  readonly envelope: number
  /** Total payload tokens in non-text parts, summed over every part group. */
  readonly otherPayload: number
}

export function diagnose(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  charsPerToken: number,
  toolCalls: ReadonlyMap<string, ToolCallInfo>,
  protection: ProtectionRules | undefined,
  rewritten: RewrittenIds | undefined,
  limit = 5,
  denseCharsPerToken = 0,
): BudgetDiagnostics {
  const candidates: ResultDiagnostic[] = []
  const others = new Map<string, { count: number; tokens: number }>()
  let results = 0
  let rewrittenResults = 0
  let protectedResults = 0
  let envelope = 0

  const addOther = (type: string, part: unknown): void => {
    const entry = others.get(type) ?? { count: 0, tokens: 0 }
    entry.count += 1
    entry.tokens += estimateTokens(part, charsPerToken, denseCharsPerToken)
    others.set(type, entry)
  }

  /** Payload inside a known part; `undefined` means the whole part is other. */
  const payloadFor = (part: unknown): number | undefined => {
    if (!isRecord(part)) return undefined
    if (part.type === "tool-result") return estimateTokens(part.result, charsPerToken, denseCharsPerToken)
    if (part.type === "tool-call") return estimateTokens(part.input, charsPerToken, denseCharsPerToken)
    if (part.type === "text") return estimateTokens(part.text, charsPerToken, denseCharsPerToken)
    if (part.type === "reasoning" || part.type === "thinking" || part.type === "redacted-reasoning") {
      return estimateTokens(part.text ?? part.reasoning ?? part.data, charsPerToken, denseCharsPerToken)
    }
    return undefined
  }

  messages.forEach((message, index) => {
    envelope += 8
    const content = message.content
    if (!Array.isArray(content)) {
      if (typeof content !== "string") envelope += estimateTokens(content, charsPerToken, denseCharsPerToken)
      return
    }
    envelope += 2

    for (const part of partsOf(content)) {
      const total = estimateTokens(part, charsPerToken, denseCharsPerToken)
      const payload = payloadFor(part)
      if (payload !== undefined) envelope += Math.max(0, total - payload)

      if (!isRecord(part)) {
        addOther("(malformed)", part)
        continue
      }
      const type = typeof part.type === "string" ? part.type : "(untyped)"
      const knownTextPart = type === "tool-call"
        || type === "text"
        || type === "reasoning"
        || type === "thinking"
        || type === "redacted-reasoning"
      if (type !== "tool-result") {
        if (knownTextPart) continue
        addOther(type, part)
        continue
      }
      if (!isToolResultPart(part)) {
        addOther(type, part)
        continue
      }

      results += 1
      const recent = index >= protectedFrom
      const isRewritten = rewritten?.has(part.id) === true
      const call = toolCalls.get(part.id)
      const isProtected = isToolCallProtected(part.name, call?.input, protection, part.namespace)

      if (isRewritten) rewrittenResults += 1
      if (isProtected) protectedResults += 1

      candidates.push({
        name: part.name,
        id: part.id,
        tokens: estimateTokens(part.result, charsPerToken, denseCharsPerToken),
        recent,
        rewritten: isRewritten,
        protected: isProtected,
        eligible: !isRewritten && !isProtected && !recent,
      })
    }
  })

  candidates.sort((a, b) => b.tokens - a.tokens)
  const otherParts = [...others.entries()]
    .map(([type, entry]) => ({ type, count: entry.count, tokens: entry.tokens }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, Math.max(0, Math.floor(limit)))
  const otherPayload = [...others.values()].reduce((sum, entry) => sum + entry.tokens, 0)

  return {
    messages: messages.length,
    protectedMessages: Math.max(0, messages.length - protectedFrom),
    results,
    rewrittenResults,
    protectedResults,
    top: candidates.slice(0, Math.max(0, Math.floor(limit))),
    otherParts,
    envelope,
    otherPayload,
  }
}

/** Estimated tokens by distance from the tail, in messages. */
export interface RotAge {
  readonly last2: number
  readonly last8: number
  readonly older: number
}

export interface RotDuplicates {
  readonly groups: number
  readonly copies: number
  readonly tokens: number
  /** Groups whose tool is in `dedupeTools`, so the dedupe pass can collapse them. */
  readonly dedupeGroups: number
  readonly dedupeCopies: number
  readonly dedupeTokens: number
}

export interface RotSuperseded {
  readonly results: number
  readonly tokens: number
}

/**
 * Deterministic signs of context rot in the outgoing request: how much is old,
 * how much is reasoning, how much has already been pruned, how much is a
 * repeated call, and how many earlier reads a later read replaced.
 */
export interface RotDiagnostic {
  readonly age: RotAge
  readonly reasoningShare: number
  readonly placeholderShare: number
  readonly duplicates: RotDuplicates
  readonly superseded: RotSuperseded
}

function share(part: number, total: number): number {
  if (total <= 0) return 0
  return Number((part / total).toFixed(3))
}

export function rotDiagnostics(
  messages: readonly RequestMessage[],
  charsPerToken: number,
  toolCalls: ReadonlyMap<string, ToolCallInfo>,
  rewritten: RewrittenIds | undefined,
  dedupeTools: readonly string[] = [],
  denseCharsPerToken = 0,
): RotDiagnostic {
  const total = estimateMessages(messages, charsPerToken, denseCharsPerToken)
  const last2Start = Math.max(0, messages.length - 2)
  const last8Start = Math.max(0, messages.length - 8)

  let last2 = 0
  let last8 = 0
  let older = 0
  let reasoning = 0
  let placeholders = 0

  const duplicateGroups = new Map<string, Map<string, number[]>>()
  const dedupeSignatures = new Set<string>()
  const reads = new Map<string, { text: string; tokens: number }[]>()

  messages.forEach((message, index) => {
    const messageTokens = 8 + estimateTokens(message.content, charsPerToken, denseCharsPerToken)
    if (index >= last2Start) last2 += messageTokens
    else if (index >= last8Start) last8 += messageTokens
    else older += messageTokens

    for (const part of partsOf(message.content)) {
      if (!isRecord(part)) continue

      if (part.type === "reasoning" || part.type === "thinking" || part.type === "redacted-reasoning") {
        reasoning += estimateTokens(part.text ?? part.reasoning ?? part.data, charsPerToken, denseCharsPerToken)
        continue
      }

      if (!isToolResultPart(part)) continue

      const tokens = estimateTokens(part.result, charsPerToken, denseCharsPerToken)
      if (rewritten?.has(part.id)) {
        placeholders += tokens
        continue
      }

      const call = toolCalls.get(part.id)
      if (!call || call.input === undefined) continue

      const text = textOf(part.result.value)
      const signature = `${part.name}::${stableSignature(call.input)}`
      if (matchesToolName(part.name, dedupeTools, part.namespace)) dedupeSignatures.add(signature)
      const byText = duplicateGroups.get(signature)
      if (!byText) {
        duplicateGroups.set(signature, new Map([[text, [tokens]]]))
      } else {
        const list = byText.get(text)
        if (list) list.push(tokens)
        else byText.set(text, [tokens])
      }

      if (matchesToolName(part.name, ["read"], part.namespace)) {
        for (const path of getFilePaths(part.name, call.input)) {
          const key = `${path}::${signature}`
          const list = reads.get(key)
          if (list) list.push({ text, tokens })
          else reads.set(key, [{ text, tokens }])
        }
      }
    }
  })

  let groups = 0
  let copies = 0
  let duplicateTokens = 0
  let dedupeGroups = 0
  let dedupeCopies = 0
  let dedupeTokens = 0

  for (const [signature, byText] of duplicateGroups) {
    const dedupe = dedupeSignatures.has(signature)
    for (const list of byText.values()) {
      if (list.length < 2) continue
      groups += 1
      copies += list.length - 1
      for (const tokens of list.slice(1)) duplicateTokens += tokens
      if (!dedupe) continue
      dedupeGroups += 1
      dedupeCopies += list.length - 1
      for (const tokens of list.slice(1)) dedupeTokens += tokens
    }
  }

  let supersededResults = 0
  let supersededTokens = 0

  for (const list of reads.values()) {
    if (list.length < 2) continue
    const latest = list[list.length - 1]
    if (!latest) continue
    for (const entry of list.slice(0, -1)) {
      if (entry.text === latest.text) continue
      supersededResults += 1
      supersededTokens += entry.tokens
    }
  }

  return {
    age: { last2, last8, older },
    reasoningShare: share(reasoning, total),
    placeholderShare: share(placeholders, total),
    duplicates: {
      groups,
      copies,
      tokens: duplicateTokens,
      dedupeGroups,
      dedupeCopies,
      dedupeTokens,
    },
    superseded: { results: supersededResults, tokens: supersededTokens },
  }
}

function partsOf(content: unknown): unknown[] {
  return Array.isArray(content) ? content : []
}

function isToolResultPart(value: unknown): value is ToolResultPart {
  return value !== null && typeof value === "object" && (value as { type?: unknown }).type === "tool-result"
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value
  if (value === null || value === undefined) return ""
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.max(1, Math.ceil(maxChars * 0.6))
  const tail = Math.max(0, maxChars - head)
  return `${text.slice(0, head)}\n...\n${text.slice(-tail)}`
}

const DEFAULT_PLACEHOLDER_TOKENS = 64

/**
 * A truncation pass stops a little below the budget instead of at the exact
 * deficit. Truncation changes the *oldest* eligible result, so each extension
 * shifts the provider's cached prefix near the start of the prompt; if the
 * next request only covers the new deficit, it truncates the following result
 * and invalidates almost the whole prefix again. The 2026-12-14 host window
 * showed seven such requests at 0.5-7.6% cache hit (1.71M uncached tokens,
 * 85% of the session's total) while non-truncation requests in the same
 * window hit 99% or better. Filling a batch in one pass moves that early
 * frontier once per batch instead of once per request.
 *
 * Five percent was still one batch per ~10k of growth. The 2026-12-14 Magento
 * container window (436 requests, 0.2.2) fired 13 batches; the batch requests
 * hit 0.4-84.7% cache and carried 70% of the window's uncached tokens, and one
 * session needed two batches 107 seconds apart. Ten percent (capped at 20k)
 * roughly halves the number of batches at the same ceiling.
 *
 * Ten percent was still not enough for bursty sessions. The 2026-12-15 Magento
 * container window (202 requests in one session, 0.2.3) fired 11 batches; the
 * batch requests averaged 30.4% cache, carried 1.33M of the session's 1.75M
 * uncached prompt tokens (76%), and took a median 18s to first token against
 * 1.8s for normal requests. Growth between requests was median 1.0k / p90
 * 4.8k / max 18k tokens, so the 18.7k headroom was consumed every 7-14
 * requests. Doubling the fill to 20% (capped at 40k) cuts the simulated batch
 * count from 11 to about 6 and the batch uncached tokens by roughly a third;
 * the extra old results are beyond keepRecentTokens and are truncated at a
 * later batch anyway.
 */
const TRUNCATE_HEADROOM_RATIO = 0.20
const TRUNCATE_HEADROOM_MAX = 40_000

/** First file path from the call, shortened for a compact log/context label. */
function pathLabel(part: ToolResultPart, input: FitContextInput): string | undefined {
  const call = input.toolCalls?.get(part.id)
  const path = getFilePaths(part.name, call?.input)[0]
  if (!path) return undefined
  return path.length > 80 ? `…${path.slice(-77)}` : path
}

function placeholderFor(
  part: ToolResultPart,
  originalTokens: number,
  input: FitContextInput,
  includeExcerpt = true,
): string {
  const target = Math.max(16, Math.floor(input.placeholderTokens ?? DEFAULT_PLACEHOLDER_TOKENS))
  const originalText = textOf(part.result.value)
  const path = pathLabel(part, input)
  const header = [
    `[context-clues] Truncated ${part.name} output`,
    `(~${originalTokens} tokens, ${originalText.length} chars)`,
    ...(path ? [`from ${path}`] : []),
    `call ${part.id}.`,
    "Re-run a narrower command for details.",
  ].join(" ")

  const excerptChars = includeExcerpt ? Math.max(0, target * input.charsPerToken - header.length - 1) : 0
  const excerpt = excerptChars >= 40 ? originalText.slice(0, excerptChars) : ""
  return excerpt ? `${header}\n${excerpt}` : header
}

function cappedPlaceholder(
  part: ToolResultPart,
  originalTokens: number,
  capTokens: number,
  input: FitContextInput,
): string {
  const originalText = textOf(part.result.value)
  const header = [
    `[context-clues] Capped ${part.name} output at ~${capTokens} tokens`,
    `(was ~${originalTokens}, call ${part.id}).`,
    "Re-read a narrower range for the rest.",
  ].join(" ")

  const maxChars = Math.max(0, capTokens * input.charsPerToken - header.length - 1)
  return maxChars > 0 ? `${header}\n${truncateMiddle(originalText, maxChars)}` : header
}

/**
 * Why old reasoning was not replaced. `skipped` alone cannot tell a harmless
 * routing hint (`itemId` with no encrypted payload) from a signed or truly
 * encrypted part, and only the latter two require a different recovery lever.
 */
export interface ReasoningSkipCounts {
  readonly signed: number
  readonly encrypted: number
  /** Unrecognized provider metadata, or metadata-only reasoning text. */
  readonly metadata: number
  /** Redacted reasoning or a part without a replaceable text field. */
  readonly other: number
}

type ReasoningMetadataVerdict = "safe" | "signed" | "encrypted" | "metadata"

/**
 * Signed and encrypted reasoning is provider-owned and must survive verbatim.
 * Plain reasoning can still carry routing metadata that is safe to keep while
 * the text is stubbed:
 *
 * - `reasoningField` names the provider's reasoning text field.
 * - `itemId` is an opaque replay identifier; it is preserved unchanged.
 * - `reasoningEncryptedContent: null` means the provider returned no opaque
 *   payload, so there is nothing to protect.
 * - An empty `signature` carries no signature.
 *
 * `reasoningDetails` is deliberately not treated as safe: it can replay the
 * full reasoning text from metadata, so stubbing the text would not reduce the
 * request and would desynchronize the two copies. Anything unrecognized is
 * left alone.
 */
function reasoningMetadataVerdict(value: unknown): ReasoningMetadataVerdict {
  if (value === undefined) return "safe"
  if (!isRecord(value)) return "metadata"

  for (const namespace of Object.values(value)) {
    if (!isRecord(namespace)) return "metadata"
    for (const [key, entry] of Object.entries(namespace)) {
      if (key === "reasoningField" || key === "itemId") {
        if (typeof entry !== "string") return "metadata"
        continue
      }
      if (key === "reasoningEncryptedContent") {
        if (entry === null || entry === undefined) continue
        if (typeof entry === "string" && entry.length === 0) continue
        return "encrypted"
      }
      if (key === "signature") {
        if (typeof entry !== "string") return "metadata"
        if (entry.length > 0) return "signed"
        continue
      }
      if (key === "reasoningDetails") {
        if (!Array.isArray(entry)) return "metadata"
        for (const detail of entry) {
          if (isRecord(detail) && detail.type === "reasoning.encrypted") return "encrypted"
        }
        return "metadata"
      }
      return "metadata"
    }
  }

  return "safe"
}

type ReasoningVerdict =
  | { readonly trimmable: true }
  | { readonly trimmable: false; readonly reason: keyof ReasoningSkipCounts }

function reasoningVerdict(value: unknown): ReasoningVerdict {
  if (!isRecord(value)) return { trimmable: false, reason: "other" }
  if (value.type !== "reasoning" && value.type !== "thinking") {
    return { trimmable: false, reason: "other" }
  }
  if (value.encrypted !== undefined) {
    if (typeof value.encrypted !== "string" || value.encrypted.length > 0) {
      return { trimmable: false, reason: "encrypted" }
    }
  }
  if (value.signature !== undefined) {
    if (typeof value.signature !== "string" || value.signature.length > 0) {
      return { trimmable: false, reason: "signed" }
    }
  }

  const metadata = reasoningMetadataVerdict(value.providerMetadata)
  if (metadata !== "safe") return { trimmable: false, reason: metadata }

  if (typeof value.text !== "string" && typeof value.reasoning !== "string") {
    return { trimmable: false, reason: "other" }
  }
  return { trimmable: true }
}

function isReasoningPart(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
    && (value.type === "reasoning" || value.type === "thinking" || value.type === "redacted-reasoning")
}

/**
 * Replace every old plain reasoning part with a short marker, preserving the
 * part envelope.
 *
 * The whole old prefix is trimmed in one pass, not just the part that covers
 * the deficit. A deficit-sized trim is re-evaluated from the oldest part on
 * every request, so as the request grows the frontier moves one part at a time
 * through the *start* of the prompt. Providers cache a prompt by prefix, so
 * each extension invalidated everything after that early part: a 10-hour
 * window spent 2.2M uncached prompt tokens on 15 extensions, while calls that
 * kept the frontier unchanged stayed at a 98% cache hit. Trimming all eligible
 * parts keeps the frontier at the protected-tail boundary - as long as the
 * request keeps needing this pass, it only moves when a reasoning part ages
 * out of the tail - and leaves headroom instead of riding the ceiling.
 */
function trimOldReasoning(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  input: FitContextInput,
): {
  count: number
  saved: number
  eligible: number
  noGain: number
  skipped: number
  skipReasons: ReasoningSkipCounts
} {
  let count = 0
  let saved = 0
  let eligible = 0
  let noGain = 0
  let skipped = 0
  const skipReasons = { signed: 0, encrypted: 0, metadata: 0, other: 0 }

  for (let index = 0; index < protectedFrom; index += 1) {
    const message = messages[index]
    if (!message) continue

    for (const part of partsOf(message.content)) {
      const verdict = reasoningVerdict(part)
      if (!verdict.trimmable) {
        if (isReasoningPart(part)) {
          skipped += 1
          skipReasons[verdict.reason] += 1
        }
        continue
      }
      if (!isRecord(part)) continue
      eligible += 1

      const fields = (["text", "reasoning"] as const).filter(
        (field) => typeof part[field] === "string",
      )
      if (fields.length === 0) continue

      const before = estimateTokens(part, input.charsPerToken, input.denseCharsPerToken)
      const tokens = Math.max(
        ...fields.map((field) => estimateTokens(part[field], input.charsPerToken, input.denseCharsPerToken)),
      )
      const marker = `[context-clues] Earlier reasoning omitted (~${tokens} tokens).`
      const original = fields.map((field) => [field, part[field]] as const)
      for (const field of fields) part[field] = marker

      const after = estimateTokens(part, input.charsPerToken, input.denseCharsPerToken)
      if (after >= before) {
        for (const [field, value] of original) part[field] = value
        noGain += 1
        continue
      }
      count += 1
      saved += before - after
    }
  }

  return { count, saved, eligible, noGain, skipped, skipReasons }
}

/**
 * Cap tool results inside the protected tail, oldest first, so the newest
 * result survives longest. Only used after the old-result and reasoning passes
 * have failed to bring the request under budget.
 *
 * `maxRecentToolResultTokens` is the maximum size, not a trigger: when a result
 * is already below the cap but the request is still over, it is capped just
 * enough to cover the remaining deficit (never below `minToolResultTokens`).
 * In a long session the overage is often a burst of new, individually small
 * results; a fixed cap alone cannot recover from that.
 *
 * Deficit-aware shaving only runs when the candidates can actually cover the
 * deficit. If even capping every eligible result to the floor leaves the
 * request over, the fixed floor (envelope, placeholders, fixed system/tools)
 * already exceeds the budget and no amount of fresh-result loss can fit it:
 * the 2026-12-23 Magento session kept every tool output at ~200 tokens, so the
 * model could not read a file and looped on ever smaller reads while each turn
 * added envelope and placeholders. Leave results below the cap intact and only
 * enforce the configured maximum, so the request stays over-budget and the
 * episode logging can point at compaction instead.
 */
function capRecentResults(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  input: FitContextInput,
  currentTokens: number,
  targetTokens: number,
): { count: number; saved: number } {
  const cap = Math.max(0, Math.floor(input.maxRecentToolResultTokens ?? 0))
  if (cap <= 0) return { count: 0, saved: 0 }

  const floor = Math.max(16, Math.min(cap, Math.floor(input.minToolResultTokens)))
  const candidates: {
    readonly part: ToolResultPart
    readonly oldTokens: number
    readonly floorTokens: number
  }[] = []
  let maxSaved = 0

  for (let index = protectedFrom; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message) continue

    for (const part of partsOf(message.content)) {
      if (!isToolResultPart(part)) continue
      if (input.ledger?.has(part.id)) continue
      if (isProtected(part, input)) continue

      const oldTokens = estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken)
      if (oldTokens <= floor) continue

      const floorText = cappedPlaceholder(part, oldTokens, floor, input)
      const floorTokens = estimateTokens(
        replacementResult(part.result, floorText),
        input.charsPerToken,
        input.denseCharsPerToken,
      )
      if (floorTokens >= oldTokens) continue

      candidates.push({ part, oldTokens, floorTokens })
      maxSaved += oldTokens - floorTokens
    }
  }

  if (candidates.length === 0) return { count: 0, saved: 0 }

  const canFit = maxSaved >= currentTokens - targetTokens
  let count = 0
  let saved = 0

  outer: for (const candidate of candidates) {
    const remaining = currentTokens - saved - targetTokens
    if (remaining <= 0) break
    const { part, oldTokens } = candidate

    let target: number
    if (canFit) {
      // Leave a small margin for envelope estimation and never exceed the cap.
      target = Math.max(floor, Math.min(cap, oldTokens - remaining - 8))
    } else {
      // Still enforce the configured maximum, but never shave below it when
      // the request cannot be made to fit anyway.
      if (oldTokens <= cap) continue
      target = cap
    }
    if (target >= oldTokens) continue

    const text = cappedPlaceholder(part, oldTokens, target, input)
    const replacement = replacementResult(part.result, text)
    const newTokens = estimateTokens(replacement, input.charsPerToken, input.denseCharsPerToken)
    if (newTokens >= oldTokens) continue

    notifyRewrite(input, part, textOf(part.result.value), "truncated")
    part.result = replacement
    input.ledger?.set(part.id, { kind: "truncated", text })
    count += 1
    saved += oldTokens - newTokens
  }

  return { count, saved }
}

const DUPLICATE_PREFIX = "[context-clues] Duplicate"

function duplicatePlaceholder(part: ToolResultPart, originalTokens: number): string {
  return `${DUPLICATE_PREFIX} ${part.name} call; identical output kept earlier (~${originalTokens} tokens).`
}

function nearDuplicatePlaceholder(
  part: ToolResultPart,
  originalTokens: number,
  keepId: string,
): string {
  return `${DUPLICATE_PREFIX} ${part.name} call; similar output kept in call ${keepId} (~${originalTokens} tokens).`
}

function notifyRewrite(
  input: FitContextInput,
  part: ToolResultPart,
  originalText: string,
  kind: "truncated" | "duplicate",
): void {
  if (!input.onRewrite) return
  try {
    input.onRewrite(part, originalText, kind)
  } catch {
    // Diagnostics must never break the rewrite pass.
  }
}

function replacementResult(original: ToolResultValue, text: string): ToolResultValue {
  if (original.type === "content") {
    return { type: "content", value: [{ type: "text", text }] }
  }
  return { type: original.type, value: text }
}

function isProtected(part: ToolResultPart, input: FitContextInput): boolean {
  const call = input.toolCalls?.get(part.id)
  return isToolCallProtected(
    call?.name ?? part.name,
    call?.input,
    input.protection,
    call?.namespace ?? part.namespace,
  )
}

interface DuplicateCandidate {
  readonly part: ToolResultPart
  readonly tokens: number
}

interface DuplicateGroup {
  readonly text: string
  readonly members: DuplicateCandidate[]
}

/**
 * Replace later copies of a repeated call with a pointer at the first output.
 * Grouping needs identical arguments *and* identical result text, so a command
 * that returned different data is never collapsed. Keeping the earliest copy
 * also keeps the cached prefix stable.
 */
function collapseDuplicates(
  messages: readonly RequestMessage[],
  input: FitContextInput,
): { count: number; saved: number } {
  const allowed = input.dedupeTools ?? []
  if (allowed.length === 0) return { count: 0, saved: 0 }

  const groups = new Map<string, DuplicateGroup[]>()

  for (const message of messages) {
    for (const part of partsOf(message.content)) {
      if (!isToolResultPart(part)) continue
      if (input.ledger?.has(part.id)) continue
      if (!matchesToolName(part.name, allowed, part.namespace)) continue
      if (isProtected(part, input)) continue

      const call = input.toolCalls?.get(part.id)
      if (!call || call.input === undefined) continue
      if (call.name !== part.name) continue

      const text = textOf(part.result.value)
      const signature = `${part.name}::${stableSignature(call.input)}`
      const candidate: DuplicateCandidate = {
        part,
        tokens: estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken),
      }

      const subgroups = groups.get(signature)
      if (!subgroups) {
        groups.set(signature, [{ text, members: [candidate] }])
        continue
      }

      const subgroup = subgroups.find((entry) => entry.text === text)
      if (subgroup) subgroup.members.push(candidate)
      else subgroups.push({ text, members: [candidate] })
    }
  }

  let count = 0
  let saved = 0

  for (const subgroups of groups.values()) {
    for (const group of subgroups) {
      if (group.members.length < 2) continue

      for (const candidate of group.members.slice(1)) {
        const text = duplicatePlaceholder(candidate.part, candidate.tokens)
        const replacement = replacementResult(candidate.part.result, text)
        const newTokens = estimateTokens(replacement, input.charsPerToken, input.denseCharsPerToken)
        if (newTokens >= candidate.tokens) continue

        notifyRewrite(input, candidate.part, group.text, "duplicate")
        candidate.part.result = replacement
        input.ledger?.set(candidate.part.id, { kind: "duplicate", text })
        count += 1
        saved += candidate.tokens - newTokens
      }
    }
  }

  return { count, saved }
}

const INPUT_LEDGER_PREFIX = "input:"
/** Matches MAX_INPUT_REWRITE_CHARS in ledger-store; keep both in sync. */
const MAX_INPUT_REWRITE_CHARS = 262_144

function inputLedgerKey(id: string): string {
  return `${INPUT_LEDGER_PREFIX}${id}`
}

function parsePersistedInput(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Re-apply committed rewrites so the request prefix does not drift. */
function applyLedger(
  messages: readonly RequestMessage[],
  input: FitContextInput,
): { applied: number; saved: number } {
  const ledger = input.ledger
  if (!ledger || ledger.size === 0) return { applied: 0, saved: 0 }

  let applied = 0
  let saved = 0

  for (const message of messages) {
    for (const part of partsOf(message.content)) {
      if (isRecord(part) && part.type === "tool-call") {
        const id = typeof part.id === "string" ? part.id : undefined
        if (!id) continue
        const rewrite = ledger.get(inputLedgerKey(id))
        if (!rewrite || rewrite.kind !== "input") continue
        const parsed = parsePersistedInput(rewrite.text)
        if (parsed === undefined) continue
        const oldTokens = estimateTokens(part.input, input.charsPerToken, input.denseCharsPerToken)
        part.input = parsed
        const newTokens = estimateTokens(part.input, input.charsPerToken, input.denseCharsPerToken)
        applied += 1
        saved += oldTokens - newTokens
        continue
      }
      if (!isToolResultPart(part)) continue
      const rewrite = ledger.get(part.id)
      if (!rewrite || rewrite.kind === "input") continue

      const oldTokens = estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken)
      part.result = replacementResult(part.result, rewrite.text)
      const newTokens = estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken)
      applied += 1
      saved += oldTokens - newTokens
    }
  }

  return { applied, saved }
}

/**
 * Compact old committed truncation stubs that are still much larger than the
 * configured placeholder target.
 *
 * A protected-tail result is capped "just enough" to fit, which can leave a
 * fairly large excerpt in the ledger. Once that message ages out of the tail,
 * the normal truncation sweep skips it because the rewrite is committed, so the
 * excerpt stays for the rest of the session. A saturated session then has no
 * victim left except reasoning and the newest results. Shrinking an old stub is
 * cheaper: the text was already a summary, and the ledger is updated in place
 * so later requests re-apply the smaller value and the prefix stays stable.
 */
function shrinkCommittedResults(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  input: FitContextInput,
  currentTokens: number,
  targetTokens: number,
): { count: number; saved: number } {
  const ledger = input.ledger
  if (!ledger || ledger.size === 0) return { count: 0, saved: 0 }

  const target = Math.max(16, Math.floor(input.placeholderTokens ?? DEFAULT_PLACEHOLDER_TOKENS))
  let count = 0
  let saved = 0

  outer: for (let index = 0; index < protectedFrom; index += 1) {
    const message = messages[index]
    if (!message) continue

    for (const part of partsOf(message.content)) {
      if (currentTokens - saved <= targetTokens) break outer
      if (!isToolResultPart(part)) continue

      const rewrite = ledger.get(part.id)
      if (!rewrite || rewrite.kind !== "truncated") continue
      if (isProtected(part, input)) continue

      const oldTokens = estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken)
      // Leave already-small stubs alone; this pass is only for old caps that
      // were sized to cover a deficit in the protected tail.
      if (oldTokens <= target * 2) continue

      const text = placeholderFor(part, oldTokens, input, false)
      const replacement = replacementResult(part.result, text)
      const newTokens = estimateTokens(replacement, input.charsPerToken, input.denseCharsPerToken)
      if (newTokens >= oldTokens) continue

      part.result = replacement
      ledger.set(part.id, { kind: "truncated", text })
      count += 1
      saved += oldTokens - newTokens
    }
  }

  return { count, saved }
}

/**
 * Last-resort sweep of old tool results at or below `minToolResultTokens`.
 *
 * The normal sweep leaves small results alone because replacing them is not
 * worth the lost content on an ordinary overflow. In a saturated session every
 * larger eligible result is already a committed stub, yet hundreds of small
 * outputs can still add up: the 2026-12-21 Magento window carried 357 results
 * at or below 200 tokens for ~30.7k tokens in one request, about 18.6k above
 * their header-only stubs. This sweep runs only when the request is still over
 * budget after the larger-result passes, replaces each eligible small result
 * with a header-only stub when that stub is smaller, and takes the whole old
 * prefix in one pass so the rewrite frontier stays at the protected-tail
 * boundary. Committing those results also lets `capToolCallInputs` collapse
 * their call inputs in the same request.
 */
function trimSmallResults(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  input: FitContextInput,
): { count: number; saved: number } {
  if (input.smallResultLastResort !== true) return { count: 0, saved: 0 }

  let count = 0
  let saved = 0

  for (let index = 0; index < protectedFrom; index += 1) {
    const message = messages[index]
    if (!message) continue

    for (const part of partsOf(message.content)) {
      if (!isToolResultPart(part)) continue
      if (input.ledger?.has(part.id)) continue
      if (isProtected(part, input)) continue

      const oldTokens = estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken)
      if (oldTokens > input.minToolResultTokens) continue

      const text = placeholderFor(part, oldTokens, input, false)
      const replacement = replacementResult(part.result, text)
      const newTokens = estimateTokens(replacement, input.charsPerToken, input.denseCharsPerToken)
      if (newTokens >= oldTokens) continue

      notifyRewrite(input, part, textOf(part.result.value), "truncated")
      part.result = replacement
      input.ledger?.set(part.id, { kind: "truncated", text })
      count += 1
      saved += oldTokens - newTokens
    }
  }

  return { count, saved }
}

/**
 * Cap long strings inside old tool-call inputs.
 *
 * The truncation sweep only targets tool *results*, but a request carries the
 * call input too: shell commands, edit payloads, and written file contents. In
 * a long coding session those inputs can outweigh the residual results. One
 * 938-message window held 62k input tokens against 18k of old results, and
 * every remaining result was below `minToolResultTokens`, so the size passes
 * had nothing left to take and the request rode the ceiling for 23 calls.
 *
 * Only calls whose result is already in the ledger are eligible, so the pass
 * collapses the other half of an already-collapsed pair and never touches a
 * call whose output is still live. It takes the whole old prefix in one pass
 * (like the reasoning trim) to keep the rewrite frontier at the protected-tail
 * boundary instead of walking through the start of the prompt. Keys, short
 * fields, and the head and tail of a long value are preserved, so the provider
 * still receives a structurally valid input.
 */
/**
 * Replace a tool-call input with a compact, schema-shaped marker while keeping
 * its top-level keys. Returns true when at least one value changed.
 */
function stubToolInput(value: unknown): boolean {
  if (!isRecord(value)) return false
  let changed = 0
  for (const [key, item] of Object.entries(value)) {
    if (item === null || item === undefined || typeof item === "boolean" || typeof item === "number") {
      continue
    }
    // A bare "..." is copyable as a literal tool argument (the 2026-12-24
    // SWA-557 job sent 53 `command: "..."` / `workdir: "..."` calls); the
    // bracketed marker is not a plausible argument.
    const marker = typeof item === "string" ? "[omitted]" : null
    if (typeof item === "string" && item === "[omitted]") continue
    if (item === null) continue
    value[key] = marker
    changed += 1
  }
  return changed > 0
}

/**
 * Read-only lookup tools carry the arguments that identify what was read or
 * searched; stubbing them destroys the model's working memory (the 2026-12-24
 * SWA-557 job looped re-reading eight files after its shell/read calls became
 * `[omitted]`). Large payload tools such as `write` are the ones worth stubbing.
 */
const NON_STUB_TOOL_NAMES = new Set([
  "read",
  "read_many",
  "shell",
  "bash",
  "exec",
  "grep",
  "glob",
  "list",
  "ls",
  "search",
  "webfetch",
  "websearch",
])

function isNonStubTool(name: unknown): boolean {
  if (typeof name !== "string") return false
  const leaf = name.toLowerCase().split(/[./:]/).pop() ?? name.toLowerCase()
  return NON_STUB_TOOL_NAMES.has(leaf)
}

function stubOldToolInputs(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  input: FitContextInput,
): { count: number; saved: number } {
  const ledger = input.ledger
  if (input.stubOldToolInputs !== true || !ledger || ledger.size === 0) return { count: 0, saved: 0 }
  let count = 0
  let saved = 0

  for (let index = 0; index < protectedFrom; index += 1) {
    const message = messages[index]
    if (!message) continue
    for (const part of partsOf(message.content)) {
      if (!isRecord(part) || part.type !== "tool-call") continue
      const id = typeof part.id === "string" ? part.id : undefined
      if (!id || !ledger.has(id)) continue
      if (isNonStubTool(part.name)) continue
      if (isToolCallProtected(typeof part.name === "string" ? part.name : "", part.input, input.protection, typeof part.namespace === "string" ? part.namespace : undefined)) continue

      if (ledger.get(inputLedgerKey(id))?.kind === "input") continue
      const before = estimateTokens(part.input, input.charsPerToken, input.denseCharsPerToken)
      if (before <= 8) continue
      const raw = JSON.stringify(part.input)
      if (raw === undefined) continue
      if (!stubToolInput(part.input)) continue
      const after = estimateTokens(part.input, input.charsPerToken, input.denseCharsPerToken)
      if (after >= before) continue
      const serialized = JSON.stringify(part.input)
      if (serialized === undefined || serialized.length > MAX_INPUT_REWRITE_CHARS) {
        part.input = parsePersistedInput(raw)
        continue
      }
      part.input = parsePersistedInput(serialized)
      ledger.set(inputLedgerKey(id), { kind: "input", text: serialized })
      count += 1
      saved += before - after
    }
  }
  return { count, saved }
}

function capToolCallInputs(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  input: FitContextInput,
): { count: number; saved: number } {
  const cap = Math.max(0, Math.floor(input.maxToolInputTokens ?? 0))
  const ledger = input.ledger
  if (cap <= 0 || !ledger || ledger.size === 0) return { count: 0, saved: 0 }

  const maxChars = Math.max(32, Math.floor(cap * input.charsPerToken))
  let count = 0
  let saved = 0

  for (let index = 0; index < protectedFrom; index += 1) {
    const message = messages[index]
    if (!message) continue

    for (const part of partsOf(message.content)) {
      if (!isRecord(part) || part.type !== "tool-call") continue
      const id = typeof part.id === "string" ? part.id : undefined
      if (!id || !ledger.has(id)) continue
      if (ledger.get(inputLedgerKey(id))?.kind === "input") continue

      const before = estimateTokens(part.input, input.charsPerToken, input.denseCharsPerToken)
      if (before <= cap) continue
      const raw = JSON.stringify(part.input)
      if (raw === undefined) continue
      if (capInputStrings(part.input, maxChars) === 0) continue

      const after = estimateTokens(part.input, input.charsPerToken, input.denseCharsPerToken)
      if (after >= before) continue
      const serialized = JSON.stringify(part.input)
      if (serialized === undefined || serialized.length > MAX_INPUT_REWRITE_CHARS) {
        part.input = parsePersistedInput(raw)
        continue
      }
      part.input = parsePersistedInput(serialized)
      ledger.set(inputLedgerKey(id), { kind: "input", text: serialized })
      count += 1
      saved += before - after
    }
  }

  return { count, saved }
}

/** Replace long strings in an input tree; returns how many values changed. */
function capInputStrings(
  value: unknown,
  maxChars: number,
  seen = new WeakSet<object>(),
  depth = 0,
): number {
  if (value === null || typeof value !== "object" || depth > 10 || seen.has(value)) return 0
  seen.add(value)
  // `truncateMiddle` spends five characters on the "\n...\n" marker, so a
  // string only shrinks when it is longer than maxChars + 5. Replacing a
  // shorter one would grow the input and invalidate the saved-count math.
  const limit = maxChars + 5
  let changed = 0

  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item: unknown = value[index]
      if (typeof item === "string") {
        if (item.length > limit) {
          value[index] = truncateMiddle(item, maxChars)
          changed += 1
        }
        continue
      }
      changed += capInputStrings(item, maxChars, seen, depth + 1)
    }
    return changed
  }

  const record = value as Record<string, unknown>
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "string") {
      if (item.length > limit) {
        record[key] = truncateMiddle(item, maxChars)
        changed += 1
      }
      continue
    }
    changed += capInputStrings(item, maxChars, seen, depth + 1)
  }
  return changed
}

/**
 * Maximum estimated tokens the old-result truncation sweep could still recover.
 * Used to tell whether the last-resort reasoning pass is unavoidable: when even
 * rewriting every eligible result leaves the request over budget, running the
 * reasoning pass first avoids truncating results that would fit unchanged.
 */
function remainingOldResultSavings(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  input: FitContextInput,
): number {
  let saved = 0
  for (let index = 0; index < protectedFrom; index += 1) {
    const message = messages[index]
    if (!message) continue
    for (const part of partsOf(message.content)) {
      if (!isToolResultPart(part)) continue
      if (input.ledger?.has(part.id)) continue
      if (isProtected(part, input)) continue
      const oldTokens = estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken)
      if (oldTokens <= input.minToolResultTokens) continue
      const text = placeholderFor(part, oldTokens, input)
      const newTokens = estimateTokens(replacementResult(part.result, text), input.charsPerToken, input.denseCharsPerToken)
      if (newTokens >= oldTokens) continue
      saved += oldTokens - newTokens
    }
  }
  return saved
}

interface EvictionCandidate extends UtilityCandidate {
  readonly part: ToolResultPart
  /** False for protected-tail and protected-tool results kept as representatives. */
  readonly evictable: boolean
}

function buildUtilityCandidates(
  messages: readonly RequestMessage[],
  protectedFrom: number,
  input: FitContextInput,
): EvictionCandidate[] {
  const metadata = collectUtilityMetadata(messages, input.toolCalls)
  const candidates: EvictionCandidate[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message) continue
    for (const part of partsOf(message.content)) {
      if (!isToolResultPart(part)) continue
      if (input.ledger?.has(part.id)) continue
      const oldTokens = estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken)
      if (oldTokens <= input.minToolResultTokens) continue
      const meta = metadata.get(part.id)
      candidates.push({
        id: part.id,
        index: meta?.index ?? index,
        partIndex: meta?.partIndex ?? 0,
        name: part.name,
        paths: meta?.paths ?? [],
        tokens: oldTokens,
        text: textOf(part.result.value),
        part,
        evictable: index < protectedFrom && !isProtected(part, input),
      })
    }
  }
  return candidates
}

function collapseNearDuplicates(
  input: FitContextInput,
  candidates: readonly EvictionCandidate[],
  analysis: UtilityAnalysis,
): { count: number; saved: number } {
  if (analysis.nearDuplicateOf.size === 0) return { count: 0, saved: 0 }
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
  let count = 0
  let saved = 0

  for (const [olderId, keepId] of analysis.nearDuplicateOf) {
    const candidate = byId.get(olderId)
    if (!candidate) continue
    if (!candidate.evictable) continue
    if (input.ledger?.has(candidate.id)) continue
    const oldTokens = estimateTokens(
      candidate.part.result,
      input.charsPerToken,
      input.denseCharsPerToken,
    )
    if (oldTokens <= input.minToolResultTokens) continue
    const text = nearDuplicatePlaceholder(candidate.part, oldTokens, keepId)
    const replacement = replacementResult(candidate.part.result, text)
    const newTokens = estimateTokens(replacement, input.charsPerToken, input.denseCharsPerToken)
    if (newTokens >= oldTokens) continue

    notifyRewrite(input, candidate.part, textOf(candidate.part.result.value), "duplicate")
    candidate.part.result = replacement
    input.ledger?.set(candidate.id, { kind: "duplicate", text })
    count += 1
    saved += oldTokens - newTokens
  }

  return { count, saved }
}

/**
 * Tighten the outgoing message list in place: restore committed rewrites,
 * collapse identical calls, then truncate old tool results, until the estimate
 * fits `availableTokens`. Messages are mutated because the host may pass class
 * instances. Message envelopes and tool ids are preserved, so tool call/result
 * pairing remains valid.
 */
export function fitContext(input: FitContextInput): FitContextResult {
  const messages = input.messages
  const beforeTokens = estimateMessages(
    messages,
    input.charsPerToken,
    input.denseCharsPerToken,
  )
  const protectedFrom = protectedFromIndex(
    messages,
    input.keepRecentMessages,
    input.keepRecentTokens ?? 0,
    input.charsPerToken,
    input.denseCharsPerToken,
  )
  const headroomRatio = Math.max(0, input.truncateHeadroomRatio ?? TRUNCATE_HEADROOM_RATIO)
  const headroomMax = Math.max(0, input.truncateHeadroomTokens ?? TRUNCATE_HEADROOM_MAX)
  const headroom = Math.min(
    Math.floor(headroomMax),
    Math.max(0, Math.floor(input.availableTokens * headroomRatio)),
  )
  const defaultTarget = Math.max(0, input.availableTokens - headroom)
  const truncateTo = input.targetTokens !== undefined
    ? Math.max(0, Math.floor(input.targetTokens))
    : defaultTarget
  // Direct callers keep the historical two-stage behavior: old tool results
  // trim with headroom, while later passes only run if the request is still
  // over `availableTokens`. A watermark batch instead aims every pass at the
  // explicit `targetTokens` (low water), so one crossing pays for the whole
  // batch instead of triggering a pass on each subsequent call.
  const secondaryLimit = input.targetTokens !== undefined ? truncateTo : input.availableTokens
  let currentTokens = beforeTokens
  let truncated = 0
  let deduplicated = 0
  let nearDuplicated = 0
  let reasoningTrimmed = 0
  let reasoningEligible = 0
  let reasoningNoGain = 0
  let reasoningSkipped = 0
  let reasoningSkipReasons: ReasoningSkipCounts = { signed: 0, encrypted: 0, metadata: 0, other: 0 }
  let recentCapped = 0
  let reshrunk = 0
  let smallResultsTrimmed = 0
  let inputsTrimmed = 0
  let inputsStubbed = 0
  let reapplied = 0

  if (input.truncateToolResults) {
    const restored = applyLedger(messages, input)
    reapplied = restored.applied
    currentTokens -= restored.saved

    if (currentTokens > input.availableTokens) {
      if (input.deduplicate === true) {
        const collapsed = collapseDuplicates(messages, input)
        deduplicated = collapsed.count
        currentTokens -= collapsed.saved
      }

      let utilityCandidates: EvictionCandidate[] | undefined
      let utilityAnalysis: UtilityAnalysis | undefined
      if (input.utilityEviction === true && currentTokens > secondaryLimit) {
        const candidates = buildUtilityCandidates(messages, protectedFrom, input)
        if (candidates.length >= 2) {
          utilityCandidates = candidates
          utilityAnalysis = analyzeUtility({ messages, protectedFrom, candidates })
          const collapsed = collapseNearDuplicates(input, candidates, utilityAnalysis)
          nearDuplicated = collapsed.count
          currentTokens -= collapsed.saved
        }
      }

      let reasoningWasTrimmed = false
      if (
        currentTokens > secondaryLimit
        && input.trimReasoning === "last-resort"
        && currentTokens - remainingOldResultSavings(messages, protectedFrom, input) > secondaryLimit
      ) {
        const trimmed = trimOldReasoning(messages, protectedFrom, input)
        reasoningTrimmed = trimmed.count
        reasoningEligible = trimmed.eligible
        reasoningNoGain = trimmed.noGain
        reasoningSkipped = trimmed.skipped
        reasoningSkipReasons = trimmed.skipReasons
        currentTokens -= trimmed.saved
        reasoningWasTrimmed = true
      }

      if (currentTokens > secondaryLimit) {
        if (utilityCandidates && utilityAnalysis && utilityCandidates.length > 0) {
          const ordered = rankByUtility(utilityCandidates, utilityAnalysis)
          for (const candidate of ordered) {
            if (currentTokens <= truncateTo) break
            if (!candidate.evictable) continue
            const part = candidate.part
            if (input.ledger?.has(part.id)) continue
            if (isProtected(part, input)) continue

            const oldTokens = estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken)
            if (oldTokens <= input.minToolResultTokens) continue

            const text = placeholderFor(part, oldTokens, input)
            const replacement = replacementResult(part.result, text)
            const newTokens = estimateTokens(replacement, input.charsPerToken, input.denseCharsPerToken)
            if (newTokens >= oldTokens) continue

            notifyRewrite(input, part, textOf(part.result.value), "truncated")
            part.result = replacement
            input.ledger?.set(part.id, { kind: "truncated", text })
            currentTokens = currentTokens - oldTokens + newTokens
            truncated += 1
          }
        } else {
          outer: for (let index = 0; index < protectedFrom; index += 1) {
            const message = messages[index]
            if (!message) continue

            for (const part of partsOf(message.content)) {
              if (currentTokens <= truncateTo) break outer
              if (!isToolResultPart(part)) continue
              if (input.ledger?.has(part.id)) continue
              if (isProtected(part, input)) continue

              const oldTokens = estimateTokens(part.result, input.charsPerToken, input.denseCharsPerToken)
              if (oldTokens <= input.minToolResultTokens) continue

              const text = placeholderFor(part, oldTokens, input)
              const replacement = replacementResult(part.result, text)
              const newTokens = estimateTokens(replacement, input.charsPerToken, input.denseCharsPerToken)
              if (newTokens >= oldTokens) continue

              notifyRewrite(input, part, textOf(part.result.value), "truncated")
              part.result = replacement
              input.ledger?.set(part.id, { kind: "truncated", text })
              currentTokens = currentTokens - oldTokens + newTokens
              truncated += 1
            }
          }
        }

        if (currentTokens > truncateTo) {
          const shrunk = shrinkCommittedResults(
            messages,
            protectedFrom,
            input,
            currentTokens,
            secondaryLimit,
          )
          reshrunk = shrunk.count
          currentTokens -= shrunk.saved
        }

        if (
          !reasoningWasTrimmed &&
          currentTokens > secondaryLimit &&
          input.trimReasoning === "last-resort"
        ) {
          const trimmed = trimOldReasoning(messages, protectedFrom, input)
          reasoningTrimmed = trimmed.count
          reasoningEligible = trimmed.eligible
          reasoningNoGain = trimmed.noGain
          reasoningSkipped = trimmed.skipped
          reasoningSkipReasons = trimmed.skipReasons
          currentTokens -= trimmed.saved
        }

        if (currentTokens > secondaryLimit && input.smallResultLastResort === true) {
          const trimmed = trimSmallResults(messages, protectedFrom, input)
          smallResultsTrimmed = trimmed.count
          currentTokens -= trimmed.saved
        }

        if (input.stubOldToolInputs === true && currentTokens > secondaryLimit) {
          const stubbed = stubOldToolInputs(messages, protectedFrom, input)
          inputsStubbed = stubbed.count
          currentTokens -= stubbed.saved
        }

        if (currentTokens > secondaryLimit && (input.maxToolInputTokens ?? 0) > 0) {
          const capped = capToolCallInputs(messages, protectedFrom, input)
          inputsTrimmed = capped.count
          currentTokens -= capped.saved
        }

        if (currentTokens > secondaryLimit) {
          const capped = capRecentResults(
            messages,
            protectedFrom,
            input,
            currentTokens,
            secondaryLimit,
          )
          recentCapped = capped.count
          currentTokens -= capped.saved
        }
      }
    }
  }

  return {
    beforeTokens,
    afterTokens: currentTokens,
    headroomTokens: Math.max(0, input.availableTokens - truncateTo),
    truncated,
    deduplicated,
    nearDuplicated,
    reasoningTrimmed,
    reasoningEligible,
    reasoningNoGain,
    reasoningSkipped,
    reasoningSkipReasons,
    recentCapped,
    reshrunk,
    smallResultsTrimmed,
    inputsTrimmed,
    inputsStubbed,
    reapplied,
    protectedFrom,
    overBudget: currentTokens > input.availableTokens,
  }
}
