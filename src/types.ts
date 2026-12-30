export type LogLevel = "silent" | "error" | "info" | "debug"

/** `enforce` mutates the outgoing request; `observe` only logs measurements. */
export type ContextMode = "enforce" | "observe"
export type SoftCeilingMode = "advisory" | "enforce"

/**
 * `off` disables retrieval. `shadow` captures and ranks pruned output at debug
 * level without changing the request. `inject` explicitly opts in to appending
 * a bounded evidence block when the request is under budget pressure.
 */
export type RetrievalMode = "off" | "shadow" | "inject"

/**
 * When old reasoning may be replaced with a short marker. `last-resort` runs
 * after eligible old tool results when those can fit the request, and runs
 * before them when even rewriting every eligible old result could not fit it.
 */
export type ReasoningTrimMode = "off" | "last-resort"

/** Options accepted under this plugin's entry in `opencode.jsonc`. */
export interface Options {
  /** Register the per-call context hook. */
  readonly enabled: boolean
  /** Whether budget violations are enforced or only reported. */
  readonly mode: ContextMode
  /**
   * `enforce` (default) trims down to the soft ceiling watermark with a bounded
   * burst and treats a request that entered above it as budget pressure for
   * automatic compaction, so trimming cannot hide a long tool-only run forever.
   * `advisory` logs the soft ceiling as a target but enforces only the hard
   * model limit, preserving context for agent effectiveness.
   */
  readonly softCeilingMode: SoftCeilingMode
  /** Soft ceiling for the whole outgoing request, in estimated tokens. */
  readonly softCeiling: number
  /**
   * Per-model overrides for `softCeiling`, keyed by model id or
   * `providerID/modelID`. An exact model id wins over the provider-qualified
   * key, which wins over `softCeiling`.
   */
  readonly softCeilings: Readonly<Record<string, number>>
  /** Tokens reserved for the model's response. */
  readonly outputReserve: number
  /** Extra room kept free for token-estimation error and provider overhead. */
  readonly safetyTokens: number
  /**
   * Extra margin subtracted from the selected soft ceiling before comparing it
   * with the hard ceiling. Zero disables the soft-ceiling safety margin.
   */
  readonly softSafetyTokens: number
  /**
   * In enforce mode, share of the soft message budget that may be used as a
   * bounded burst above the soft ceiling before trimming starts. The burst is
   * capped by `softBurstTokens` and never exceeds the hard limit. Zero makes
   * enforcement strict at the soft ceiling.
   */
  readonly softBurstRatio: number
  /** Cap on the soft-ceiling burst, in estimated tokens. Zero disables burst. */
  readonly softBurstTokens: number
  /** Newest messages that are never truncated. */
  readonly keepRecentMessages: number
  /**
   * Token budget for the protected tail. Zero disables the budget and keeps
   * the count-only semantics. When set, the newest message always stays, and
   * older messages join the tail only while both limits allow.
   */
  readonly keepRecentTokens: number
  /** Tool results at or below this estimate are left alone. */
  readonly minToolResultTokens: number
  /** Target size of a truncation placeholder, in estimated tokens. */
  readonly placeholderTokens: number
  /**
   * Share of the available budget left as headroom after a truncation batch.
   * Default 0.2 (capped by `truncateHeadroomTokens`). Larger values rewrite
   * more old results in one batch, trading earlier context loss for fewer
   * batch cache misses in fast-growing sessions.
   */
  readonly truncateHeadroomRatio: number
  /** Cap on truncation batch headroom, in estimated tokens. Default 40,000. */
  readonly truncateHeadroomTokens: number
  /**
   * Trim old reasoning when tool-result truncation cannot fit the request.
   * `off` leaves reasoning untouched. `last-resort` replaces every eligible
   * old plain reasoning part in one pass, so the trim frontier only moves
   * forward and the provider's cached prefix stays stable. When eligible old
   * tool results cannot fit the request even if all were rewritten, the
   * reasoning pass runs first and those results stay intact if it is enough.
   * Encrypted, signed, and redacted reasoning is never trimmed, and the
   * protected tail always stays intact. Metadata that only names the
   * provider's reasoning field does not block a trim.
   */
  readonly trimReasoning: ReasoningTrimMode
  /**
   * Maximum size of a protected-tail tool result when the request is still
   * over budget after old results and old reasoning were handled. Older
   * results are capped oldest-first just enough to cover the remaining
   * deficit, never above this cap. `0` disables the pass.
   */
  readonly maxRecentToolResultTokens: number
  /**
   * Maximum estimated size of each string inside an old tool-call input.
   * Only calls whose result already has a committed rewrite and that sit
   * outside the protected tail are capped, so the pass follows the same
   * frontier as result truncation. Long commands, edit payloads, and file
   * contents keep their head and tail; keys and short fields are preserved.
   * `0` disables the pass.
   */
  readonly maxToolInputTokens: number
  /**
   * Last-resort pass that replaces old ledger-backed tool-call inputs with
   * compact markers when a request is still over budget. Disabled by default.
   */
  readonly stubOldToolInputs: boolean
  /**
   * Last-resort sweep of old tool results at or below `minToolResultTokens`.
   * When a request is still over budget after the normal sweep, old-stub
   * compaction, reasoning trim, and tool-input handling, each eligible small
   * result is replaced with a header-only stub when that stub is smaller. The
   * sweep takes the whole old prefix in one pass, so its cache frontier stays
   * at the protected-tail boundary, and committing those results makes their
   * call inputs eligible for `maxToolInputTokens` in the same request. Off by
   * default so `minToolResultTokens` keeps protecting small outputs.
   */
  readonly smallResultLastResort: boolean
  /**
   * Request host compaction once a budget-pressure episode reaches this many
   * consecutive calls. In advisory mode pressure is a request still over the
   * hard limit after trimming; in enforce mode it also includes a request that
   * entered above the effective ceiling even when trimming fit it, and a
   * request still over the enforced ceiling after trimming caps the wait at
   * three pressure calls (trigger `post-trim-over-budget`). A saturated
   * session can sit above the ceiling for hundreds of calls with no task
   * boundary for the host to compact at (the 2026-12-24 SWA-557 job ran 425
   * calls over budget); asking the host to compact breaks that loop. `0`
   * disables the request.
   */
  readonly autoCompactAfterCalls: number
  /** Lower threshold used when trailing assistant turns are all tool calls. */
  readonly autoCompactLoopAfterCalls: number
  /** Consecutive tool-only assistant turns needed to consider it a loop. */
  readonly autoCompactLoopToolTurns: number
  /**
   * Forecast horizon in calls for the adaptive compaction controller. When the
   * EWMA token-growth forecast projects reaching the enforced ceiling within
   * this many calls, the pressure threshold is shortened. Zero disables the
   * forecast term.
   */
  readonly autoCompactForecastCalls: number
  /** Minimum seconds before the first automatic compaction retry. */
  readonly autoCompactCooldownSeconds: number
  /** Upper bound for the exponential compaction retry backoff. */
  readonly autoCompactMaxCooldownSeconds: number
  /** Master switch for request rewriting: size truncation and deduplication. */
  readonly truncateToolResults: boolean
  /**
   * Rank old tool results by utility (recency, path frequency, active-path
   * pinning, task overlap, superseded reads, near-duplicates) instead of
   * truncating strictly oldest-first, and collapse near-duplicate outputs.
   */
  readonly utilityEviction: boolean
  /** Collapse repeated calls with identical arguments and output to a pointer at the first output. */
  readonly deduplicate: boolean
  /** Tool names or globs eligible for deduplication. Empty disables the pass. */
  readonly dedupeTools: readonly string[]
  /** Tool names or globs whose results are never rewritten. */
  readonly protectedTools: readonly string[]
  /** File globs that protect the call which read, wrote, or patched them. */
  readonly protectedFilePatterns: readonly string[]
  /**
   * Retrieval mode: `off`, `shadow` (capture and rank without injecting; default
   * and debug-gated like phase 1), or `inject` (capture regardless of log level
   * and append a bounded evidence block under budget pressure). A fitting
   * request is never modified.
   */
  readonly retrievalMode: RetrievalMode
  /** Cap on stored retrieval chunks per session. */
  readonly retrievalMaxChunks: number
  /** Approximate byte cap on stored retrieval chunks per session. */
  readonly retrievalMaxBytes: number
  /**
   * Maximum estimated tokens added by one injected evidence message, including
   * its wrapper and message envelope. Injection also respects the remaining
   * budget headroom, so it never pushes the request over the effective ceiling.
   * `0` disables injection while keeping capture available.
   */
  readonly retrievalMaxInjectTokens: number
  /** Maximum hits the retrieval query reports or selects. */
  readonly retrievalTopK: number
  /** Minimum BM25 score a hit needs; exact path matches bypass it. */
  readonly retrievalMinScore: number
  /**
   * Exclude paths from the current tool call when applying the exact-path
   * bypass. The current result is already in context, so older chunks from the
   * same file are usually redundant.
   */
  readonly retrievalExcludeCurrentPaths: boolean
  /** Include dependency/build paths (node_modules, vendor, dist) as retrieval anchors. */
  readonly retrievalIncludeDependencyPaths: boolean
  /** Drop low-signal workflow/meta vocabulary from retrieval query terms. */
  readonly retrievalMetaFilter: boolean
  /** Extra query-only stopwords, folded like document tokens. */
  readonly retrievalExtraStopwords: readonly string[]
  /** Optional cap for `event.options.maxTokens`. */
  readonly maxOutputTokens?: number
  /** Character-to-token ratio for messages (prose/tool output); default 3.65. */
  readonly charsPerToken: number
  /**
   * Character-to-token ratio for fixed system and tool definitions, which are
   * dense JSON schemas and tokenize more efficiently than messages. Default
   * `5.5`; `0` inherits the effective model ratio from `charsPerToken` /
   * `charsPerTokens`.
   */
  readonly fixedCharsPerToken: number
  /**
   * Per-model overrides for `charsPerToken`, keyed by model id or
   * `providerID/modelID`. An exact model id wins over the provider-qualified
   * key, which wins over `charsPerToken`. Use this to compensate for a
   * provider tokenizer that counts characters differently (the 2026-12-28
   * Magento window estimated `opencode/big-pickle` 1.685x too high at 4 while
   * `opencode-go/deepseek-v4.1-flash` matched at 0.965x).
   */
  readonly charsPerTokens: Readonly<Record<string, number>>
  /**
   * Lower character-to-token ratio used for strings detected as dense JSON,
   * minified code, source maps, or punctuation-heavy tool output. Values at or
   * above `charsPerToken` have no effect; `0` disables density detection.
   */
  readonly denseCharsPerToken: number
  /** Used when the model registry has no context limit. Zero disables the hook. */
  readonly fallbackContextWindow: number
  readonly logLevel: LogLevel
  /** Optional JSON-lines log file (console output is not captured by the host). */
  readonly logFile?: string
  /** Rotate the log file to `<path>.1` above this size; `0` disables rotation. */
  readonly logMaxBytes: number
}

