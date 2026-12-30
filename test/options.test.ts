import assert from "node:assert/strict"
import { test } from "node:test"
import {
  charsPerTokenFor,
  DEFAULT_OPTIONS,
  fixedCharsPerTokenFor,
  parseOptions,
  resolveCeiling,
  softCeilingFor,
} from "../src/options.js"

test("parseOptions returns defaults for absent or malformed input", () => {
  assert.deepEqual(parseOptions(undefined), DEFAULT_OPTIONS)
  assert.deepEqual(parseOptions(null), DEFAULT_OPTIONS)
  assert.deepEqual(parseOptions([]), DEFAULT_OPTIONS)
  assert.deepEqual(parseOptions("nope"), DEFAULT_OPTIONS)
})

test("parseOptions keeps valid values", () => {
  const parsed = parseOptions({
    enabled: false,
    mode: "observe",
    softCeilingMode: "enforce",
    softCeiling: 120_000,
    softCeilings: { "deepseek-v4.1-flash": 200_000, "opencode-go/kimi-k3": 180_000 },
    outputReserve: 8_000,
    safetyTokens: 4_000,
    softSafetyTokens: 0,
    softBurstRatio: 0.25,
    softBurstTokens: 1_234,
    keepRecentMessages: 4,
    keepRecentTokens: 45_000,
    minToolResultTokens: 100,
    placeholderTokens: 80,
    truncateHeadroomRatio: 0.5,
    truncateHeadroomTokens: 100_000,
    trimReasoning: "last-resort",
    maxRecentToolResultTokens: 50_000,
    maxToolInputTokens: 2_000,
    stubOldToolInputs: false,
    smallResultLastResort: true,
    autoCompactForecastCalls: 7,
    truncateToolResults: false,
    utilityEviction: false,
    deduplicate: false,
    dedupeTools: [" read ", "", "read", "glob"],
    protectedTools: ["task", 5, "skill"],
    protectedFilePatterns: ["**/*.md"],
    retrievalMode: "shadow",
    retrievalMaxChunks: 250,
    retrievalMaxBytes: 500_000,
    retrievalMaxInjectTokens: 900,
    retrievalTopK: 3,
    retrievalMinScore: 2,
    retrievalExcludeCurrentPaths: false,
    retrievalIncludeDependencyPaths: false,
    retrievalMetaFilter: true,
    retrievalExtraStopwords: [],
    maxOutputTokens: 8_192,
    charsPerToken: 3.5,
    fixedCharsPerToken: 5.2,
    charsPerTokens: { "big-pickle": 6.7, " opencode/kimi-k3 ": 5.5 },
    denseCharsPerToken: 2.8,
    fallbackContextWindow: 200_000,
    logLevel: "debug",
    logFile: " /tmp/context-clues.log ",
    logMaxBytes: 5_000_000,
  })

  assert.deepEqual(parsed, {
    enabled: false,
    mode: "observe",
    softCeilingMode: "enforce",
    softCeiling: 120_000,
    softCeilings: { "deepseek-v4.1-flash": 200_000, "opencode-go/kimi-k3": 180_000 },
    outputReserve: 8_000,
    safetyTokens: 4_000,
    softSafetyTokens: 0,
    softBurstRatio: 0.25,
    softBurstTokens: 1_234,
    keepRecentMessages: 4,
    keepRecentTokens: 45_000,
    minToolResultTokens: 100,
    placeholderTokens: 80,
    truncateHeadroomRatio: 0.5,
    truncateHeadroomTokens: 100_000,
    trimReasoning: "last-resort",
    maxRecentToolResultTokens: 50_000,
    maxToolInputTokens: 2_000,
    stubOldToolInputs: false,
    smallResultLastResort: true,
    autoCompactAfterCalls: 20,
    autoCompactLoopAfterCalls: 5,
    autoCompactLoopToolTurns: 5,
    autoCompactForecastCalls: 7,
    autoCompactCooldownSeconds: 300,
    autoCompactMaxCooldownSeconds: 3600,
    truncateToolResults: false,
    utilityEviction: false,
    deduplicate: false,
    dedupeTools: ["read", "glob"],
    protectedTools: ["task", "skill"],
    protectedFilePatterns: ["**/*.md"],
    retrievalMode: "shadow",
    retrievalMaxChunks: 250,
    retrievalMaxBytes: 500_000,
    retrievalMaxInjectTokens: 900,
    retrievalTopK: 3,
    retrievalMinScore: 2,
    retrievalExcludeCurrentPaths: false,
    retrievalIncludeDependencyPaths: false,
    retrievalMetaFilter: true,
    retrievalExtraStopwords: [],
    maxOutputTokens: 8_192,
    charsPerToken: 3.5,
    fixedCharsPerToken: 5.2,
    charsPerTokens: { "big-pickle": 6.7, "opencode/kimi-k3": 5.5 },
    denseCharsPerToken: 2.8,
    fallbackContextWindow: 200_000,
    logLevel: "debug",
    logFile: "/tmp/context-clues.log",
    logMaxBytes: 5_000_000,
  })
})

