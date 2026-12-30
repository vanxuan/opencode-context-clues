import type { ContextMode, LogLevel, Options, ReasoningTrimMode, RetrievalMode, SoftCeilingMode } from "./types.js"

const DEFAULT_PROTECTED_TOOLS = Object.freeze([
  "task",
  "subagent",
  "skill",
  "todowrite",
  "todoread",
  "question",
  "compress",
  "batch",
  "plan_enter",
  "plan_exit",
  "write",
  "edit",
])

const DEFAULT_DEDUPE_TOOLS = Object.freeze(["read", "grep", "glob", "list"])

export const DEFAULT_OPTIONS: Options = Object.freeze({
  enabled: true,
  mode: "enforce",
  softCeilingMode: "enforce",
  softCeiling: 250_000,
  softCeilings: Object.freeze({}),
  outputReserve: 16_384,
  safetyTokens: 8_192,
  softSafetyTokens: 0,
  softBurstRatio: 0.10,
  softBurstTokens: 25_000,
  keepRecentMessages: 8,
  keepRecentTokens: 0,
  minToolResultTokens: 200,
  placeholderTokens: 64,
  truncateHeadroomRatio: 0.20,
  truncateHeadroomTokens: 40_000,
  trimReasoning: "off",
  maxRecentToolResultTokens: 0,
  maxToolInputTokens: 0,
  stubOldToolInputs: false,
  smallResultLastResort: false,
  autoCompactAfterCalls: 20,
  autoCompactLoopAfterCalls: 5,
  autoCompactLoopToolTurns: 5,
  autoCompactForecastCalls: 5,
  autoCompactCooldownSeconds: 300,
  autoCompactMaxCooldownSeconds: 3600,
  truncateToolResults: true,
  utilityEviction: true,
  deduplicate: true,
  dedupeTools: DEFAULT_DEDUPE_TOOLS,
  protectedTools: DEFAULT_PROTECTED_TOOLS,
  protectedFilePatterns: Object.freeze([]),
  retrievalMode: "shadow",
  retrievalMaxChunks: 300,
  retrievalMaxBytes: 1_000_000,
  retrievalMaxInjectTokens: 800,
  retrievalTopK: 4,
  retrievalMinScore: 6,
  retrievalExcludeCurrentPaths: true,
  retrievalIncludeDependencyPaths: false,
  retrievalMetaFilter: true,
  retrievalExtraStopwords: [],
  charsPerToken: 3.65,
  fixedCharsPerToken: 5.5,
  charsPerTokens: Object.freeze({}),
  denseCharsPerToken: 2.8,
  fallbackContextWindow: 0,
  logLevel: "error",
  logMaxBytes: 10_000_000,
})

const LOG_LEVELS: readonly LogLevel[] = ["silent", "error", "info", "debug"]
const MODES: readonly ContextMode[] = ["enforce", "observe"]
const SOFT_CEILING_MODES: readonly SoftCeilingMode[] = ["advisory", "enforce"]
const RETRIEVAL_MODES: readonly RetrievalMode[] = ["off", "shadow", "inject"]
const REASONING_TRIM_MODES: readonly ReasoningTrimMode[] = ["off", "last-resort"]

function boolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function trimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const result = value.trim()
  return result || undefined
}

function enumeration<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.find((choice) => choice === value) ?? fallback
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Integer within a sane bound, or the fallback. */
function integer(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback
}

/**
 * A list of unique, non-empty strings. An explicit array is authoritative, so
 * `[]` disables that rule set; a non-array falls back to the default.
 */
function stringList(value: unknown, fallback: readonly string[], max: number): readonly string[] {
  if (!Array.isArray(value)) return fallback

  const items = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)

  return Object.freeze([...new Set(items)].slice(0, max))
}

/** Finite decimal within a sane bound, or the fallback. */
function decimal(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : fallback
}

