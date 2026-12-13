import { appendFile, rename, rm, stat } from "node:fs/promises"
import type { Logger, LogLevel } from "./types.js"

const RANK: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  info: 2,
  debug: 3,
}

type Level = "debug" | "info" | "warn" | "error"

/** Minimal console logger. Quiet by default: only errors are emitted. */
export function consoleLogger(level: LogLevel): Logger {
  const threshold = RANK[level]

  const emit = (minimum: LogLevel, method: Level, message: string, details?: Record<string, unknown>): void => {
    if (threshold < RANK[minimum]) return
    const label = `[context-clues] ${message}`
    if (details && Object.keys(details).length > 0) console[method](label, details)
    else console[method](label)
  }

  return {
    debug: (message, details) => emit("debug", "debug", message, details),
    info: (message, details) => emit("info", "info", message, details),
    warn: (message, details) => emit("error", "warn", message, details),
    error: (message, details) => emit("error", "error", message, details),
  }
}

/** How many appended lines between size checks after startup. */
const ROTATE_CHECK_LINES = 500

/**
 * Rename `path` to `<path>.1` when it exceeds `maxBytes`, replacing the
 * previous generation. Rotation is best effort: a failed stat or rename must
 * never break logging.
 */
export async function rotateLogFile(path: string, maxBytes: number): Promise<boolean> {
  if (!(maxBytes > 0)) return false
  try {
    const info = await stat(path)
    if (info.size < maxBytes) return false
    const rotated = `${path}.1`
    await rm(rotated, { force: true })
    await rename(path, rotated)
    return true
  } catch {
    return false
  }
}

/**
 * JSON-lines logger. OpenCode does not surface plugin `console.*` output in its
 * server log, so an opt-in file is the only reliable way to inspect lifecycle
 * events in production.
 */
export function fileLogger(level: LogLevel, path: string, maxBytes = 0): Logger {
  const threshold = RANK[level]
  let writes = 0
  void rotateLogFile(path, maxBytes)

  const emit = (minimum: LogLevel, method: Level, message: string, details?: Record<string, unknown>): void => {
    if (threshold < RANK[minimum]) return
    const line = `${JSON.stringify({ ts: new Date().toISOString(), level: method, message, ...details })}\n`
    void appendFile(path, line, "utf8").catch(() => {
      // Logging must never break the plugin lifecycle.
    })
    writes += 1
    if (maxBytes > 0 && writes % ROTATE_CHECK_LINES === 0) void rotateLogFile(path, maxBytes)
  }

  return {
    debug: (message, details) => emit("debug", "debug", message, details),
    info: (message, details) => emit("info", "info", message, details),
    warn: (message, details) => emit("error", "warn", message, details),
    error: (message, details) => emit("error", "error", message, details),
  }
}

/** Fan a log line out to multiple sinks. */
export function compositeLogger(...loggers: readonly Logger[]): Logger {
  const call = (method: Level) => (message: string, details?: Record<string, unknown>) => {
    for (const logger of loggers) logger[method](message, details)
  }
  return {
    debug: call("debug"),
    info: call("info"),
    warn: call("warn"),
    error: call("error"),
  }
}

/**
 * Merge stable fields into every log line. Per-call details win, so a caller
 * can still report a more specific workspace or session value.
 */
export function withContext(logger: Logger, context: Record<string, unknown>): Logger {
  const call = (method: Level) => (message: string, details?: Record<string, unknown>) => {
    logger[method](message, { ...context, ...details })
  }
  return {
    debug: call("debug"),
    info: call("info"),
    warn: call("warn"),
    error: call("error"),
  }
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}
