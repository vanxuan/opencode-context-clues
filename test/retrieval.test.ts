import assert from "node:assert/strict"
import { homedir } from "node:os"
import { test } from "node:test"
import {
  buildQuery,
  captureChunks,
  chunkText,
  createIndex,
  createRetrievalState,
  currentToolPaths,
  search,
  shadowResult,
  tokenize,
  trimState,
  type RetrievalChunk,
  type RetrievalQuery,
} from "../src/retrieval.js"
import { indexToolCalls } from "../src/protect.js"
import { DEFAULT_OPTIONS } from "../src/options.js"
import type { RequestMessage } from "../src/types.js"

function userMessage(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

function callMessage(id: string, name: string, input: unknown): RequestMessage {
  return { role: "assistant", content: [{ type: "tool-call", id, name, input }] }
}

function toolMessage(id: string, name: string, value: string): RequestMessage {
  return {
    role: "tool",
    content: [{ type: "tool-result", id, name, result: { type: "text", value } }],
  }
}

function chunk(id: string, path: string, text: string, seq: number, callId = id): RetrievalChunk {
  return { id, callId, tool: "read", paths: [path], text, tokens: 20, seq }
}

test("tokenize splits identifiers and paths", () => {
  assert.deepEqual(tokenize("applyDiscount src/checkout.ts WEB-509"), [
    "apply", "discount", "src", "checkout", "ts", "web", "509",
  ])
  assert.deepEqual(tokenize("the and for"), [])
})

test("chunkText keeps pieces within the limit", () => {
  const text = `${"a".repeat(100)}\n${"b".repeat(100)}`
  const chunks = chunkText(text, 120, 20)

  assert.ok(chunks.length > 1)
  assert.ok(chunks.every((piece) => piece.length <= 120))
  assert.match(chunks[0] ?? "", /^a/)
  assert.match(chunks[chunks.length - 1] ?? "", /b$/)
})

test("captureChunks adds, deduplicates, and evicts by cap", () => {
  const state = createRetrievalState(undefined, 1)
  const capture = {
    callId: "call-1",
    tool: "read",
    paths: ["src/a.ts"],
    text: "x".repeat(5_000),
  }
  const limits = { maxChunks: 2, maxBytes: 1_000_000, charsPerToken: 4 }

  const first = captureChunks(state, capture, limits)
  assert.equal(first.added, 3)
  assert.equal(first.evicted, 1)
  assert.equal(state.chunks.length, 2)

  const second = captureChunks(state, capture, limits)
  assert.equal(second.added, 0)
  assert.equal(state.chunks.length, 2)
})

test("captureChunks evicts by byte cap", () => {
  const state = createRetrievalState(undefined, 1)
  const result = captureChunks(
    state,
    { callId: "call-1", tool: "read", paths: [], text: "y".repeat(4_000) },
    { maxChunks: 10, maxBytes: 2_500, charsPerToken: 4 },
  )

  assert.ok(result.added > 1)
  assert.ok(state.chunks.length < result.added)
  assert.ok(state.chunks.reduce((sum, entry) => sum + entry.text.length, 0) <= 2_500)
})

test("buildQuery weights user text and collects active paths", () => {
  const messages = [
    userMessage("fix the checkout discount in src/checkout.ts"),
    callMessage("call-1", "read", { path: "src/cart.ts" }),
  ]

  const query = buildQuery(messages, indexToolCalls(messages))

  assert.ok((query.terms.get("checkout") ?? 0) >= 3)
  assert.ok(query.terms.has("discount"))
  assert.ok(query.paths.includes("src/checkout.ts"))
  assert.ok(query.paths.includes("src/cart.ts"))
})

test("search ranks the path match first", () => {
  const chunks = [
    chunk("one", "src/checkout.ts", "function applyDiscount(cart) { return cart.total * 0.9 }", 0),
    chunk("two", "src/cart.ts", "function addItem(cart, item) { cart.items.push(item) }", 1),
  ]
  const index = createIndex(chunks)
  const query = buildQuery([userMessage("fix the checkout discount")], new Map())
  const hits = search(index, query, 4, 0)

  assert.equal(hits[0]?.chunk.id, "one")
  assert.equal(search(index, query, 4, 0)[0]?.chunk.id, hits[0]?.chunk.id)
})

test("buildQuery skips tool-result messages when filling the window", () => {
  const messages = [
    callMessage("call-1", "read", { path: "src/checkout.ts" }),
    toolMessage("call-1", "read", "first output"),
    toolMessage("call-2", "read", "second output"),
    toolMessage("call-3", "read", "third output"),
  ]

  const query = buildQuery(messages, indexToolCalls(messages), 2)

  assert.deepEqual(query.window, { scanned: 4, considered: 1, used: 1, toolOnly: 3, injected: 0, anchorAge: -1, dependencyPathsExcluded: 0 })
  assert.deepEqual(query.paths, ["src/checkout.ts"])
  assert.equal(query.terms.size, 0)
})

test("search matches an exact path even when the query has no text terms", () => {
  const messages = [callMessage("call-1", "read", { path: "src/checkout.ts" })]
  const query = buildQuery(messages, indexToolCalls(messages))
  const index = createIndex([chunk("one", "src/checkout.ts", "totally different words", 0)])
  const hits = search(index, query, 4, 30)

  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.chunk.id, "one")
  assert.equal(hits[0]?.score, 4)
})

