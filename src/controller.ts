import { stableSignature } from "./protect.js"
import type { RequestMessage, ToolCallInfo } from "./types.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function partsOf(content: unknown): unknown[] {
  return Array.isArray(content) ? content : []
}

export interface CompactionControllerState {
  /** EWMA of positive growth in outgoing request tokens per call. */
  growthEma: number
  /** AIMD multiplier for the pressure-call compaction threshold. */
  thresholdScale: number
  lastTotalTokens?: number
  pending?: {
    readonly messages: number
    readonly totalTokens: number
    readonly requestedAt: number
  }
}

export interface CompactionSample {
  readonly totalTokens: number
  /** Enforced request ceiling (soft high-water or hard, in full tokens). */
  readonly ceiling: number
  readonly messages: number
  readonly now: number
  readonly pressure: boolean
  readonly toolOnlyTurns: number
  readonly repetitionRatio: number
  /** New rewrites performed on this request. */
  readonly trimmed: number
  readonly afterCalls: number
  readonly loopAfterCalls: number
  readonly loopToolTurns: number
  readonly forecastCalls: number
}

export interface CompactionDecision {
  readonly baseThreshold: number
  readonly effectiveThreshold: number
  readonly growthEma: number
  readonly loopScore: number
  readonly urgency: number
  readonly forecastUrgency: number
  readonly loopSuspected: boolean
  readonly requestsToCeiling?: number
  readonly thresholdScale: number
  readonly compactionSucceeded: boolean
  readonly compactionTimedOut: boolean
}

const SCALE_MIN = 0.5
const SCALE_MAX = 2
const GROWTH_ALPHA = 0.3
const SUCCESS_STEP = 0.1
const FAILURE_FACTOR = 0.8
const PENDING_TIMEOUT_MS = 10 * 60_000

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function createCompactionControllerState(): CompactionControllerState {
  return { growthEma: 0, thresholdScale: 1 }
}

/**
 * EWMA growth forecast + loop/trim urgency + AIMD threshold scale.
 *
 * The controller converts session feedback into a pressure-call threshold:
 * - high recent growth toward the enforced ceiling shortens the threshold;
 * - long tool-only runs and repeated tool signatures shorten it further;
 * - a successful compaction raises `thresholdScale` slowly (AIMD add);
 * - a failed/unavailable compaction lowers it multiplicatively;
 * - pressure clearing without a pending compaction decays the scale to 1.
 */
export function stepCompactionController(
  state: CompactionControllerState,
  sample: CompactionSample,
): CompactionDecision {
  let compactionSucceeded = false
  let compactionTimedOut = false

  if (state.pending) {
    const messagesDropped = sample.messages < Math.max(1, Math.floor(state.pending.messages * 0.7))
    const tokensDropped = sample.totalTokens < Math.max(0, state.pending.totalTokens * 0.5)
    if (messagesDropped || tokensDropped) {
      state.thresholdScale = Math.min(SCALE_MAX, state.thresholdScale + SUCCESS_STEP)
      state.pending = undefined
      compactionSucceeded = true
    } else if (sample.now - state.pending.requestedAt > PENDING_TIMEOUT_MS) {
      state.pending = undefined
      state.thresholdScale = Math.max(SCALE_MIN, state.thresholdScale * 0.9)
      compactionTimedOut = true
    }
  }

  if (state.lastTotalTokens !== undefined) {
    const delta = sample.totalTokens - state.lastTotalTokens
    if (delta > 0) {
      state.growthEma = state.growthEma === 0
        ? delta
        : state.growthEma + GROWTH_ALPHA * (delta - state.growthEma)
    } else if (delta < 0) {
      state.growthEma *= 0.5
    }
  }
  state.lastTotalTokens = sample.totalTokens

  if (!sample.pressure && !state.pending) {
    state.thresholdScale += (1 - state.thresholdScale) * 0.05
  }

  const loopDetectionEnabled = sample.loopAfterCalls > 0 && sample.loopToolTurns > 0
  const loopRaw = loopDetectionEnabled
    ? clamp(sample.toolOnlyTurns / (sample.loopToolTurns * 2), 0, 1)
    : 0
  const repetition = loopDetectionEnabled ? clamp(sample.repetitionRatio, 0, 1) : 0
  const loopScore = clamp(0.7 * loopRaw + 0.3 * repetition, 0, 1)

  const remaining = Math.max(0, sample.ceiling - sample.totalTokens)
  const requestsToCeiling = state.growthEma > 0 ? remaining / state.growthEma : undefined
  let forecastUrgency = 0
  // A projection needs observed growth. A request that is already over the
  // ceiling without growing is handled by the pressure streak itself; treating
  // it as an infinite-growth forecast would halve the configured threshold.
  if (sample.forecastCalls > 0 && requestsToCeiling !== undefined) {
    forecastUrgency = remaining <= 0
      ? 1
      : clamp(1 - requestsToCeiling / Math.max(1, sample.forecastCalls), 0, 1)
  }
  const trimUrgency = clamp(sample.trimmed / 2, 0, 1)
  const urgency = Math.max(loopScore, forecastUrgency, trimUrgency)

  const loopSuspected =
    sample.loopAfterCalls > 0 &&
    sample.loopToolTurns > 0 &&
    sample.toolOnlyTurns >= sample.loopToolTurns
  const baseThreshold = loopSuspected
    ? Math.min(sample.afterCalls, sample.loopAfterCalls)
    : sample.afterCalls
  let effectiveThreshold = 0
  if (baseThreshold > 0) {
    const scaled = baseThreshold * state.thresholdScale * (1 - 0.5 * urgency)
    const minThreshold = baseThreshold <= 2 ? baseThreshold : 1
    effectiveThreshold = Math.max(minThreshold, Math.round(scaled))
  }

  return {
    baseThreshold,
    effectiveThreshold,
    growthEma: state.growthEma,
    loopScore,
    urgency,
    forecastUrgency,
    loopSuspected,
    ...(requestsToCeiling !== undefined ? { requestsToCeiling } : {}),
    thresholdScale: state.thresholdScale,
    compactionSucceeded,
    compactionTimedOut,
  }
}

export function recordCompactionRequest(
  state: CompactionControllerState,
  messages: number,
  totalTokens: number,
  now: number,
): void {
  state.pending = { messages, totalTokens, requestedAt: now }
}

export function recordCompactionFailure(state: CompactionControllerState): void {
  state.pending = undefined
  state.thresholdScale = Math.max(SCALE_MIN, state.thresholdScale * FAILURE_FACTOR)
}

/** Share of repeated tool-call signatures among the most recent calls. */
export function recentToolRepetition(
  messages: readonly RequestMessage[],
  toolCalls: ReadonlyMap<string, ToolCallInfo> | undefined,
  window = 8,
): number {
  const signatures: string[] = []
  for (const message of messages) {
    for (const part of partsOf(message.content)) {
      if (!isRecord(part) || part.type !== "tool-call") continue
      const id = typeof part.id === "string" ? part.id : ""
      const call = toolCalls?.get(id)
      const name = call?.name ?? (typeof part.name === "string" ? part.name : "")
      const input = call?.input ?? part.input
      signatures.push(`${name}::${stableSignature(input)}`)
    }
  }
  const recent = signatures.slice(-Math.max(1, Math.floor(window)))
  if (recent.length < 2) return 0
  const unique = new Set(recent).size
  return (recent.length - unique) / recent.length
}
