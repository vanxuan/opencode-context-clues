/**
 * Per-session over-budget episode tracking.
 *
 * A saturated session can stay over the ceiling for dozens of consecutive
 * model calls, so logging the full diagnostic payload on every call drowns the
 * log. The first call starts an episode; repeats are reported every
 * `repeatEvery` calls; the first fitting call closes it. State lives only in
 * the plugin process.
 */
export interface OverEpisode {
  since: number
  calls: number
  /** Token totals from the most recent over-budget call in the episode. */
  lastTotal?: number
  lastExcess?: number
}

/** Token totals for the current call, so a later shutdown/recovery line can quote them. */
export interface OverEpisodeSample {
  readonly totalTokens?: number
  readonly excessTokens?: number
}

export interface OverEpisodeUpdate {
  readonly kind: "first" | "repeat" | "recovered"
  /** Calls in the episode, including the current one. */
  readonly calls: number
  /** Whole seconds from the first over-budget call to now. */
  readonly seconds: number
  /** Last over-budget sample recorded for this episode. */
  readonly lastTotalTokens?: number
  readonly lastExcessTokens?: number
}

/** Calls after which an unresolved episode is worth a warning. */
export const LONG_EPISODE_CALLS = 50
/** Seconds after which an unresolved episode is worth a warning. */
export const LONG_EPISODE_SECONDS = 3600

/**
 * Long episodes usually mean the host compaction could not bring the history
 * down (or has not run yet). Warning on them is more useful than repeating
 * "over the soft ceiling" at info forever.
 */
export function isLongEpisode(calls: number, seconds: number): boolean {
  return calls >= LONG_EPISODE_CALLS || seconds >= LONG_EPISODE_SECONDS
}

function recordSample(state: OverEpisode, sample: OverEpisodeSample | undefined): void {
  if (sample?.totalTokens !== undefined) state.lastTotal = sample.totalTokens
  if (sample?.excessTokens !== undefined) state.lastExcess = sample.excessTokens
}

function sampleFields(state: OverEpisode): {
  lastTotalTokens?: number
  lastExcessTokens?: number
} {
  return {
    ...(state.lastTotal !== undefined ? { lastTotalTokens: state.lastTotal } : {}),
    ...(state.lastExcess !== undefined ? { lastExcessTokens: state.lastExcess } : {}),
  }
}

/**
 * Update the episode map and report what should be logged. Returns `undefined`
 * when the call is over budget but the episode does not need another line.
 */
export function trackOverBudget(
  episodes: Map<string, OverEpisode>,
  sessionID: string,
  overBudget: boolean,
  now: number,
  repeatEvery = 25,
  sample?: OverEpisodeSample,
): OverEpisodeUpdate | undefined {
  const state = episodes.get(sessionID)

  if (!overBudget) {
    if (!state) return undefined
    episodes.delete(sessionID)
    return {
      kind: "recovered",
      calls: state.calls,
      seconds: Math.max(0, Math.round((now - state.since) / 1000)),
      ...sampleFields(state),
    }
  }

  if (!state) {
    const created: OverEpisode = { since: now, calls: 1 }
    recordSample(created, sample)
    episodes.set(sessionID, created)
    return { kind: "first", calls: 1, seconds: 0, ...sampleFields(created) }
  }

  state.calls += 1
  recordSample(state, sample)
  const every = Math.max(1, Math.floor(repeatEvery))
  if (state.calls % every !== 0) return undefined
  return {
    kind: "repeat",
    calls: state.calls,
    seconds: Math.max(0, Math.round((now - state.since) / 1000)),
    ...sampleFields(state),
  }
}
