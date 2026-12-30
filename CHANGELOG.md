# Changelog

Versions 0.1.0-0.1.7 predate this repository, so they have no tagged history
here. Entries below cover what is verifiable from the source and the field
notes; 0.1.8 is the first commit.

## 0.4.4 - 2026-12-30

- **Separate fixed-definition ratio (`fixedCharsPerToken`) and recalibrated
  message ratio.** The 2026-12-30 host pair window (276 matched requests,
  weighted estimate/actual 0.970 at `charsPerToken` 4) showed a consistent
  composition bias: short sessions overestimated (0-50 message band 1.162x)
  while long sessions underestimated (150-300 band 0.944x). Fixed system/tool
  definitions are dense JSON schemas and tokenize about 1.5x more efficiently
  per character than messages, so estimating both at one prose ratio
  overcounted fixed cost and undercounted message growth. `fixedCharsPerToken`
  (default `5.5`, `0` inherits the effective model ratio) now estimates
  system/tool definitions separately; message `charsPerToken` defaults to
  `3.65` for prose and tool output, while `charsPerTokens` still overrides the
  per-model message ratio (Magento/host `opencode/big-pickle` at 5.4 stays
  effectively unchanged because its fixed ratio is 5.5). On the same window
  the split estimates a weighted 0.995 ratio with bands 1.027/0.990/0.995 and
  33 estimated over-soft requests against 32 actual, versus 14 estimated at
  4/4. Request lines log both effective `charsPerToken` and
  `fixedCharsPerToken`; `enabled` logs the configured fixed ratio.
- Validation: 275 tests passing, typecheck clean; new host tests cover fixed
  estimation and `fixedCharsPerToken: 0` inheritance.

## 0.4.3 - 2026-12-28

- **Per-model character-to-token ratio (`charsPerTokens`).** The 2026-12-28
  Magento pair window measured `opencode/big-pickle` at 1.685x estimate/actual
  over 65 requests while `opencode-go/deepseek-v4.1-flash` sat at 0.965x over
  1,131. `charsPerTokens` maps model ids or `provider/model` keys to bounded
  ratios (exact model id wins, then provider-qualified key, then
  `charsPerToken`), and the effective ratio is applied everywhere in the
  request path (fixed system/tools, messages, trimming, diagnostics, retrieval
  evidence sizing) and logged as `charsPerToken` on request and over-budget
  lines. Magento config sets `opencode/big-pickle` to `6.7`.
- **Retrieval score floor recalibrated from 30 to 6.** BM25 scores on real
  captured chunks run roughly 9-20 for one rare weight-3 user term and ~8 for
  two common terms; a single common term stays below 4. The `30` floor
  demanded most query terms at once, so host and Magento pressure requests with
  realistic query terms selected zero chunks (9 of 21 Magento pressure calls
  selected anything, the rest hovered at the threshold). `6` keeps a single
  rare user-term match while still rejecting single-common-term noise; exact
  path bypass is unchanged.
- Validation: 273 tests passing, typecheck clean.

## 0.4.2 - 2026-12-28

- **Compaction checkpoints no longer become retrieval anchors.** Host and
  `magento` 0.4.1 logs showed a replayed compaction summary as a user-role
  message; its documentation prose and paths (`/media/base64/tool-call`,
  `C:/Users/DoVanXuan`, `tests/docs/CHANGELOG/version`, and Magento summary
  lists such as `P0/P1/P2`, `routes/components/APIs`,
  `method/URL/status/body`, `-impact-test-cases.md`) occupied query anchors and
  the eight-path budget for dozens of later requests. Messages carrying
  compaction metadata (`keepID`), the `<conversation-checkpoint>` wrapper, or
  the conservative `## Objective` summary-heading shape are now skipped like
  other host-injected wrappers.
- **Command templates without an H1 are recognized.** The Magento
  `/web-feature-e2e-verification` QA template starts with `Act as a skeptical QA
  tester...` and has no H1, so `isInstructionTemplate` missed it and extracted
  boilerplate paths/terms from all five sections. A template is now recognized
  by role-style preamble or markdown placeholders alongside its headings and
  list steps; only the task preamble before the first `##` heading contributes
  paths and BM25 terms, keeping the substituted ticket/arguments while dropping
  body boilerplate.
- **Assistant prose paths are not query anchors.** Assistant explanations
  mention slash-like prose (`web/BFF/Magento`, `DOM/URL/history/storage`) that
  is not an actual touched file. Paths now come from tool-call inputs and
  non-assistant text; assistant text still contributes terms.
- Validation: 271 tests passing, typecheck clean.

## 0.4.1 - 2026-12-26

- **Query path hygiene from the 0.4.0 host window.** Host logs showed noisy
  anchors consuming the eight-path query budget: legacy wiki bookkeeping
  (`.opencode/wiki/index.md`, `log.md`, bare `index.md`), title-case prose
  lists (`Gas/Food/Coffee/Restrooms`, `Status/Verified/Bugs/Blockers`),
  `media/base64/tool-call` promoted to `/media/...`, a split Windows home
  directory (`C:/Users/DoVanXuan` plus `SeniorDeve/AppData/...`), and backup
  artifacts (`ecom-headless-wiki-log.md.bak`). Parenthesized path segments
  are preserved with balanced trailing prose parentheses stripped; bookkeeping
  names, backup extensions, home-root/ancestor paths, and title-case slash
  prose are dropped; slashless promotion is limited to unambiguous roots
  (`var`, `home`, `usr`, `etc`, `tmp`, `users`, `softs`, `workspace`, ...)
  instead of repository-like names (`media`, `lib`, `bin`, `dev`, `run`,
  `sys`). Real project docs such as `/repo/docs/index.md` and acronym paths
  such as `ACFC/Magento/BFF` still pass.
- **Shadow `wouldInjectTokens` mirrors the inject plan.** Shadow mode now runs
  the same evidence planning as injection: pressure gate, seen/present
  filtering, evidence wrapper and message envelope estimate, the
  `retrievalMaxInjectTokens` cap (default 800), and remaining budget headroom.
  The shadow report adds `pressure`; an under-budget request reports
  `wouldInjectTokens: 0` while still listing candidate hits. Simulated
  pressure injections persist separate `shadowSeenChunkIds`/`shadowSeenHashes`
  fields so repeated requests no longer recount the same chunks (the 0.4.0
  window had 19 repeats of one 4-chunk set), without poisoning the real inject
  seen set if injection is later enabled.
- Validation: 268 tests passing, typecheck clean.

## 0.4.0 - 2026-12-26

- **Opt-in phase-2 retrieval injection (`retrievalMode: "inject"`).** Shadow
  remains the default and keeps its phase-1 behavior (enforce + `logLevel:
  "debug"` capture, observation only). `inject` is explicit opt-in and captures
  truncated tool output in enforce mode regardless of log level.
  - **Pressure gate:** injection runs only when the request entered above the
    effective ceiling/high-water mark, was still over budget after trimming, or
    had trimming run on this request. Fitting requests are never mutated, so
    the cached prefix stays stable; structurally over-budget requests have zero
    headroom and skip injection.
  - **Repeat/content guard:** per-session retrieval state now tracks injected
    chunk ids and SHA-256 content hashes (500 ids / 1,000 hashes, persisted in
    `retrieval.v1.<sessionID>` and reset with the store on compaction/rewind).
    Chunks already injected, identical content under another call id, and
    chunks whose text already appears in current message text/tool results are
    skipped. Media payloads and tool-call inputs are not scanned for presence.
  - **Bounded evidence message:** appends one tail `role: "user"` text message
    wrapped in `<retrieval-evidence source="context-clues">` with up to
    `retrievalTopK` hits (tool/path/chunk id + escaped chunk text). Cost is
    measured on the whole message (wrapper + envelope) and capped by both the
    new `retrievalMaxInjectTokens` option (default `800`; `0` disables
    injection) and remaining headroom (`available - afterTokens`); oversized
    top hits are skipped for smaller lower hits that fit. Injected cost is
    added to `afterTokens`/`totalTokens`, and the block is recognized as an
    injected wrapper by `buildQuery` if it is ever seen in messages.
  - **Fail-open and diagnostics:** hydration, capture, shadow, injection, and
    save stages each catch and warn (`retrieval stage failed` with `stage`);
    the request still trims and logs normally. Inject mode adds a `retrieval`
    report to request lines (`mode: "inject"`, `pressure`, counters,
    `skippedSeen`/`skippedPresent`/`skippedCap`, `selected`, `injectedTokens`,
    and a skip `reason`) without chunk text, and logs an info line when
    evidence is injected without another rewrite. New `src/retrieval-inject.ts`
    exports the deterministic helpers.
  - Validation: 261 tests pass on Node 24.23.0, typecheck clean. New tests
    cover option defaults/bounds, seen-state persistence and reset, evidence
    rendering/escaping, token/headroom boundaries, pressure gate, repeat and
    content-hash guards, presence skipping, malformed/circular payloads,
    observe/shadow compatibility, and storage-failure fail-open through a fake
    host.