test("default retrievalMinScore keeps a relevant user-term hit that the old 30 floor dropped", () => {
  const chunks: RetrievalChunk[] = []
  for (let seq = 0; seq < 60; seq += 1) {
    const text = seq === 7
      ? "refund policy handler for orders"
      : `module ${seq} handles generic account settings and profile fields`
    chunks.push(chunk(`c-${seq}`, `src/module-${seq}.ts`, text, seq))
  }
  const index = createIndex(chunks)
  const query = buildQuery([userMessage("refund policy")], new Map())
  const defaultHits = search(index, query, 4, DEFAULT_OPTIONS.retrievalMinScore)
  const oldHits = search(index, query, 4, 30)

  assert.equal(DEFAULT_OPTIONS.retrievalMinScore, 6)
  assert.equal(defaultHits[0]?.chunk.id, "c-7")
  assert.ok((defaultHits[0]?.score ?? 0) > 6 && (defaultHits[0]?.score ?? 0) < 30)
  assert.equal(oldHits.length, 0)
})

test("search can exclude the active tool-call paths from the exact-path bypass", () => {
  const messages = [callMessage("call-1", "read", { path: "src/checkout.ts" })]
  const query = buildQuery(messages, indexToolCalls(messages))
  const index = createIndex([chunk("one", "src/checkout.ts", "totally different words", 0)])

  assert.equal(search(index, query, 4, 30).length, 1)
  assert.deepEqual(search(index, query, 4, 30, undefined, ["src/checkout.ts"]), [])
  assert.deepEqual(search(index, query, 4, 30, undefined, ["src/other.ts"]).length, 1)
})

test("currentToolPaths reads the newest tool-call message", () => {
  const messages = [
    userMessage("inspect both files"),
    callMessage("call-1", "read", { path: "src/a.ts" }),
    toolMessage("call-1", "read", "first"),
    callMessage("call-2", "read", { path: "src/b.ts" }),
    toolMessage("call-2", "read", "second"),
  ]

  assert.deepEqual(currentToolPaths(messages, indexToolCalls(messages)), ["src/b.ts"])
  assert.deepEqual(currentToolPaths([userMessage("no calls")], new Map()), [])
})

