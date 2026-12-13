import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { silentLogger } from "../src/logger.js"
import { resolveProjectOptions } from "../src/settings.js"

function fixture(settings?: string): string {
  const root = mkdtempSync(join(tmpdir(), "context-clues-settings-"))
  if (settings !== undefined) {
    const dir = join(root, ".opencode")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "context-clues.json"), settings)
  }
  return root
}

test("inline options apply when the canonical settings file is absent", async (t) => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const options = await resolveProjectOptions(
    { logLevel: "debug", softCeiling: 100_000 },
    root,
    silentLogger,
  )

  assert.equal(options.logLevel, "debug")
  assert.equal(options.softCeiling, 100_000)
  assert.equal("settingsFile" in options, false)
})

test("settings are read from .opencode in the canonical checkout and layered over inline options", async (t) => {
  const root = fixture(
    JSON.stringify({
      mode: "observe",
      softCeiling: 90_000,
      keepRecentMessages: 4,
    }),
  )
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const options = await resolveProjectOptions(
    { logLevel: "debug", safetyTokens: 1_000 },
    root,
    silentLogger,
  )

  assert.equal(options.mode, "observe")
  assert.equal(options.softCeiling, 90_000)
  assert.equal(options.keepRecentMessages, 4)
  assert.equal(options.safetyTokens, 1_000)
  assert.equal(options.logLevel, "debug")
})

test("an invalid settings file is logged and ignored", async (t) => {
  for (const contents of ["{ not json", '"nope"']) {
    const root = fixture(contents)
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const options = await resolveProjectOptions({ logLevel: "debug" }, root, silentLogger)

    assert.equal(options.logLevel, "debug")
  }
})

test("a sibling local settings file is ignored", async (t) => {
  const root = fixture(
    JSON.stringify({
      mode: "observe",
      softCeiling: 90_000,
    }),
  )
  writeFileSync(
    join(root, ".opencode", "context-clues.local.json"),
    JSON.stringify({
      mode: "enforce",
      softCeiling: 10_000,
    }),
  )
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const options = await resolveProjectOptions({ softCeiling: 50_000 }, root, silentLogger)

  assert.equal(options.mode, "observe")
  assert.equal(options.softCeiling, 90_000)
})
