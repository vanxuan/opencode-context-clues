import type { RequestMessage } from "./types.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function partsOf(content: unknown): unknown[] {
  return Array.isArray(content) ? content : []
}

function isToolResultMessage(message: RequestMessage): boolean {
  if (message.role === "tool") return true
  return partsOf(message.content).some((part) => isRecord(part) && part.type === "tool-result")
}

function assistantToolOnly(message: RequestMessage): boolean {
  let hasCall = false
  let hasText = false
  for (const part of partsOf(message.content)) {
    if (!isRecord(part)) continue
    if (part.type === "tool-call") hasCall = true
    if (
      part.type === "text"
      && typeof part.text === "string"
      && part.text.trim().length > 0
    ) {
      hasText = true
    }
  }
  return hasCall && !hasText
}

/**
 * Count consecutive assistant messages at the end of the history that contain
 * tool calls and no text. Tool results and system/injected messages are
 * skipped; a user prompt or an assistant text reply ends the run. A long run
 * is the SWA-557 signature: 426 assistant turns with zero text and no task
 * boundary for the host to compact at.
 */
export function trailingToolOnlyTurns(messages: readonly RequestMessage[]): number {
  let turns = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue
    if (message.role === "system" || message.role === "synthetic") continue
    if (isToolResultMessage(message)) continue
    if (message.role === "assistant") {
      if (assistantToolOnly(message)) {
        turns += 1
        continue
      }
      break
    }
    break
  }
  return turns
}

/**
 * Consecutive model calls under budget pressure. In advisory mode pressure is
 * the post-trim over-budget state; in enforce mode it also includes a request
 * that entered above the effective ceiling and was trimmed back under it.
 */
export interface PressureEpisode {
  since: number
  calls: number
}

/** Update the per-session pressure streak. Returns undefined once pressure clears. */
export function trackPressureEpisode(
  episodes: Map<string, PressureEpisode>,
  sessionID: string,
  underPressure: boolean,
  now: number,
): PressureEpisode | undefined {
  if (!underPressure) {
    episodes.delete(sessionID)
    return undefined
  }
  const existing = episodes.get(sessionID)
  if (existing) {
    existing.calls += 1
    return existing
  }
  const created: PressureEpisode = { since: now, calls: 1 }
  episodes.set(sessionID, created)
  return created
}

/**
 * Cooldown before the next automatic compaction attempt. `attemptsMade` is
 * the number of attempts already issued for this session; the first retry
 * waits the base cooldown, then doubles up to `maxSeconds`.
 */
export function autoCompactCooldownMs(
  baseSeconds: number,
  attemptsMade: number,
  maxSeconds: number,
): number {
  if (!(baseSeconds > 0) || attemptsMade <= 0) return 0
  const base = baseSeconds * 1000
  const cap = Math.max(base, maxSeconds * 1000)
  const exponent = Math.min(30, attemptsMade - 1)
  return Math.min(cap, base * 2 ** exponent)
}