/** Dense text ratio: zero disables it, otherwise a bounded positive decimal. */
function denseRatio(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  if (value === 0) return 0
  return value >= 1 && value <= 20 ? value : fallback
}

/** Fixed-definition ratio: zero inherits the effective model ratio. */
function fixedRatio(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  if (value === 0) return 0
  return value >= 1 && value <= 20 ? value : fallback
}

/** Positive integer values keyed by trimmed name, bounded by entry count. */
function positiveNumberMap(value: unknown, maxEntries: number): Readonly<Record<string, number>> {
  const result: Record<string, number> = {}
  for (const [rawKey, rawValue] of Object.entries(record(value))) {
    const key = rawKey.trim()
    if (!key) continue
    const parsed = integer(rawValue, 0, 1, 2_000_000)
    if (parsed <= 0) continue
    result[key] = parsed
    if (Object.keys(result).length >= maxEntries) break
  }
  return Object.freeze(result)
}

/** Character-to-token ratios keyed by trimmed model name, bounded by entry count. */
function ratioMap(value: unknown, maxEntries: number): Readonly<Record<string, number>> {
  const result: Record<string, number> = {}
  for (const [rawKey, rawValue] of Object.entries(record(value))) {
    const key = rawKey.trim()
    if (!key) continue
    const parsed = decimal(rawValue, 0, 1, 20)
    if (parsed === 0) continue
    result[key] = parsed
    if (Object.keys(result).length >= maxEntries) break
  }
  return Object.freeze(result)
}

/** Resolve the soft ceiling for a model, preferring the most specific key. */
export function softCeilingFor(
  options: Pick<Options, "softCeiling" | "softCeilings">,
  providerID: string,
  modelID: string,
): number {
  return options.softCeilings[modelID]
    ?? options.softCeilings[`${providerID}/${modelID}`]
    ?? options.softCeiling
}

/** Resolve the character-to-token ratio for a model, preferring the most specific key. */
export function charsPerTokenFor(
  options: Pick<Options, "charsPerToken" | "charsPerTokens">,
  providerID: string,
  modelID: string,
): number {
  return options.charsPerTokens[modelID]
    ?? options.charsPerTokens[`${providerID}/${modelID}`]
    ?? options.charsPerToken
}

/** Resolve the fixed system/tool ratio; `0` inherits the effective model ratio. */
export function fixedCharsPerTokenFor(
  options: Pick<Options, "charsPerToken" | "charsPerTokens" | "fixedCharsPerToken">,
  providerID: string,
  modelID: string,
): number {
  return options.fixedCharsPerToken > 0
    ? options.fixedCharsPerToken
    : charsPerTokenFor(options, providerID, modelID)
}

/**
 * Resolve the effective request ceiling. The hard ceiling keeps the model's
 * response reserve and estimation safety tokens; the soft ceiling subtracts
 * its own optional safety margin before the two bounds are compared.
 */
export function resolveCeiling(
  input: number,
  providerID: string,
  modelID: string,
  options: Pick<
    Options,
    "softCeiling" | "softCeilings" | "outputReserve" | "safetyTokens" | "softSafetyTokens"
  > & { softCeilingMode?: SoftCeilingMode },
): { hardCeiling: number; selectedSoftCeiling: number; softCeiling: number; ceiling: number } {
  const hardCeiling = input - options.outputReserve - options.safetyTokens
  const selectedSoftCeiling = softCeilingFor(options, providerID, modelID)
  const softCeiling = Math.max(0, selectedSoftCeiling - options.softSafetyTokens)
  const softCeilingMode = options.softCeilingMode ?? "enforce"
  return {
    hardCeiling,
    selectedSoftCeiling,
    softCeiling,
    ceiling: softCeilingMode === "enforce" ? Math.min(softCeiling, hardCeiling) : hardCeiling,
  }
}