export interface Logger {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}

export interface SystemPart {
  readonly type: string
  readonly text?: string
  readonly [key: string]: unknown
}

export interface ToolDefinition {
  readonly description: string
  readonly input: unknown
}

export type ToolResultValue =
  | { readonly type: "json"; readonly value: unknown }
  | { readonly type: "text"; readonly value: unknown }
  | { readonly type: "error"; readonly value: unknown }
  | {
      readonly type: "content"
      readonly value: ReadonlyArray<
        | { readonly type: "text"; readonly text: string }
        | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }
      >
    }

export interface ToolResultPart {
  readonly type: "tool-result"
  readonly id: string
  readonly name: string
  readonly namespace?: string
  result: ToolResultValue
  readonly providerExecuted?: boolean
  readonly cache?: unknown
  readonly providerMetadata?: Record<string, unknown>
}

/** Request-side tool invocation. Its `id` matches the corresponding result. */
export interface ToolCallPart {
  readonly type: "tool-call"
  readonly id: string
  readonly name: string
  readonly namespace?: string
  readonly input?: unknown
  readonly providerExecuted?: boolean
}

export interface ToolCallInfo {
  readonly id: string
  readonly name: string
  readonly namespace?: string
  readonly input?: unknown
}

export interface ProtectionRules {
  /** Tool names or globs whose results are never rewritten. */
  readonly tools: readonly string[]
  /** File globs that protect the call which touched them. */
  readonly files: readonly string[]
}

