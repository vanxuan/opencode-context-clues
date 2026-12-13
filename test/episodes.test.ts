import assert from "node:assert/strict"
import { test } from "node:test"
import { isLongEpisode, LONG_EPISODE_CALLS, LONG_EPISODE_SECONDS, trackOverBudget } from "../src/episodes.js"

test("trackOverBudget opens, repeats, and closes an episode", () => {
  const episodes = new Map<string, { since: number; calls: number }>()

  assert.deepEqual(trackOverBudget(episodes, "s1", true, 1_000, 3), {
    kind: "first",
    calls: 1,
    seconds: 0,
  })
  assert.equal(trackOverBudget(episodes, "s1", true, 2_000, 3), undefined)
  assert.deepEqual(trackOverBudget(episodes, "s1", true, 3_500, 3), {
    kind: "repeat",
    calls: 3,
    seconds: 3,
  })
  assert.deepEqual(trackOverBudget(episodes, "s1", false, 5_000, 3), {
    kind: "recovered",
    calls: 3,
    seconds: 4,
  })
  assert.equal(episodes.size, 0)
  assert.equal(trackOverBudget(episodes, "s1", false, 6_000, 3), undefined)
})

test("trackOverBudget keeps sessions independent", () => {
  const episodes = new Map<string, { since: number; calls: number }>()

  trackOverBudget(episodes, "s1", true, 1_000)
  assert.equal(trackOverBudget(episodes, "s2", true, 1_000)?.kind, "first")
  assert.equal(trackOverBudget(episodes, "s1", true, 2_000), undefined)
  assert.equal(episodes.get("s1")?.calls, 2)
  assert.equal(episodes.get("s2")?.calls, 1)
})

test("trackOverBudget keeps the last over-budget sample for recovery", () => {
  const episodes = new Map<string, { since: number; calls: number }>()

  assert.deepEqual(
    trackOverBudget(episodes, "s1", true, 1_000, 25, { totalTokens: 210_000, excessTokens: 10_000 }),
    { kind: "first", calls: 1, seconds: 0, lastTotalTokens: 210_000, lastExcessTokens: 10_000 },
  )
  assert.deepEqual(
    trackOverBudget(episodes, "s1", false, 3_000, 25, { totalTokens: 180_000, excessTokens: 0 }),
    { kind: "recovered", calls: 1, seconds: 2, lastTotalTokens: 210_000, lastExcessTokens: 10_000 },
  )
})

test("isLongEpisode flags sustained episodes but not the opening call", () => {
  assert.equal(isLongEpisode(0, 0), false)
  assert.equal(isLongEpisode(LONG_EPISODE_CALLS - 1, LONG_EPISODE_SECONDS - 1), false)
  assert.equal(isLongEpisode(LONG_EPISODE_CALLS, 0), true)
  assert.equal(isLongEpisode(0, LONG_EPISODE_SECONDS), true)
})

test("trackOverBudget never repeats more often than every call", () => {
  const episodes = new Map<string, { since: number; calls: number }>()
  trackOverBudget(episodes, "s1", true, 0, 0)
  assert.equal(trackOverBudget(episodes, "s1", true, 1_000, 0)?.kind, "repeat")
})