test("parseOptions falls back field by field on invalid values", () => {
  const parsed = parseOptions({
    enabled: "yes",
    mode: "sometimes",
    softCeiling: 0,
    softCeilings: "nope",
    outputReserve: -1,
    safetyTokens: "many",
    keepRecentMessages: -1,
    keepRecentTokens: -1,
    minToolResultTokens: 0,
    placeholderTokens: 0,
    truncateHeadroomRatio: 2,
    truncateHeadroomTokens: -1,
    trimReasoning: "always",
    maxRecentToolResultTokens: -1,
    maxToolInputTokens: -1,
    smallResultLastResort: "yes",
    truncateToolResults: 1,
    deduplicate: "no",
    dedupeTools: "read",
    protectedTools: {},
    protectedFilePatterns: 5,
    retrievalMode: "sometimes",
    retrievalMaxChunks: -1,
    retrievalMaxBytes: "many",
    retrievalMaxInjectTokens: -1,
    retrievalTopK: 0,
    retrievalMinScore: -1,
    retrievalExcludeCurrentPaths: "yes",
    maxOutputTokens: 0,
    charsPerToken: 0,
    fixedCharsPerToken: 0.5,
    charsPerTokens: "nope",
    fallbackContextWindow: -1,
    logLevel: "verbose",
    logFile: 5,
    logMaxBytes: -1,
  })

  assert.equal(parsed.enabled, DEFAULT_OPTIONS.enabled)
  assert.equal(parsed.mode, DEFAULT_OPTIONS.mode)
  assert.equal(parsed.softCeiling, DEFAULT_OPTIONS.softCeiling)
  assert.deepEqual(parsed.softCeilings, DEFAULT_OPTIONS.softCeilings)
  assert.equal(parsed.outputReserve, DEFAULT_OPTIONS.outputReserve)
  assert.equal(parsed.safetyTokens, DEFAULT_OPTIONS.safetyTokens)
  assert.equal(parsed.keepRecentMessages, DEFAULT_OPTIONS.keepRecentMessages)
  assert.equal(parsed.keepRecentTokens, DEFAULT_OPTIONS.keepRecentTokens)
  assert.equal(parsed.minToolResultTokens, DEFAULT_OPTIONS.minToolResultTokens)
  assert.equal(parsed.placeholderTokens, DEFAULT_OPTIONS.placeholderTokens)
  assert.equal(parsed.truncateHeadroomRatio, DEFAULT_OPTIONS.truncateHeadroomRatio)
  assert.equal(parsed.truncateHeadroomTokens, DEFAULT_OPTIONS.truncateHeadroomTokens)
  assert.equal(parsed.trimReasoning, DEFAULT_OPTIONS.trimReasoning)
  assert.equal(parsed.maxRecentToolResultTokens, DEFAULT_OPTIONS.maxRecentToolResultTokens)
  assert.equal(parsed.maxToolInputTokens, DEFAULT_OPTIONS.maxToolInputTokens)
  assert.equal(parsed.smallResultLastResort, DEFAULT_OPTIONS.smallResultLastResort)
  assert.equal(parsed.autoCompactAfterCalls, DEFAULT_OPTIONS.autoCompactAfterCalls)
  assert.equal(parsed.autoCompactCooldownSeconds, DEFAULT_OPTIONS.autoCompactCooldownSeconds)
  assert.equal(parsed.truncateToolResults, DEFAULT_OPTIONS.truncateToolResults)
  assert.equal(parsed.deduplicate, DEFAULT_OPTIONS.deduplicate)
  assert.deepEqual(parsed.dedupeTools, DEFAULT_OPTIONS.dedupeTools)
  assert.deepEqual(parsed.protectedTools, DEFAULT_OPTIONS.protectedTools)
  assert.deepEqual(parsed.protectedFilePatterns, DEFAULT_OPTIONS.protectedFilePatterns)
  assert.equal(parsed.retrievalMode, DEFAULT_OPTIONS.retrievalMode)
  assert.equal(parsed.retrievalMaxChunks, DEFAULT_OPTIONS.retrievalMaxChunks)
  assert.equal(parsed.retrievalMaxBytes, DEFAULT_OPTIONS.retrievalMaxBytes)
  assert.equal(parsed.retrievalMaxInjectTokens, DEFAULT_OPTIONS.retrievalMaxInjectTokens)
  assert.equal(parsed.retrievalTopK, DEFAULT_OPTIONS.retrievalTopK)
  assert.equal(parsed.retrievalMinScore, DEFAULT_OPTIONS.retrievalMinScore)
  assert.equal(parsed.retrievalExcludeCurrentPaths, DEFAULT_OPTIONS.retrievalExcludeCurrentPaths)
  assert.equal(parsed.maxOutputTokens, undefined)
  assert.equal(parsed.charsPerToken, DEFAULT_OPTIONS.charsPerToken)
  assert.equal(parsed.fixedCharsPerToken, DEFAULT_OPTIONS.fixedCharsPerToken)
  assert.deepEqual(parsed.charsPerTokens, DEFAULT_OPTIONS.charsPerTokens)
  assert.equal(parsed.fallbackContextWindow, DEFAULT_OPTIONS.fallbackContextWindow)
  assert.equal(parsed.logLevel, DEFAULT_OPTIONS.logLevel)
  assert.equal(parsed.logFile, undefined)
  assert.equal(parsed.logMaxBytes, DEFAULT_OPTIONS.logMaxBytes)
})

