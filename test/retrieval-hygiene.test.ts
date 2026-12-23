import assert from "node:assert/strict"
import { test } from "node:test"
import { indexToolCalls } from "../src/protect.js"
import { buildQuery, tokenize } from "../src/retrieval.js"
import type { RequestMessage } from "../src/types.js"

function userMessage(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

function assistantMessage(text: string): RequestMessage {
  return { role: "assistant", content: [{ type: "text", text }] }
}

function callMessage(id: string, name: string, input: unknown): RequestMessage {
  return { role: "assistant", content: [{ type: "tool-call", id, name, input }] }
}

test("buildQuery excludes dependency and build paths by default and counts them", () => {
  const messages = [
    userMessage("fix checkout bugs in src/checkout.ts and /var/www/html/ecom-headless/node_modules/next/AGENTS.md"),
    callMessage("call-1", "read", { path: "node_modules/next/dist/lib/upgrade/nudge.js" }),
    callMessage("call-2", "read", { path: "vendor/acme/pkg/file.go" }),
    callMessage("call-3", "read", { path: "src/checkout.ts" }),
  ]
  const query = buildQuery(messages, indexToolCalls(messages))
  assert.ok(query.paths.includes("src/checkout.ts"))
  assert.ok(query.paths.every((path) => !/node_modules|\/vendor\//.test(path)))
  assert.ok((query.window.dependencyPathsExcluded ?? 0) >= 3)

  const included = buildQuery(messages, indexToolCalls(messages), 4, {
    includeDependencyPaths: true,
  })
  assert.ok(included.paths.some((path) => path.includes("node_modules")))
  assert.ok(included.paths.some((path) => path.includes("vendor/")))
  assert.equal(included.window.dependencyPathsExcluded ?? 0, 0)
})

test("buildQuery ignores stub marker values as paths", () => {
  const messages = [
    userMessage("inspect checkout"),
    callMessage("call-1", "read", { filePath: "..." }),
    callMessage("call-2", "shell", { command: "..." }),
    callMessage("call-3", "read", { filePath: "src/checkout.ts" }),
  ]
  const query = buildQuery(messages, indexToolCalls(messages))
  assert.ok(query.paths.includes("src/checkout.ts"))
  assert.equal(query.paths.includes("..."), false)
  assert.equal(query.paths.some((path) => /^\.+$/.test(path)), false)
})

test("buildQuery drops meta stopwords only from query terms, not document tokenization", () => {
  const messages = [
    userMessage("implement the jira ticket SWA-647 dryrun based on the release plan, save locally and ensure tests"),
  ]
  const query = buildQuery(messages, indexToolCalls(messages))
  for (const term of ["implement", "jira", "ticket", "dryrun", "based", "release", "plan", "save", "local", "ensure"]) {
    assert.equal(query.terms.has(term), false, `expected ${term} to be filtered`)
  }
  assert.ok(query.terms.has("swa") || query.terms.has("647"))
  // Document-side tokenization keeps ordinary words.
  assert.ok(tokenize("implement the jira ticket").includes("implement"))

  const unfiltered = buildQuery(messages, indexToolCalls(messages), 4, { metaFilter: false })
  assert.ok(unfiltered.terms.has("jira"))
  assert.ok(unfiltered.terms.has("implement"))

  const extra = buildQuery(messages, indexToolCalls(messages), 4, {
    extraStopwords: [" Jira ", "ticket"],
  })
  assert.equal(extra.terms.has("jira"), false)
  assert.equal(extra.terms.has("ticket"), false)
})

test("stale task anchors get less term weight than recent anchors and report anchorAge", () => {
  const messages: RequestMessage[] = [
    userMessage("payment reconciliation reconciliation reconciliation"),
  ]
  for (let index = 0; index < 8; index += 1) {
    messages.push(assistantMessage(`step ${index} touched src/step${index}.ts checkout`))
  }
  messages.push(userMessage("fix checkout order history"))
  const recent = buildQuery(messages, indexToolCalls(messages))
  assert.equal(recent.window.anchorAge, 0)
  assert.ok((recent.terms.get("reconciliation") ?? 0) >= 2 || !recent.terms.has("reconciliation"))

  // A single old task anchor followed by a tool-only + new user window that is not substantive.
  const staleMessages: RequestMessage[] = [
    userMessage("payment reconciliation invoice src/old.ts"),
    assistantMessage("working on src/old.ts"),
    assistantMessage("working on src/a.ts"),
    assistantMessage("working on src/b.ts"),
    assistantMessage("working on src/c.ts"),
    assistantMessage("working on src/new.ts checkout"),
  ]
  const stale = buildQuery(staleMessages, indexToolCalls(staleMessages))
  assert.ok((stale.window.anchorAge ?? 0) > 0, JSON.stringify(stale.window))
  assert.ok(stale.terms.has("payment") || stale.terms.has("reconciliation") || stale.terms.has("invoice"))
  assert.ok((stale.terms.get("payment") ?? 0) <= 2)
  assert.ok(stale.paths[0]?.endsWith("old.ts"))
})

test("bounded term selection prefers recent terms on equal weight", () => {
  // Build 70 one-weight assistant terms; only the newest should survive the cap.
  const oldTerms = Array.from({ length: 70 }, (_, index) => `alpha${String(index).padStart(2, "0")}`)
  const messages: RequestMessage[] = [
    assistantMessage(oldTerms.join(" ")),
    assistantMessage("zeta recentterm"),
  ]
  const query = buildQuery(messages, indexToolCalls(messages))
  assert.ok(query.terms.has("zeta"))
  assert.ok(query.terms.has("recentterm"))
  assert.ok(query.terms.size <= 64)
})
