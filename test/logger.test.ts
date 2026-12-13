import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { rotateLogFile, withContext } from "../src/logger.js"
import type { Logger } from "../src/types.js"

async function workspace(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "context-clues-log-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test("rotateLogFile leaves a small log in place", async (t) => {
  const directory = await workspace(t)
  const path = join(directory, "plugin.log")
  await writeFile(path, "small", "utf8")

  assert.equal(await rotateLogFile(path, 1_000), false)
  assert.equal(await readFile(path, "utf8"), "small")
})

test("rotateLogFile renames an oversized log and replaces the previous generation", async (t) => {
  const directory = await workspace(t)
  const path = join(directory, "plugin.log")
  await writeFile(path, "x".repeat(200), "utf8")
  await writeFile(`${path}.1`, "old", "utf8")

  assert.equal(await rotateLogFile(path, 100), true)
  await assert.rejects(stat(path))
  assert.equal((await readFile(`${path}.1`, "utf8")).length, 200)
})

test("rotateLogFile is a no-op when rotation is disabled", async (t) => {
  const directory = await workspace(t)
  const path = join(directory, "plugin.log")
  await writeFile(path, "x".repeat(200), "utf8")

  assert.equal(await rotateLogFile(path, 0), false)
  assert.equal((await readFile(path, "utf8")).length, 200)
})

test("withContext merges base fields and lets call details win", () => {
  const events: { level: string; message: string; details?: Record<string, unknown> }[] = []
  const logger: Logger = {
    debug: (message, details) => events.push({ level: "debug", message, details }),
    info: (message, details) => events.push({ level: "info", message, details }),
    warn: (message, details) => events.push({ level: "warn", message, details }),
    error: (message, details) => events.push({ level: "error", message, details }),
  }

  const contextual = withContext(logger, { pid: 42, workspace: "/work", setupId: "abc" })
  contextual.info("hello", { workspace: "/override", sessionID: "ses_1" })
  contextual.debug("quiet")

  assert.deepEqual(events[0], {
    level: "info",
    message: "hello",
    details: { pid: 42, workspace: "/override", setupId: "abc", sessionID: "ses_1" },
  })
  assert.deepEqual(events[1], {
    level: "debug",
    message: "quiet",
    details: { pid: 42, workspace: "/work", setupId: "abc" },
  })
})
