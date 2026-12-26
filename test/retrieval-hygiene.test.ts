import assert from "node:assert/strict"
import { homedir } from "node:os"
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

test("command instruction templates do not become stale retrieval anchors", () => {
  const template = [
    "# Web Feature End-to-End Verification",
    "",
    "## Goal",
    "",
    "Verify that the implemented web feature works end-to-end using a real browser.",
    "Capture assertions during the page flow and confirm every affected control behaves correctly.",
    "Check that buttons, forms, and navigation behave on desktop and mobile viewports.",
    "",
    "## Execution Protocol",
    "",
    "1. Read the plan and identify the affected actions and buttons.",
    "2. Reproduce the bug in the desktop and mobile viewport.",
    "3. Record assertions and DOM changes during the transition.",
    "4. Re-run the verification checklist before submitting the closeout report.",
    "",
    "## Verification Checklist",
    "",
    "- Confirm the task is complete and no assertion fails.",
    "- Submit the closeout report with the affected files and observed changes.",
  ].join("\n")
  const messages: RequestMessage[] = [
    userMessage("fix payment result history guard on the order access page"),
  ]
  for (let index = 0; index < 10; index += 1) {
    messages.push(callMessage(`call-before-${index}`, "read", { path: `src/payment-${index}.js` }))
  }
  messages.push(userMessage(template))
  for (let index = 10; index < 20; index += 1) {
    messages.push(callMessage(`call-after-${index}`, "read", { path: `src/order-${index}.js` }))
  }

  const query = buildQuery(messages, indexToolCalls(messages))
  assert.equal(query.terms.has("assertions"), false)
  assert.equal(query.terms.has("during"), false)
  assert.equal(query.terms.has("closeout"), false)
  assert.ok(query.terms.has("payment") || query.terms.has("guard"))
})

test("buildQuery ignores temporary screenshot and media paths", () => {
  const messages = [
    userMessage(
      "fix the order payment redirect; screenshot /tmp/opencode/see_36.0.png and acfcvn.localhost/media/headless/cart_promo.png",
    ),
    callMessage("call-1", "read", { filePath: "/tmp/opencode/see_42.0.png" }),
    callMessage("call-2", "shell", { command: "ffmpeg -i /tmp/opencode/screen-capture.webm frame.png" }),
    callMessage("call-3", "read", { filePath: "/var/www/html/ecom-headless/src/order/payment.ts" }),
  ]
  const query = buildQuery(messages, indexToolCalls(messages))
  assert.ok(query.paths.includes("/var/www/html/ecom-headless/src/order/payment.ts"))
  assert.equal(query.paths.some((path) => /\.(png|jpe?g|webm|mp4)$/i.test(path)), false)
  assert.equal(query.terms.has("png"), false)
  assert.equal(query.terms.has("webm"), false)
})

test("meta-only user imperatives do not replace the task anchor", () => {
  const messages: RequestMessage[] = [
    userMessage("please resolve the conflicts in SWA-557 region stock review"),
    {
      role: "assistant",
      content: [{
        type: "text",
        text: "Resolved the merge conflict in the checkout module and verified the regional stock checks.",
      }],
    },
    userMessage("commit and push it"),
  ]
  for (let index = 0; index < 3; index += 1) {
    messages.push(callMessage(`call-after-${index}`, "read", { path: `src/cart-${index}.ts` }))
  }

  const query = buildQuery(messages, indexToolCalls(messages))
  assert.equal(query.gated, false)
  assert.ok(query.terms.has("conflicts"))
  assert.ok(query.terms.has("region") || query.terms.has("stock"))
})

test("system messages do not become retrieval terms or paths", () => {
  const messages: RequestMessage[] = [
    userMessage("fix order payment redirect"),
    {
      role: "system",
      content: "Today's date is now: Thu Dec 24 2026\nNew project references are available in addition to those previously listed:\n  <reference>\n    <name>magento</name>\n    <path>/var/www/html/magento/</path>\n    <description>Magento 2.4.7-p3 Enterprise (Adobe Commerce).</description>\n  </reference>",
    },
    callMessage("call-1", "shell", { command: "git status" }),
  ]
  const query = buildQuery(messages, indexToolCalls(messages))
  assert.equal(query.terms.has("2026"), false)
  assert.equal(query.terms.has("date"), false)
  assert.equal(query.terms.has("today"), false)
  assert.equal(query.terms.has("thu"), false)
  assert.equal(query.paths.includes("/var/www/html/magento"), false)
  assert.ok(query.terms.has("payment"))
  assert.equal(query.window.injected, 1)
})

test("contractions do not leak fragments such as ll, ve, don, or re", () => {
  assert.equal(tokenize("I'll verify we've fixed don't they're won't").some((term) =>
    ["ll", "ve", "don", "re", "won"].includes(term)), false)
  const messages: RequestMessage[] = [
    userMessage("I'll verify we've fixed the order redirect, don't change unrelated files."),
  ]
  const query = buildQuery(messages, indexToolCalls(messages))
  assert.equal(query.terms.has("ll"), false)
  assert.equal(query.terms.has("ve"), false)
  assert.equal(query.terms.has("don"), false)
  assert.ok(query.terms.has("redirect"))
})

test("buildQuery drops host-log prose, bookkeeping, media-word, and backup paths", () => {
  const query = buildQuery(
    [userMessage(
      "Review Gas/Food/Coffee/Restrooms and Status/Verified/Bugs/Blockers, media/base64/tool-call, "
        + "legacy .opencode/wiki/index.md, log.md, index.md, and ACFC/Magento/BFF, plus "
        + "/var/www/html/ecom-headless/src/order/payment.ts and "
        + "/var/www/html/ecom-headless/.opencode/wiki/index.md",
    )],
    new Map(),
  )

  assert.deepEqual(query.paths, [
    "ACFC/Magento/BFF",
    "/var/www/html/ecom-headless/src/order/payment.ts",
  ])
  const docs = buildQuery([userMessage("update /repo/docs/index.md")], new Map())
  assert.deepEqual(docs.paths, ["/repo/docs/index.md"])
})

test("buildQuery keeps parenthesized path segments and strips prose wrappers", () => {
  const query = buildQuery(
    [userMessage("inspect /worktrees/Team(Ops)/src/app.ts and (see /worktrees/Team(Ops)/src/other.ts)")],
    new Map(),
  )

  assert.deepEqual(query.paths, [
    "/worktrees/Team(Ops)/src/app.ts",
    "/worktrees/Team(Ops)/src/other.ts",
  ])
})

test("buildQuery drops the home root and backups but keeps paths under home", () => {
  const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "")
  const query = buildQuery(
    [userMessage(
      `inspect ${home}, ${home}/notes/order.ts, and `
        + `${home}/AppData/Local/Temp/ecom-headless-wiki-log.md.bak`,
    )],
    new Map(),
  )

  assert.deepEqual(query.paths, [`${home}/notes/order.ts`])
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