test("parseOptions treats an explicit empty list as authoritative", () => {
  const parsed = parseOptions({
    dedupeTools: [],
    protectedTools: [],
    protectedFilePatterns: [],
  })

  assert.deepEqual(parsed.dedupeTools, [])
  assert.deepEqual(parsed.protectedTools, [])
  assert.deepEqual(parsed.protectedFilePatterns, [])
  assert.equal(parseOptions({ protectedTools: ["", "  "] }).protectedTools.length, 0)
})

test("parseOptions defaults retrieval to shadow", () => {
  assert.equal(DEFAULT_OPTIONS.retrievalMode, "shadow")
  assert.equal(parseOptions({}).retrievalMode, "shadow")
  assert.equal(parseOptions({ retrievalMode: "off" }).retrievalMode, "off")
  assert.equal(parseOptions({ retrievalMode: "inject" }).retrievalMode, "inject")
  assert.equal(parseOptions({ retrievalMode: "always" }).retrievalMode, "shadow")
  assert.equal(DEFAULT_OPTIONS.retrievalMinScore, 6)
  assert.equal(parseOptions({}).retrievalMinScore, 6)
  assert.equal(DEFAULT_OPTIONS.retrievalMaxInjectTokens, 800)
  assert.equal(parseOptions({}).retrievalMaxInjectTokens, 800)
  assert.equal(parseOptions({ retrievalMaxInjectTokens: 700 }).retrievalMaxInjectTokens, 700)
  assert.equal(parseOptions({ retrievalMaxInjectTokens: 0 }).retrievalMaxInjectTokens, 0)
  assert.equal(parseOptions({ retrievalMaxInjectTokens: 10_000 }).retrievalMaxInjectTokens, 10_000)
  assert.equal(
    parseOptions({ retrievalMaxInjectTokens: 10_001 }).retrievalMaxInjectTokens,
    DEFAULT_OPTIONS.retrievalMaxInjectTokens,
  )
  assert.equal(
    parseOptions({ retrievalMaxInjectTokens: 1.5 }).retrievalMaxInjectTokens,
    DEFAULT_OPTIONS.retrievalMaxInjectTokens,
  )
})