## 0.3.1 - 2026-12-26

- **Default `softCeilingMode` is now `"enforce"`.** The 2026-12-25/26 Magento
  field window (511 requests in one enforce-mode session) confirmed the 0.3.0
  design: weighted estimate/actual prompt ratio 0.985 (median 0.992), 96.9%
  cache hit, zero estimator inconsistencies, 10 batched truncation requests
  (204 old results truncated, 16 near-duplicates collapsed), and 6 of 6
  automatic compactions succeeded (messages reset from 194-694 to 1 within
  33-71 seconds). `advisory` remains available explicitly. Docs and defaults
  updated in `src/options.ts`, `src/types.ts`, and README.
- **Cap the compaction wait for structurally over-budget requests.** The same
  window spent 6 consecutive calls at 413k-440k estimated tokens against a
  272,765 ceiling while `trimReasoning`/tool-input caps/defaults left 195k of
  reasoning and 106k of tool-call inputs in place, and the tool-only-loop
  trigger fired only after 5 trailing tool-only turns (84 seconds). In enforce
  mode a request still over the ceiling after every trimming pass now uses a
  pressure threshold capped at 3 calls and logs `trigger:
  "post-trim-over-budget"` (plus `postTrimOverBudget`/`compactThreshold`),
  while `autoCompactAfterCalls: 0` still disables automatic compaction and the
  existing cooldown/backoff is unchanged. New auto-compact test covers the
  3-call cap, cooldown, and disabled path.
- Validation: 232 tests pass on Node 24.23.0, typecheck clean.

## 0.3.0 - 2026-12-25

- **Coordinated enforce-mode redesign: hysteresis watermark, adaptive
  compaction controller, and utility-based eviction.**
  - Hysteresis watermark + bounded burst (`src/watermark.ts`): in
    `softCeilingMode: "enforce"` the soft message budget gets a high-water
    mark `soft + min(softBurstRatio * soft, softBurstTokens)` capped by the
    hard ceiling and a low-water batch target `soft - headroom`. Requests
    between watermarks are left untouched; crossing high water runs one
    trimming batch with every pass aimed at low water. New options
    `softBurstRatio` (default `0.10`) and `softBurstTokens` (default
    `25000`); `0` keeps strict behavior at the soft ceiling. Logs include a
    `watermark` block.
  - Adaptive compaction controller (`src/controller.ts`): per-session EWMA
    token-growth forecast (`requestsToCeiling`), loop/repetition score from
    trailing tool-only turns and recent repeated tool-call signatures, trim
    urgency, and AIMD-style outcome feedback on the effective pressure-call
    threshold. Successful compaction raises `thresholdScale` by 0.1;
    failure, unavailable hosts, and timeouts lower it; pressure clearing
    decays it toward 1. New `autoCompactForecastCalls` option (default `5`,
    `0` disables) and `growth-forecast` trigger; logs include an `adaptive`
    block.
  - Utility-based eviction (`src/utility.ts`): old tool results are ranked
    by recency, path frequency, active-path pinning (protected tail plus
    recent mutating calls), task-term overlap, superseded reads, and
    near-duplicate penalties, then evicted lowest-utility first. A bottom-k
    MinHash sketch over word shingles collapses older near-duplicate outputs
    into pointers at the newest similar call, persisted in the ledger as
    `kind: "duplicate"`. New `utilityEviction` option (default `true`),
    `nearDuplicated` log count, and protected/ledger entries stay intact.
- Advisory mode remains the default and unchanged for soft-ceiling behavior;
  live configurations were not switched. Validation: 231 tests pass on Node
  24.23.0, typecheck clean; new watermark, controller, and utility tests plus
  fake-host enforce/advisory replay.

## 0.2.30 - 2026-12-25

- **Default `softCeiling` raised to `250000`.** `DEFAULT_OPTIONS.softCeiling`
  now matches the Magento workspace target (was `150000`); an explicit
  `softCeiling` in `.opencode/context-clues.json` still overrides it.
  Validation: 211 tests pass on Node 24.23.0, typecheck clean; new assertion in
  `options.test.ts` verifies the default and parsed value.

## 0.2.29 - 2026-12-25

- **Enforce-mode soft ceiling now drives automatic compaction from pre-trim
  pressure.** The 2026-12-25 SWA-556 long run (`ses_d5e067c0...`) under
  `softCeilingMode: "enforce"` and a 241,808-token ceiling ran 561 tool-only
  turns without assistant text: trimming kept every request under the soft
  cap, so `overBudget` stayed false and the tool-only-loop auto-compaction
  never fired until the user interrupted the run. In enforce mode, a request
  that enters above the effective ceiling is now tracked as budget pressure
  even when trimming brings it back under the cap. The existing
  `autoCompactLoopAfterCalls`/`autoCompactLoopToolTurns` threshold then asks
  the host to compact after a few pressure calls, while trimming still keeps
  the outgoing request under the ceiling. Advisory mode is unchanged: it does
  not compact for soft-ceiling pressure alone. Auto-compaction logs now carry
  `ceilingKind`/`softCeilingMode`, `overBeforeCeiling`, `beforeTokens`,
  `afterTokens`, and `available`.
- Validation: 210 tests pass on Node 24.23.0, typecheck clean; new tests cover
  soft-pressure compaction with successful trimming, cooldown suppression,
  pressure-streak reset, and the advisory no-compaction path.

## 0.2.28 - 2026-12-25

- **Default `retrievalMode` to `"shadow"`.** Shadow capture still requires
  `mode: "enforce"` and `logLevel: "debug"` to activate, and remains
  observation-only (captured chunks are indexed and ranked in plugin storage,
  logged in the `retrieval` debug block, and never injected into the request).
  Set `retrievalMode: "off"` to disable it. Validation: `npm run check` passes
  with 208 tests on Node 24.23.0, typecheck clean; `options.test.ts` now asserts
  the default is `"shadow"`.

## 0.2.27 - 2026-12-25

- **Make the soft ceiling advisory by default (`softCeilingMode`).** Field
  sessions showed the aggressive soft-ceiling passes (truncating old tool
  results, stubbing reasoning, capping tool inputs, auto-compaction) firing
  hundreds of times in one long run and hurting agent effectiveness. The new
  `softCeilingMode` option defaults to `"advisory"`: `softCeiling`/
  `softCeilings`/`softSafetyTokens` remain measured and reported, while
  `ceiling` and `overBudget` use the hard model limit
  (`input - outputReserve - safetyTokens`), so requests between the soft and
  hard limits keep their full context. Every request and over-budget line now
  carries `softCeilingMode`, `overSoftCeiling`, and `softExcessTokens`;
  `enabled` logs the mode. Setting `softCeilingMode: "enforce"` restores the
  previous behavior where the soft ceiling also triggers trimming and
  auto-compaction.
- Validation: 207 tests pass on Node 24.23.0, typecheck clean; new
  `options.test.ts` cases cover advisory/enforce resolution and
  `auto-compact.test.ts` cases verify context between soft and hard limits is
  left intact and does not compact while a real hard-limit overrun still trims.

## 0.2.26 - 2026-12-25

- **Commit tool-call input caps to the session ledger.** In the long
  `ses_d5e067c0effe6y8tEJQBFHC3T3` run after 0.2.25 switched on
  `maxToolInputTokens`, `inputsTrimmed` announced a fresh cap on request after
  request (e.g. 97 at 08:25:02Z, then 0, then back to 97) because
  `capToolCallInputs` mutated the outgoing requests without recording the
  rewrite. The next request started from the host's raw input again, re-counted
  the cap, and flipped the cached prefix whenever the request's budget state
  changed (`reapplied` stayed at the result stub count). Input caps (and
  `stubOldToolInputs` stubs) here use `kind: "input"` ledger entries keyed
  `input:<callID>`; `applyLedger` re-applies them on later requests, the cap
  skips already-committed calls, and the cap runs after `stubOldToolInputs`
  so the last-resort marker is preferred. `ledgerStore.save` is now also
  triggered by `inputsTrimmed`/`inputsStubbed`, and `ledger-store.ts` accepts
  `kind: "input"` JSON text up to 256 KiB per entry. Serialized capped inputs
  larger than that are left untouched rather than committed. This also stops
  the repeated "tightened old tool results" lines in the long run from
  misreporting an input cap change as a new rewrite.
- Validation: 204 tests pass on Node 24.23.0, typecheck clean; the new
  `stub-inputs.test.ts` case verifies the cap survives a later request with a
  large budget and a tight follow-up without recounting or flipping.

## 0.2.25 - 2026-12-25

