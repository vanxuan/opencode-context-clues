import { Plugin } from "@opencode/plugin"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import {
  breakdown,
  diagnose,
  dominantResidualBucket,
  estimateMessages,
  estimateSystem,
  estimateTools,
  fitContext,
  rotDiagnostics,
  type BudgetBreakdown,
  type BudgetDiagnostics,
  type ReasoningSkipCounts,
  type RotDiagnostic,
} from "./budget.js"
import { compositeLogger, consoleLogger, fileLogger, withContext } from "./logger.js"
import type { SessionLedger } from "./ledger.js"
import { createLedgerStore, hydrateLedger } from "./ledger-store.js"
import { charsPerTokenFor, fixedCharsPerTokenFor, parseOptions, resolveCeiling } from "./options.js"
import { isLongEpisode, trackOverBudget, type OverEpisode } from "./episodes.js"
import {
  autoCompactCooldownMs,
  trackPressureEpisode,
  trailingToolOnlyTurns,
  type PressureEpisode,
} from "./loop.js"
import {
  createCompactionControllerState,
  recentToolRepetition,
  recordCompactionFailure,
  recordCompactionRequest,
  stepCompactionController,
  type CompactionControllerState,
} from "./controller.js"
import { resolveSoftWatermark } from "./watermark.js"
import { getFilePaths, indexToolCalls } from "./protect.js"
import {
  buildQuery,
  captureChunks,
  createIndex,
  currentToolPaths,
  shadowResult,
  type RetrievalShadow,
  type RetrievalState,
} from "./retrieval.js"
import {
  planInjection,
  recordSeenChunks,
  skippedInjectionReport,
  type RetrievalInjection,
} from "./retrieval-inject.js"
import { createRetrievalStore, hydrateRetrieval } from "./retrieval-store.js"
import { resolveProjectOptions } from "./settings.js"
import type {
  Logger,
  Options,
  PluginContext,
  Registration,
  SessionContextEvent,
} from "./types.js"

export {
  breakdown,
  diagnose,
  dominantResidualBucket,
  estimateMessages,
  estimateSystem,
  estimateTokens,
  estimateTools,
  fitContext,
  protectedFromIndex,
  rotDiagnostics,
  type BudgetBreakdown,
  type BudgetBucket,
  type BudgetDiagnostics,
  type ResultDiagnostic,
  type ReasoningSkipCounts,
  type RewrittenIds,
  type RotAge,
  type RotDiagnostic,
  type RotDuplicates,
  type RotSuperseded,
} from "./budget.js"
export { compositeLogger, consoleLogger, fileLogger, rotateLogFile, silentLogger, withContext } from "./logger.js"
export { firstToolCallId, ledgerFor, type LedgerRewrite, type SessionLedger } from "./ledger.js"
export {
  createLedgerStore,
  hydrateLedger,
  LEDGER_VERSION,
  ledgerKey,
  parseLedger,
  serializeLedger,
  type LedgerStore,
} from "./ledger-store.js"
export {
  buildQuery,
  captureChunks,
  chunkText,
  createIndex,
  createRetrievalState,
  currentToolPaths,
  normalizePath,
  RETRIEVAL_KEY_PREFIX,
  RETRIEVAL_VERSION,
  search,
  shadowResult,
  tokenize,
  trimState,
  type RetrievalCapture,
  type RetrievalChunk,
  type RetrievalHit,
  type RetrievalIndex,
  type RetrievalLimits,
  type RetrievalQuery,
  type RetrievalShadow,
  type RetrievalState,
} from "./retrieval.js"
export {
  createRetrievalStore,
  hydrateRetrieval,
  parseRetrieval,
  retrievalKey,
  serializeRetrieval,
  type RetrievalStore,
} from "./retrieval-store.js"
export {
  chunkContentHash,
  contentHash,
  planInjection,
  recordSeenChunks,
  renderEvidenceBlock,
  requestText,
  retrievalEvidenceMessage,
  RETRIEVAL_EVIDENCE_TAG,
  skippedInjectionReport,
  type RetrievalInjection,
  type RetrievalInjectionInput,
  type RetrievalInjectionPlan,
  type RetrievalInjectionReason,
  type RetrievalSelectedChunk,
} from "./retrieval-inject.js"
export {
  charsPerTokenFor,
  DEFAULT_OPTIONS,
  fixedCharsPerTokenFor,
  parseOptions,
  resolveCeiling,
  softCeilingFor,
} from "./options.js"
export { trackOverBudget, type OverEpisode, type OverEpisodeUpdate } from "./episodes.js"
export {
  getFilePaths,
  indexToolCalls,
  isToolCallProtected,
  matchesGlob,
  matchesPath,
  matchesToolName,
  stableSignature,
} from "./protect.js"
export { resolveProjectOptions } from "./settings.js"
export type {
  ContextMode,
  LogLevel,
  Logger,
  Options,
  PluginContext,
  PluginStorage,
  ProtectionRules,
  ReasoningTrimMode,
  Registration,
  RetrievalMode,
  SessionContextEvent,
  SoftCeilingMode,
  ToolCallInfo,
  ToolCallPart,
} from "./types.js"

