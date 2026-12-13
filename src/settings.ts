import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { parseOptions } from "./options.js"
import type { Logger, Options } from "./types.js"

const SETTINGS_FILE = ".opencode/context-clues.json"

/**
 * Resolve the effective options for a project.
 *
 * The plugin always reads `.opencode/context-clues.json` from the canonical
 * checkout, not from the current worktree. The file is intentionally ignored by
 * Git: it belongs to one member of the team. Every worktree on that machine
 * sees the same settings.
 *
 * The file is optional. When it is absent, the inline plugin options apply.
 * When it exists, its values are merged over the inline options. A malformed
 * file is logged and ignored.
 */
export async function resolveProjectOptions(
  rawOptions: unknown,
  canonicalDirectory: string,
  logger: Logger,
): Promise<Options> {
  const base = parseOptions(rawOptions)
  const settingsPath = resolve(canonicalDirectory, SETTINGS_FILE)
  const settings = await readSettings(settingsPath, logger)
  return settings ? mergeSettings(base, settings) : base
}

/** Merge one JSON settings document over the already-parsed plugin options. */
function mergeSettings(base: Options, layer: Record<string, unknown>): Options {
  return parseOptions({
    ...base,
    ...layer,
  })
}

/**
 * Read the optional per-member settings file. A missing file is expected and
 * falls back to inline options; malformed content is logged and ignored.
 */
async function readSettings(
  path: string,
  logger: Logger,
): Promise<Record<string, unknown> | undefined> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      logger.debug("no project settings file; using inline options", { path })
    } else {
      logger.error("failed to read project settings", {
        path,
        error: String(error),
      })
    }
    return undefined
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    logger.error("invalid project settings JSON", {
      path,
      error: String(error),
    })
    return undefined
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    logger.error("project settings must be a JSON object", { path })
    return undefined
  }

  return parsed as Record<string, unknown>
}