- **Drop mixed prose slash lists from query paths.** The 2026-12-25 Magento
  window on 0.2.24 (239 requests; 138 debug, 54 `tightened context`, 47
  `tightened old tool results`, 1 warn, 6 over-budget before auto-compaction)
  showed `DB/API/browser` in 22 requests (from the SWA-654 compaction summary's
  closeout line), `Business-rule/region/SelectCart` in 3, and
  `API/CLI/queue/native` in 3 (from `.opencode/commands/web-feature-test.md`).
  Existing `isGenericProseList` required every segment to be a single generic
  word, so compound prose segments slipped through. Each segment is now split
  on punctuation/camelCase and accepted as prose when all its words are generic
  area/technology terms; the vocabulary also covers `db`, `native`, `business`,
  `rule`, `region`, and `cart` lists. Real module paths with a code-like segment
  (`ACFC/Magento/BFF`, `src/app/core.ts`) are unaffected.
- Validation: 203 tests pass on Node 24.23.0, typecheck clean; the new
  `retrieval.test.ts` case failed on 0.2.24 with all three prose lists active.

## 0.2.24 - 2026-12-24

- **2026-12-24 log analysis (0.2.22/0.2.23).** 0.2.22 validation succeeded:
  auto-compaction fired at `09:36:47Z` with `trigger: "tool-only-loop"`,
  `toolOnlyTurns: 75`, `overCalls: 5`, then host compaction reset messages
  from 1,534 to 1. One retrieval defect remained in the post-compaction
  session.
- **Generic slash lists from compaction summaries filled the query paths.**
  The compaction summary listed "backend/admin/CLI", "template/JS/CSS/layout",
  "CLI/cron/queue", "Adminhtml/API/queue", "REST/GraphQL/mobile",
  "API/mobile/GraphQL/non-browser", and "Northern/Southern/Central". They
  passed the slash-prose filter because each list contains an uppercase or
  dash segment; all 34 post-compaction requests spent 5 of 8 path slots on
  them. `isGenericProseList` now rejects lists whose every segment is a
  generic area/technology word (backend, admin, cli, cron, queue, api, rest,
  graphql, mobile, template, js, css, layout, northern, southern, ...), while
  keeping real module paths such as `Acfc/CrossDeliveryStore/...`.
- **Validation.** 202 tests pass on Node 24.23.0 (typecheck clean); the new
  `retrieval.test.ts` test fails on 0.2.23 and passes on 0.2.24.

## 0.2.23 - 2026-12-24

- **2026-12-24 log analysis.** `magento:/tmp/context-clues.log` (6.86 MB,
  2,680 records, 2,031 requests) is clean on 0.2.20/0.2.22: zero over-budget
  requests, zero accounting mismatches, no warnings; the 0.2.22 session ran to
  `241,701` tokens against a `241,808` ceiling with no rewriting needed.
- **Meta-only user prompts became the retrieval anchor and gated retrieval.**
  In `ses_d593feb9effeYZb9Bu1K444NRF`, "commit and push the changes" was the
  newest user message; after meta stopwords only `changes` remained, yet it
  was treated as a substantive anchor and replaced the earlier task prompt.
  For two requests (`06:33:47Z` and `06:33:49Z`) every term it produced was
  filtered and paths were empty, so retrieval was gated. Anchor eligibility
  now applies the meta-stopword filter and requires at least two remaining
  terms.
- **Validation.** 201 tests pass on Node 24.23.0 (typecheck clean); the new
  `retrieval-hygiene.test.ts` test fails on 0.2.22 and passes on 0.2.23.

## 0.2.22 - 2026-12-24

- **Earlier compaction for tool-only loops.** `autoCompactLoopAfterCalls`
  (default 5) and `autoCompactLoopToolTurns` (default 5) lower the compaction
  threshold when the trailing assistant turns are all tool calls with no text
  (the SWA-557 signature: 426 tool-only turns, no task boundary). The auto
  compaction log adds `trigger`, `toolOnlyTurns`, `attempts`, and the next
  `cooldownSeconds`.
- **Exponential retry backoff.** `autoCompactMaxCooldownSeconds` (default
  3600) doubles the wait after each failed/unavailable attempt, capped; the
  attempt counter resets when a request fits.
- **Read-only tool arguments are never stubbed.** `stubOldToolInputs` skips
  `read`, `shell`, `grep`, `glob`, `list`, `search`, `webfetch`, and similar
  names so the model keeps which file/range it already inspected; large payload
  tools such as `write` remain eligible. The default stays `false`.
- **Validation.** 200 tests pass on Node 24.23.0 (typecheck clean); new
  `test/loop.test.ts` and an auto-compact loop-threshold test fail on 0.2.21.

## 0.2.21 - 2026-12-24

- **Automatic compaction failures respect the cooldown and surface clearly.**
  A rejected `ctx.session.compact()` used to delete the timestamp and retry on
  every over-budget call; an unavailable method logged debug on every call.
  Attempts are now timestamped before the availability check and in-flight
  call, failures log `auto-compact-failed` at warn once per cooldown, and an
  unavailable host logs `auto-compact-unavailable` at warn once per cooldown
  with a manual-compaction hint.
- **Validation.** 195 tests pass on Node 24.23.0 (typecheck clean); the new
  failure-cooldown test calls compact three times on 0.2.20 and once on 0.2.21.

## 0.2.20 - 2026-12-24

- **Saturated sessions request host compaction instead of looping forever.**
  The killed SWA-557 job (`ses_d62d87d1effeL4aKsRiu7bZa9c`) started from a
  1,435-entry ledger and 290,302 post-rewrite tokens against a 220,466 budget,
  then ran **425 consecutive over-budget calls over 52 minutes** with zero
  assistant text and zero task boundaries, so the host never compacted. Every
  turn re-read the same files and grew placeholders (164,707) and envelope
  (169,261). `autoCompactAfterCalls` (default 20; `0` disables) and
  `autoCompactCooldownSeconds` (default 300) now call `ctx.session.compact()`
  (fire-and-forget, only on hosts that expose it) once an over-budget episode
  reaches the threshold, logging `auto-compact` and repeating at most once per
  cooldown. The state resets when the request fits.
- **Old tool-call stubs are no longer a bare `...`.** 53 calls in that job had
  literal `command: "..."` / `workdir: "..."` (or `/...` paths) copied from the
  `stubOldToolInputs` marker. The stub now writes `[omitted]`.
- **Validation.** `npm run check` passes with 193 tests on Node 24.23.0
  (typecheck clean); new `test/auto-compact.test.ts` covers the threshold,
  cooldown, and disabled path and fails on 0.2.19.

## 0.2.19 - 2026-12-24

- **2026-12-24 Magento log analysis.** `magento:/tmp/context-clues.log`
  (4.58 MB, 1,829 records) covers 175 requests on 0.2.18 across two sessions
  (`ses_d5e067c0effe6y8tEJQBFHC3T3` post-compaction SWA-556 and
  `ses_d63115296ffengaMNNIJx29hMH` SWA-654). Validation is clean: 0
  over-budget requests, 0 warnings/errors, no recent-result shave, no
  duplicate/small-result/input-stub rewrites, and every `residual` bucket
  sums exactly to `afterTokens`. Two retrieval-hygiene defects remain:
- **Host system messages fed the retrieval query.** On 0.2.18 the user-role
  filter skipped injected wrappers, but `role: "system"` messages were treated
  as contributing conversation: in SWA-556 post-compaction requests
  (`02:07:04Z`-`02:07:23Z`) the `Today's date is now: Thu Dec 24 2026` notice
  supplied `2026`, `date`, `dec`, `thu`, and `today` as top query terms, and in
  the first three SWA-654 requests (`02:46:56Z`-`02:47:07Z`) the project
  reference block added `/var/www/html/magento` as a query path. System-role
  messages now count as injected, contributing neither terms nor paths.
- **English contractions leaked fragments into the query.** `I'll` produced
  `ll` in SWA-654 assistant text, and `don't`/`we've`/`they're` similarly
  produce `don`, `ve`, `re`. `foldContractions` normalizes curly apostrophes,
  collapses negative auxiliaries (`don't` -> `do`, then dropped as stopword),
  and strips `'s/'t/'re/'ve/'ll/'d/'m` before query tokenization and the
  document tokenizer.
- **Validation.** `npm run check` passes with 190 tests on Node 24.23.0
  (typecheck clean); two new `retrieval-hygiene.test.ts` tests cover system
  messages and contraction fragments.

## 0.2.18 - 2026-12-24

- **2026-12-23/24 Magento log analysis.** `magento:/tmp/context-clues.log`
  (4.07 MB, 1,654 records) first validates 0.2.17: the 43 over-budget requests
  from `11:11:46Z` to `11:18:20Z` all have `recentCapped: 0` (fresh results
  stay readable), then host compaction at `11:19:49Z` resets the ledger and
  the session runs 43 clean requests under the new 241,808 ceiling. Two
  retrieval defects remain:
