// Run every test file without relying on shell glob expansion.
//
// `node --test test/*.test.ts` only works when the caller expands the glob
// (POSIX shells) or when Node itself does (22+). On Node 20 under cmd.exe or
// PowerShell the pattern is passed through literally and the run fails. This
// runner enumerates the directory and hands Node an explicit file list, so the
// same `npm test` works on every supported Node version and platform.
import { readdirSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const files = readdirSync(here)
  .filter((name) => name.endsWith(".test.ts"))
  .sort()
  .map((name) => join(here, name))

if (files.length === 0) {
  console.error("no test files found in test/")
  process.exit(1)
}

const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", ...files],
  { stdio: "inherit" },
)

process.exit(result.status ?? 1)