test("buildQuery strips directory noise from text paths", () => {
  const absolute = "/var/www/html/.worktrees/demo-ses_localworktree01/web/src/TrackOrderPopup.tsx"
  const query = buildQuery(
    [userMessage(`fix the checkout popup at ${absolute} with width 50/50 and port 11434/api; see https://example.com/foo`)],
    new Map(),
  )

  assert.deepEqual(query.paths, [absolute])
  assert.equal(query.terms.has("checkout"), true)
  assert.equal(query.terms.has("track"), true)
  assert.equal(query.terms.has("order"), true)
  assert.equal(query.terms.has("popup"), true)
  for (const noise of ["var", "www", "html", "worktrees", "demo", "localworktree01", "web", "src", "50", "11434", "api", "https", "example", "com", "foo"]) {
    assert.equal(query.terms.has(noise), false, `unexpected term: ${noise}`)
  }
})

test("buildQuery does not extract URL paths as filesystem paths", () => {
  const query = buildQuery(
    [userMessage("use `http://host.docker.internal:11434/api/generate` and https://example.com/a/b/c.json; edit /var/www/html/app.php")],
    new Map(),
  )

  assert.deepEqual(query.paths, ["/var/www/html/app.php"])
  for (const noise of ["host", "docker", "internal", "11434", "api", "generate", "example", "com", "json"]) {
    assert.equal(query.terms.has(noise), false, `unexpected term: ${noise}`)
  }
})

test("buildQuery drops route-like absolute paths in prose", () => {
  const query = buildQuery(
    [userMessage("open /account/return/12899 and inspect /var/www/html/app/code/Order.php")],
    new Map(),
  )

  assert.deepEqual(query.paths, ["/var/www/html/app/code/Order.php"])

  const directory = buildQuery([userMessage("list /var/www/.config/opencode/skills/describe-image")], new Map())
  assert.deepEqual(directory.paths, ["/var/www/.config/opencode/skills/describe-image"])
})

test("buildQuery drops bare host:port fragments", () => {
  const query = buildQuery(
    [userMessage("call host.docker.internal:11434/api/generate directly")],
    new Map(),
  )

  assert.deepEqual(query.paths, [])
  for (const noise of ["host", "docker", "internal", "11434", "api", "generate"]) {
    assert.equal(query.terms.has(noise), false, `unexpected term: ${noise}`)
  }
})

test("buildQuery strips line suffixes and trailing sentence punctuation from paths", () => {
  const query = buildQuery(
    [userMessage(
      "check web/src/components/account/AccountOrders.styles.ts:143-148, "
        + "bff/internal/transport/http/handler/customer_orders.go:42-57, "
        + "Magenest/MobileApi/etc/schema.graphqls:513+, and Order.php:57. "
        + "Also see /var/www/worktrees/session-ses_d820893f3ffez3ETHIRJM3Zo0e. "
        + "and ACFC/Magento/BFF.",
    )],
    new Map(),
  )

  assert.deepEqual(query.paths, [
    "web/src/components/account/AccountOrders.styles.ts",
    "bff/internal/transport/http/handler/customer_orders.go",
    "Magenest/MobileApi/etc/schema.graphqls",
    "Order.php",
    "/var/www/worktrees/session-ses_d820893f3ffez3ETHIRJM3Zo0e",
    "ACFC/Magento/BFF",
  ])
  for (const noise of ["143", "148", "42", "57", "513"]) {
    assert.equal(query.terms.has(noise), false, `unexpected term: ${noise}`)
  }
})

test("buildQuery drops bare hostnames from query terms", () => {
  const query = buildQuery(
    [userMessage(
      "verify tk-dryrun2-cluster-cluster.cluster-cgeqvseveyas.ap-southeast-1.rds.amazonaws.com "
        + "and host.docker.internal:5432; also example.com",
    )],
    new Map(),
  )

  for (const noise of ["amazonaws", "cgeqvseveyas", "cluster", "ap", "com", "rds", "tk", "dryrun2", "internal", "host", "docker", "example", "5432"]) {
    assert.equal(query.terms.has(noise), false, `unexpected term: ${noise}`)
  }
  assert.equal(query.terms.has("verify"), true)
  assert.deepEqual(query.paths, [])
})