- **Command/skill templates became stale retrieval anchors.** In session
  `ses_d62d87d1effeL4aKsRiu7bZa9c`, a user-role `/web-feature-e2e-verification`
  markdown template (2,208 chars, H1 + sections + numbered steps) was the most
  recent substantive user message at `02:48:12Z`. For the next 284 requests
  (`02:48:12Z`-`03:20:35Z`) the BM25 query was built only from template
  vocabulary (`during`, `assertions`, `ds`, `actions`, `buttons`, ...),
  because tool-call-only messages contribute no terms and the stale anchor
  supplied all of them. Anchor selection now prefers a non-template earlier
  user prompt and uses an instruction template only as a fallback when no
  other substantive prompt exists.
- **Temporary screenshot and video paths crowded the query paths.**
  `paths` carried `.png`/`.webm` artifacts in 114 of 966 requests on 0.2.16
  and 46 of 86 on 0.2.17; all 43 post-compaction requests had
  `/tmp/opencode/screen-capture.webm` from the summary as their first path,
  and 0.2.16 had hundreds of `/tmp/opencode/see_*.png` / `final_*.png` paths.
  Media extensions (`png`, `jpg`, `jpeg`, `gif`, `webp`, `bmp`, `ico`, `avif`,
  `tiff`, `webm`, `mp4`, `mov`, `avi`, `mkv`, `mp3`, `wav`, ...) are now
  rejected by `addPath`, `isPlausiblePath`, and text path stripping, so they
  neither occupy the eight-path budget nor leak `png`/`webm` tokens; dot-only
  tool paths such as `...` are also dropped from `currentToolPaths`.
- **Validation.** `npm run check` passes with 188 tests on Node 24.23.0
  (typecheck clean); two new `retrieval-hygiene.test.ts` tests cover template
  anchor demotion and media-path filtering, and both fail on 0.2.17.

## 0.2.17 - 2026-12-23

- **Saturated sessions no longer shave fresh tool results they cannot make
  fit.** The 2026-12-23 Magento window (one `SWA-556` session, 2,060 messages,
  1,138 ledger entries) carried a fixed floor of about 74k placeholder tokens
  plus about 74k envelope tokens against a 170,466-token message budget. From
  10:39Z to 10:53Z, 45 requests stayed over the ceiling; on each one
  `capRecentResults` shaved 1-5 fresh tool results to the 200-token
  `minToolResultTokens` floor and committed the caps to the ledger even though
  the request still did not fit. The model then re-read files in smaller and
  smaller chunks (its reasoning repeatedly noted the ~200-token output cap),
  each turn adding envelope and placeholders and making the floor worse.
  `capRecentResults` now computes the maximum savings from capping every
  eligible recent result to the floor and only shaves below
  `maxRecentToolResultTokens` when that can bring the request under budget.
  When the request cannot fit, results at or below the cap are left intact
  (with no ledger commit) and only results larger than the cap are trimmed to
  the cap, so the session stays over budget with readable tool output and the
  existing episode logging still points at compaction.
- **Validation.** 186 tests on Node 24.23.0, typecheck clean; two new budget
  tests cover skipping the shave at an irrecoverable floor and enforcing the
  cap on an oversized recent result.

## 0.2.15 - 2026-12-22

- **Estimator undercount on dense tool output.** In the 2026-12-21 Magento
  0.2.13 window, 89 of 717 requests crossed the 200k ceiling while the
  estimator peaked at 199,919 (weighted ratio 0.974); two 42k/51k source-map
  shell results added 23.9k estimated vs 42.7k actual tokens. Added
  `denseCharsPerToken` (default 2.8, 0 disables): long JSON, source-map,
  minified-code, and punctuation-heavy strings use the lower ratio while
  prose stays at `charsPerToken`. Added `softSafetyTokens` (default 0) so a
  margin can be subtracted from soft ceilings, since `outputReserve` and
  `safetyTokens` only reduce the hard ceiling.
- **Structural last-resort inputs.** A long 0.2.14 session held ~100k tokens
  in capped old tool-call inputs while truncated old results were exhausted.
  Added `stubOldToolInputs` (default false): on a still-over request, all old
  ledger-backed tool-call inputs are stubbed to compact markers in one pass,
  with `inputsStubbed` reported; existing `maxToolInputTokens` capping is
  unchanged. `smallResultLastResort` now also commits the stubs it creates.
- **Retrieval hygiene.** `retrievalIncludeDependencyPaths` (default false)
  drops `node_modules`/`vendor`/`dist` anchors from active paths and reports
  `window.dependencyPathsExcluded`; `retrievalMetaFilter` (default true) and
  `retrievalExtraStopwords` filter workflow vocabulary such as `jira`,
  `dryrun`, `ticket`, `implement`, `plan`, `release` from query terms only;
  stale task anchors get lower term weight and `window.anchorAge`; the
  64-term cap tie-breaks by recency instead of alphabetically.
- **Log metadata.** Every record now inherits `version` from the shared
  logger context. Request records carry `recordType` (`request`,
  `over-budget`, `recovered`, `shutdown-over-budget`); over-budget warnings
  include `residual`, `dominantBucket`, and `inputsStubbed`. New options
  are echoed in the setup `enabled` record.

## 0.2.14 - 2026-12-21

- **Host-injected instruction files became the task anchor.** In the
  2026-12-21 Magento container window after 0.2.13 (`/tmp/context-clues.log`,
  725 records / 717 requests across 5 sessions, zero over-budget, max 199,919,
  zero warnings), the host injected `Instructions from:
  /var/www/html/ecom-headless/node_modules/next/AGENTS.md` as a synthetic
  user-role message. `isInjectedMessage` only matched `<background-result ...>`
  and similar angle-bracket wrappers, so the Next.js rules contributed terms
  (`apis` -> `ap`, 28 requests) and made the dependency file an active path
  (`node_modules/next/AGENTS.md` 28 times). The host's synthetic
  `User requested that active blocking work be moved to the background.`
  notice was also counted. Both forms are now skipped like other host
  injections, before anchor choice and path/term extraction.
- **Vietnamese diacritics split words into short query noise.** One user
  message with `Thêm màu xanh cho điểm cộng và màu đỏ cho điểm trừ giống ACFC`
  produced `gi`, `ng`, `tr`, and `cho` (27 requests each for `cho`/`gi`, 16
  `ng`, 11 `tr`) because tokenization split on non-ASCII letters; `ap` came
  from camelCase splitting `APIs`. Tokenization and query tokenization now
  fold Latin diacritics (`đ`/`Đ` included) before splitting, and common
  Vietnamese function words join the English stopword set. `trạng thái` ->
  `trang thai`, `giống` -> `giong`, `trừ` -> `tru`.
- **Numeric fragments from prices entered the query.** `4.090.000,00 đ`
  contributed `090` (3 requests) and two-digit numbers (`11`, `12`, `15`, ...)
  also appeared. Query tokenization now drops pure numbers shorter than three
  digits and leading-zero numbers, while keeping ticket/order numbers such as
  `647`, `641`, `594`, and `7000000743`.
- **Validation.** 166 tests on Node 24.23.0, typecheck clean; new tests cover
  both injected forms, the field Vietnamese sentence and weak numbers.

## 0.2.13 - 2026-12-21

- **Sub-threshold old results kept a saturated session over budget.** In the
  2026-12-21 Magento container window (627 records, 601 requests: 170 on
  0.2.11, all fitting, max 199,606; 431 on 0.2.12; 10 warnings), session
  `ses_d7cea090bffeEK0b4cQ7mUrB3G` crossed the 200k soft ceiling at 04:05:59Z
  (200,238) and stayed over for 271 consecutive requests (2,233 s at
  shutdown), climbing to 304,617 estimated (excess 104,617; 2,271 messages,
  1,484 tool results, 1,091 ledger entries). At the final request the
  residual was tool-call inputs 83,228, placeholders 63,874, structural
  envelope 87,220 (`otherPayload` 0), old tool results 32,634, reasoning
  14,638, plus 13,752 fixed system/tools. Of the 1,091 committed stubs, 357
  remaining old non-protected results at or below `minToolResultTokens` (200)
  still held 30,693 tokens (86 average, about 18.6k above their header-only
  stubs); 36 protected results held only 757. The normal sweep, old-stub
  compaction, reasoning trim, input cap, and recent cap all leave those
  sub-threshold results alone, and because their results are uncommitted
  `maxToolInputTokens` cannot collapse their calls either. New opt-in
  `smallResultLastResort` (default `false`, so `minToolResultTokens` still
  guards small outputs ordinarily) runs last-resort after the normal sweep,
  old-stub compaction, and reasoning trim while the request is still over:
  it replaces every eligible old result at or below `minToolResultTokens` with
  a header-only stub when strictly smaller, takes the whole old prefix in one
  pass for the cache frontier, skips protected results and the recent tail,
  and commits to the ledger so `maxToolInputTokens` can cap those calls'
  inputs in the same request. On the final request this reclaims about 18.6k
  estimated tokens; the remaining floor (envelope + placeholders + fixed
  cost) is still above 160k, so compaction remains the only full remedy once
  a session reaches ~2,000 messages.