function buildLogger(options: Options): Logger {
  return options.logFile
    ? compositeLogger(
        consoleLogger(options.logLevel),
        fileLogger(options.logLevel, options.logFile, options.logMaxBytes),
      )
    : consoleLogger(options.logLevel)
}

/** Best-effort package version, so a log line identifies the loaded build. */
async function pluginVersion(): Promise<string | undefined> {
  try {
    const raw = await readFile(new URL("../package.json", import.meta.url), "utf8")
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : undefined
  } catch {
    return undefined
  }
}

async function contextWindow(
  event: SessionContextEvent,
  ctx: PluginContext,
  options: Options,
  logger: Logger,
  cache: Map<string, number>,
): Promise<number | undefined> {
  const key = `${event.model.providerID}/${event.model.id}`
  const cached = cache.get(key)
  if (cached !== undefined) return cached

  let model: { limit?: { input?: number; context?: number } } | undefined
  try {
    const result = await ctx.model.list({ location: { directory: ctx.location.directory } })
    model = result.data?.find(
      (candidate) =>
        candidate.providerID === event.model.providerID &&
        (candidate.id === event.model.id || candidate.modelID === event.model.id),
    )
    if (!model) {
      logger.debug("model not found in registry; using fallback", {
        providerID: event.model.providerID,
        modelID: event.model.id,
      })
    }
  } catch (error) {
    logger.debug("failed to list models; using fallback", {
      providerID: event.model.providerID,
      modelID: event.model.id,
      error: String(error),
    })
  }

  const configured = model?.limit?.input ?? model?.limit?.context
  const value = typeof configured === "number" && configured > 0
    ? configured
    : options.fallbackContextWindow > 0
      ? options.fallbackContextWindow
      : undefined

  if (value !== undefined) cache.set(key, value)
  return value
}