test("buildQuery keeps file-like dotted names as text but not framework names as paths", () => {
  const query = buildQuery(
    [userMessage("inspect Next.js, order.test.ts, schema.graphqls, README.md, and app/config.php")],
    new Map(),
  )

  assert.equal(query.paths.includes("Next.js"), false)
  assert.equal(query.terms.has("order"), true)
  assert.equal(query.terms.has("schema"), true)
  assert.equal(query.terms.has("graphqls"), true)
  assert.equal(query.terms.has("config"), true)
  assert.equal(query.terms.has("php"), true)
  // `next` is a continuation word, so only `js` from Next.js is a term.
  assert.equal(query.terms.has("js"), true)
})

test("buildQuery drops slash-separated prose lists as paths", () => {
  const query = buildQuery(
    [userMessage("check helper/provider/page/config, show/hide/re-init, W/L/D, and src/app behavior")],
    new Map(),
  )

  assert.deepEqual(query.paths, [])
  assert.equal(query.terms.has("helper"), true)
  assert.equal(query.terms.has("hide"), true)
})

test("buildQuery drops generic slash lists from compaction summaries", () => {
  const query = buildQuery(
    [userMessage(
      "Cover backend/admin/CLI, template/JS/CSS/layout, CLI/cron/queue, Adminhtml/API/queue, "
        + "REST/GraphQL/mobile, API/mobile/GraphQL/non-browser, and Northern/Southern/Central cookies. "
        + "Real files: /var/www/html/magento/app/code/Magenest/PrismRealStock/Model/Validator.php",
    )],
    new Map(),
  )

  assert.deepEqual(query.paths, [
    "/var/www/html/magento/app/code/Magenest/PrismRealStock/Model/Validator.php",
  ])
})

test("buildQuery drops mixed prose lists from summaries and command templates", () => {
  const query = buildQuery(
    [
      userMessage(
        "Produce final closeout report with tested flows, DB/API/browser evidence, and runtime health. "
          + "Cover Business-rule/region/SelectCart regression and mark non-browser layers "
          + "(API/CLI/queue/native unit tests) as NOT RUN. Real file: "
          + "/var/www/html/ecom-headless/.opencode/plans/SWA-557-impact-test-cases.md",
      ),
    ],
    new Map(),
  )

  assert.deepEqual(query.paths, [
    "/var/www/html/ecom-headless/.opencode/plans/SWA-557-impact-test-cases.md",
  ])
})

test("buildQuery strips a host prefix from a container path reference", () => {
  const query = buildQuery(
    [userMessage("analyze /tmp/context-clues.log in container magento, same as magento:/tmp/context-clues.log")],
    new Map(),
  )

  assert.deepEqual(query.paths, ["/tmp/context-clues.log"])
})

test("buildQuery keeps anchor and recent paths before older window paths", () => {
  const messages = [
    callMessage("call-1", "read", { path: "src/one.ts" }),
    callMessage("call-2", "read", { path: "src/two.ts" }),
    callMessage("call-3", "read", { path: "src/three.ts" }),
    callMessage("call-4", "read", { path: "src/four.ts" }),
    callMessage("call-5", "read", { path: "src/five.ts" }),
    callMessage("call-6", "read", { path: "src/six.ts" }),
    callMessage("call-7", "read", { path: "src/seven.ts" }),
    callMessage("call-8", "read", { path: "src/eight.ts" }),
    userMessage("analyze /tmp/context-clues.log in container magento for bug fixing"),
  ]

  const query = buildQuery(messages, indexToolCalls(messages), 8)

  assert.equal(query.paths.length, 8)
  assert.equal(query.paths[0], "/tmp/context-clues.log")
  assert.equal(query.paths[1], "src/eight.ts")
  assert.equal(query.paths.includes("src/one.ts"), false)
})

test("buildQuery ignores dot directory tool paths", () => {
  const messages = [
    callMessage("call-1", "grep", { path: "." }),
    callMessage("call-2", "read", { path: "src/app/core.ts" }),
  ]

  const query = buildQuery(messages, indexToolCalls(messages))

  assert.deepEqual(query.paths, ["src/app/core.ts"])
})

