import type { Options } from "./types.js"

/**
 * Enforce-mode watermarks for the message part of the request budget.
 *
 * Requests may grow through a bounded burst above the nominal soft ceiling
 * (capped by the hard limit). Crossing `highWaterTokens` triggers one trimming
 * batch aimed at `lowWaterTokens`, leaving both the burst and the configured
 * headroom free before the next trim. This is the hysteresis/token-bucket
 * layer for soft-ceiling enforcement.
 */
export interface SoftWatermark {
  /** Nominal soft message budget after safety margin and fixed costs. */
  readonly softCeilingTokens: number
  /** Trim trigger: nominal soft plus the bounded burst, capped by hard. */
  readonly highWaterTokens: number
  /** Batch trim target: nominal soft minus headroom. */
  readonly lowWaterTokens: number
  /** Bounded burst allowance above the nominal soft ceiling. */
  readonly burstTokens: number
  /** Room to leave below nominal soft after one batch. */
  readonly headroomTokens: number
}

export function resolveSoftWatermark(
  softAvailable: number,
  hardAvailable: number,
  options: Pick<
    Options,
    "softBurstRatio" | "softBurstTokens" | "truncateHeadroomRatio" | "truncateHeadroomTokens"
  >,
): SoftWatermark {
  const soft = Math.max(0, softAvailable)
  const hard = Math.max(0, hardAvailable)
  const strictSoft = Math.min(soft, hard)
  const rawBurst = Math.min(
    Math.floor(soft * Math.max(0, options.softBurstRatio)),
    Math.max(0, Math.floor(options.softBurstTokens)),
  )
  const burstTokens = hard > soft ? Math.min(rawBurst, hard - soft) : 0
  const highWaterTokens = Math.min(hard, strictSoft + burstTokens)
  const headroomTokens = Math.min(
    Math.max(0, Math.floor(options.truncateHeadroomTokens)),
    Math.floor(strictSoft * Math.max(0, options.truncateHeadroomRatio)),
  )
  const lowWaterTokens = Math.max(0, strictSoft - headroomTokens)
  return {
    softCeilingTokens: strictSoft,
    highWaterTokens,
    lowWaterTokens,
    burstTokens,
    headroomTokens,
  }
}
