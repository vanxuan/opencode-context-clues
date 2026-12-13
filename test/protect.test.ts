import assert from "node:assert/strict"
import { test } from "node:test"
import {
  getFilePaths,
  indexToolCalls,
  isToolCallProtected,
  matchesGlob,
  matchesPath,
  matchesToolName,
  stableSignature,
} from "../src/protect.js"
import type { RequestMessage } from "../src/types.js"

test("matchesGlob supports single and double star segments", () => {
  assert.equal(matchesGlob("src/a.ts", "src/*.ts"), true)
  assert.equal(matchesGlob("src/deep/a.ts", "src/*.ts"), false)
  assert.equal(matchesGlob("src/deep/a.ts", "src/**/*.ts"), true)
  assert.equal(matchesGlob("src/a.ts", "src/**/*.ts"), true)
  assert.equal(matchesGlob("src/deep/a.ts", "src/**"), true)
  assert.equal(matchesGlob("README.md", "**/*.md"), true)
})

test("matchesGlob handles question marks, separators, and anchoring", () => {
  assert.equal(matchesGlob("a1.ts", "a?.ts"), true)
  assert.equal(matchesGlob("a12.ts", "a?.ts"), false)
  assert.equal(matchesGlob("src\\deep\\a.ts", "src/deep/*.ts"), true)
  assert.equal(matchesGlob("./src/a.ts", "src/*.ts"), true)
  assert.equal(matchesGlob("xsrc/a.ts", "src/*.ts"), false)
  assert.equal(matchesGlob("src/a.ts.bak", "src/*.ts"), false)
})

test("matchesPath also tries segment suffixes for relative patterns", () => {
  assert.equal(matchesPath("C:/repo/src/a.ts", "src/**"), true)
  assert.equal(matchesPath("C:/repo/src/a.ts", "**/src/**"), true)
  assert.equal(matchesPath("/repo/src/a.ts", "src/*.ts"), true)
  assert.equal(matchesPath("C:/repo/docs/a.md", "src/**"), false)
  assert.equal(matchesPath("/other/src/a.ts", "/abs/src/**"), false)
})

test("matchesToolName accepts exact names, namespace forms, and globs", () => {
  assert.equal(matchesToolName("read", ["read"]), true)
  assert.equal(matchesToolName("read", ["re*"]), true)
  assert.equal(matchesToolName("read", ["write"]), false)
  assert.equal(matchesToolName("read", ["read"], "files"), true)
  assert.equal(matchesToolName("read", ["files.read"], undefined), false)
  assert.equal(matchesToolName("read", ["files.read"], "files"), true)
  assert.equal(matchesToolName("read", []), false)
})

test("getFilePaths extracts path, filePath, multiedit entries, and patch headers", () => {
  assert.deepEqual(getFilePaths("read", { path: "src/a.ts" }), ["src/a.ts"])
  assert.deepEqual(getFilePaths("edit", { filePath: "src/b.ts" }), ["src/b.ts"])
  assert.deepEqual(
    getFilePaths("multiedit", {
      filePath: "src/c.ts",
      edits: [{ filePath: "src/d.ts" }, { filePath: "  " }],
    }),
    ["src/c.ts", "src/d.ts"],
  )
  assert.deepEqual(
    getFilePaths("patch", {
      patchText: [
        "*** Begin Patch",
        "*** Add File: src/new.ts",
        "+export {}",
        "*** Update File: src/old.ts",
        "@@",
        "*** Delete File: src/dead.ts",
        "*** End Patch",
      ].join("\n"),
    }),
    ["src/new.ts", "src/old.ts", "src/dead.ts"],
  )
  assert.deepEqual(getFilePaths("read", "not-an-object"), [])
  assert.deepEqual(getFilePaths("read", {}), [])
})

test("isToolCallProtected applies tool names before file globs", () => {
  const rules = { tools: ["task"], files: ["docs/**"] }

  assert.equal(isToolCallProtected("task", {}, rules), true)
  assert.equal(isToolCallProtected("read", { path: "docs/AGENTS.md" }, rules), true)
  assert.equal(isToolCallProtected("read", { path: "C:/repo/docs/AGENTS.md" }, rules), true)
  assert.equal(isToolCallProtected("read", { path: "src/a.ts" }, rules), false)
  assert.equal(isToolCallProtected("read", { path: "docs/AGENTS.md" }, undefined), false)
  assert.equal(isToolCallProtected("read", undefined, rules), false)
})

test("indexToolCalls maps tool-call parts by id and ignores other parts", () => {
  const messages: RequestMessage[] = [
    {
      role: "assistant",
      content: [
        { type: "text", text: "working" },
        { type: "tool-call", id: "call-1", name: "read", input: { path: "a.ts" } },
        { type: "tool-call", id: "call-2", name: "grep", input: { pattern: "x" } },
      ],
    },
    { role: "tool", content: [{ type: "tool-result", id: "call-1", name: "read", result: { type: "text", value: "ok" } }] },
    { role: "assistant", content: [{ type: "tool-call", id: "bad" }] },
    { role: "assistant", content: "plain text" },
  ]

  const calls = indexToolCalls(messages)
  assert.deepEqual(calls.get("call-1"), { id: "call-1", name: "read", input: { path: "a.ts" } })
  assert.deepEqual(calls.get("call-2"), { id: "call-2", name: "grep", input: { pattern: "x" } })
  assert.equal(calls.has("bad"), false)
  assert.equal(calls.size, 2)
})

test("stableSignature is order independent for object keys", () => {
  const first = stableSignature({ path: "a.ts", limit: 10, nested: { b: 2, a: 1 } })
  const second = stableSignature({ nested: { a: 1, b: 2 }, limit: 10, path: "a.ts" })
  assert.equal(first, second)
  assert.notEqual(stableSignature(["a", "b"]), stableSignature(["b", "a"]))
  assert.equal(stableSignature({ a: undefined, b: 1 }), stableSignature({ b: 1 }))
})