export default Plugin.define({
  id: "context-clues",

  async setup(rawCtx) {
    const ctx = rawCtx as unknown as PluginContext
    const version = await pluginVersion()
    const bootstrapOptions = parseOptions(ctx.options)
    const bootstrapBase = buildLogger(bootstrapOptions)
    const bootstrapLogger = version
      ? withContext(bootstrapBase, { version })
      : bootstrapBase
    const options = await resolveProjectOptions(
      ctx.options,
      ctx.location.project.canonical,
      bootstrapLogger,
    )
    const setupId = randomUUID().slice(0, 8)
    const startedAt = Date.now()
    const logger = withContext(buildLogger(options), {
      ...(version ? { version } : {}),
      pid: process.pid,
      workspace: ctx.location.directory,
      projectID: ctx.location.project.id,
      setupId,
    })
    if (!options.enabled) {
      logger.info("disabled by options")
      return
    }

    const registrations: Registration[] = []
    const modelLimits = new Map<string, number>()
    const ledgers = new Map<string, SessionLedger>()
    const hydrated = new Set<string>()
    const overEpisodes = new Map<string, OverEpisode>()
    /** Consecutive calls under the effective budget, including enforced soft pressure. */
    const pressureEpisodes = new Map<string, PressureEpisode>()
    /** Last time an automatic compaction request was issued, per session. */
    const autoCompactAt = new Map<string, number>()
    /** Attempts issued in the current pressure episode, for backoff. */
    const autoCompactAttempts = new Map<string, number>()
    /** Adaptive compaction controller state per session. */
    const compactionControllers = new Map<string, CompactionControllerState>()
    const ledgerStore = createLedgerStore(ctx.storage, logger)
    const retrievalStates = new Map<string, RetrievalState>()
    const retrievalHydrated = new Set<string>()
    const retrievalStore = createRetrievalStore(ctx.storage, logger)
    // Shadow stays debug-gated like phase 1; inject is explicit opt-in and must
    // work regardless of the log level. Both need enforce mode for capture.
    const retrievalActive = options.retrievalMode === "inject"
      || (options.retrievalMode === "shadow" && options.logLevel === "debug")
    const logRetrievalFailure = (stage: string, sessionID: string, error: unknown): void => {
      logger.warn("retrieval stage failed", {
        sessionID,
        stage,
        error: String(error),
      })
    }

    const contextHook = async (event: SessionContextEvent): Promise<void> => {
      try {
        const input = await contextWindow(event, ctx, options, logger, modelLimits)
        if (!input) {
          logger.debug("no model context limit; skipping budget", {
            sessionID: event.sessionID,
            providerID: event.model.providerID,
            modelID: event.model.id,
          })
          return
        }

        const {
          hardCeiling,
          selectedSoftCeiling,
          softCeiling: effectiveSoftCeiling,
          ceiling: baseCeiling,
        } = resolveCeiling(input, event.model.providerID, event.model.id, options)
        if (baseCeiling <= 0) {
          logger.warn("context ceiling is not positive; check output and safety reserves", {
            sessionID: event.sessionID,
            input,
            softCeiling: selectedSoftCeiling,
            outputReserve: options.outputReserve,
            safetyTokens: options.safetyTokens,
            softSafetyTokens: options.softSafetyTokens,
          })
          return
        }

        const charsPerToken = charsPerTokenFor(
          options,
          event.model.providerID,
          event.model.id,
        )
        const fixedCharsPerToken = fixedCharsPerTokenFor(
          options,
          event.model.providerID,
          event.model.id,
        )
        // Fixed system/tool definitions are dense JSON schemas and use a
        // separate ratio from messages; the 2026-12-30 host window showed
        // fixed estimated ~1.5x high at 4 while messages estimated ~10% low.
        const fixed = estimateSystem(event.system, fixedCharsPerToken)
          + estimateTools(event.tools, fixedCharsPerToken)
        const baseAvailable = baseCeiling - fixed
        if (baseAvailable <= 0) {
          logger.warn("fixed system and tool definitions exceed the context ceiling", {
            sessionID: event.sessionID,
            ceiling: baseCeiling,
            fixed,
          })
          return
        }

        const softAvailable = effectiveSoftCeiling - fixed
        const hardAvailable = hardCeiling - fixed
        // By default the soft ceiling is a hysteresis watermark with a bounded
        // burst below the hard limit. Opting into advisory mode reports the
        // soft ceiling but trims only at the hard model limit, keeping old
        // context intact for agent effectiveness.
        const softEnforced = options.softCeilingMode === "enforce"
        const watermark = softEnforced
          ? resolveSoftWatermark(softAvailable, hardAvailable, options)
          : undefined
        const ceiling = watermark ? fixed + watermark.highWaterTokens : baseCeiling
        const available = watermark
          ? watermark.highWaterTokens
          : baseAvailable
        const lowWaterTokens = watermark?.lowWaterTokens
        const ceilingKind: "soft" | "hard" = !softEnforced || !watermark ||
            hardAvailable <= softAvailable ||
            watermark.highWaterTokens >= hardAvailable
          ? "hard"
          : "soft"
        const watermarkDetails = watermark
          ? {
              watermark: {
                lowWaterTokens: watermark.lowWaterTokens,
                highWaterTokens: watermark.highWaterTokens,
                burstTokens: watermark.burstTokens,
                headroomTokens: watermark.headroomTokens,
              },
            }
          : {}

        const beforeTokens = estimateMessages(
          event.messages,
          charsPerToken,
          options.denseCharsPerToken,
        )
        const toolCalls = indexToolCalls(event.messages)
        let afterTokens = beforeTokens
        let headroomTokens = 0
        let truncated = 0
        let deduplicated = 0
        let nearDuplicated = 0
        let reasoningTrimmed = 0
        let reasoningEligible = 0
        let reasoningNoGain = 0
        let reasoningSkipped = 0
        let reasoningSkipReasons: ReasoningSkipCounts | undefined
        let recentCapped = 0
        let reshrunk = 0
        let smallResultsTrimmed = 0
        let inputsTrimmed = 0
        let inputsStubbed = 0
        let reapplied = 0
        let ledgerSize = 0
        let protectedFrom = 0
        let residual: BudgetBreakdown | undefined
        let diagnostics: BudgetDiagnostics | undefined
        let rot: RotDiagnostic | undefined
        let retrievalReport: RetrievalShadow | RetrievalInjection | undefined
        let overBudget = beforeTokens > available
        const overBeforeCeiling = beforeTokens > available
        let rewritesThisRequest = 0
        const requestMessageCount = event.messages.length
        const toolOnlyTurns = trailingToolOnlyTurns(event.messages)
        const repetitionRatio = recentToolRepetition(event.messages, toolCalls)

        if (options.mode === "enforce") {
          const ledger = await hydrateLedger(
            ledgerStore,
            ledgers,
            hydrated,
            event.sessionID,
            event.messages,
          )
          let retrieval: RetrievalState | undefined
          if (retrievalActive) {
            try {
              retrieval = await hydrateRetrieval(
                retrievalStore,
                retrievalStates,
                retrievalHydrated,
                event.sessionID,
                event.messages,
                options.retrievalMaxChunks,
                options.retrievalMaxBytes,
              )
            } catch (error) {
              logRetrievalFailure("hydrate", event.sessionID, error)
            }
          }
          let retrievalDirty = false
          const result = fitContext({
            messages: event.messages,
            availableTokens: available,
            ...(lowWaterTokens !== undefined ? { targetTokens: lowWaterTokens } : {}),
            keepRecentMessages: options.keepRecentMessages,
            keepRecentTokens: options.keepRecentTokens,
            minToolResultTokens: options.minToolResultTokens,
            placeholderTokens: options.placeholderTokens,
            truncateHeadroomRatio: options.truncateHeadroomRatio,
            truncateHeadroomTokens: options.truncateHeadroomTokens,
            trimReasoning: options.trimReasoning,
            maxRecentToolResultTokens: options.maxRecentToolResultTokens,
            maxToolInputTokens: options.maxToolInputTokens,
            stubOldToolInputs: options.stubOldToolInputs,
            smallResultLastResort: options.smallResultLastResort,
            charsPerToken,
            denseCharsPerToken: options.denseCharsPerToken,
            truncateToolResults: options.truncateToolResults,
            deduplicate: options.deduplicate,
            utilityEviction: options.utilityEviction,
            dedupeTools: options.dedupeTools,
            protection: {
              tools: options.protectedTools,
              files: options.protectedFilePatterns,
            },
            toolCalls,
            ledger: ledger.rewrites,
            onRewrite: retrieval
              ? (part, originalText, kind) => {
                  if (kind !== "truncated") return
                  try {
                    const call = toolCalls.get(part.id)
                    const captured = captureChunks(
                      retrieval,
                      {
                        callId: part.id,
                        tool: part.name,
                        paths: getFilePaths(part.name, call?.input),
                        text: originalText,
                      },
                      {
                        maxChunks: options.retrievalMaxChunks,
                        maxBytes: options.retrievalMaxBytes,
                        charsPerToken,
                      },
                    )
                    if (captured.added > 0) retrievalDirty = true
                  } catch (error) {
                    logRetrievalFailure("capture", event.sessionID, error)
                  }
                }
              : undefined,
          })
          afterTokens = result.afterTokens
          headroomTokens = result.headroomTokens
          truncated = result.truncated
          deduplicated = result.deduplicated
          nearDuplicated = result.nearDuplicated
          reasoningTrimmed = result.reasoningTrimmed
          reasoningEligible = result.reasoningEligible
          reasoningNoGain = result.reasoningNoGain
          reasoningSkipped = result.reasoningSkipped
          reasoningSkipReasons = result.reasoningSkipReasons
          recentCapped = result.recentCapped
          reshrunk = result.reshrunk
          smallResultsTrimmed = result.smallResultsTrimmed
          inputsTrimmed = result.inputsTrimmed
          inputsStubbed = result.inputsStubbed
          reapplied = result.reapplied
          ledgerSize = ledger.rewrites.size
          protectedFrom = result.protectedFrom
          overBudget = result.overBudget
          rewritesThisRequest =
            truncated + deduplicated + nearDuplicated + reasoningTrimmed + recentCapped +
            reshrunk + smallResultsTrimmed + inputsTrimmed + inputsStubbed
          const injectionPressure = overBeforeCeiling || overBudget || rewritesThisRequest > 0

          if (retrieval && options.retrievalMode === "shadow") {
            try {
              const query = buildQuery(event.messages, toolCalls, undefined, {
                includeDependencyPaths: options.retrievalIncludeDependencyPaths,
                metaFilter: options.retrievalMetaFilter,
                extraStopwords: options.retrievalExtraStopwords,
              })
              const index = createIndex(retrieval.chunks)
              const excludePaths = options.retrievalExcludeCurrentPaths
                ? currentToolPaths(event.messages, toolCalls)
                : []
              // Shadow stays observation-only, but report what inject mode would
              // actually send: the pressure gate, seen/present filtering, the
              // evidence wrapper cost, the token cap, and remaining headroom.
              // Raw chunk totals overstated the 0.4.0 host window (1.7-1.9k
              // "wouldInjectTokens" against an 800-token cap on every selected
              // request, plus 19 repeated sets that inject mode would suppress).
              const pressure = injectionPressure
              const planState: RetrievalState = {
                ...retrieval,
                seenChunkIds: [...retrieval.seenChunkIds, ...retrieval.shadowSeenChunkIds],
                seenHashes: [...retrieval.seenHashes, ...retrieval.shadowSeenHashes],
              }
              const plan = planInjection({
                state: planState,
                chunks: retrieval.chunks,
                query,
                topK: options.retrievalTopK,
                minScore: options.retrievalMinScore,
                excludePaths,
                messages: event.messages,
                maxInjectTokens: options.retrievalMaxInjectTokens,
                headroomTokens: Math.max(0, available - afterTokens),
                charsPerToken,
                denseCharsPerToken: options.denseCharsPerToken,
              })
              if (pressure && plan.message && plan.selected.length > 0) {
                const shadowState: RetrievalState = {
                  ...retrieval,
                  seenChunkIds: retrieval.shadowSeenChunkIds,
                  seenHashes: retrieval.shadowSeenHashes,
                }
                if (recordSeenChunks(shadowState, plan.selected.map((hit) => hit.chunk))) {
                  retrievalDirty = true
                }
              }
              const wouldInjectTokens = pressure ? plan.report.injectedTokens : 0
              retrievalReport = shadowResult(
                query,
                index,
                plan.selected,
                excludePaths,
                wouldInjectTokens,
                pressure,
              )
            } catch (error) {
              logRetrievalFailure("shadow", event.sessionID, error)
            }
          } else if (retrieval && options.retrievalMode === "inject") {
            if (!injectionPressure) {
              retrievalReport = skippedInjectionReport("no-pressure", retrieval.chunks.length)
            } else {
              try {
                const query = buildQuery(event.messages, toolCalls, undefined, {
                  includeDependencyPaths: options.retrievalIncludeDependencyPaths,
                  metaFilter: options.retrievalMetaFilter,
                  extraStopwords: options.retrievalExtraStopwords,
                })
                const excludePaths = options.retrievalExcludeCurrentPaths
                  ? currentToolPaths(event.messages, toolCalls)
                  : []
                const plan = planInjection({
                  state: retrieval,
                  chunks: retrieval.chunks,
                  query,
                  topK: options.retrievalTopK,
                  minScore: options.retrievalMinScore,
                  excludePaths,
                  messages: event.messages,
                  maxInjectTokens: options.retrievalMaxInjectTokens,
                  headroomTokens: Math.max(0, available - afterTokens),
                  charsPerToken,
                  denseCharsPerToken: options.denseCharsPerToken,
                })
                if (plan.message && plan.selected.length > 0) {
                  const changed = recordSeenChunks(
                    retrieval,
                    plan.selected.map((hit) => hit.chunk),
                  )
                  event.messages.push(plan.message)
                  afterTokens += plan.report.injectedTokens
                  overBudget = afterTokens > available
                  if (changed) retrievalDirty = true
                }
                retrievalReport = plan.report
              } catch (error) {
                logRetrievalFailure("inject", event.sessionID, error)
              }
            }
          }

          if (retrieval && retrievalDirty) {
            try {
              retrievalStore.save(event.sessionID, retrieval)
            } catch (error) {
              logRetrievalFailure("save", event.sessionID, error)
            }
          }

          residual = breakdown(
            event.messages,
            protectedFrom,
            charsPerToken,
            options.truncateToolResults ? ledger.rewrites : undefined,
            options.denseCharsPerToken,
          )

          if (options.logLevel === "debug") {
            diagnostics = diagnose(
              event.messages,
              protectedFrom,
              charsPerToken,
              toolCalls,
              { tools: options.protectedTools, files: options.protectedFilePatterns },
              options.truncateToolResults ? ledger.rewrites : undefined,
              5,
              options.denseCharsPerToken,
            )
            rot = rotDiagnostics(
              event.messages,
              charsPerToken,
              toolCalls,
              options.truncateToolResults ? ledger.rewrites : undefined,
              options.dedupeTools,
              options.denseCharsPerToken,
            )
          }

          if (
            result.truncated > 0 ||
            result.deduplicated > 0 ||
            result.nearDuplicated > 0 ||
            result.recentCapped > 0 ||
            result.reshrunk > 0 ||
            result.smallResultsTrimmed > 0 ||
            result.inputsTrimmed > 0 ||
            result.inputsStubbed > 0
          ) {
            ledgerStore.save(event.sessionID, ledger)
          }

          if (options.maxOutputTokens !== undefined) {
            const current = event.options.maxTokens
            event.options.maxTokens = typeof current === "number"
              ? Math.min(current, options.maxOutputTokens)
              : options.maxOutputTokens
          }
        }

        const totalTokens = fixed + afterTokens
        const excessTokens = Math.max(0, totalTokens - ceiling)
        const softExcessTokens = Math.max(0, totalTokens - effectiveSoftCeiling)
        const overSoftCeiling = softExcessTokens > 0
        const now = Date.now()
        const underPressure = overBudget || (softEnforced && overBeforeCeiling)
        const loopSuspected =
          options.autoCompactLoopAfterCalls > 0 &&
          options.autoCompactLoopToolTurns > 0 &&
          toolOnlyTurns >= options.autoCompactLoopToolTurns
        let controller = compactionControllers.get(event.sessionID)
        if (!controller) {
          controller = createCompactionControllerState()
          compactionControllers.set(event.sessionID, controller)
        }
        const controllerCeiling = softEnforced && ceilingKind === "soft" && watermark
          ? fixed + watermark.highWaterTokens
          : hardCeiling
        const decision = stepCompactionController(controller, {
          totalTokens,
          ceiling: controllerCeiling,
          messages: requestMessageCount,
          now,
          pressure: underPressure,
          toolOnlyTurns,
          repetitionRatio,
          trimmed: rewritesThisRequest,
          afterCalls: options.autoCompactAfterCalls,
          loopAfterCalls: options.autoCompactLoopAfterCalls,
          loopToolTurns: options.autoCompactLoopToolTurns,
          forecastCalls: options.autoCompactForecastCalls,
        })
        const adaptiveDetails = {
          adaptive: {
            baseThreshold: decision.baseThreshold,
            effectiveThreshold: decision.effectiveThreshold,
            growthEma: Math.round(decision.growthEma),
            loopScore: Number(decision.loopScore.toFixed(3)),
            urgency: Number(decision.urgency.toFixed(3)),
            thresholdScale: Number(decision.thresholdScale.toFixed(3)),
            ...(decision.requestsToCeiling !== undefined
              ? { requestsToCeiling: Number(decision.requestsToCeiling.toFixed(2)) }
              : {}),
            ...(decision.compactionSucceeded ? { compactionSucceeded: true } : {}),
            ...(decision.compactionTimedOut ? { compactionTimedOut: true } : {}),
          },
        }
        const reasoningTrim = reasoningEligible > 0 || reasoningSkipped > 0
          ? {
              reasoningTrim: {
                eligible: reasoningEligible,
                skipped: reasoningSkipped,
                ...(reasoningNoGain > 0 ? { noGain: reasoningNoGain } : {}),
                ...(reasoningSkipped > 0 && reasoningSkipReasons
                  ? { skippedReasons: reasoningSkipReasons }
                  : {}),
              },
            }
          : {}

        const details = {
          recordType: "request",
          sessionID: event.sessionID,
          providerID: event.model.providerID,
          modelID: event.model.id,
          charsPerToken,
          fixedCharsPerToken,
          input,
          ceiling,
          ceilingKind,
          softCeilingMode: options.softCeilingMode,
          softCeiling: selectedSoftCeiling,
          softSafetyTokens: options.softSafetyTokens,
          overSoftCeiling,
          softExcessTokens,
          fixed,
          available,
          beforeTokens,
          afterTokens,
          headroomTokens,
          ...watermarkDetails,
          totalTokens,
          excessTokens,
          overBudget,
          truncated,
          deduplicated,
          nearDuplicated,
          reasoningTrimmed,
          ...reasoningTrim,
          recentCapped,
          reshrunk,
          smallResultsTrimmed,
          inputsTrimmed,
          inputsStubbed,
          reapplied,
          ledgerSize,
          protectedFrom,
          messages: event.messages.length,
          systemParts: event.system.length,
          toolCount: event.tools ? Object.keys(event.tools).length : 0,
          ...(residual ? { residual } : {}),
          ...(diagnostics ? { diagnostics } : {}),
          ...(rot ? { rot } : {}),
          ...(retrievalReport ? { retrieval: retrievalReport } : {}),
          ...adaptiveDetails,
        }

        if (
          truncated > 0 ||
          deduplicated > 0 ||
          nearDuplicated > 0 ||
          reshrunk > 0 ||
          smallResultsTrimmed > 0
        ) {
          logger.info("tightened old tool results", details)
        } else if (reasoningTrimmed > 0 || recentCapped > 0 || inputsTrimmed > 0 || inputsStubbed > 0) {
          logger.info("tightened context", details)
        } else if (retrievalReport?.mode === "inject" && retrievalReport.injectedTokens > 0) {
          logger.info("injected retrieval evidence", details)
        } else {
          logger.debug("context budget checked", details)
        }

        const episode = trackOverBudget(
          overEpisodes,
          event.sessionID,
          overBudget,
          now,
          25,
          { totalTokens, excessTokens },
        )
        const pressureEpisode = trackPressureEpisode(
          pressureEpisodes,
          event.sessionID,
          underPressure,
          now,
        )
        if (!underPressure) {
          autoCompactAt.delete(event.sessionID)
          autoCompactAttempts.delete(event.sessionID)
        }
        if (episode?.kind === "recovered") {
          logger.info("context back under the ceiling", {
            recordType: "recovered",
            sessionID: event.sessionID,
            providerID: event.model.providerID,
            modelID: event.model.id,
            totalTokens,
            ceiling,
            overCalls: episode.calls,
            overSeconds: episode.seconds,
            ...(episode.lastTotalTokens !== undefined ? { lastOverTokens: episode.lastTotalTokens } : {}),
            ...(episode.lastExcessTokens !== undefined ? { lastOverExcess: episode.lastExcessTokens } : {}),
          })
        } else if (episode) {
          const longEpisode = isLongEpisode(episode.calls, episode.seconds)
          const message = ceilingKind === "hard"
            ? "context over the hard ceiling; compact at the next task boundary"
            : "context over the soft ceiling; compact at the next task boundary"
          const overDetails = {
            recordType: "over-budget",
            sessionID: event.sessionID,
            providerID: event.model.providerID,
            modelID: event.model.id,
            charsPerToken,
            input,
            ceiling,
            ceilingKind,
            softCeilingMode: options.softCeilingMode,
            softCeiling: selectedSoftCeiling,
            softSafetyTokens: options.softSafetyTokens,
            overSoftCeiling,
            softExcessTokens,
            fixed,
            available,
            ...watermarkDetails,
            beforeTokens,
            afterTokens,
            totalTokens,
            excessTokens,
            truncated,
            deduplicated,
            nearDuplicated,
            reasoningTrimmed,
            ...reasoningTrim,
            recentCapped,
            reshrunk,
            smallResultsTrimmed,
            inputsTrimmed,
            inputsStubbed,
            reapplied,
            ledgerSize,
            messages: event.messages.length,
            overCalls: episode.calls,
            overSeconds: episode.seconds,
            ...(longEpisode
              ? { longEpisode: true, hint: "start a new session or compact manually" }
              : {}),
            ...(episode.lastTotalTokens !== undefined
              ? { lastOverTokens: episode.lastTotalTokens }
              : {}),
            ...(episode.lastExcessTokens !== undefined
              ? { lastOverExcess: episode.lastExcessTokens }
              : {}),
            ...(residual ? { residual } : {}),
            ...(dominantResidualBucket(residual)
              ? { dominantBucket: dominantResidualBucket(residual) }
              : {}),
          }
          if (ceilingKind === "hard" || longEpisode) logger.warn(message, overDetails)
          else logger.info(message, overDetails)
        }

        const autoCompactState = pressureEpisode
        // A request still over the enforced ceiling after every trimming pass
        // is structurally over budget: waiting out the configured pressure-call
        // threshold just repeats oversized calls. The 2026-12-25 Magento window
        // spent 6 calls at 413k-440k tokens (ceiling 272,765) before the
        // tool-only-loop trigger fired. Cap the wait at three consecutive
        // structurally over-budget calls, while keeping the threshold as the
        // feature switch (`autoCompactAfterCalls: 0` disables) and the cooldown.
        const postTrimOverBudget = softEnforced && overBudget && excessTokens > 0
        const POST_TRIM_COMPACT_THRESHOLD = 3
        const compactThreshold = postTrimOverBudget
          ? Math.min(decision.effectiveThreshold, POST_TRIM_COMPACT_THRESHOLD)
          : decision.effectiveThreshold
        if (
          options.mode === "enforce" &&
          underPressure &&
          compactThreshold > 0 &&
          autoCompactState !== undefined &&
          autoCompactState.calls >= compactThreshold
        ) {
          const attempts = autoCompactAttempts.get(event.sessionID) ?? 0
          const cooldownMs = autoCompactCooldownMs(
            options.autoCompactCooldownSeconds,
            attempts,
            options.autoCompactMaxCooldownSeconds,
          )
          const last = autoCompactAt.get(event.sessionID) ?? 0
          if (now - last >= cooldownMs) {
            // Record the attempt before compaction availability or awaiting
            // the host, so an unavailable or failing compact() is retried at
            // most once per cooldown instead of on every over-budget call.
            autoCompactAt.set(event.sessionID, now)
            autoCompactAttempts.set(event.sessionID, attempts + 1)
            const overSeconds = Math.max(0, Math.round((now - autoCompactState.since) / 1000))
            const trigger = postTrimOverBudget
              ? "post-trim-over-budget"
              : loopSuspected
                ? "tool-only-loop"
                : decision.forecastUrgency >= 0.5
                  ? "growth-forecast"
                  : "over-calls"
            const nextCooldownMs = autoCompactCooldownMs(
              options.autoCompactCooldownSeconds,
              attempts + 1,
              options.autoCompactMaxCooldownSeconds,
            )
            const cooldownSeconds = Math.round(nextCooldownMs / 1000)
            if (typeof ctx.session.compact !== "function") {
              recordCompactionFailure(controller)
              logger.warn("automatic compaction unavailable on this host", {
                recordType: "auto-compact-unavailable",
                sessionID: event.sessionID,
                providerID: event.model.providerID,
                modelID: event.model.id,
                totalTokens,
                ceiling,
                ...watermarkDetails,
                excessTokens,
                overBeforeCeiling,
                beforeTokens,
                afterTokens,
                available,
                messages: event.messages.length,
                overCalls: autoCompactState.calls,
                overSeconds,
                trigger,
                toolOnlyTurns,
                postTrimOverBudget,
                attempts: attempts + 1,
                cooldownSeconds,
                ...adaptiveDetails,
                hint: "compact manually or start a new session",
              })
            } else {
              recordCompactionRequest(controller, event.messages.length, totalTokens, now)
              logger.warn("requesting automatic compaction", {
                recordType: "auto-compact",
                sessionID: event.sessionID,
                providerID: event.model.providerID,
                modelID: event.model.id,
                ceilingKind,
                softCeilingMode: options.softCeilingMode,
                totalTokens,
                ceiling,
                ...watermarkDetails,
                excessTokens,
                overBeforeCeiling,
                beforeTokens,
                afterTokens,
                available,
                messages: event.messages.length,
                ledgerSize,
                reapplied,
                overCalls: autoCompactState.calls,
                overSeconds,
                trigger,
                toolOnlyTurns,
                postTrimOverBudget,
                compactThreshold,
                attempts: attempts + 1,
                cooldownSeconds,
                ...adaptiveDetails,
              })
              // Fire and forget: the request must not wait on host compaction.
              void Promise.resolve()
                .then(() => ctx.session.compact!({ sessionID: event.sessionID }))
                .catch((error) => {
                  recordCompactionFailure(controller)
                  logger.warn("automatic compaction request failed", {
                    recordType: "auto-compact-failed",
                    sessionID: event.sessionID,
                    overCalls: autoCompactState.calls,
                    overSeconds,
                    trigger,
                    attempts: attempts + 1,
                    cooldownSeconds,
                    error: String(error),
                  })
                })
            }
          }
        }
      } catch (error) {
        // A context hook must never break a model call.
        logger.error("context budget hook failed", {
          sessionID: event.sessionID,
          error: String(error),
        })
      }
    }

    try {
      registrations.push(await ctx.session.hook("context", contextHook))
    } catch (error) {
      logger.error("failed to register context hook", { error: String(error) })
      return
    }

    logger.info("enabled", {
      projectID: ctx.location.project.id,
      directory: ctx.location.directory,
      mode: options.mode,
      softCeilingMode: options.softCeilingMode,
      softCeiling: options.softCeiling,
      softCeilings: options.softCeilings,
      charsPerToken: options.charsPerToken,
      fixedCharsPerToken: options.fixedCharsPerToken,
      charsPerTokens: options.charsPerTokens,
      denseCharsPerToken: options.denseCharsPerToken,
      outputReserve: options.outputReserve,
      safetyTokens: options.safetyTokens,
      softSafetyTokens: options.softSafetyTokens,
      softBurstRatio: options.softBurstRatio,
      softBurstTokens: options.softBurstTokens,
      keepRecentMessages: options.keepRecentMessages,
      keepRecentTokens: options.keepRecentTokens,
      ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
      minToolResultTokens: options.minToolResultTokens,
      placeholderTokens: options.placeholderTokens,
      truncateHeadroomRatio: options.truncateHeadroomRatio,
      truncateHeadroomTokens: options.truncateHeadroomTokens,
      trimReasoning: options.trimReasoning,
      maxRecentToolResultTokens: options.maxRecentToolResultTokens,
      maxToolInputTokens: options.maxToolInputTokens,
      stubOldToolInputs: options.stubOldToolInputs,
      smallResultLastResort: options.smallResultLastResort,
      autoCompactAfterCalls: options.autoCompactAfterCalls,
      autoCompactLoopAfterCalls: options.autoCompactLoopAfterCalls,
      autoCompactLoopToolTurns: options.autoCompactLoopToolTurns,
      autoCompactForecastCalls: options.autoCompactForecastCalls,
      autoCompactCooldownSeconds: options.autoCompactCooldownSeconds,
      autoCompactMaxCooldownSeconds: options.autoCompactMaxCooldownSeconds,
      truncateToolResults: options.truncateToolResults,
      utilityEviction: options.utilityEviction,
      deduplicate: options.deduplicate,
      dedupeTools: options.dedupeTools,
      protectedTools: options.protectedTools.length,
      protectedFilePatterns: options.protectedFilePatterns.length,
      retrievalMode: options.retrievalMode,
      retrievalTopK: options.retrievalTopK,
      retrievalMinScore: options.retrievalMinScore,
      retrievalMaxChunks: options.retrievalMaxChunks,
      retrievalMaxBytes: options.retrievalMaxBytes,
      retrievalMaxInjectTokens: options.retrievalMaxInjectTokens,
      retrievalExcludeCurrentPaths: options.retrievalExcludeCurrentPaths,
      retrievalIncludeDependencyPaths: options.retrievalIncludeDependencyPaths,
      retrievalMetaFilter: options.retrievalMetaFilter,
      retrievalExtraStopwords: options.retrievalExtraStopwords,
      logLevel: options.logLevel,
      ...(options.logFile ? { logFile: options.logFile } : {}),
      logMaxBytes: options.logMaxBytes,
      storage: ctx.storage !== undefined,
    })

    return async () => {
      for (const [sessionID, episode] of overEpisodes) {
        const overSeconds = Math.max(0, Math.round((Date.now() - episode.since) / 1000))
        const longEpisode = isLongEpisode(episode.calls, overSeconds)
        logger.warn("context over the ceiling at shutdown", {
          recordType: "shutdown-over-budget",
          sessionID,
          overCalls: episode.calls,
          overSeconds,
          ...(longEpisode ? { longEpisode: true } : {}),
          hint: "start a new session or compact manually",
          ...(episode.lastTotal !== undefined ? { lastOverTokens: episode.lastTotal } : {}),
          ...(episode.lastExcess !== undefined ? { lastOverExcess: episode.lastExcess } : {}),
        })
      }
      ledgers.clear()
      hydrated.clear()
      overEpisodes.clear()
      pressureEpisodes.clear()
      autoCompactAt.clear()
      autoCompactAttempts.clear()
      compactionControllers.clear()
      retrievalStates.clear()
      retrievalHydrated.clear()
      for (const registration of registrations.reverse()) {
        try {
          await registration.dispose()
        } catch (error) {
          logger.error("failed to dispose registration", { error: String(error) })
        }
      }
      logger.info("disabled", {
        registrations: registrations.length,
        lifetimeMs: Date.now() - startedAt,
      })
    }
  },
})