test("parseOptions defaults softCeiling to 250000", () => {
  assert.equal(DEFAULT_OPTIONS.softCeiling, 250_000)
  assert.equal(parseOptions({}).softCeiling, 250_000)
})

test("parseOptions defaults enforce algorithms", () => {
  assert.equal(DEFAULT_OPTIONS.softBurstRatio, 0.1)
  assert.equal(DEFAULT_OPTIONS.softBurstTokens, 25_000)
  assert.equal(DEFAULT_OPTIONS.autoCompactForecastCalls, 5)
  assert.equal(DEFAULT_OPTIONS.utilityEviction, true)
})

test("parseOptions accepts every mode and bounds numeric fields", () => {
  for (const mode of ["enforce", "observe"] as const) {
    assert.equal(parseOptions({ mode }).mode, mode)
  }
  for (const mode of ["off", "shadow", "inject"] as const) {
    assert.equal(parseOptions({ retrievalMode: mode }).retrievalMode, mode)
  }
  for (const mode of ["off", "last-resort"] as const) {
    assert.equal(parseOptions({ trimReasoning: mode }).trimReasoning, mode)
  }
  for (const mode of ["advisory", "enforce"] as const) {
    assert.equal(parseOptions({ softCeilingMode: mode }).softCeilingMode, mode)
  }
  assert.equal(parseOptions({ softCeilingMode: "nope" }).softCeilingMode, "enforce")
  assert.equal(DEFAULT_OPTIONS.softCeilingMode, "enforce")
  assert.equal(parseOptions({ softCeilingMode: "advisory" }).softCeilingMode, "advisory")
  assert.equal(parseOptions({ softCeiling: 2_000_000 }).softCeiling, 2_000_000)
  assert.equal(parseOptions({ softCeiling: 2_000_001 }).softCeiling, DEFAULT_OPTIONS.softCeiling)
  assert.equal(parseOptions({ placeholderTokens: 16 }).placeholderTokens, 16)
  assert.equal(parseOptions({ placeholderTokens: 4_000 }).placeholderTokens, 4_000)
  assert.equal(parseOptions({ placeholderTokens: 4_001 }).placeholderTokens, DEFAULT_OPTIONS.placeholderTokens)
  assert.equal(parseOptions({ truncateHeadroomRatio: 0 }).truncateHeadroomRatio, 0)
  assert.equal(parseOptions({ truncateHeadroomRatio: 1 }).truncateHeadroomRatio, 1)
  assert.equal(parseOptions({ truncateHeadroomRatio: 1.01 }).truncateHeadroomRatio, DEFAULT_OPTIONS.truncateHeadroomRatio)
  assert.equal(parseOptions({ truncateHeadroomTokens: 0 }).truncateHeadroomTokens, 0)
  assert.equal(parseOptions({ truncateHeadroomTokens: 2_000_000 }).truncateHeadroomTokens, 2_000_000)
  assert.equal(parseOptions({ truncateHeadroomTokens: 2_000_001 }).truncateHeadroomTokens, DEFAULT_OPTIONS.truncateHeadroomTokens)
  assert.equal(parseOptions({ maxRecentToolResultTokens: 0 }).maxRecentToolResultTokens, 0)
  assert.equal(parseOptions({ maxRecentToolResultTokens: 2_000_000 }).maxRecentToolResultTokens, 2_000_000)
  assert.equal(parseOptions({ autoCompactAfterCalls: 0 }).autoCompactAfterCalls, 0)
  assert.equal(parseOptions({ autoCompactAfterCalls: 10_000 }).autoCompactAfterCalls, 10_000)
  assert.equal(parseOptions({ autoCompactAfterCalls: 10_001 }).autoCompactAfterCalls, DEFAULT_OPTIONS.autoCompactAfterCalls)
  assert.equal(parseOptions({ autoCompactCooldownSeconds: 0 }).autoCompactCooldownSeconds, 0)
  assert.equal(parseOptions({ autoCompactCooldownSeconds: 86_400 }).autoCompactCooldownSeconds, 86_400)
  assert.equal(parseOptions({ autoCompactCooldownSeconds: 86_401 }).autoCompactCooldownSeconds, DEFAULT_OPTIONS.autoCompactCooldownSeconds)
  assert.equal(parseOptions({ logMaxBytes: 0 }).logMaxBytes, 0)
  assert.equal(parseOptions({ keepRecentMessages: 1_000 }).keepRecentMessages, 1_000)
  assert.equal(parseOptions({ keepRecentMessages: 1_001 }).keepRecentMessages, DEFAULT_OPTIONS.keepRecentMessages)
  assert.equal(parseOptions({ keepRecentTokens: 0 }).keepRecentTokens, 0)
  assert.equal(parseOptions({ keepRecentTokens: 60_000 }).keepRecentTokens, 60_000)
  assert.equal(parseOptions({ keepRecentTokens: 2_000_001 }).keepRecentTokens, DEFAULT_OPTIONS.keepRecentTokens)
  assert.equal(parseOptions({ charsPerToken: 20 }).charsPerToken, 20)
  assert.equal(parseOptions({ charsPerToken: 20.1 }).charsPerToken, DEFAULT_OPTIONS.charsPerToken)
  assert.equal(parseOptions({ fixedCharsPerToken: 0 }).fixedCharsPerToken, 0)
  assert.equal(parseOptions({ fixedCharsPerToken: 20 }).fixedCharsPerToken, 20)
  assert.equal(parseOptions({ fixedCharsPerToken: 20.1 }).fixedCharsPerToken, DEFAULT_OPTIONS.fixedCharsPerToken)
  assert.equal(parseOptions({ fixedCharsPerToken: -1 }).fixedCharsPerToken, DEFAULT_OPTIONS.fixedCharsPerToken)
  assert.equal(parseOptions({ retrievalMaxChunks: 0 }).retrievalMaxChunks, 0)
  assert.equal(parseOptions({ retrievalMaxChunks: 10_001 }).retrievalMaxChunks, DEFAULT_OPTIONS.retrievalMaxChunks)
  assert.equal(parseOptions({ retrievalMaxBytes: 0 }).retrievalMaxBytes, 0)
  assert.equal(parseOptions({ retrievalTopK: 20 }).retrievalTopK, 20)
  assert.equal(parseOptions({ retrievalTopK: 21 }).retrievalTopK, DEFAULT_OPTIONS.retrievalTopK)
  assert.equal(parseOptions({ retrievalMinScore: 0 }).retrievalMinScore, 0)
})

