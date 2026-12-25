import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createCompactionControllerState,
  recentToolRepetition,
  recordCompactionFailure,
  recordCompactionRequest,
  stepCompactionController,
  type CompactionSample,
} from "../src/controller.js"
import { indexToolCalls } from "../src/protect.js"
import type { RequestMessage } from "../src/types.js"

function sample(overrides: Partial<CompactionSample> = {}): CompactionSample {
  return {
    totalTokens: 1_000,
    ceiling: 10_000,
    messages: 10,
    now: 1_000,
    pressure: true,
    toolOnlyTurns: 0,
    repetitionRatio: 0,
    trimmed: 0,
    afterCalls: 10,
    loopAfterCalls: 5,
    loopToolTurns: 5,
    forecastCalls: 5,
    ...overrides,
  }
}

test("controller growth forecast shortens the pressure threshold near the ceiling", () => {
  const state = createCompactionControllerState()
  const first = stepCompactionController(state, sample({ totalTokens: 1_000 }))
  assert.equal(first.growthEma, 0)
  assert.equal(first.effectiveThreshold, 10)

  // Jump from 1k to 5k tokens seeds the EWMA at 4k, leaving ~1.25 calls to
  // the 10k ceiling, well inside the 5-call horizon.
  const second = stepCompactionController(state, sample({ totalTokens: 5_000, now: 2_000 }))
  assert.equal(second.growthEma, 4_000)
  assert.ok(second.forecastUrgency > 0.5, `forecastUrgency=${second.forecastUrgency}`)
  assert.ok(
    second.effectiveThreshold < second.baseThreshold,
    `${second.effectiveThreshold} should be below ${second.baseThreshold}`,
  )
  assert.ok((second.requestsToCeiling ?? 0) < 2)
})

test("controller ignores growth forecast when growth is flat", () => {
  const state = createCompactionControllerState()
  stepCompactionController(state, sample({ totalTokens: 9_000 }))
  const flat = stepCompactionController(state, sample({ totalTokens: 9_000, now: 2_000 }))
  assert.equal(flat.growthEma, 0)
  assert.equal(flat.forecastUrgency, 0)
  assert.equal(flat.effectiveThreshold, 10)
})

test("controller loop and repetition urgency lower the threshold for sustained tool-only runs", () => {
  const state = createCompactionControllerState()
  const decision = stepCompactionController(
    state,
    sample({
      toolOnlyTurns: 10,
      repetitionRatio: 0.8,
      loopToolTurns: 5,
      loopAfterCalls: 5,
      afterCalls: 20,
    }),
  )
  assert.equal(decision.loopSuspected, true)
  assert.equal(decision.baseThreshold, 5)
  assert.ok(decision.loopScore > 0.9, `loopScore=${decision.loopScore}`)
  assert.ok(decision.effectiveThreshold <= 3, `effective=${decision.effectiveThreshold}`)
})

test("controller keeps a two-call loop threshold at two to avoid same-call compaction", () => {
  const state = createCompactionControllerState()
  const decision = stepCompactionController(
    state,
    sample({
      toolOnlyTurns: 4,
      loopToolTurns: 2,
      loopAfterCalls: 2,
      afterCalls: 20,
    }),
  )
  assert.equal(decision.baseThreshold, 2)
  assert.equal(decision.effectiveThreshold, 2)
})

test("controller disables loop urgency when loop detection is off", () => {
  const state = createCompactionControllerState()
  const decision = stepCompactionController(
    state,
    sample({
      toolOnlyTurns: 20,
      repetitionRatio: 1,
      loopAfterCalls: 0,
      loopToolTurns: 0,
      afterCalls: 20,
    }),
  )
  assert.equal(decision.loopSuspected, false)
  assert.equal(decision.loopScore, 0)
  assert.equal(decision.effectiveThreshold, 20)
})

test("controller AIMD raises the threshold after successful compaction and lowers it on failure", () => {
  const state = createCompactionControllerState()
  stepCompactionController(state, sample({ totalTokens: 9_000 }))

  recordCompactionRequest(state, 100, 9_000, 1_000)
  const success = stepCompactionController(
    state,
    sample({ messages: 5, totalTokens: 1_000, now: 2_000 }),
  )
  assert.equal(success.compactionSucceeded, true)
  assert.ok(success.thresholdScale > 1, `scale=${success.thresholdScale}`)
  assert.ok(success.effectiveThreshold > 10)

  recordCompactionFailure(state)
  const failed = stepCompactionController(
    state,
    sample({ messages: 5, totalTokens: 1_000, now: 3_000, pressure: false }),
  )
  assert.ok(failed.thresholdScale < 1, `scale=${failed.thresholdScale}`)
  assert.ok(failed.effectiveThreshold < 10)
})

test("controller times out an unacknowledged compaction request and backs off", () => {
  const state = createCompactionControllerState()
  stepCompactionController(state, sample({ totalTokens: 9_000 }))
  recordCompactionRequest(state, 100, 9_000, 1_000)

  const timedOut = stepCompactionController(
    state,
    sample({ messages: 100, totalTokens: 9_000, now: 1_000 + 11 * 60_000 }),
  )
  assert.equal(timedOut.compactionTimedOut, true)
  assert.equal(timedOut.compactionSucceeded, false)
  assert.ok(timedOut.thresholdScale < 1, `scale=${timedOut.thresholdScale}`)
})

test("recentToolRepetition measures repeated call signatures in the recent window", () => {
  const call = (id: string, path: string): RequestMessage => ({
    role: "assistant",
    content: [{ type: "tool-call", id, name: "read", input: { path } }],
  })
  const messages: RequestMessage[] = [
    call("a", "/repo/a.ts"),
    call("b", "/repo/a.ts"),
    call("c", "/repo/a.ts"),
    call("d", "/repo/b.ts"),
  ]
  const ratio = recentToolRepetition(messages, indexToolCalls(messages), 8)
  assert.equal(ratio, 0.5)
  assert.equal(recentToolRepetition(messages.slice(0, 1), indexToolCalls(messages), 8), 0)
})