export interface RequestMessage {
  readonly role?: string
  readonly content?: unknown
  readonly [key: string]: unknown
}

export interface ModelLimit {
  readonly context?: number
  readonly input?: number
  readonly output?: number
}

export interface ModelInfo {
  readonly id?: string
  readonly modelID?: string
  readonly providerID?: string
  readonly limit?: ModelLimit
}

export interface ModelListInput {
  readonly location?: { readonly directory?: string }
}

export interface ModelListResult {
  readonly data?: readonly ModelInfo[]
}

export interface Registration {
  dispose(): Promise<void>
}

export interface SessionContextEvent {
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string; readonly variant?: string }
  readonly system: SystemPart[]
  readonly messages: RequestMessage[]
  readonly tools: Record<string, ToolDefinition>
  readonly options: { maxTokens?: number; readonly [key: string]: unknown }
}

/**
 * Structural view of the host context. Keeping this local avoids leaking the
 * host's Effect types into the deterministic core and tests.
 */
export interface PluginStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export interface PluginContext {
  readonly options: unknown
  readonly location: {
    readonly directory: string
    readonly project: { readonly id: string; readonly canonical: string }
  }
  readonly model: {
    list(input?: ModelListInput): Promise<ModelListResult>
  }
  readonly storage?: PluginStorage
  readonly session: {
    hook(
      name: "context",
      callback: (event: SessionContextEvent) => void | Promise<void>,
      options?: { readonly providerID?: string },
    ): Promise<Registration>
    /** Queue host compaction for a session; may be absent on older hosts. */
    compact?(input: { readonly sessionID: string }): Promise<unknown>
  }
}
