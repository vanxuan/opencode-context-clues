import assert from "node:assert/strict"
import { test } from "node:test"
import { estimateMessages, estimateTokens, fitContext } from "../src/budget.js"
import { parseOptions } from "../src/options.js"
import type { RequestMessage } from "../src/types.js"

function toolMessage(id: string, value: string): RequestMessage {
  return {
    role: "tool",
    content: [{ type: "tool-result", id, name: "shell", result: { type: "text", value } }],
  }
}

function denseFixture(repetitions = 1_200): string {
  const mapping = "AAAA,CAAC,CAAC,GAAG,CAAC,EAAE,CAAC,SAAS"
  const sources = Array.from({ length: 40 }, (_, index) => `"../../src/feature-${index}/module-${index}.ts"`)
  return `{"version":3,"file":"next-build.js","sources":[${sources.join(",")}],"mappings":"${Array.from({ length: repetitions }, () => mapping).join(";")}"}`
}

test("dense JSON/source-map output estimates lower chars per token than prose", () => {
  const prose = "This is ordinary markdown prose with short words, punctuation, and a few details. ".repeat(80)
  assert.equal(estimateTokens(prose, 4), Math.ceil(prose.length / 4))
  assert.equal(estimateTokens(prose, 4, 2.8), Math.ceil(prose.length / 4))

  const dense = denseFixture()
  assert.ok(dense.length > 20_000)
  const uniform = estimateTokens(dense, 4)
  const adaptive = estimateTokens(dense, 4, 2.8)
  assert.equal(uniform, Math.ceil(dense.length / 4))
  assert.equal(adaptive, Math.ceil(dense.length / 2.8))
  assert.ok(adaptive > uniform * 1.3)
})

test("ordinary code with punctuation uses the prose ratio", () => {
  const code = Array.from({ length: 120 }, (_, index) =>
    `  if ($order[${index}]->getState() !== 'pending') { $this->logger->debug("skip {$order->getId()}"); }`).join("\n")
  assert.ok(code.length > 8_000)
  assert.equal(estimateTokens(code, 4, 2.8), Math.ceil(code.length / 4))
})

test("denseCharsPerToken 0 disables density detection and a larger value never raises the ratio", () => {
  const dense = denseFixture()
  assert.equal(estimateTokens(dense, 4, 0), estimateTokens(dense, 4))
  assert.equal(estimateTokens(dense, 4, 5), estimateTokens(dense, 4))
})

test("message and tool-result estimation accept the dense ratio", () => {
  const dense = denseFixture()
  const messages = [toolMessage("old", dense)]
  const uniform = estimateMessages(messages, 4)
  const adaptive = estimateMessages(messages, 4, 2.8)
  assert.ok(adaptive > uniform)
  const result = estimateTokens({ type: "text", value: dense }, 4, 2.8)
  assert.ok(result > estimateTokens({ type: "text", value: dense }, 4))
})

test("a dense result that fit under uniform counting triggers truncation with density detection", () => {
  const dense = denseFixture(400)
  const messages: RequestMessage[] = [
    toolMessage("old", dense),
    { role: "user", content: [{ type: "text", text: "next step" }] },
  ]
  const base = {
    messages,
    availableTokens: 5_000,
    keepRecentMessages: 1,
    minToolResultTokens: 200,
    placeholderTokens: 64,
    truncateHeadroomRatio: 0.2,
    truncateHeadroomTokens: 40_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
  }
  const uniform = fitContext({ ...base, denseCharsPerToken: 0 })
  const adaptive = fitContext({ ...base, denseCharsPerToken: 2.8 })
  assert.equal(uniform.truncated, 0)
  assert.ok(adaptive.truncated > 0)
})

test("parseOptions reads estimator and ceiling-safety options", () => {
  const parsed = parseOptions({
    denseCharsPerToken: 2.5,
    softSafetyTokens: 4_096,
  })
  assert.equal(parsed.denseCharsPerToken, 2.5)
  assert.equal(parsed.softSafetyTokens, 4_096)
})

test("parseOptions defaults dense detection on and soft safety at zero", () => {
  const parsed = parseOptions({})
  assert.ok(parsed.denseCharsPerToken > 0)
  assert.ok(parsed.denseCharsPerToken < parsed.charsPerToken)
  assert.equal(parsed.softSafetyTokens, 0)
})