test("buildQuery expands home-relative tilde paths", () => {
  const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "")
  const query = buildQuery(
    [userMessage("inspect ~/.config/opencode/skills/describe-image/scripts/describe_image.py and ~/notes/todo.md")],
    new Map(),
  )

  assert.deepEqual(query.paths, [
    `${home}/.config/opencode/skills/describe-image/scripts/describe_image.py`,
    `${home}/notes/todo.md`,
  ])
  assert.equal(query.terms.has("describe"), true)
  assert.equal(query.terms.has("image"), true)
})

test("search and currentToolPaths match home-relative paths after expansion", () => {
  const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "")
  const file = `${home}/.config/opencode/skills/describe-image/scripts/describe_image.py`
  const messages = [
    userMessage("inspect ~/.config/opencode/skills/describe-image/scripts/describe_image.py"),
    callMessage("call-1", "read", { path: "~/.config/opencode/skills/describe-image/scripts/describe_image.py" }),
  ]
  const calls = indexToolCalls(messages)
  const query = buildQuery(messages, calls)
  const index = createIndex([chunk("one", file, "totally different words", 0)])

  assert.equal(query.paths.includes(file), true)
  assert.deepEqual(currentToolPaths(messages, calls), [file])
  assert.equal(search(index, query, 4, 30)[0]?.chunk.id, "one")
  assert.deepEqual(search(index, query, 4, 30, undefined, [file]), [])
})

test("buildQuery restores a leading slash on known roots and keeps prose pairs", () => {
  const query = buildQuery(
    [userMessage("read var/www/html/app/code/Magenest/CheckOrder/Model/Order.php and read/write support")],
    new Map(),
  )

  assert.ok(query.paths.includes("/var/www/html/app/code/Magenest/CheckOrder/Model/Order.php"))
  assert.equal(query.terms.has("var"), false)
  assert.equal(query.terms.has("www"), false)
  assert.equal(query.terms.has("read"), true)
  assert.equal(query.terms.has("write"), true)
  assert.equal(query.terms.has("order"), true)
})

test("search boosts an absolute text path after sanitizing", () => {
  const path = "/var/www/html/magento/app/code/Magenest/CheckOrder/Model/Order.php"
  const query = buildQuery([userMessage(`inspect ${path}`)], new Map())
  const index = createIndex([
    chunk("one", path, "totally different words", 0),
    chunk("two", "src/other.ts", "checkout discount", 1),
  ])

  const hits = search(index, query, 4, 0)
  assert.equal(hits[0]?.chunk.id, "one")
})

test("buildQuery gates continuation-only messages", () => {
  const query = buildQuery([userMessage("please carry out the nex phase")], new Map())

  assert.equal(query.gated, true)
  assert.deepEqual([...query.terms.keys()], ["phase"])
  assert.deepEqual(search(createIndex([chunk("one", "src/a.ts", "phase delivery", 0)]), query, 4, 0), [])
})

test("buildQuery skips a continuation message when choosing the anchor", () => {
  const messages = [
    userMessage("fix the checkout discount"),
    callMessage("call-1", "read", { path: "src/a.ts" }),
    userMessage("please continue"),
  ]

  const query = buildQuery(messages, indexToolCalls(messages), 2)

  assert.equal(query.gated, false)
  assert.ok(query.terms.has("checkout"))
  assert.ok(query.terms.has("discount"))
  assert.equal(query.terms.has("continue"), false)
})

test("buildQuery skips injected background-result messages and their ids", () => {
  const injected = userMessage(
    '<background-result kind="shell" id="sh_24e5bef960017WDrvY2FJZ6PB3" state="completed" '
      + 'command="cd /var/www/html/.worktrees/demo-ses_localworktree02/bff && go run .">\n'
      + 'command completed',
  )
  const messages = [
    userMessage("fix the checkout discount"),
    injected,
    callMessage("call-1", "read", { path: "src/checkout.ts" }),
  ]

  const query = buildQuery(messages, indexToolCalls(messages), 2)

  assert.equal(query.window.injected, 1)
  assert.equal(query.terms.has("background"), false)
  assert.equal(query.terms.has("completed"), false)
  assert.equal(query.terms.has("command"), false)
  assert.equal(query.terms.has("checkout"), true)
  assert.ok(query.paths.includes("src/checkout.ts"))
})