test("parseOptions omits empty optional fields", () => {
  const parsed = parseOptions({ logFile: "" })
  assert.equal("logFile" in parsed, false)
  assert.equal("maxOutputTokens" in parsed, false)
})

test("parseOptions ignores the removed settingsFile option", () => {
  const parsed = parseOptions({ settingsFile: ".opencode/context-clues.json" })
  assert.equal("settingsFile" in parsed, false)
})

test("parseOptions keeps automatic compaction settings", () => {
  const parsed = parseOptions({ autoCompactAfterCalls: 5, autoCompactCooldownSeconds: 0 })
  assert.equal(parsed.autoCompactAfterCalls, 5)
  assert.equal(parsed.autoCompactCooldownSeconds, 0)
})

test("resolveCeiling enforces the soft ceiling by default and supports advisory", () => {
  const options = {
    softCeiling: 200_000,
    softCeilings: {},
    outputReserve: 16_384,
    safetyTokens: 8_192,
    softSafetyTokens: 8_192,
  }
  assert.deepEqual(resolveCeiling(1_000_000, "opencode-go", "deepseek", options), {
    hardCeiling: 975_424,
    selectedSoftCeiling: 200_000,
    softCeiling: 191_808,
    ceiling: 191_808,
  })
  // Explicit advisory mode reports the soft target but enforces only the hard limit.
  assert.equal(
    resolveCeiling(1_000_000, "opencode-go", "deepseek", { ...options, softCeilingMode: "advisory" }).ceiling,
    975_424,
  )
  // Both modes cap at the hard limit for smaller models.
  assert.equal(resolveCeiling(120_000, "opencode-go", "deepseek", options).ceiling, 95_424)
  assert.equal(
    resolveCeiling(120_000, "opencode-go", "deepseek", { ...options, softCeilingMode: "advisory" }).ceiling,
    95_424,
  )
})