- **Over-budget episode lines omitted `inputsTrimmed`.** Periodic over-budget
  lines repeated `truncated`, `deduplicated`, `reasoningTrimmed`,
  `recentCapped`, `reshrunk`, and `reapplied` but never `inputsTrimmed`,
  which per-request lines have logged since 0.2.9. They now carry both
  `inputsTrimmed` and `smallResultsTrimmed`; the per-request category
  `tightened old tool results` also covers the small-result sweep.
- **0.2.12 retrieval and cache validated.** All 431 0.2.12 requests logged
  shadow retrieval with 18 unique active paths and zero
  credential/hostname/method/git-ref/line-suffix/framework entries
  (`Next.js` entries dropped from 25 in the 0.2.11 portion to 0); all 18
  unique active paths were real project paths or directories.
  Provider accounting over 429 matched 0.2.12 requests gave a weighted
  estimate/actual ratio of 0.950 (0.945 for `...4cQ7mUrB3G`, 1.017 for the
  other session), 328 actual prompts over 200k (max 321,143), 95.6% cached
  prompt tokens for `...4cQ7mUrB3G`, and 96.1% cache hit during the
  over-budget tail (9.3k-11.8k uncached per request). The single ratio stays
  the documented tuning knob (`charsPerToken` ~3.4-3.6 or a lower
  `softCeiling`). Near the ceiling the input cap skipped three requests when
  truncation alone fit (`inputsTrimmed` 59->0->59) and resumed without a
  clear cache break (92.7% on the uncapped request).
- **Validation.** 164 tests on Node 24.23.0, typecheck clean; four new budget
  tests cover the opt-in default, whole-prefix stubbing and ledger re-apply,
  skipping growing/protected/recent stubs, and same-pass input capping; option
  parsing tests cover the new boolean.

## 0.2.12 - 2026-12-18

- **Stale paths crowded the current prompt's file out of the query.**
  In the 2026-12-18 local shadow window (`C:\tmp\context-clues.log`, 1,523
  records / 3.06 MB; 0.2.11 portion 291 requests across five sessions, zero
  warnings/errors, zero over-budget estimates, max estimate 199,742), the
  last task-anchor request (`06:47:28Z`) logged eight paths from old window
  messages; the prompt's `/tmp/context-clues.log` was crowded out or
  represented as `magento:/tmp/context-clues.log`, which cannot exact-match
  the captured `/tmp/context-clues.log` chunk path. Path collection now
  orders the task anchor first and then contributing messages newest-first
  before applying the eight-path cap, drops tool-call paths that are `.` or
  `/`, and strips a `container:/abs/path` host prefix (single-letter Windows
  drives are preserved). Replay of all 291 requests changed 40 path sets and
  made the anchor file the first active path.
- **Framework names and slash prose remained false paths.** The window still
  logged `Next.js` (2), `.` (4), `W/L/D` (5), `concat/mix/NNC1` (3),
  `show/hide/re-init` (3), `selecting/stopping/dismissing` (3),
  `feedback/email/group` (2), `email/WhatsApp/Telegram/etc` (2),
  `helper/provider/page/config` (2), `sales/reorder/allow` (2), and
  `node_modules/@capacitor/core` (4). Framework product names (`Next.js`,
  `Vue.js`, `Node.js`, ...) are now rejected as paths while remaining text
  terms. Extensionless relative paths now require a code-like segment
  (uppercase, underscore, or dotfile), reject single-letter chains, and
  reject `/etc` prose tails; `ACFC/Magento/BFF` and real multi-segment paths
  remain. Replay left no `.`/`Next.js`/host-prefix/method/git-ref entries;
  `concat/mix/NNC1`-style uppercase-list noise and directory-only tool-call
  paths (`src/app`, `node_modules/@capacitor/core`) remain.
- **0.2.11 fixes and 0.2.9 ordering validated.** No credential terms, line
  suffixes, trailing punctuation, method/git-ref paths, or bare hostname
  labels remained in 291 requests. Provider-side usage still crossed 200k
  actual prompts on 78 of 291 matched requests (max 227,037; weighted
  estimate/actual 0.899, and 0.819 in the 58-request `my-pixijs-cc` reasoning
  session); the single
  ratio is the documented tuning knob (`charsPerToken` ~3.4-3.6 or a lower
  `softCeiling`). Seven old-result batches truncated 114 results (5 in
  `my-srekf-nav`, 2 in the context-clues session); reasoning trim ran on
  9 requests in the context-clues session and on all 58 requests in
  `my-pixijs-cc`, with no request carrying both transforms in this window.
- **Validation.** 160 tests on Node 24.23.0, typecheck clean; four new
  retrieval tests cover framework dotted prose, slash lists, container-path
  prefixes, anchor/recent path ordering, and dot tool paths.

## 0.2.11 - 2026-12-17

- **Credential fragments leaked into retrieval query terms and the debug log.**
  In the 0.2.10 Magento container window (498 requests after the 06:30:34Z
  reload, six sessions; full log 1,595 lines / 4.03 MB), the task prompt's
  credential block leaked into `retrieval.terms`:
  `y6fvktMhb5EADYU1oy0B` (db password) split at `t|Mhb` and the 6-char
  fragment `y6fvkt` slipped past the opaque-term filter for 60 requests;
  admin username `xuandv` (`xuandv/Abc12345!`) also appeared for 60 requests;
  customer login `0862603826` appeared on 2 requests and in an assistant
  summary echo. Query tokenization now redacts credential assignments
  (`password:`, `credentials (if needed):`, tokens/keys) and phone-shaped
  customer logins, and an opaque alphanumeric run is no longer camelCase-split
  into a short mixed fragment (pure alphabetic words inside it still
  contribute: `orderItem2` yields `order`). All 498 requests replayed with zero
  leaked terms.
- **Class-method references and git refs became active paths.**
  `Magento/Sales/Model/Order::_canReorder` (3 requests), `origin/bug/SWA-634-
  payment-result-reload` (3), and the earlier `origin/release/dryrun` class
  were extracted as extensionless relative paths and consumed active-path
  slots. `isPlausiblePath` now rejects `::` scope references and relative
  paths rooted at git remote prefixes (`origin`, `upstream`, `refs`,
  `remotes`); they stay prose/terms instead. Replay left only the known
  `helper/provider/page/config` and `sales/reorder/allow` config-path noise
  and one `Next.js` path entry.
- **0.2.10 path/hostname fixes validated; 0.2.9 ordering held.** The new
  window had 302 fitting requests, 182 reasoning tightenings, and 14
  old-result batches (450 results truncated; 187 requests carried reasoning
  trim). Zero warnings/errors, zero over-budget estimates (max 199,792).
  Five requests carried both `truncated` and `reasoningTrimmed` when reasoning
  trim left a tiny residual and the headroom sweep cut 33-53 old results.
  `...C49Y40OG` switched from two result batches to reasoning trim and stayed
  there; `...D7W3ctfu` trimmed reasoning for all 84 matched requests with
  three crossover batches; `...4cQ7mUrB3G` ran eight result batches (212
  results) then switched at 09:45:21Z to reasoning trim (`truncated` 0).
  Provider-side cache misses (12 cold/eviction requests, including 185k and
  194k full misses) accounted for most non-transform uncached tokens.
- **Actual prompt drift persisted.** Actual provider prompts exceeded 200k on
  98 of 497 matched requests (200,022-225,861; window weighted
  estimate/actual 0.944, session ratios 0.917-0.958), so the documented
  per-project tuning (`charsPerToken` ~3.4-3.6 or a lower `softCeiling`)
  remains the lever; no estimator change.
- **Validation.** 156 tests on Node 24.23.0, typecheck clean; three new
  retrieval tests cover credential redaction, opaque mixed-case runs, and
  method/git-ref path rejection. All 498 window requests replayed with zero
  leaked credential terms and zero method/ref paths.

## 0.2.10 - 2026-12-17

- **Path references in prose hid exact matches.** In the new 2026-12-16
  07:28:07Z-2026-12-17 05:58:12Z Magento container window (log extended to 1,093
  JSONL lines / 2.66 MB; 346 requests, eight sessions, 37.6M estimated vs
  40.0M actual prompt tokens), 15 requests quoted a file with a line suffix
  (`AccountOrders.styles.ts:143-148`, `schema.graphqls:513+`, `order.ts:54`)
  and 8 ended a path with sentence punctuation
  (`/var/www/worktrees/session-ses_d820893f3ffez3ETHIRJM3Zo0e.`,
  `ACFC/Magento/BFF.`). `PATH_CANDIDATE` swallowed the suffix or punctuation,
  so the path could not exact-match any chunk path or bypass
  `retrievalMinScore`. `buildQuery` now strips line/column/range suffixes and
  trailing `.`/`:` before path validation and matching, and bare filenames
  with line suffixes (`Order.php:57`) keep their cleaned basename.