test("buildQuery skips host-injected Instructions-from files and background notices", () => {
  const instruction = userMessage(
    "Instructions from: /var/www/html/ecom-headless/node_modules/next/AGENTS.md\n"
      + "## This is NOT the Next.js you know\n"
      + "This version has breaking changes — APIs, conventions, and file structure may all differ.",
  )
  const notice = userMessage(
    "User requested that active blocking work be moved to the background. "
      + "Backgrounded work: - shell: git add src/checkout.ts",
  )
  const messages = [
    userMessage("fix the checkout discount"),
    instruction,
    notice,
    callMessage("call-1", "read", { path: "src/checkout.ts" }),
  ]

  const query = buildQuery(messages, indexToolCalls(messages), 3)

  assert.equal(query.window.injected, 2)
  for (const term of ["instructions", "node", "modules", "next", "apis", "ap", "conventions", "background", "blocking", "backgrounded"]) {
    assert.equal(query.terms.has(term), false, `unexpected injected term ${term}`)
  }
  assert.equal(query.terms.has("checkout"), true)
  assert.equal(query.paths.some((path) => path.includes("node_modules")), false)
  assert.ok(query.paths.includes("src/checkout.ts"))
})

test("buildQuery skips retrieval evidence messages as injected wrappers", () => {
  const evidence = userMessage(
    '<retrieval-evidence source="context-clues">\n'
      + "Recovered excerpts from earlier tool output: leakedterm checkoutsecret\n"
      + "</retrieval-evidence>",
  )
  const messages = [
    userMessage("fix the payment gateway"),
    evidence,
    callMessage("call-1", "read", { path: "src/payment.ts" }),
  ]

  const query = buildQuery(messages, indexToolCalls(messages))

  assert.equal(query.window.injected, 1)
  for (const term of ["retrieval", "evidence", "recovered", "excerpts", "leakedterm", "checkoutsecret"]) {
    assert.equal(query.terms.has(term), false, `unexpected evidence term ${term}`)
  }
  assert.equal(query.terms.has("payment"), true)
  assert.ok(query.paths.includes("src/payment.ts"))
})

test("buildQuery folds Vietnamese diacritics and drops weak numbers", () => {
  const query = buildQuery(
    [userMessage('Thêm màu xanh cho điểm cộng và màu đỏ cho điểm trừ giống ACFC, xem 4.090.000,00 đ và PR 12, ticket SWA-647.')],
    new Map(),
  )

  for (const term of ["trang", "tr", "ng", "gi", "cho", "va", "090", "000", "00", "12"]) {
    assert.equal(query.terms.has(term), false, `unexpected noise term ${term}`)
  }
  for (const term of ["mau", "xanh", "diem", "cong", "tru", "giong", "acfc", "647"]) {
    assert.equal(query.terms.has(term), true, `missing folded term ${term}`)
  }
  assert.deepEqual(tokenize("Điểm kiểm tra trạng thái"), ["diem", "kiem", "tra", "trang", "thai"])
})

test("tokenize keeps uppercase hash and ID runs whole", () => {
  const digest = "A3E19B77E4C95470926AC69B6EE84F2A23EA584B496E5B5E29D3B0AE6081D2F4"

  // A digit before an uppercase letter is not a camelCase boundary. Splitting
  // it here produced `a3`, `a23`, `ac69`, `ae6081` terms that slipped past the
  // opaque-term filter and showed up in the shadow query.
  assert.deepEqual(tokenize(digest), [digest.toLowerCase()])
  assert.deepEqual(tokenize("F3B4A47C"), ["f3b4a47c"])
  assert.deepEqual(tokenize("applyDiscount v2Beta getElementById"), [
    "apply", "discount", "v2", "beta", "get", "element", "id",
  ])
})