test("resolveCeiling subtracts softSafetyTokens only from the soft bound", () => {
  const options = {
    softCeiling: 200_000,
    softCeilings: {},
    outputReserve: 16_384,
    safetyTokens: 8_192,
    softSafetyTokens: 8_192,
    softCeilingMode: "enforce" as const,
  }
  assert.deepEqual(resolveCeiling(1_000_000, "opencode-go", "deepseek", options), {
    hardCeiling: 975_424,
    selectedSoftCeiling: 200_000,
    softCeiling: 191_808,
    ceiling: 191_808,
  })
  assert.equal(resolveCeiling(1_000_000, "opencode-go", "deepseek", { ...options, softSafetyTokens: 0 }).ceiling, 200_000)
  assert.equal(resolveCeiling(500_000, "opencode-go", "deepseek", options).ceiling, 191_808)
  assert.equal(resolveCeiling(120_000, "opencode-go", "deepseek", options).ceiling, 95_424)
  assert.equal(resolveCeiling(50_000, "opencode-go", "deepseek", options).ceiling, 25_424)
  assert.equal(resolveCeiling(100_000, "opencode-go", "deepseek", { ...options, softSafetyTokens: 500_000 }).ceiling, 0)
})

test("charsPerTokens parses bounded ratios and charsPerTokenFor prefers the model id", () => {
  const options = parseOptions({
    charsPerToken: 4,
    charsPerTokens: {
      "deepseek-v4.1-flash": 5.2,
      "opencode/big-pickle": 6.7,
      " big-pickle ": 6.5,
      "  ": 9,
      zero: 0,
      low: 0.5,
      high: 20.1,
      text: "5",
    },
  })

  assert.deepEqual(options.charsPerTokens, {
    "deepseek-v4.1-flash": 5.2,
    "opencode/big-pickle": 6.7,
    "big-pickle": 6.5,
  })
  // Exact model id wins even over a provider-qualified key for another provider.
  assert.equal(charsPerTokenFor(options, "opencode", "big-pickle"), 6.5)
  assert.equal(charsPerTokenFor(options, "other", "deepseek-v4.1-flash"), 5.2)
  assert.equal(charsPerTokenFor(options, "opencode", "unknown"), 4)
  assert.equal(charsPerTokenFor(parseOptions({ charsPerTokens: { "opencode/other": 5.5 } }), "opencode", "other"), 5.5)
  assert.equal(DEFAULT_OPTIONS.charsPerToken, 3.65)
  assert.equal(DEFAULT_OPTIONS.fixedCharsPerToken, 5.5)
  assert.equal(fixedCharsPerTokenFor(options, "opencode", "unknown"), 5.5)
  const inherited = parseOptions({
    charsPerToken: 4,
    fixedCharsPerToken: 0,
    charsPerTokens: { "opencode/big-pickle": 6.7 },
  })
  assert.equal(fixedCharsPerTokenFor(inherited, "opencode", "big-pickle"), 6.7)
  assert.equal(fixedCharsPerTokenFor(inherited, "other", "model"), 4)
})

test("softCeilingFor prefers the model id, then provider/model, then the global value", () => {
  const options = parseOptions({
    softCeiling: 150_000,
    softCeilings: {
      "deepseek-v4.1-flash": 200_000,
      "opencode-go/kimi-k3": 180_000,
      "  ": 999_999,
      zero: 0,
    },
  })

  assert.equal(softCeilingFor(options, "opencode-go", "deepseek-v4.1-flash"), 200_000)
  assert.equal(softCeilingFor(options, "opencode-go", "kimi-k3"), 180_000)
  assert.equal(softCeilingFor(options, "other", "unknown"), 150_000)
  assert.deepEqual(options.softCeilings, {
    "deepseek-v4.1-flash": 200_000,
    "opencode-go/kimi-k3": 180_000,
  })
})