- **Bare DNS hostnames flooded retrieval terms.** In 29 requests the RDS
  endpoint
  `tk-dryrun2-cluster-cluster.cluster-cgeqvseveyas.ap-southeast-1.rds.amazonaws.com`
  added `amazonaws`, `cgeqvseveyas`, `cluster`, `ap`, and `com` to the shadow
  query; the endpoint stayed in the substantive user anchor for 29 requests.
  Text tokenization now drops dotted candidates whose final label is a known
  TLD that is not a file extension (with an optional `:port`), while
  `Next.js`, `order.test.ts`, `schema.graphqls`, `README.md`, and
  `Config.php` remain text. All 23 path cases and all 29 hostname-affected
  requests were replayed against the new extraction with clean results.
- **0.2.9 checks held.** Under 0.2.9 there were zero over-budget lines and no
  warnings/errors in 346 requests; no request had both `truncated` and
  `reasoningTrimmed`. `ses_d88101f21ffepRAcFrD7W3ctfu` after the 07:28:07Z
  reload trimmed reasoning (114-129 parts) with `truncated` 0.
  `ses_d81a8db38ffeeLImnUC49Y40OG` ran 13 old-result truncation batches (230
  results, 665,389 uncached tokens) until 05:05:34Z, then switched to reasoning
  trim (`truncated` 0, `reasoningTrimmed` 147, `eligible` 151, `noGain` 4) and
  stayed there.
- **Estimate drift observed.** The 200k soft ceiling held by the plugin's own
  estimate (max 199,768), but the actual provider prompt exceeded 200k on 37
  requests in `...C49Y40OG`, max 212,292 against 184,558 estimated at
  03:53:17Z; that session's weighted estimate/actual ratio was 0.926 (median
  0.937, range 0.814-1.313) on dense tabular/JSON tool results. The single
  `charsPerToken: 4` ratio is the documented limitation: tune it down
  (~3.4-3.6) or set a lower `softCeiling` for code/data-heavy projects. No
  estimator change was made.
- **Headroom validation.** In `...C49Y40OG`, raising
  `truncateHeadroomRatio`/`truncateHeadroomTokens` to 0.50/100,000 in
  simulation cut predicted uncached tokens 8.3% (1,589,971 -> 1,458,643) at
  the same 230 truncated results and 11 batches; defaults stay 0.20/40,000.
- **Validation.** 153 tests on Node 24.23.0, typecheck clean; regression tests
  cover line-suffix and trailing-punctuation paths, bare hostname removal, and
  file-like dotted names that are not hostnames.

## 0.2.9 - 2026-12-16

- **Last-resort reasoning and tool-result truncation fought after the trim
  became active.** The extended 2026-12-15/16 Magento container window
  (`/tmp/context-clues.log`, 706 JSONL lines, 1.69 MB, 09:33:34Z-07:04:02Z)
  added the 0.2.8 setup `799b0cc4` (enabled 04:59:48Z) and a compacted
  session (`ses_d88101f21ffepRAcFrD7W3ctfu`): 117 post-compaction requests
  (05:07:23Z-07:04:02Z) averaged 152,521 actual prompt tokens with a 93.1%
  cache hit (1,236,833 uncached of 17,844,961). Old reasoning grew to 97,564
  tokens (52.5% of the 185,930-token payload) before the 07:03:07Z reasoning
  trim dropped it to 3,385. On the next nine requests (07:03:16Z-07:04:02Z)
  the trimmed request was only 106-115k estimated (well below the 200k soft
  ceiling), but `fitContext` ran the old-result sweep first against the raw
  pre-trim estimate, so every call reported `tightened old tool results` and
  truncated 1-3 newly aged-out results (`truncated` 121 -> 133 in 0.2.9
  simulation) to fix a budget that the reasoning trim had already fixed.
- **Fix.** When the request is over budget and even rewriting every eligible
  old tool result could not bring it under `availableTokens`,
  `trimReasoning: "last-resort"` now runs before the old-result sweep; if the
  trim alone fits, those results stay intact. When old results can cover the
  deficit, the existing truncation-first order is unchanged, so `last-resort`
  still prefers keeping reasoning over old tool output whenever truncation can
  succeed.
- **Truncation headroom is configurable.** `truncateHeadroomRatio` (default
  0.20) and `truncateHeadroomTokens` (default 40,000) expose the batch target.
  In the 117-request post-compaction window, 6 truncation batches (including
  the 07:03:07Z reasoning trim) carried 599,307 of 1,236,833 uncached input
  tokens (48.5%); the first batch at 06:41:24Z rewrote 38 results starting at
  message index 3 for 134,542 uncached tokens (cache hit 17.7%). A
  prefix-cache simulation of the window raised the headroom to 50% / 100,000
  and reduced predicted uncached tokens from 773,537 to 652,449 (-15.7%) while
  still truncating the same 133 results by the end of the window. Defaults
  are unchanged for compatibility; faster-growth sessions can tune the pair.
- **0.2.8 checks held.** Post-compaction estimates tracked actual prompt tokens
  at ratio 1.09 early (fixed-cost overestimate) and 0.979-0.994 once payload
  grew, with no phantom replay-metadata spike; retrieval logged zero
  route-like path noise and populated `excludedPaths`. Provider-side cache
  misses with zero transforms (06:38:59Z 150,059 uncached; 06:44:50Z 147,861)
  and the 35-minute idle expiry (05:47:31Z 83,271) are outside plugin control.
  All accounting invariants held; no context-clues error lines were logged.
- **Validation.** 150 tests on Node 24.23.0, typecheck clean; regression tests
  cover configurable headroom ratio/cap, validation bounds, and reasoning-first
  trimming when old results cannot cover the deficit.

## 0.2.8 - 2026-12-16

- **Provider replay metadata was counted as prompt text.** The 2026-12-15
  09:33Z-2026-12-16 03:57Z Magento container window
  (`/tmp/context-clues.log`, 561 JSONL lines, four sessions; setups moved
  0.2.5 -> 0.2.6 -> 0.2.7) was dominated by
  `ses_d88101f21ffepRAcFrD7W3ctfu` (509 budget records, `deepseek-v4.1-flash`,
  498 -> 1,798 messages, `beforeTokens` 247,584 -> 1,290,426). OpenCode's
  session-to-model conversion gives outgoing parts `providerMetadata.<key>`
  replay values (`itemId`, `reasoningField`, `format`,
  `reasoningEncryptedContent: null`, `reasoningDetails`), client control flags
  (`providerExecuted: false`, `cache`), and optional keys kept as explicit
  `undefined` (`namespace`, `cache`, `providerMetadata`). `estimateTokens`
  counted all of those; the logged envelope exceeded the reconstructed parts
  by exactly `6483 + 57 * newToolResults + 28 * newReasoningParts`, reaching
  65,608 phantom tokens on the final completed request (299,177 estimated vs
  237,616 actual provider prompt, ratio 1.259).
- **Fix.** `estimateTokens` now ignores `undefined` properties, the boolean
  `providerExecuted` flag, and `providerMetadata` subtrees
  that contain no text-bearing value (extending opaque keys with `itemId`,
  `reasoningField`, and `format`). Text-bearing metadata such as
  `reasoningDetails[].text` / `.summary` is still counted. The final estimate
  became 233,569 (ratio 0.983); after the first reasoning trim at 02:33Z the
  estimate/prompt ratio was median 0.983, p10 0.975, p90 1.012. The first
  >200k estimate moved from 03:18:03Z (actual prompt 165,761) to 03:36:46Z
  (actual prompt 209,175), and over-200k budget lines fell from 195 to 91.
- **Route-like prose path leaked into retrieval.** In the first two 0.2.7
  requests (10:49:57Z, 10:50:02Z) `/account/return/12899` was extracted as an
  active path beside real files. `isPlausiblePath` now rejects extensionless
  absolute paths whose first segment is not a conventional filesystem root
  (and recognizes common Unix/macOS roots such as `Users`, `private`,
  `Volumes`, `Applications`, `Library`, `bin`, `sbin`, `lib`, `boot`, `snap`).
- **Window health.** All accounting invariants held. The 0.2.7 tilde fix
  verified live from 10:45Z (`/var/www/.config/opencode/...` paths and
  `excludedPaths`); URL and `host:port` leaks stayed gone. The long session
  saturated at 1,798 messages: 736 ledger rewrites (placeholders 41,390),
  64,570 tool-call input tokens, 30,349 remaining old result tokens, reasoning
  trimmed to 8,092, `truncated: 0`, `deduplicated: 0`, `inputsTrimmed: 28`,
  `recentCapped: 1`, `reshrunk: 1`. Nine over-soft-ceiling episodes (six warn,
  one recovery) were episodes of one sustained over-budget tail. The 2026-12-15
  10:07:32 repetition remained model-side (under budget, zero transforms).
- **Validation.** 148 tests on Node 24.23.0, typecheck clean; regression tests
  cover host-shaped tool-call/tool-result/reasoning replay metadata, control
  flags, explicit `undefined` keys, text-bearing metadata, and the route-like
  prose path next to a real path and a known-root directory.

