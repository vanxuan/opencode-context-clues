import assert from "node:assert/strict"
import { test } from "node:test"
import { estimateMessages, fitContext } from "../src/budget.js"
import { resolveSoftWatermark } from "../src/watermark.js"
import type { RequestMessage, ToolResultValue } from "../src/types.js"

function toolMessage(id: string, name: string, value: unknown): RequestMessage {
  const result: ToolResultValue = { type: "text", value: String(value) }
  return {
    role: "tool",
    content: [{ type: "tool-result", id, name, result }],
  }
}

function callMessage(id: string, name: string, input: unknown): RequestMessage {
  return {
    role: "assistant",
    content: [{ type: "tool-call", id, name, input }],
  }
}

function textMessage(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

function reasoningMessage(text: string): RequestMessage {
  return { role: "assistant", content: [{ type: "reasoning", text }] }
}

function resultText(messages: RequestMessage[], index: number): string {
  const part = (messages[index]!.content as { result: { value: unknown } }[])[0]!
  return String(part.result.value)
}

function baseFit(messages: RequestMessage[], availableTokens: number, targetTokens?: number) {
  return {
    messages,
    availableTokens,
    ...(targetTokens !== undefined ? { targetTokens } : {}),
    keepRecentMessages: 1,
    keepRecentTokens: 0,
    minToolResultTokens: 10,
    placeholderTokens: 64,
    truncateHeadroomRatio: 0.2,
    truncateHeadroomTokens: 40_000,
    trimReasoning: "last-resort" as const,
    maxRecentToolResultTokens: 0,
    maxToolInputTokens: 0,
    stubOldToolInputs: false,
    smallResultLastResort: false,
    charsPerToken: 4,
    denseCharsPerToken: 2.8,
    truncateToolResults: true,
    deduplicate: false,
    toolCalls: new Map(),
    ledger: new Map(),
  }
}

test("resolveSoftWatermark computes a bounded burst and a low-water batch target", () => {
  const defaults = {
    softBurstRatio: 0.1,
    softBurstTokens: 25_000,
    truncateHeadroomRatio: 0.2,
    truncateHeadroomTokens: 40_000,
  }

  assert.deepEqual(resolveSoftWatermark(1_000, 200_000, defaults), {
    softCeilingTokens: 1_000,
    highWaterTokens: 1_100,
    lowWaterTokens: 800,
    burstTokens: 100,
    headroomTokens: 200,
  })

  // The token cap bounds the burst; the hard limit bounds it further.
  const capped = resolveSoftWatermark(1_000, 200_000, {
    ...defaults,
    softBurstRatio: 0.5,
    softBurstTokens: 300,
  })
  assert.equal(capped.burstTokens, 300)
  assert.equal(capped.highWaterTokens, 1_300)
  assert.equal(capped.lowWaterTokens, 800)

  const nearHard = resolveSoftWatermark(1_000, 1_050, defaults)
  assert.equal(nearHard.burstTokens, 50)
  assert.equal(nearHard.highWaterTokens, 1_050)
  assert.equal(nearHard.lowWaterTokens, 800)

  const aboveHard = resolveSoftWatermark(1_000, 900, defaults)
  assert.equal(aboveHard.softCeilingTokens, 900)
  assert.equal(aboveHard.burstTokens, 0)
  assert.equal(aboveHard.highWaterTokens, 900)
  assert.equal(aboveHard.headroomTokens, 180)
  assert.equal(aboveHard.lowWaterTokens, 720)

  const strict = resolveSoftWatermark(1_000, 200_000, {
    ...defaults,
    softBurstRatio: 0,
  })
  assert.equal(strict.burstTokens, 0)
  assert.equal(strict.highWaterTokens, 1_000)
  assert.equal(strict.lowWaterTokens, 800)
})

test("watermark batch trims to low water, then growth below high water is untouched", () => {
  const crossing: RequestMessage[] = [
    callMessage("old", "shell", { command: "cat big" }),
    toolMessage("old", "shell", "x".repeat(7_000)),
    textMessage("continue"),
  ]
  const crossingBefore = estimateMessages(crossing, 4)
  assert.ok(crossingBefore > 1_500, `expected crossing request to exceed high water, got ${crossingBefore}`)
  const trimmed = fitContext(baseFit(crossing, 1_500, 800))
  assert.equal(trimmed.truncated, 1)
  assert.match(resultText(crossing, 1), /context-clues/)
  assert.ok(trimmed.afterTokens <= 800, `expected afterTokens <= 800, got ${trimmed.afterTokens}`)
  assert.equal(trimmed.headroomTokens, 700)

  // Between low water (800) and high water (1500): hysteresis keeps it intact.
  const between: RequestMessage[] = [
    callMessage("new", "shell", { command: "cat mid" }),
    toolMessage("new", "shell", "y".repeat(4_000)),
    textMessage("continue"),
  ]
  const betweenBefore = estimateMessages(between, 4)
  assert.ok(betweenBefore > 800 && betweenBefore < 1_500, `got ${betweenBefore}`)
  const untouched = fitContext(baseFit(between, 1_500, 800))
  assert.equal(untouched.truncated, 0)
  assert.equal(untouched.afterTokens, betweenBefore)
  assert.equal(resultText(between, 1), "y".repeat(4_000))
})

test("watermark batch applies the low-water target to the reasoning pass as well", () => {
  const makeMessages = (): RequestMessage[] => [
    reasoningMessage("r".repeat(42_000)),
    toolMessage("old", "shell", "x".repeat(8_000)),
    textMessage("now"),
  ]
  const messages = makeMessages()
  const before = estimateMessages(messages, 4)
  assert.ok(before > 12_000, `got ${before}`)

  // Direct caller: old result truncation alone fits under availableTokens, so
  // the last-resort reasoning pass does not run.
  const direct = fitContext(baseFit(messages, 12_000))
  assert.equal(direct.truncated, 1)
  assert.equal(direct.reasoningTrimmed, 0)

  // Watermark batch: the same old result leaves the request above low water
  // (8_000), so the reasoning pass joins the batch.
  const batchMessages = makeMessages()
  const batch = fitContext(baseFit(batchMessages, 12_000, 8_000))
  assert.equal(batch.reasoningTrimmed, 1)
  assert.match(String((batchMessages[0]!.content as { text: string }[])[0]!.text), /reasoning omitted/)
})