test("buildQuery drops a long hash instead of querying its fragments", () => {
  const digest = "A3E19B77E4C95470926AC69B6EE84F2A23EA584B496E5B5E29D3B0AE6081D2F4"
  const query = buildQuery([userMessage(`AAB sha256 ${digest} round 5`)], new Map())

  assert.equal(query.terms.has("round"), true)
  assert.equal(query.terms.has("5"), false)
  for (const fragment of ["a3", "a23", "a47", "ac69", "ae6081"]) {
    assert.equal(query.terms.has(fragment), false, `unexpected fragment ${fragment}`)
  }
})

test("buildQuery drops opaque identifiers and credential-like tokens", () => {
  const query = buildQuery(
    [userMessage("login abc12345 token 0123456789abcdef ticket WEB-594 checkout")],
    new Map(),
  )

  assert.equal(query.terms.has("abc12345"), false)
  assert.equal(query.terms.has("0123456789abcdef"), false)
  assert.equal(query.terms.has("594"), true)
  assert.equal(query.terms.has("checkout"), true)
})

test("buildQuery redacts credential lines and never leaks mixed-case fragments", () => {
  const message = [
    "# Jira ticket `SWA-603` implementation",
    "- customer credentials (if needed): `0862603826/Abc12345!`",
    "- admin credentials (if needed): `xuandv/Abc12345!`",
    "- db host: `tk-dryrun2-cluster-cluster.cluster-cgeqvseveyas.ap-southeast-1.rds.amazonaws.com`",
    "- db password: `y6fvktMhb5EADYU1oy0B`",
    "- db name: `acfc`",
    "Tested on Swarovski dryrun (customer `0862603826`, order 7000000743).",
  ].join("\n")
  const query = buildQuery([userMessage(message)], new Map())

  for (const leaked of ["0862603826", "xuandv", "abc12345", "y6fvkt", "mhb5eadyu1oy0b", "amazonaws"]) {
    assert.equal(query.terms.has(leaked), false, `unexpected leaked term ${leaked}`)
  }
  assert.equal(query.terms.has("acfc"), true)
  assert.equal(query.terms.has("7000000743"), true)
  assert.equal(query.terms.has("credentials"), true)
  assert.deepEqual(query.paths, [])
})

test("buildQuery drops an opaque mixed-case run whole instead of leaking a fragment", () => {
  const secret = "y6fvktMhb5EADYU1oy0B"
  const query = buildQuery([userMessage(`rotate ${secret} and check orderItem2`)], new Map())

  assert.equal(query.terms.has("y6fvkt"), false)
  assert.equal(query.terms.has("mhb5eadyu1oy0b"), false)
  assert.equal(query.terms.has("rotate"), true)
  // Pure alphabetic camelCase words inside an opaque run still contribute.
  assert.equal(query.terms.has("order"), true)
  assert.equal(query.terms.has("item2"), false)
})

test("buildQuery rejects class-method references and git refs as paths", () => {
  const query = buildQuery([
    userMessage("explain Magento/Sales/Model/Order::_canReorder and origin/bug/SWA-634-payment-result-reload please"),
  ], new Map())

  assert.deepEqual(query.paths, [])
  assert.equal(query.terms.has("reorder"), true)
  assert.equal(query.terms.has("payment"), true)
})

test("buildQuery counts each term once per message and caps its weight", () => {
  const messages = [
    userMessage("checkout discount"),
    { role: "assistant", content: [{ type: "text", text: "checkout discount" }] },
    userMessage("checkout discount"),
    { role: "assistant", content: [{ type: "text", text: "checkout discount" }] },
    userMessage("checkout discount"),
  ]

  const query = buildQuery(messages, new Map())

  assert.equal(query.gated, false)
  assert.equal(query.terms.get("checkout"), 6)
})