## 0.2.7 - 2026-12-15

- **Home-relative paths lost their `~`.** In the 0.2.6 Magento container window
  (`/tmp/context-clues.log`, 19 lines, three requests at 10:04:52, 10:06:20,
  10:07:32 after the reload, session `ses_d86f32811ffenpwxgatOrDUpan`),
  `retrieval.paths` logged `/.config/opencode/skills/describe-image` instead of
  `/var/www/.config/...`: `PATH_CANDIDATE` did not include a leading `~`, so the
  match started at the slash. That false root path could not exact-match
  `/var/www/...` chunks and could not be excluded by
  `retrievalExcludeCurrentPaths`. `extractPaths` now captures `~/` (and `~\`),
  and `normalizePath` expands a leading `~` with `os.homedir()` so query paths,
  tool-call paths, captured chunk paths, and exclusions all compare in the same
  absolute form.
- **Shadow diagnostics hid the active tool path.** `shadowResult` sliced
  `paths` to four entries even though the query allows eight, so the newest
  read/write path could fall off the debug line and make current-path exclusion
  impossible to verify. The `retrieval` block now reports all active query
  paths and adds `excludedPaths` (from `retrievalExcludeCurrentPaths`).
- **Observability.** The `enabled` log line now includes `maxOutputTokens` when
  configured.
- **Window health.** All 15 budget checks held every accounting invariant; the
  three 0.2.6 requests stayed under the 200,000 soft ceiling (13,623 / 20,710 /
  29,020 message tokens), with zero truncations, zero ledger entries, and zero
  warnings. The earlier URL/host:port leak stayed fixed. Reasoning residual grew
  1,305 -> 6,607 -> 13,084 tokens (reasoning share 0.451 at 10:07:32); the
  10:07:32 request then streamed a model-side repetition loop (215,822-char
  reasoning part, aborted at 10:16:23), unrelated to context-clues transforms.
- **Validation.** 146 tests on Node 20 and 24, typecheck clean.

## 0.2.6 - 2026-12-15

- **The 0.2.5 window was quiet.** The next Magento container window
  (`/tmp/context-clues.log`, 12 requests in one `deepseek-v4.1-flash` session
  `ses_d86f32811ffenpwxgatOrDUpan`, 09:33:34Z-09:46:19Z, setup `0ffa9cf0`) was
  clean on accounting: every invariant held, zero over-budget requests, zero
  truncations, and zero warnings. The session stayed between 13,347 and 26,510
  estimated tokens against a 200,000 soft ceiling. The previous 784 KB log had
  been cleared in the container before the session; no rotated `.1` file
  existed.
- **Estimate was conservative at small size.** Joining the 10 completed requests
  against the container session database gave a weighted estimate/actual prompt
  ratio of **1.227** (range 1.165-1.325): the fixed system/tool estimate of
  13,301 tokens is about 3,300 above the actual ~10k-token DeepSeek prompt,
  while the message estimate tracks well. That is the known one-ratio tradeoff
  (the prior 113-request session converged to 0.994 once messages dominated), so
  no estimator change was made.
- **Aborted reasoning was not counted.** At 09:36:45 the model started a
  repetition loop (an 86,180-byte reasoning part, `finish: "error"` at
  09:41:24, "Step interrupted"). The retry at 09:41:33 estimated 9,571 tokens
  against 9,552 before the abort, so the failed reasoning never entered the
  prompt estimate. The request at 09:41:33 was later reverted
  (`session.revert.stage` at 09:44:56), which is why 12 log lines correspond to
  10 completed assistant rows plus the error and the reverted retry.
- **URL paths leaked into retrieval paths.** `buildQuery` extracted the URL
  `http://host.docker.internal:11434/api/generate` as the filesystem path
  `/host.docker.internal:11434/api/generate` in 11 of the 12 requests. The
  `PATH_CANDIDATE` match started at the second slash of `http://`, and
  `isPlausiblePath` only rejected candidates containing `scheme://`; any URL
  with at least three path segments or a known file extension leaked the same
  way (`https://example.com/a/b/c.json` became `/example.com/a/b/c.json`). A
  bogus path uses one of the active-path slots and can trigger the exact-path
  `retrievalMinScore` bypass once retrieval injects hits.
- **Fix.** `extractPaths` strips URLs before matching, and a new
  `isHostPortFragment` check rejects bare `host:port/...` fragments (such as
  `host.docker.internal:11434/api/generate` written without a scheme) both as
  paths and as query terms. Regression tests cover URL paths next to a real
  file path and a bare host:port fragment; both fail on the old code.
- **Validation.** 143 tests on Node 20 and 24, typecheck clean.

## 0.2.5 - 2026-12-15

- **Encrypted reasoning metadata was counted as text.** The 2026-12-15 Magento
  container window after the 0.2.4 reload (`/tmp/context-clues.log`, 282
  requests in four sessions, all 0.2.4) was clean on accounting: every
  invariant held, zero over-budget requests in the deepseek session, and the
  text estimate tracked provider prompt tokens at **0.994** (median 0.987).
- **The 20% batch validation held.** `ses_d876302e1ffe9AwwIEcB9i52dv`
  (`deepseek-v4.1-flash`, 113 requests, 17.9M prompt tokens, 95.07% cache)
  fired **4 batches** truncating 92 results, against 11 batches in 202 requests
  on 0.2.3. The 4 batch requests carried 534,222 of the session's 884,120
  uncached tokens (60.4%, down from 76%) and 13.1% of its total first-token
  time; batch TTFT median was 10.7s against 2.47s for normal requests. Batches
  hit 0.4%, 10.4%, 18.9%, and 37.0% cache as the oldest-first frontier moved.
- **A false over-budget storm on `big-pickle`.** The other 167-request session
  (`ses_d88101f21ffepRAcFrD7W3ctfu`, `opencode/big-pickle`, hard ceiling
  135,424) sent 140 requests over budget from 08:36:26Z to 08:58:13Z, growing
  to 243,640 estimated tokens with 108,216 excess, and logged 6 warnings
  (`overCalls` 1/25/50/75/100/125; `longEpisode` from call 50). The actual
  provider prompts were far smaller: max **84,830 tokens** on a 160k-input
  model, and the weighted estimate was **3.49x** the actual prompt (33.5M vs
  9.6M). The cause was `diagnostics.envelope` = 166,391 tokens: 91 reasoning
  parts carried `providerMetadata` `reasoning.encrypted` detail blobs
  (553,352 chars, ~140k tokens at `charsPerToken: 4`) that `estimateTokens`
  walked as text. The phantom size forced two false truncation batches (19 and
  13 old results when actual prompts were ~29k and ~24k), later caps/compaction
  (133 new ledger entries, `inputsTrimmed` 6, repeated `recentCapped`/
  `reshrunk`), and 19 unnecessary last-resort reasoning trims; the workspace
  then hit its free usage limit at the end of the log.
- **Fix.** `estimateTokens` skips opaque provider-owned metadata: top-level
  `encrypted`/`signature` on reasoning parts, `reasoning.encrypted` detail
  `data`, and `signature`/`reasoningEncryptedContent`/`reasoningOpaque`/
  `thoughtSignature`/`redactedData`/`encrypted` fields inside
  `providerMetadata`. Text-bearing metadata (`reasoningDetails[].text` /
  `.summary`) is still counted, and envelope accounting balances as before.
- **Validation.** 141 tests on Node 20 and 24. New tests expect a reasoning
  part with a 400 KB encrypted blob to estimate under 200 tokens, verify
  metadata text is counted while signatures are not, and confirm `fitContext`
  does not truncate a request whose only excess is encrypted metadata; the
  regression test fails on the old estimator (`overBudget` true, truncated).

## 0.2.4 - 2026-12-15

- **Ten percent was still undersized for bursty sessions.** The 2026-12-15
  Magento container window (`/tmp/context-clues.log`, 226 records, all 0.2.3)
  was clean on accounting: one 202-request session plus three small sessions
  (11 requests), zero over-budget requests, zero `warn`/`error`, and every
  invariant held. The text estimate ran 3.8% high against the provider's
  prompt tokens (weighted 1.038). The batch problem got worse, not better:
  11 batches truncated 202 results, the 11 batch requests averaged only
  **30.4% cache hit** and carried **1,328,507 of the session's 1,747,909
  uncached prompt tokens (76%)**, and they took a median **18.0s to first
  token** against **1.75s** for normal requests (average 17.1s vs 1.9s).
- **Why 10% lost.** Request growth was median 1.0k, p90 4.8k, p99 12.0k, max
  18.0k tokens (cumulative 421k over 201 steps), so the 18.7k headroom at a
  186.7k budget was consumed every 7-14 requests during active work. The first
  three batches changed results near the very start of the prompt and hit
  0.3% cache; later batches hit 14-81% as the oldest-first frontier advanced.
- **Fix: 20% (40k cap).** The sweep now leaves 20% of the available budget,
  capped at 40,000 tokens (was 10% / 20,000). At this window's 186.7k budget
  that is 37.3k instead of 18.7k. Replaying the window's growth against the
  observed truncation savings puts the batch count at about 6 instead of 11 and
  cuts batch uncached tokens by roughly a third (a 25% ratio simulates at 5
  batches, so returns diminish past 20%). Oldest-first order is unchanged; the
  extra old results are beyond `keepRecentTokens` and would have been truncated
  at a later batch anyway.
- **Last-resort passes still parked.** `trimReasoning: "last-resort"` and
  `maxToolInputTokens: 128` did not fire (`reasoningTrimmed`/`inputsTrimmed`
  stayed 0) because truncation always found old results to cut. By the end,
  reasoning was 67,896 tokens (39% of the post-prune estimate) and tool-call
  inputs 28,613, against 13,215 old results and 202 committed stubs; the next
  overflow will exhaust the remaining small eligible results and exercise the
  one-pass reasoning trim.
- **Validation.** 138 tests on Node 20 and 24. The batch test now expects a
  16k headroom on an 80k budget (`afterTokens` <= 65k, >= 55 results) and fails
  on the old 10% constant (`headroomTokens` was 8,000).

## 0.2.3 - 2026-12-14

- **The truncation batch was still undersized for high-throughput sessions.**
  The 2026-12-14 Magento container window (`/tmp/context-clues.log`, 440
  records, 436 requests, 2 sessions, all 0.2.2) was clean: zero over-budget
  requests, zero `warn`/`error`, and every accounting invariant held. It did
  show that the 0.2.1 5% headroom is consumed by roughly one response in a
  busy session: 13 batches truncated 176 results, but the 13 requests that ran
  a batch hit only **0.4-84.7% cache** and carried **70%** of the window's
  2.36M uncached prompt tokens. `ses_d8c7afe6…` (303 requests) spent 1.29M of
  its 1.61M uncached tokens (80%) on 11 batch requests; normal requests hit
  99.3%. `ses_d8c16e14…` (133 requests) fired two batches **107 seconds apart**
  (4 and 13 results) at 0.4% cache each, 359k of its 752k uncached tokens.
  Five percent was one batch per ~10k of growth.
- **Ten percent (20k cap).** The sweep now leaves 10% of the available budget
  (capped at 20,000 tokens) instead of 5% (capped at 10,000). At the 186.7k
  available budget in this window that is 18.7k instead of 9.3k, roughly
  halving the number of batches; the extra old results are beyond
  `keepRecentTokens` and would have been truncated at the next batch anyway.
  Oldest-first order is unchanged. Every request line now reports the
  computed `headroomTokens`.
- **Estimate tracking.** The text estimator ran at 1.048 and 1.058 of the
  provider's actual prompt tokens in the two sessions, so the 0.2.2 bound did
  not disturb the text path. Neither session had image or file parts, so the
  media estimate itself was not re-exercised in this window.
- **Validation.** 138 tests on Node 20 and 24. The new batch test lands at
  `afterTokens` ~72k for an 80k budget with 10%, and fails at the old 5%
  (the assertion expects at most 73k).

## 0.2.2 - 2026-12-14

- **Media parts are not base64 text.** `estimateTokens` counted the `data:`
  URI of a screenshot or file attachment as ordinary text. In the 2026-12-14
  Magento container window (`/tmp/context-clues.log`, 542 requests, 5 sessions),
  `ses_d8d1e7bb…` read 4 screenshots (398 KB of base64) and the request at
  `04:58:37Z` was estimated at 189,920 tokens while the provider reported
  88,208. The same session added 9 truncation batches at a **42.4% cache hit**
  (558,298 uncached tokens, 59% of its 951,193 uncached total) and eventually
  stubbed the screenshots. A second session with 3 images showed the same
  pattern (2 batches at 42.2%); sessions without images tracked the estimate at
  0.88-1.0. Images now cost a bounded 2,000 tokens each; other files are
  `max(500, uriLength / 50)`, capped at 32,000. This also fixes the false
  "over the ceiling" warning for image-heavy sessions.
- **Estimate drift remains documented.** The text-only session `ses_da7413…`
  estimated 206k-220k against a real 160k-170k prompt (ratio 0.776) with
  `charsPerToken: 4`, so its 45-call episode and shutdown warning are
  estimate-driven; tune `charsPerToken` per project or compact. The
  `maxToolInputTokens` lever was `0` for that setup and is now `128` in the
  container's settings; it would have addressed the 60-65k tool-call inputs.
- **Tests.** 137 pass.

## 0.2.1 - 2026-12-14

- **Truncation fills a batch of headroom.** Result truncation is evaluated from
  the oldest eligible result on every request. When it stopped at the exact
  deficit, the next request rewrote the following result, and each rewrite
  changed the prompt near its start, so the provider reprocessed almost the
  entire prefix. A 2026-12-14 field window (131 requests) had seven
  truncation-adding requests at 0.5-7.6% cache hit and 1.71M uncached prompt
  tokens — 85% of the session's 2.02M uncached total — while non-truncation
  requests in the same window stayed at 99% or better. The sweep now stops
  about 5% of the message budget below the ceiling (capped at 10,000 tokens),
  so one batch covers several requests. Oldest-first order and the `truncated`
  count are unchanged; `afterTokens` can now sit below the budget after a
  batch.
- **Tests.** 135 pass.

## 0.2.0 - 2026-12-13

- **Old tool-call inputs are a size lever.** `maxToolInputTokens` (default `0`,
  off) caps long strings inside an old tool-call input when the request is still
  over budget after result truncation and reasoning. It only touches calls whose
  result is already a committed stub and that sit outside the protected tail, so
  it follows the same frontier as result truncation. A 2026-12-13 host window
  spent 9m25s and 23 calls over the 200k ceiling with 62k tokens of tool-call
  inputs, 18k of old results that were all below `minToolResultTokens`, and no
  truncations left; capping the committed inputs at 128 tokens would have
  covered the largest deficit (10,615) several times over. Keys, short values,
  and the head and tail of a long value are preserved, so the provider still
  receives a structurally valid input. `inputsTrimmed` reports the count.
- **Reasoning trim accounting closes.** Parts whose marker would not be smaller
  were counted as `eligible` but neither trimmed nor skipped, so the log showed
  `eligible: 288, reasoningTrimmed: 267, skipped: 0` with no explanation. They
  are now counted as `reasoningTrim.noGain`, and `eligible = trimmed + noGain`.
- **Tests.** 134 pass.

## 0.1.9 - 2026-12-13

- `npm test` works on Node 20 and on Windows shells. The previous
  `node --test test/*.test.ts` relied on the caller expanding the glob, which
  only happens in POSIX shells or on Node 22+; under cmd.exe/PowerShell on Node
  20 the run failed outright. A small runner enumerates `test/*.test.ts`
  instead. CI runs on Node 20 and 22 to match the `engines` field.

## 0.1.8 - 2026-12-13

- **Reasoning trim is monotonic.** `trimReasoning: "last-resort"` now replaces
  every eligible old plain reasoning part in one pass instead of stopping once
  the deficit is covered. A deficit-sized trim restarts from the oldest part on
  each request, so its frontier walks through the start of the prompt and every
  extension invalidates the provider's cached prefix. Matching this plugin's
  requests to provider usage in a 10-hour host window showed 2.2M uncached
  prompt tokens across 15 extensions (26% cache hit) versus 98% when the
  frontier was unchanged. Taking the whole eligible prefix keeps the frontier at
  the protected-tail boundary, where it only moves when a part ages out of the
  tail.
- **Long digests stay opaque.** `tokenize` split camelCase at every
  digit-to-uppercase boundary, so a 64-char SHA256 became `a3`, `e19`, `b77`,
  `ac69`, `ae6081`, and so on. The 2-7 char fragments slipped past the opaque
  filter and entered the shadow query. The split now requires a following
  lowercase word, so a digest is one token and is dropped whole.
- **Logging.** `ledgerSize` is now the post-pass entry count, so the line that
  creates rewrites no longer reports the previous count. `enabled` also logs
  `dedupeTools`, `retrievalTopK`, `retrievalMaxChunks`, and `retrievalMaxBytes`.
- **Tests.** 130 pass. The reasoning test asserts the whole eligible prefix is
  trimmed; new cases pin hash tokenization and query filtering.

## 0.1.7

- Log a `warn` repeat for any over-budget episode still open after 50 calls or
  one hour. Earlier behavior logged only the first call of an episode, so a
  sustained over-budget session produced no later signal.
- `enabled`/`disabled` lines carry the package version, registration count, and
  setup lifetime.

## 0.1.6

- Split the residual breakdown into `envelope` and `otherPayload`.
- Add the `rot` block (age buckets, reasoning and placeholder shares,
  duplicates, superseded reads) for tuning `keepRecentTokens`,
  `minToolResultTokens`, and the protection lists.