/** Narrow untrusted `ctx.options` into a complete, validated Options object. */
export function parseOptions(raw: unknown): Options {
  const input = record(raw)
  const logFile = trimmed(input.logFile)
  const maxOutputTokens = integer(input.maxOutputTokens, 0, 1, 1_000_000)

  return {
    enabled: boolean(input.enabled, DEFAULT_OPTIONS.enabled),
    mode: enumeration(input.mode, MODES, DEFAULT_OPTIONS.mode),
    softCeilingMode: enumeration(
      input.softCeilingMode,
      SOFT_CEILING_MODES,
      DEFAULT_OPTIONS.softCeilingMode,
    ),
    softCeiling: integer(input.softCeiling, DEFAULT_OPTIONS.softCeiling, 1, 2_000_000),
    softCeilings: positiveNumberMap(input.softCeilings, 100),
    outputReserve: integer(input.outputReserve, DEFAULT_OPTIONS.outputReserve, 0, 1_000_000),
    safetyTokens: integer(input.safetyTokens, DEFAULT_OPTIONS.safetyTokens, 0, 1_000_000),
    softSafetyTokens: integer(input.softSafetyTokens, DEFAULT_OPTIONS.softSafetyTokens, 0, 1_000_000),
    softBurstRatio: decimal(input.softBurstRatio, DEFAULT_OPTIONS.softBurstRatio, 0, 1),
    softBurstTokens: integer(input.softBurstTokens, DEFAULT_OPTIONS.softBurstTokens, 0, 2_000_000),
    keepRecentMessages: integer(input.keepRecentMessages, DEFAULT_OPTIONS.keepRecentMessages, 0, 1_000),
    keepRecentTokens: integer(input.keepRecentTokens, DEFAULT_OPTIONS.keepRecentTokens, 0, 2_000_000),
    minToolResultTokens: integer(input.minToolResultTokens, DEFAULT_OPTIONS.minToolResultTokens, 1, 100_000),
    placeholderTokens: integer(input.placeholderTokens, DEFAULT_OPTIONS.placeholderTokens, 16, 4_000),
    truncateHeadroomRatio: decimal(
      input.truncateHeadroomRatio,
      DEFAULT_OPTIONS.truncateHeadroomRatio,
      0,
      1,
    ),
    truncateHeadroomTokens: integer(
      input.truncateHeadroomTokens,
      DEFAULT_OPTIONS.truncateHeadroomTokens,
      0,
      2_000_000,
    ),
    trimReasoning: enumeration(input.trimReasoning, REASONING_TRIM_MODES, DEFAULT_OPTIONS.trimReasoning),
    maxRecentToolResultTokens: integer(
      input.maxRecentToolResultTokens,
      DEFAULT_OPTIONS.maxRecentToolResultTokens,
      0,
      2_000_000,
    ),
    maxToolInputTokens: integer(
      input.maxToolInputTokens,
      DEFAULT_OPTIONS.maxToolInputTokens,
      0,
      100_000,
    ),
    stubOldToolInputs: boolean(input.stubOldToolInputs, DEFAULT_OPTIONS.stubOldToolInputs),
    smallResultLastResort: boolean(
      input.smallResultLastResort,
      DEFAULT_OPTIONS.smallResultLastResort,
    ),
    autoCompactAfterCalls: integer(
      input.autoCompactAfterCalls,
      DEFAULT_OPTIONS.autoCompactAfterCalls,
      0,
      10_000,
    ),
    autoCompactLoopAfterCalls: integer(
      input.autoCompactLoopAfterCalls,
      DEFAULT_OPTIONS.autoCompactLoopAfterCalls,
      0,
      10_000,
    ),
    autoCompactLoopToolTurns: integer(
      input.autoCompactLoopToolTurns,
      DEFAULT_OPTIONS.autoCompactLoopToolTurns,
      0,
      1_000,
    ),
    autoCompactForecastCalls: integer(
      input.autoCompactForecastCalls,
      DEFAULT_OPTIONS.autoCompactForecastCalls,
      0,
      1_000,
    ),
    autoCompactCooldownSeconds: integer(
      input.autoCompactCooldownSeconds,
      DEFAULT_OPTIONS.autoCompactCooldownSeconds,
      0,
      86_400,
    ),
    autoCompactMaxCooldownSeconds: integer(
      input.autoCompactMaxCooldownSeconds,
      DEFAULT_OPTIONS.autoCompactMaxCooldownSeconds,
      0,
      86_400,
    ),
    truncateToolResults: boolean(input.truncateToolResults, DEFAULT_OPTIONS.truncateToolResults),
    utilityEviction: boolean(input.utilityEviction, DEFAULT_OPTIONS.utilityEviction),
    deduplicate: boolean(input.deduplicate, DEFAULT_OPTIONS.deduplicate),
    dedupeTools: stringList(input.dedupeTools, DEFAULT_OPTIONS.dedupeTools, 100),
    protectedTools: stringList(input.protectedTools, DEFAULT_OPTIONS.protectedTools, 100),
    protectedFilePatterns: stringList(
      input.protectedFilePatterns,
      DEFAULT_OPTIONS.protectedFilePatterns,
      100,
    ),
    retrievalMode: enumeration(input.retrievalMode, RETRIEVAL_MODES, DEFAULT_OPTIONS.retrievalMode),
    retrievalMaxChunks: integer(input.retrievalMaxChunks, DEFAULT_OPTIONS.retrievalMaxChunks, 0, 10_000),
    retrievalMaxBytes: integer(input.retrievalMaxBytes, DEFAULT_OPTIONS.retrievalMaxBytes, 0, 50_000_000),
    retrievalMaxInjectTokens: integer(
      input.retrievalMaxInjectTokens,
      DEFAULT_OPTIONS.retrievalMaxInjectTokens,
      0,
      10_000,
    ),
    retrievalTopK: integer(input.retrievalTopK, DEFAULT_OPTIONS.retrievalTopK, 1, 20),
    retrievalMinScore: decimal(input.retrievalMinScore, DEFAULT_OPTIONS.retrievalMinScore, 0, 100),
    retrievalExcludeCurrentPaths: boolean(
      input.retrievalExcludeCurrentPaths,
      DEFAULT_OPTIONS.retrievalExcludeCurrentPaths,
    ),
    retrievalIncludeDependencyPaths: boolean(
      input.retrievalIncludeDependencyPaths,
      DEFAULT_OPTIONS.retrievalIncludeDependencyPaths,
    ),
    retrievalMetaFilter: boolean(
      input.retrievalMetaFilter,
      DEFAULT_OPTIONS.retrievalMetaFilter,
    ),
    retrievalExtraStopwords: stringList(
      input.retrievalExtraStopwords,
      DEFAULT_OPTIONS.retrievalExtraStopwords,
      64,
    ),
    charsPerToken: decimal(input.charsPerToken, DEFAULT_OPTIONS.charsPerToken, 1, 20),
    fixedCharsPerToken: fixedRatio(
      input.fixedCharsPerToken,
      DEFAULT_OPTIONS.fixedCharsPerToken,
    ),
    charsPerTokens: ratioMap(input.charsPerTokens, 100),
    denseCharsPerToken: denseRatio(input.denseCharsPerToken, DEFAULT_OPTIONS.denseCharsPerToken),
    fallbackContextWindow: integer(input.fallbackContextWindow, DEFAULT_OPTIONS.fallbackContextWindow, 0, 10_000_000),
    logLevel: enumeration(input.logLevel, LOG_LEVELS, DEFAULT_OPTIONS.logLevel),
    logMaxBytes: integer(input.logMaxBytes, DEFAULT_OPTIONS.logMaxBytes, 0, 100_000_000),
    ...(maxOutputTokens > 0 ? { maxOutputTokens } : {}),
    ...(logFile ? { logFile } : {}),
  }
}