test("buildQuery always includes the most recent user message", () => {
  const messages = [
    userMessage("fix the checkout discount"),
    callMessage("call-1", "read", { path: "src/a.ts" }),
    callMessage("call-2", "read", { path: "src/b.ts" }),
    callMessage("call-3", "read", { path: "src/c.ts" }),
    callMessage("call-4", "read", { path: "src/d.ts" }),
  ]

  const query = buildQuery(messages, indexToolCalls(messages), 2)

  assert.ok(query.terms.has("checkout"))
  assert.equal(query.window.used, 3)
  assert.ok(query.paths.includes("src/c.ts"))
  assert.ok(query.paths.includes("src/d.ts"))
})

test("search caps chunks per source call", () => {
  const chunks = [
    chunk("a:0", "src/a.ts", "checkout discount", 0, "a"),
    chunk("a:1", "src/a.ts", "checkout discount", 1, "a"),
    chunk("a:2", "src/a.ts", "checkout discount", 2, "a"),
    chunk("b:0", "src/b.ts", "checkout discount", 3, "b"),
  ]
  const index = createIndex(chunks)
  const query = buildQuery([userMessage("checkout discount")], new Map())
  const hits = search(index, query, 3, 0)

  assert.deepEqual(hits.map((hit) => hit.chunk.id), ["b:0", "a:2", "a:1"])
  assert.equal(hits.filter((hit) => hit.chunk.callId === "a").length, 2)
})

test("search returns nothing below the score threshold", () => {
  const index = createIndex([chunk("one", "src/a.ts", "totally unrelated content", 0)])
  const query = buildQuery([userMessage("checkout discount")], new Map())

  assert.deepEqual(search(index, query, 4, 100), [])
})

test("trimState removes the oldest chunks", () => {
  const state = createRetrievalState(undefined, 1)
  state.chunks.push(
    chunk("one", "a.ts", "a", 0),
    chunk("two", "b.ts", "b", 1),
    chunk("three", "c.ts", "c", 2),
  )

  assert.equal(trimState(state, 1, 1_000_000), 2)
  assert.deepEqual(state.chunks.map((entry) => entry.id), ["three"])
})

test("shadowResult reports matched terms before higher-weight absent terms", () => {
  const chunks = [chunk("one", "src/a.ts", "checkout discount logic", 0)]
  const index = createIndex(chunks)
  const terms = new Map<string, number>()
  for (let number = 0; number < 12; number += 1) terms.set(`absent${number}`, 6)
  terms.set("checkout", 1)
  const query: RetrievalQuery = {
    terms,
    paths: [],
    window: { scanned: 0, considered: 0, used: 0, toolOnly: 0, injected: 0, anchorAge: -1, dependencyPathsExcluded: 0 },
    gated: false,
  }

  const shadow = shadowResult(query, index, search(index, query, 4, 0))

  assert.equal(shadow.terms[0], "checkout")
  assert.ok(!shadow.terms.includes("absent0"))
})

test("shadowResult reports all active query paths", () => {
  const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"]
  const query: RetrievalQuery = {
    terms: new Map([["checkout", 1]]),
    paths,
    window: { scanned: 0, considered: 0, used: 0, toolOnly: 0, injected: 0, anchorAge: -1, dependencyPathsExcluded: 0 },
    gated: false,
  }
  const shadow = shadowResult(query, createIndex([]), [], ["e.ts"])

  assert.deepEqual(shadow.paths, paths)
  assert.deepEqual(shadow.excludedPaths, ["e.ts"])
})

test("shadowResult reports selected chunks and totals", () => {
  const chunks = [chunk("one", "src/a.ts", "checkout discount logic", 0)]
  const index = createIndex(chunks)
  const query = buildQuery([userMessage("checkout discount")], new Map())
  const hits = search(index, query, 4, 0)
  const shadow = shadowResult(query, index, hits)

  assert.equal(shadow.mode, "shadow")
  assert.equal(shadow.pressure, true)
  assert.equal(shadow.candidates, 1)
  assert.equal(shadow.selected[0]?.id, "one")
  assert.equal(shadow.wouldInjectTokens, 20)
})
