# context-clues

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-informational)](package.json)
[![tests](https://img.shields.io/badge/tests-275%20passing-brightgreen)](test)

A per-call context governor for [OpenCode 2](https://opencode.ai). It measures
the outgoing model request and tightens old tool results, reasoning, and
duplicate calls before every dispatch, so a long session does not keep
resending stale, oversized output.

This is the first layer of `context-clues`, not the full RAG yet. Phase-1 shadow
retrieval is available as before (default, observation-only), and phase-2
ephemeral evidence injection is available as explicit opt-in
(`retrievalMode: "inject"`). Durable objective/decision state remains follow-up
work.

## Quick start

```sh
git clone git@github.com:vanxuan/opencode-context-clues.git
cd opencode-context-clues
npm install
```

Register the package directory, not the entry file - an OpenCode 2 plugin is a
directory:

```jsonc
// .opencode/opencode.jsonc
{
  "plugins": [{ "package": "../opencode-context-clues" }]
}
```

Settings live in `.opencode/context-clues.json` in the canonical checkout. With
no settings file the defaults apply, and `mode: "observe"` measures without
changing the request. See [Options](#options).

## What it does

OpenCode's built-in compaction is a checkpoint: it replaces older conversation
with a summary when the session approaches the model window. That is useful for
long-running memory, but it is not a per-call budget. This plugin adds the
per-call layer.

For every model dispatch it:

1. Resolves the model's usable input window.
2. Reserves space for the response and a safety margin.
3. Applies `softCeiling` (or the model-specific `softCeilings` override) as a
   target. By default (`softCeilingMode: "enforce"`) the soft ceiling is a
   hysteresis watermark with a bounded burst and automatic-compaction pressure;
   set `softCeilingMode: "advisory"` to report the soft target while enforcing
   only the hard model limit, keeping old context intact.
4. Estimates the fixed system and tool-definition cost.
5. When over the effective ceiling, collapses older copies of identical tool
   calls and near-duplicate outputs, then ranks old tool results by utility
   (recency, path frequency, active-path pinning, task overlap, superseded
   reads) and truncates a batch down to the low-water mark. All trimming
   passes in one batch share that target, so growth between watermarks stays
   untouched.
6. In `last-resort` mode, also replaces old reasoning and finally caps an
   oversized protected-tail result. Reasoning is trimmed after tool-result
   truncation when old results can fit the request, or before it when even
   rewriting every eligible old result would still leave the request over
   budget; in that case old results stay intact if the trim alone fits. A
   still-over request first compacts old committed caps whose excerpt is much
   larger than `placeholderTokens`. With `smallResultLastResort` set, it can
   also stub old results at or below `minToolResultTokens` down to a
   header-only placeholder, and with `maxToolInputTokens` set it can cap long
   strings inside old tool-call inputs whose result is already a committed
   stub (including results committed by that sweep).
7. Optionally caps `event.options.maxTokens`.

It preserves message envelopes and every tool-result `id`/`name`, so tool
call/result pairing stays valid. It does not remove messages. If the remaining
context is structurally over budget, it logs one line per episode; compact the
session at the next task boundary.

Real tokenizers vary by content, so `context-clues` uses two ratios. Messages
(prose and tool output) use `charsPerToken` (default `3.65`); fixed system and
tool definitions are dense JSON schemas and tokenize more efficiently, so they
use `fixedCharsPerToken` (default `5.5`; `0` inherits the effective model
ratio). The 2026-12-30 host pair window (276 matched requests) showed why: one
ratio of 4 overestimated short sessions (0-50 message band 1.162x) and
underestimated long ones (150-300 band 0.944x), weighted 0.970 overall. With
the split, the same window measured a weighted 0.995 ratio with bands
1.027/0.990/0.995 and 33 estimated over-soft requests against 32 actual. Field
traces at one ratio have still run about 10% low on dense code and about 25%
high on prose- and tool-output-heavy sessions, so treat `softCeiling` as a
target and size `safetyTokens` for the worst case. An optional
`denseCharsPerToken` (default `2.8`, `0` disables) lowers the message ratio for
long JSON, source-map, minified-code, and punctuation-heavy tool output while
leaving prose at `charsPerToken`. When a provider tokenizer differs
systematically, `charsPerTokens` overrides the message ratio per model id or
`provider/model` (exact model id wins): the 2026-12-28 Magento window measured
`opencode/big-pickle` at 1.685x estimate/actual while
`opencode-go/deepseek-v4.1-flash` sat at 0.965x, so big-pickle was configured
at `6.7` (4 x 1.685). Both effective ratios are logged as `charsPerToken` and
`fixedCharsPerToken` on every request line. `softSafetyTokens` adds a safety margin to the soft
ceiling itself; `outputReserve` and `safetyTokens` apply only to the hard
ceiling. In the default `enforce` mode the soft ceiling is a hysteresis
watermark, and a request that entered above the high-water mark counts as
budget pressure even after trimming brings it under the cap, so a long
tool-only session still reaches automatic host compaction instead of living
forever inside the trimmed window. `softCeilingMode: "advisory"` keeps the
soft ceiling diagnostic only: every request line carries `softExcessTokens`
and `overSoftCeiling` so soft drift stays visible, while trimming and
auto-compaction only react to `ceiling`/`overBudget`, which use the hard
limit; advisory mode never compacts for soft-ceiling pressure alone. The
debug line carries
`fixed`, `messages`, `systemParts`, and `toolCount` to show which side drifted;
lower `charsPerToken` for code-heavy projects, lower or raise
`fixedCharsPerToken` when the fixed estimate drifts, and raise `charsPerToken`
when a session is trimmed well below the provider's reported prompt.

### Enforce-mode algorithms

`softCeilingMode: "enforce"` (the default) combines three layers, all
configurable through settings:

- **Hysteresis watermark + token bucket.** The message part of the soft
  budget (`soft - fixed`) gets a high-water mark of `soft + burst`, where
  `burst = min(softBurstRatio * soft, softBurstTokens)` and is also capped by
  the hard model ceiling. Crossing the high-water mark starts *one* trimming
  batch aimed at a low-water mark of `soft - headroom`, where `headroom` is
  `min(truncateHeadroomTokens, truncateHeadroomRatio * soft)`. Requests grow
  between low and high water untouched. Every pass in the batch (old results,
  reasoning, committed stubs, small-result sweep, input caps, recent cap)
  shares the low-water target, so a single crossing pays once instead of
  trimming a little on each subsequent call. `softBurstRatio: 0` or
  `softBurstTokens: 0` makes enforcement strict at the soft ceiling. Logs
  carry a `watermark` block with `lowWaterTokens`, `highWaterTokens`,
  `burstTokens`, and `headroomTokens`.
- **Adaptive compaction controller.** Per session, the plugin keeps an EWMA
  of positive token growth between requests and projects
  `requestsToCeiling = (ceiling - totalTokens) / growthEma`. A loop score
  combines consecutive trailing tool-only assistant turns with the share of
  repeated tool-call signatures in the recent window, and repeated rewrites
  on one request add trim urgency. That urgency shortens the effective
  pressure-call compaction threshold (up to half, using the loop threshold
  when the run looks like a tool-only loop); a growth forecast within
  `autoCompactForecastCalls` calls also shortens it. When a request is still
  over the enforced ceiling after every trimming pass it is structurally over
  budget, so the wait is capped at three consecutive pressure calls and the
  trigger is `post-trim-over-budget`. Outcome feedback is AIMD-style: a
  successful compaction (messages or tokens dropped after a request) raises
  `thresholdScale` by 0.1, a failed, unavailable, or timed-out attempt lowers
  it by 20%, and the scale decays toward 1 when pressure clears.
  Auto-compaction logs carry an `adaptive` block (`baseThreshold`,
  `effectiveThreshold`, `growthEma`, `loopScore`, `urgency`, `thresholdScale`,
  `requestsToCeiling`) and trigger `growth-forecast`, `post-trim-over-budget`,
  `tool-only-loop`, or `over-calls`.
- **Utility-based eviction.** When `utilityEviction` is enabled, old tool
  results are scored by recency, path frequency, active-path pinning
  (protected-tail calls plus recent mutating calls), overlap with the last
  substantive user task terms, and penalties for superseded reads and
  near-duplicates. Lowest-utility results are evicted first instead of
  strictly oldest-first. Near-duplicate outputs (same body, changed
  timestamp/header/footer) are detected with a bottom-k MinHash sketch over
  4-word shingles (32 hashes, 75% estimated Jaccard, token sizes within
  1.67x) and the older copy is replaced by a pointer to the newest similar
  call; these rewrites commit to the ledger as `kind: "duplicate"` and log
  `nearDuplicated`. Protected tools, protected files, the protected tail,
  and existing ledger entries are never collapsed or evicted. Advisory mode
  still only runs these passes when the hard ceiling is crossed.

Images and file attachments are estimated at a bounded cost, not by the length
of their base64 URI. A screenshot counts as about 2,000 tokens; any other file
is `max(500, uriLength / 50)` capped at 32,000. The provider charges media by
dimensions or pages, not by bytes. Before 0.2.2 a 400 KB screenshot counted as
about 100k text tokens, which could make the request look twice its real size
and trigger truncation of the screenshots themselves.

Opaque reasoning metadata is not counted as text either. Providers attach
encrypted reasoning blobs, signatures, and redacted data to reasoning parts;
they are replayed verbatim but are not billed as text. The estimator skips
`reasoning.encrypted` detail data and opaque fields such as `signature`,
`reasoningEncryptedContent`, `reasoningOpaque`, and `thoughtSignature`, while
still counting reasoning text replayed through `reasoningDetails[].text` or
`.summary`. Before 0.2.5 a `big-pickle` session with 91 encrypted reasoning
blobs counted about 140k phantom tokens (244k estimated against an ~85k actual
prompt), which triggered false truncation and 140 false over-budget requests.

OpenCode's message conversion also adds provider replay metadata
(`providerMetadata.<key>.itemId`, `reasoningField`, `format`, and
`reasoningEncryptedContent: null`), client control flags (`providerExecuted`,
`cache`), and optional keys held as explicit `undefined` (`namespace`, `cache`,
`providerMetadata`). These are not prompt text. Provider metadata containing
only opaque/routing fields is skipped whole, undefined properties are ignored,
and the boolean `providerExecuted` flag is not counted; text-bearing metadata
is still counted. In the 2026-12-15/16 Magento session this removed 65,608 estimated
tokens from the final 299,177-token request (actual provider prompt 237,616):
the fixed estimate was 233,569, estimate/prompt ratio 0.983 against 1.259
before, and the first >200k estimate moved from 03:18 (actual prompt 165,761)
to 03:36 (actual prompt 209,175).

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Register the context hook. |
| `mode` | `"enforce"` | `enforce` mutates the outgoing request; `observe` only measures and logs. |
| `softCeilingMode` | `"enforce"` | `enforce` uses the soft ceiling as a hysteresis watermark (bounded burst above, low-water batch target below) and treats pre-trim pressure above the high-water mark as automatic-compaction pressure, so long tool-only runs cannot hide under the cap; `advisory` keeps the soft ceiling as a reported target and enforces only the hard model limit so old context stays intact. |
| `softCeiling` | `250000` | Soft token ceiling target for the whole request. |
| `softCeilings` | `{}` | Per-model overrides keyed by model id or `provider/model`; an exact model id wins, then the provider-qualified key, then `softCeiling`. |
| `outputReserve` | `16384` | Tokens reserved for the response. |
| `safetyTokens` | `8192` | Extra room for estimation error and provider overhead on the hard ceiling. |
| `softSafetyTokens` | `0` | Margin subtracted from the selected soft ceiling before comparing with the hard ceiling; `0` preserves the old soft-ceiling value. |
| `softBurstRatio` | `0.10` | In enforce mode, share of the soft message budget allowed as a bounded burst above the soft ceiling before a trimming batch starts. The burst is capped by `softBurstTokens` and the hard ceiling. `0` makes enforcement strict at the soft ceiling. |
| `softBurstTokens` | `25000` | Cap on the enforce-mode burst, in estimated tokens. `0` disables burst. |
| `keepRecentMessages` | `8` | Newest messages that are never truncated. |
| `keepRecentTokens` | `0` | Token cap for the protected tail; `0` disables it. The newest message always stays. |
| `minToolResultTokens` | `200` | Tool results at or below this estimate are left alone. |
| `placeholderTokens` | `64` | Target size of a truncation stub. The stub keeps the tool name, original size, first path, call id, and a short head excerpt. |
| `truncateHeadroomRatio` | `0.20` | Share of the available message budget freed as headroom by one truncation batch. In enforce mode the headroom is taken below the soft ceiling to form the low-water batch target. Larger values rewrite more old results at once, trading earlier loss of old results for fewer batch cache misses in fast-growing sessions. |
| `truncateHeadroomTokens` | `40000` | Cap on that batch headroom, in estimated tokens. |
| `trimReasoning` | `"off"` | `off` or `last-resort`. The latter replaces every eligible old plain reasoning part in one pass, after tool-result truncation when old results can fit the request, or before it when even rewriting every eligible old result cannot fit it. One pass keeps the trim frontier at the tail and the cached prefix stable. Signed, encrypted, and redacted reasoning is never touched; provider metadata that only names the reasoning field is preserved. |
| `maxRecentToolResultTokens` | `0` | Maximum size for a protected-tail tool result when the request is still over budget after reasoning. Older results are capped oldest-first just enough to cover the remaining deficit, never above this cap; deficit-aware shaving below the cap only runs when capping the eligible tail can actually bring the request under budget, otherwise results above the cap are trimmed to it and smaller fresh results are left intact. `0` disables the pass. |
| `maxToolInputTokens` | `0` | Cap each string value inside an old tool-call input at this estimate when the request is still over budget after reasoning and `stubOldToolInputs`. Only calls whose result is already a committed stub and that sit outside the protected tail are eligible. Long commands, edit payloads, and file contents keep their head and tail; keys and short values are preserved. The capped input is committed in the session ledger (`kind: "input"`) and re-applied on later requests so the prefix stays stable and the cap is not re-announced. `0` disables the pass. |
| `smallResultLastResort` | `false` | When a request is still over budget after the normal sweep, old tool results at or below `minToolResultTokens` are replaced header-only and committed, so their call inputs become eligible in the same pass. Off by default so `minToolResultTokens` keeps protecting small outputs. |
| `stubOldToolInputs` | `false` | Last-resort pass: when still over budget, replace old ledger-backed tool-call input values with `[omitted]` in one pass (top-level keys kept); protected calls, the protected tail, calls without committed results, and read-only tools (`read`, `shell`, `grep`, `glob`, `list`, `search`, `webfetch`) are untouched. |
| `autoCompactAfterCalls` | `20` | When a budget-pressure episode reaches this many consecutive calls (shortened by the adaptive controller's urgency and outcome scale), request host compaction via `ctx.session.compact()` and log an `auto-compact` record; in enforce mode pressure includes a request that entered above the effective ceiling even if trimming fit it, and a request still over the ceiling after trimming caps the wait at three calls (`trigger: "post-trim-over-budget"`). `0` disables the request. |
| `autoCompactLoopAfterCalls` | `5` | Lower pressure call threshold used when trailing assistant turns are all tool calls; `0` disables the early loop trigger. |
| `autoCompactLoopToolTurns` | `5` | Consecutive trailing tool-call-only assistant turns that count as a tool-only loop. |
| `autoCompactForecastCalls` | `5` | Forecast horizon in calls for the adaptive compaction controller. When the EWMA growth projection reaches the enforced ceiling within this many calls, the effective pressure threshold is shortened. `0` disables the forecast term. |
| `autoCompactCooldownSeconds` | `300` | Minimum seconds between automatic compaction attempts for one session; a rejected attempt or an unavailable `ctx.session.compact()` logs `auto-compact-failed`/`auto-compact-unavailable` and waits for the cooldown before retrying. |
| `autoCompactMaxCooldownSeconds` | `3600` | Cap for exponential backoff of the compaction retry cooldown (doubles per attempt, resets when pressure clears). |
| `truncateToolResults` | `true` | Master switch for request rewriting (utility-ranked truncation, old-stub compaction, deduplication, near-duplicate collapsing, small-result last-resort stubbing, and tool-input capping). |
| `utilityEviction` | `true` | Rank old tool results by utility (recency, path frequency, active-path pinning, task overlap, superseded reads, near-duplicates) instead of oldest-first, and collapse older near-duplicate outputs into a pointer at the newest similar call. |
| `deduplicate` | `true` | Collapse later copies of an identical call to a pointer at the first output. |
| `dedupeTools` | `read`, `grep`, `glob`, `list` | Tool allowlist for deduplication; `[]` disables the pass. |
| `protectedTools` | see below | Tool names or globs whose results are never rewritten. |
| `protectedFilePatterns` | `[]` | File globs that protect the call which touched them. |
| `retrievalMode` | `"shadow"` | `off`, `shadow`, or `inject`. `shadow` (default) captures and ranks pruned output when `mode: "enforce"` and `logLevel: "debug"`, but never injects it. `inject` captures regardless of log level and appends a bounded evidence message only when the request is under budget pressure. `off` disables retrieval. |
| `retrievalMaxChunks` | `300` | Cap on captured retrieval chunks per session; `0` disables capture. |
| `retrievalMaxBytes` | `1000000` | Approximate byte cap on captured chunks per session. |
| `retrievalMaxInjectTokens` | `800` | Maximum estimated tokens added by one injected evidence message, including its wrapper and message envelope. Injection also respects remaining budget headroom; `0` disables injection while keeping capture available. Shadow mode applies the same wrapper cost, cap, headroom, seen/present filters, and pressure gate when reporting `wouldInjectTokens`. |
| `retrievalTopK` | `4` | Maximum hits the retrieval query reports or selects. |
| `retrievalMinScore` | `6` | BM25 floor for a hit; exact path matches bypass it unless the path belongs to the current tool call. Calibrated against the real score scale: a weight-3 user term with idf 3-5 scores roughly 9-20, two common terms together about 8, while a single common term stays below 4 (the old `30` floor required most query terms to match at once and dropped most pressure hits). |
| `retrievalExcludeCurrentPaths` | `true` | Do not apply the exact-path bypass to paths in the current tool call; the current result is already in context. |
| `retrievalIncludeDependencyPaths` | `false` | When false, paths with `node_modules`, `vendor`, `dist`, `.next`, and similar dependency/build segments are not active retrieval anchors; `true` restores them. |
| `retrievalMetaFilter` | `true` | Filter workflow/meta query terms (`jira`, `dryrun`, `ticket`, `implement`, `plan`, `release`, `branch`, `commit`, `ensure`, etc.) from retrieval terms only; paths and document tokens are unaffected. |
| `retrievalExtraStopwords` | `[]` | Extra query-only stopwords folded like document tokens. |
| `maxOutputTokens` | unset | Optional cap for `event.options.maxTokens`. |
| `charsPerToken` | `3.65` | Character-to-token ratio for messages (prose and tool output). |
| `fixedCharsPerToken` | `5.5` | Character-to-token ratio for fixed system and tool definitions (dense JSON schemas). `0` inherits the effective model ratio from `charsPerToken`/`charsPerTokens`. Ratios are bounded 1-20. |
| `charsPerTokens` | `{}` | Per-model overrides for the message ratio `charsPerToken`, keyed by model id or `provider/model`; an exact model id wins, then the provider-qualified key, then `charsPerToken`. Ratios are bounded 1-20 like `charsPerToken`. |
| `denseCharsPerToken` | `2.8` | Lower ratio for long dense JSON/source-map/minified tool output (only strings with a 600+ char unbroken run, 20%+ symbol ratio, and little whitespace); `0` disables density detection. |
| `fallbackContextWindow` | `0` | Used when the model registry has no limit; `0` disables enforcement. |
| `logLevel` | `"error"` | `silent`, `error`, `info`, or `debug`. `debug` adds a per-request `diagnostics` block. |
| `logFile` | unset | Optional JSON-lines log file. |
| `logMaxBytes` | `10000000` | Rotate the log file to `<path>.1` above this size; `0` disables rotation. |

The plugin always reads `.opencode/context-clues.json` from the canonical
checkout, so every worktree on the machine uses the same per-member
configuration. There is no `settingsFile` option. The file is optional: when it
is absent, inline options apply; a malformed file is logged and ignored.

## Protection and deduplication

Two loss-control rules run before any size truncation:

- **Deduplication.** If the same tool runs twice with identical arguments *and
  identical output*, later results become a short pointer to the first output.
  Equality is proven from the request's `tool-call` parts, so a call without
  argument metadata is never collapsed, and a command that returned different
  data is never collapsed. The default allowlist is read-only (`read`, `grep`,
  `glob`, `list`); shell and patch tools are excluded, because their output is
  a point-in-time observation rather than a cache. Both the allowlist and the
  protection rules accept exact names and globs.
- **Protection.** `protectedTools` defaults to `task`, `subagent`, `skill`,
  `todowrite`, `todoread`, `question`, `compress`, `batch`, `plan_enter`,
  `plan_exit`, `write`, and `edit`. `protectedFilePatterns` protects the call
  that read, wrote, edited, or patched a matching path (`path`, `filePath`,
  nested `multiedit` entries, and `patchText` headers are all extracted).
  Relative patterns also match absolute call paths by segment suffix, so
  `docs/**` protects `C:/repo/docs/AGENTS.md`.

Both passes only run when the request is over budget, and only in `enforce`
mode. Waiting for budget pressure keeps the cached prompt prefix stable: a
request that already fits is never rewritten, so nothing before the newest
message changes.

The protected tail is chosen once per request. `keepRecentMessages` caps its
message count, and `keepRecentTokens` (when positive) caps its estimated size.
The newest message always stays, so the trigger of the current turn is never
rewritten; older messages join the tail only while both limits allow. This
matters because a count of eight messages can still be tens of thousands of
tokens. With `keepRecentTokens: 0` the tail is exactly the last
`keepRecentMessages` messages, as before.

When a request is still over budget, the log line includes `totalTokens`
(`fixed + afterTokens`), `excessTokens`, and a `residual` breakdown: old and
recent tool results, tool-call inputs, assistant and user text, reasoning,
committed placeholders, and structural overhead. The categories sum to the
post-prune message estimate (`afterTokens`); adding `fixed` gives the whole
request. `ceilingKind` distinguishes a soft-ceiling miss from a hard-ceiling
miss; in the default `softCeilingMode: "enforce"` the former logs at `info`,
the latter at `warn`. In `softCeilingMode: "advisory"` `ceiling` is the hard
limit and `softCeilingMode`, `overSoftCeiling`, and `softExcessTokens` report
the soft target separately.

The regular truncation sweep fills a headroom instead of stopping at the
exact deficit. Truncation rewrites the *oldest* eligible result, so each new
truncation shifts the provider's cached prefix near the start of the prompt. A
2026-12-14 field window had seven requests that added a truncation at 0.5-7.6%
cache hit (1.71M uncached prompt tokens, 85% of the session's total), while
non-truncation requests in the same window hit 99% or better. That led to the
batch in 0.2.1. A second 2026-12-14 window (the Magento container, 436
requests) showed that 5% was still only one batch per ~10k of growth: the 13
batch requests hit 0.4-84.7% cache and carried 70% of the window's uncached
tokens, and one session needed two batches 107 seconds apart. The sweep moved
to 10% (20,000-token cap) in 0.2.3. A third window (the same container, 2026-12-15,
202 requests in one session) showed 10% was still consumed every 7-14 requests:
11 batch requests averaged 30.4% cache hit, carried 76% of the session's
uncached prompt tokens, and took a median 18s to first token against 1.8s for
normal requests. The sweep now frees about 20% of the message budget (capped at
40,000 tokens) in one pass, roughly halving the batch count again; oldest-first
order is unchanged. The extra old results are beyond `keepRecentTokens` and
would have been truncated at the next batch anyway. The first 0.2.4 window (a
113-request deepseek session) fired 4 batches truncating 92 results, carrying
60% of its 884k uncached tokens and 13% of its first-token time, and the
estimate tracked actual prompt tokens at 0.994. The 2026-12-16 post-compaction
window (117 requests; 200k soft ceiling, 186,340 available message tokens)
fired 6 truncation batches (including the last-resort reasoning trim) whose
requests carried 599,307 of 1,236,833 uncached input tokens (48.5%). In a
prefix-cache simulation of that window, raising the headroom to 50% (100,000
cap) reduced predicted uncached tokens from 773,537 to 652,449 (-15.7%) with
the same 133 old results eventually truncated; both values are configurable via
`truncateHeadroomRatio` and `truncateHeadroomTokens`.

The last-resort passes run only after the regular truncation sweep has no
eligible results left, except that when the sweep cannot possibly fit the
request (`availableTokens` is below the total remaining old-result savings),
`trimReasoning: "last-resort"` runs first so its savings can make the result
rewrites unnecessary. A 2026-12-16 Magento window showed the failure mode after
the reasoning pass became active: six consecutive requests kept logging
`tightened old tool results` with `truncated` 1-2 while the trimmed request was
only ~106-115k total, because raw reasoning made the pre-trim estimate exceed
the ceiling on every call. If the sweep has nothing to do because every old result
is already committed, the plugin first compacts old committed stubs that are
still much larger than `placeholderTokens` (typically a protected-tail cap that
aged out of the tail); the ledger text is updated in place. `trimReasoning:
"last-resort"` then stubs every eligible plain old reasoning part in one pass
(never `redacted-reasoning`, parts with a non-empty signature or encrypted
payload, or parts whose `providerMetadata` carries opaque provider state).
Taking the whole eligible prefix is deliberate: a deficit-sized trim is
re-evaluated from the oldest part on every request, so as the request grows its
frontier walks through the *start* of the prompt and each extension invalidates
the provider's cache from that point; a measured 10-hour window spent 2.2M
uncached prompt tokens on 15 such extensions, while calls that kept the
frontier unchanged stayed at a 98% cache hit. Trimming all eligible parts keeps
the frontier at the protected-tail boundary and leaves headroom instead of
riding the ceiling. Routing metadata is kept without blocking the trim: an
`itemId`, a `reasoningField`, an empty `signature`, and
`reasoningEncryptedContent: null` carry no payload of their own. Metadata that
can replay the reasoning text (`reasoningDetails`) or any unrecognized key is
left alone. `stubOldToolInputs` markers use `[omitted]` rather than a bare `...` so models cannot copy them as literal arguments (0.2.20). `autoCompactAfterCalls` (default 20, cooldown `autoCompactCooldownSeconds` default 300) asks the host to compact once an over-budget episode passes the threshold, breaking saturated sessions that never reach a task boundary. `smallResultLastResort` then sweeps old results at or below
`minToolResultTokens`: the normal sweep skips them so an ordinary overflow
does not sacrifice small outputs, but a saturated session that has already
stubbed every larger eligible result can still carry hundreds of them. The
2026-12-21 Magento window held 357 such results for ~30.7k tokens in one
request (about 18.6k above their header-only stubs); the whole old prefix is
stubbed in one pass, skipping any result whose stub would not be smaller, and
committing those results lets the input cap see their calls in the same
request. Then `maxToolInputTokens` caps long strings inside old tool-call
inputs whose result is already a committed stub; only calls outside the
protected tail are eligible, and the whole prefix is capped in one pass for the
same cache reason. A 2026-12-13 window showed why this lever matters: 23 calls
stayed over the 200k ceiling for 9m25s with 62k tokens of tool-call inputs, 18k
of old results that were all below `minToolResultTokens`, and 0 truncations
left. `maxRecentToolResultTokens` then caps results in the protected tail,
oldest first, so the newest result is trimmed last. That pass is deficit-aware:
a result already below the configured cap is still trimmed when the request is
over, so a burst of individually small new results cannot keep the request above
the ceiling. The deficit-aware shave only runs when capping every eligible tail
result could actually cover the deficit; when the fixed floor (envelope,
placeholders, fixed system/tools) already exceeds the budget, results at or
below the cap are left intact and only results above the cap are trimmed to it.
That leaves a saturated session over budget with readable tool output instead of
shaving fresh results to the 200-token floor and inviting the model to loop on
ever smaller reads (0.2.17). These passes are off by default; expect them only
on requests whose fixed cost, instructions, and recent turn already exceed the
ceiling.

Once a result is rewritten, the decision is committed to a per-session ledger.
Later requests re-apply the stored placeholder verbatim, and new rewrites are
appended; a committed rewrite is not re-truncated or moved unless the session
is still over budget and an old stub is much larger than `placeholderTokens`
(the compaction pass above). Capped or stubbed old tool-call inputs (0.2.26)
are committed too, as `kind: "input"` entries keyed `input:<callID>` whose
text is the JSON input, so a later request cannot flip the prefix back to the
raw argument. Input entries are limited to 256 KiB of JSON; larger values are
left untouched. The frontier therefore grows forward as the
conversation grows, instead of being recomputed from scratch. The ledger resets
when the request stops extending the same history: the first tool-call id
changes (host compaction replaced the prefix) or the message count drops (the
host rewound).

The ledger is persisted through `ctx.storage` under `ledger.v1.<sessionID>`,
loaded on the session's first request, and re-saved only when it changes. A
reset removes the durable copy, so a stale ledger cannot revive after a restart.
Writes are serialized per session and never block the model call; a failed write
only costs a rebuild after the next restart. The stored value holds the
placeholder text, which includes a short excerpt of the original tool output.
The ledger is capped at 64 sessions; without `ctx.storage` it degrades to memory
for the process lifetime.

An explicit empty array is authoritative: `dedupeTools: []` or
`protectedTools: []` disables that rule set. A non-array value falls back to the
default.

## Debugging

At setup the plugin logs one `enabled` line with the resolved options, including
`charsPerToken`, `fixedCharsPerToken`, `charsPerTokens`, the checkout directory, and the package `version` when
`package.json` is readable, so a log identifies the loaded build; cleanup logs a
matching `disabled` line with the registration count and lifetime. Every line
carries `pid`, `workspace`, `projectID`, and a per-setup `setupId`, so one shared
log file can be attributed across worktrees and host restarts. Per request,
`logLevel: "debug"` logs one `context budget checked` line per request that fit
without a rewrite, `tightened old tool results` when result truncation
(including the last-resort small-result sweep), deduplication, or old-stub
compaction ran, and `tightened context` when only the last-resort reasoning,
tool-input, or recent-result pass ran. Each line carries
`messages`, `systemParts`, `toolCount`, and `headroomTokens` so a fixed-cost
estimate, the batch target, and the request that produced them can be compared. Besides the `residual` breakdown, the line carries a
`diagnostics` block with counts and the five largest tool results:

```json
"diagnostics": {
  "messages": 120,
  "protectedMessages": 8,
  "results": 60,
  "rewrittenResults": 40,
  "protectedResults": 5,
  "top": [
    {
      "name": "shell",
      "id": "call_...",
      "tokens": 12000,
      "recent": false,
      "rewritten": false,
      "protected": false,
      "eligible": true
    }
  ],
  "otherParts": [
    { "type": "image", "count": 2, "tokens": 76000 }
  ],
  "envelope": 14800,
  "otherPayload": 76000
}
```

`eligible` means the truncation pass could rewrite that result on the next request. This is the data for tuning `keepRecentTokens`, `minToolResultTokens`, `protectedTools`, and `dedupeTools`. `otherParts` ranks the non-text part groups that make up the payload side of the `other` residual (images and file attachments are common); message and part envelopes are not included. `envelope` is the structural cost of message and part wrappers, and `otherPayload` is the full non-text payload total, so `envelope + otherPayload` equals the `other` field of `residual`. String user and assistant turns are attributed to `userText`/`assistantText`, not `other`. A non-zero `reshrunk` means the request was still over after the old-result sweep and old committed caps were compacted to `placeholderTokens`-sized stubs. A non-zero `reshrunk` means the request was still over after the old-result sweep and old committed caps were compacted to `placeholderTokens`-sized stubs. A non-zero `smallResultsTrimmed` means the optional last-resort sweep stubbed sub-threshold old results (`smallResultLastResort`). A non-zero `inputsTrimmed` means old tool-call inputs were capped (`maxToolInputTokens`) on a request that was still over after result truncation and reasoning. The periodic over-budget episode lines repeat `smallResultsTrimmed` and `inputsTrimmed` alongside `truncated`/`reshrunk`/`recentCapped` so the last-resort passes are visible without the per-request line.

When the last-resort pass finds old reasoning, the same line carries a compact
`reasoningTrim` block:

```json
"reasoningTrim": {
  "eligible": 42,
  "skipped": 18,
  "noGain": 3,
  "skippedReasons": { "signed": 0, "encrypted": 2, "metadata": 16, "other": 0 }
}
```

`eligible` counts old reasoning parts the last-resort pass could replace;
`skipped` counts those it refused; `noGain` counts parts where the marker would
not be smaller, so `eligible = reasoningTrimmed + noGain`. The pass replaces the
whole eligible prefix in one go, so `reasoningTrimmed` normally equals `eligible`
minus those no-gain parts. `skippedReasons` splits refusals by cause:
`signed` (a non-empty signature), `encrypted` (a ciphertext, encrypted
content, or encrypted reasoning detail), `metadata` (unrecognized provider
metadata or reasoning text replayed from metadata), and `other` (redacted
reasoning or no replaceable text). An over-budget line with
`reasoningTrimmed: 0` and a high `skipped` count means the provider owns that
reasoning and compaction, not this pass, is the lever; the reason counts say
which case it is.

The same line carries a `rot` block, a deterministic proxy for context rot:

```json
"rot": {
  "age": { "last2": 12000, "last8": 34000, "older": 62000 },
  "reasoningShare": 0.24,
  "placeholderShare": 0.18,
  "duplicates": {
    "groups": 3,
    "copies": 5,
    "tokens": 18000,
    "dedupeGroups": 2,
    "dedupeCopies": 4,
    "dedupeTokens": 16000
  },
  "superseded": { "results": 4, "tokens": 22000 }
}
```

- `age`: estimated tokens in the last 2 messages, in messages 3–8 from the tail, and older.
- `reasoningShare`: reasoning tokens as a share of the request.
- `placeholderShare`: tokens already replaced by committed rewrites.
- `duplicates`: repeated calls with identical arguments and identical output; `tokens` counts the redundant later copies. `dedupeGroups`/`dedupeCopies`/`dedupeTokens` are the subset whose tool is in `dedupeTools`, so they explain why `deduplicated` can be zero while duplicate groups exist (a repeated `shell` call, for example).
- `superseded`: earlier reads of the same path with the same arguments but different output, i.e. a later read replaced them.

These are signals, not a quality score. A high `older` or `superseded` value means the request is carrying stale material; a high `reasoningShare` or `placeholderShare` means truncation is near its floor and compaction or retrieval is the next lever. Debug lines are snapshots of one request; they are not stored anywhere except the configured JSONL `logFile`.

Over-budget reporting is episode-based rather than per call: the first
over-budget request and every 25th repeat log the full `residual` block, repeats
also carry `overCalls`, `overSeconds`, and the episode's last totals, and the
first fitting call adds `context back under the ceiling` with those totals. A
repeat after 50 calls or one hour is logged at `warn` with `longEpisode: true`
and a `hint`, because a sustained episode usually means the host compaction
could not bring the history down; shorter repeats stay at `info`. If the plugin
is disposed while a session is still over, cleanup logs
`context over the ceiling at shutdown` at `warn` with the last totals and the
same hint instead of losing the open episode. A saturated session can stay over
for dozens of consecutive calls,
so this keeps the log readable without hiding the episode. `logMaxBytes` rotates
the JSONL file to `<path>.1` (one generation) at startup and every 500 appended
lines.

## Ephemeral retrieval (shadow and opt-in injection)

Truncation is lossy: once a result is replaced, the original text is gone from the request. Ephemeral retrieval is the counterweight: keep the full text in a side store, rank it against the current task, and re-inject only matching pieces into one request. The default mode remains **shadow** (observation only); phase-2 injection is explicit opt-in.

Capture happens inside the `enforce` pass, because it needs the exact moment a result would be replaced; keep `mode: "enforce"` (the default). In `observe` mode nothing is captured or injected. With `retrievalMode: "shadow"` and `logLevel: "debug"` the plugin:

1. captures the original text of a tool result when truncation replaces it,
2. chunks it at line boundaries (~2,000 characters with a small overlap),
3. builds a deterministic query from the last four contributing messages plus the most recent **substantive** user message as a task anchor (user text weighted highest, active file paths strongest; tool-result-only messages are skipped so parallel results cannot crowd out the call; host-injected `<background-result ...>` messages, compaction checkpoints (`keepID` metadata, `<conversation-checkpoint>` wrappers, or summary headings; 0.4.2), `Instructions from: <file>` instruction blocks, host `User requested that active blocking work be moved to the background.` notices, and `role: "system"` notices (date updates, project reference blocks) are skipped so shell job ids, command wrappers, summary prose, dependency AGENTS rules, and reference paths never become the anchor or query terms; continuation messages like "continue" or "please carry out the nex phase" are skipped; a user-role markdown command/skill template (H1 title, or role-style preamble/placeholders, plus at least two `##` sections and three or more list steps) is only a fallback anchor and contributes only its pre-`##` task preamble, so a stale `/web-feature-e2e-verification` template cannot replace the earlier real task prompt (0.2.18, broadened in 0.4.2), a user message left with fewer than two non-meta terms after the meta-stopword filter ("commit and push the changes") is not an anchor (0.2.23), and slash-separated generic area lists from summaries or command templates (`backend/admin/CLI`, `REST/GraphQL/mobile`, `DB/API/browser`, `Business-rule/region/SelectCart`, `API/CLI/queue/native`) are prose, not paths (compound segments are checked word by word; 0.2.25)),
4. requires at least two substantive terms or an active path, so a continuation-only request retrieves nothing,
5. counts each term once per message with a weight cap, so repetition cannot inflate the score, and drops opaque identifiers and credential-like tokens (long hex strings, mixed letter/digit hashes) while keeping pure numbers such as a ticket id of three or more digits that does not start with zero (`647`, `7000000743`; two-digit numbers and leading-zero price fragments like `090` are dropped). Credential assignments in prose (`password: ...`, `credentials (if needed): ...`, tokens/keys) and phone-shaped customer logins are redacted before term extraction, and an opaque alphanumeric run is not camelCase-split into a short mixed fragment (`y6fvktMhb5EADYU1oy0B` used to leak `y6fvkt`; pure alphabetic words like `orderItem2` -> `order` still contribute) (0.2.11). Latin diacritics, including Vietnamese `đ`/`Đ`, are folded before splitting so accented words stay whole (`trạng thái` -> `trang thai`, `giống` -> `giong`) and common Vietnamese function words are stopwords; injected instruction files and host background notices are excluded from the window (0.2.14); English contractions are folded before splitting so apostrophe fragments (`ll`, `ve`, `don`, `re`) never become query terms, and `role: "system"` notices are excluded from the query window (0.2.19),
6. ranks the chunks with BM25 plus a path-match boost, caps selection at two chunks per source call, and drops hits below the `retrievalMinScore` of `6` (exact path matches bypass it, unless the path belongs to the current tool call). The previous floor of `30` was far above the actual BM25 scale (weight-3 user terms with idf 3-5 contribute roughly 9-20); lowering it to `6` keeps a single rare user-term match while still rejecting noise from a single common term, and the 2026-12-28 Magento pressure requests that selected nothing under `30` gain candidates (0.4.3);
7. logs the result at debug level.

Nothing is injected and the outgoing request is unchanged. Capture itself is also debug-gated in shadow mode, so `shadow` at info level costs nothing. Captured chunks live under `retrieval.v1.<sessionID>` in plugin storage, capped by `retrievalMaxChunks` and `retrievalMaxBytes`; the oldest chunks are evicted first. Shadow's `selected` and `wouldInjectTokens` mirror what inject mode would actually send: the pressure gate (`pressure`), seen/present filtering, the evidence wrapper and message envelope cost, `retrievalMaxInjectTokens`, and remaining headroom. A fitting request logs `pressure: false` and `wouldInjectTokens: 0` even when candidate hits are listed; simulated pressure injections record `shadowSeen*` in the retrieval store (separate from inject `seen*`) so repeated requests do not keep counting the same chunks, while switching to `inject` still starts with a clean seen set.

### Opt-in injection (`retrievalMode: "inject"`)

Set `retrievalMode: "inject"` to recover trimmed evidence. Keep `shadow` (the default) until you have validated query quality on your traffic.

- **Capture is independent of the log level.** In enforce mode, `inject` captures replaced tool output whenever truncation runs, even at `logLevel: "error"` or `"info"`. Shadow's debug-gating is unchanged.
- **Real budget pressure only.** Injection is evaluated only when the request entered above the effective ceiling/high-water mark, was still over budget after trimming, or had any trimming/replacement pass run on this request. A fitting request is never modified, so the cached prefix stays stable; a pressure request that trimmed down to low water has headroom for the evidence block.
- **Bounded tail evidence message.** Injection appends one `role: "user"` text message starting with `<retrieval-evidence source="context-clues">` after the conversation. It carries up to `retrievalTopK` ranked hits as `[n] tool=... path=... id=...` plus the recovered chunk text; any `<retrieval-evidence` token inside chunk text is escaped so it cannot close the block. The query builder treats the block as a host-injected wrapper if it ever sees it again, so it cannot become a task anchor or query terms.
- **No repeats, no duplicates.** Each session store records injected chunk ids and SHA-256 content hashes (normalized CRLF/trim, capped at 500 ids and 1,000 hashes, persisted beside the chunks and reset with them on compaction/rewind). Chunks already injected by id or content hash are skipped, so identical text captured under a new call id is not injected twice. Chunks whose text already appears in current message text or tool results are also skipped; image/file URIs and media payloads are not scanned.
- **Token cap and budget safety.** Candidate hits are added in ranked order while the estimated cost of the whole evidence message (wrapper plus message envelope, using `charsPerToken`/`denseCharsPerToken`) stays within both `retrievalMaxInjectTokens` (default `800`; `0` disables injection while keeping capture) and the remaining message headroom (`available - afterTokens`). Oversized top hits are skipped in favor of smaller lower hits that fit; if none fit, nothing is appended. A structurally over-budget request has zero headroom and never gets injection. When evidence is appended, `afterTokens` and `totalTokens` include its estimated cost, so accounting and the over-budget/compaction signals remain accurate and the effective ceiling is never exceeded by injection.
- **Fail-open.** Retrieval hydration, capture, shadow querying, injection, and durable save each catch and log `retrieval stage failed` at `warn` (with `stage`), and request trimming/logging/compaction continues. A context hook never throws because retrieval failed.
- **Diagnostics.** Inject mode adds a `retrieval` block to the request line (visible at `info` when a rewrite or injection is logged, and on the `debug` line otherwise). Fields are `mode: "inject"`, `pressure`, `gated`, `terms`, `paths`, `excludedPaths`, `window`, `chunks`, `eligible`, `skippedSeen`, `skippedPresent`, `skippedCap`, `selected` (id/tool/paths/score/tokens), `injectedTokens`, and `reason` when nothing was injected (`no-pressure`, `disabled`, `no-headroom`, `gated`, `empty-store`, `filtered`, `no-hits`, `token-cap`). Reports never include chunk text.

```json
"retrieval": {
  "mode": "inject",
  "pressure": true,
  "gated": false,
  "terms": ["checkout", "discount"],
  "paths": ["src/checkout.ts"],
  "excludedPaths": [],
  "window": { "scanned": 12, "considered": 4, "used": 4, "toolOnly": 8 },
  "chunks": 12,
  "eligible": 9,
  "skippedSeen": 2,
  "skippedPresent": 1,
  "skippedCap": 1,
  "selected": [
    { "id": "call_abc:0", "tool": "read", "paths": ["src/checkout.ts"], "score": 8.42, "tokens": 480 }
  ],
  "injectedTokens": 531
}
```

Paths are used for the fixed match boost, not as directory terms. Before tokenizing text, directory components are replaced with the basename, so an absolute worktree path cannot flood the query with `var`, `www`, `html`, the session id, or `web`/`src`; ratios (`50/50`), ports (`11434/api`), and URLs are dropped entirely, while prose pairs like `read/write` still tokenize. URLs are removed before path extraction as well, and bare `host:port/...` fragments are rejected, so `http://host.docker.internal:11434/api/generate` never becomes an active path or query terms (0.2.6). CamelCase is split only when the uppercase letter starts a new word, so a long uppercase digest or ID stays one token and the opaque-term filter drops it whole; splitting on every digit-to-uppercase boundary used to leave short hex fragments (`a3`, `a23`, `ac69`, `ae6081`) in the query. A path written without a leading slash but starting at a known root (`var/www/...`, `tmp/...`) is normalized back to an absolute path for the exact match, and `~/...` home-relative paths are expanded with the process home directory (0.2.7). Extensionless absolute paths are accepted only when their first segment is a conventional filesystem root (`var`, `home`, `opt`, `Users`, ...), so route-like prose such as `/account/return/12899` is not extracted as a file path (0.2.8). Line, column, and range suffixes (`file.ts:143-148`, `schema.graphqls:513+`) and trailing sentence punctuation (`/var/www/worktrees/session-....`, `ACFC/Magento/BFF.`) are stripped before validation and matching so they do not hide exact-path boosts (0.2.10). Bare DNS hostnames whose final label is a known TLD that is not a file extension (with an optional `:port`) are dropped before tokenizing, so an RDS endpoint cannot add `amazonaws`, `cluster`, `ap`, or `com` to the query; file-like dotted names such as `Next.js`, `order.test.ts`, `README.md`, and `Config.php` remain text (0.2.10). Class-method references (`Magento/Sales/Model/Order::_canReorder`) and git remote/branch refs (`origin/bug/SWA-634-payment-result-reload`, `origin/release/dryrun`) are rejected as paths and stay prose terms (0.2.11). Framework names that look like dotted files (`Next.js`, `Vue.js`, `Node.js`, ...) are prose, not paths (0.2.12). Extensionless relative paths need a code-like segment (uppercase, underscore, or dotfile) and are rejected when every segment is one letter, so slash-separated prose (`W/L/D`, `show/hide/re-init`, `helper/provider/page/config`, `sales/reorder/allow`) stays text while `ACFC/Magento/BFF` and `src/app/core.ts` remain active paths (0.2.12). A `container:/abs/path` reference strips the host prefix so it can exact-match captured `/abs/path` tool paths, and a bare `.` directory from a grep tool call is not an active path (0.2.12). Active paths are now collected task-anchor first and newest-message first before the eight-path cap, so stale paths from older window messages no longer crowd out the path the user just named (0.2.12). Assistant prose paths are skipped because real touched paths already arrive as tool-call inputs; template boilerplate after the first `##` heading is skipped too (0.4.2). A query with no text terms but an active path still retrieves exact path matches, and an exact path match bypasses `retrievalMinScore` - except for paths in the newest tool-call message (`retrievalExcludeCurrentPaths`), because that result is already in context. Raster image, video, and audio paths (`png`, `jpg`, `webm`, `mp4`, ...) are never active query paths or terms, so temporary screenshot/recording artifacts under `/tmp/opencode` cannot crowd the eight-path budget (0.2.18). The 0.4.0 host window added hygiene for noisy anchors: parentheses inside a path segment are preserved (the Windows user directory `C:/Users/DoVanXuan(SeniorDeve` no longer splits into bogus anchors; balanced trailing prose parentheses are still stripped), legacy wiki bookkeeping names (`index.md`, `log.md`, and `.opencode/wiki/index.md`/`log.md`) and backup artifacts (`.bak`, `.orig`, `.tmp`, `.swp`, `.old`) are dropped while project docs such as `/repo/docs/index.md` stay, title-case slash prose lists (`Gas/Food/Coffee/Restrooms`, `Status/Verified/Bugs/Blockers`) are rejected while acronym paths such as `ACFC/Magento/BFF` pass, the home directory and its ancestors are rejected as too broad (paths under home are kept), and slashless promotion is limited to unambiguous roots (`var`, `home`, `usr`, `etc`, `tmp`, `users`, `softs`, `workspace`, ...) so `media/base64/tool-call` stays prose. The store resets on the same signals as the ledger (first tool-call id changes, or the message count drops), so retrieval never reaches across a compaction boundary.

The debug line gains a `retrieval` block. `terms` lists the twelve query terms with the highest BM25 contribution to the current chunk store; terms that match no chunk contribute nothing and are omitted, so query noise cannot crowd the line. When nothing matches, the raw query terms are shown instead. `paths` lists all active query paths (up to eight), and `excludedPaths` lists the newest tool-call paths skipped by `retrievalExcludeCurrentPaths` (0.2.7). Opaque identifiers and credential assignments are filtered from the query, but `terms` still derives from real user text, so treat the debug log as sensitive.

```json
"retrieval": {
  "mode": "shadow",
  "pressure": true,
  "gated": false,
  "terms": ["checkout", "discount", "swr", "509"],
  "paths": ["src/checkout.ts"],
  "excludedPaths": [],
  "window": { "scanned": 12, "considered": 4, "used": 4, "toolOnly": 8 },
  "candidates": 12,
  "selected": [
    {
      "id": "call_abc:0",
      "tool": "read",
      "paths": ["src/checkout.ts"],
      "score": 8.42,
      "tokens": 480
    }
  ],
  "wouldInjectTokens": 531
}
```

`wouldInjectTokens` is the estimated size of the whole evidence message inject mode would append (chunk text plus wrapper and envelope), capped by `retrievalMaxInjectTokens` and remaining headroom; it is `0` on a fitting request (`pressure: false`) or when every candidate is filtered or too large. Shadow records simulated pressure injections under `shadowSeenChunkIds`/`shadowSeenHashes` in the retrieval store so the next pressure request counts only newly eligible chunks; actual inject `seenChunkIds`/`seenHashes` stay untouched.

`window` shows what the query builder saw: `scanned` is the request size, `considered` counts messages with text or a tool call, `used` is the sliced window plus the user-message anchor, `toolOnly` counts skipped result-only messages, and `injected` counts host-injected messages such as `<background-result ...>` and `role: "system"` notices that were skipped (0.2.19). `gated` is `true` when there were fewer than two substantive terms and no path; in that case nothing is ranked, even if the store has chunks. If `used` is 0 while the request is large, the recent history has no task signal and retrieval correctly stays quiet.

Use the shadow block to judge query quality before enabling injection. A long run of `gated: true` is expected in sessions that mostly say "continue"; it means the gate is doing its job. If `selected` is empty or irrelevant while `gated` is false and `placeholderShare` is high, the query builder or score threshold needs work; if the hits look right in shadow, try `retrievalMode: "inject"` on one project and watch `retrieval.selected`/`injectedTokens` at info level.

## Registration

OpenCode 2 loads plugins as package directories. Point the entry at the clone
(absolute or repo-relative), or publish your fork and use its package name:

```jsonc
{
  "plugins": ["../opencode-context-clues"]
}
```

```jsonc
{
  "plugins": [{ "package": "opencode-context-clues" }]
}
```

The plugin packages export `src/index.ts` directly; there is no build step.

## Development

```sh
npm install
npm run check
```

Tests are unit-level and do not need an OpenCode server. `node --import tsx
--test test/budget.test.ts` runs one file, and `--test-name-pattern="..."` runs
one case.

## Contributing

Issues and pull requests are welcome. Keep the split this package depends on:
it tightens only the outgoing request, never persisted history or another
plugin's state. Add a test for any change to `fitContext`, the ledger, or the
query builder, and run `npm run check` before opening a PR.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Design notes

- The budget is intentionally enforced on the outgoing request only. Persisted
  history is unchanged, so the next call can make a different decision.
- By default the soft ceiling (much lower than a 1M-token model window) is
  enforced as a watermark, keeping long sessions near the target while a
  bounded burst and batched trimming protect the cached prefix. Set
  `softCeilingMode: "advisory"` if long-context effectiveness matters more than
  latency or cost, and raise or lower `softCeiling` to tune the target.
- Tool output is the largest source of avoidable context. Prefer narrow
  commands, `read` with offset/limit, and `grep` with limits.
- `keepRecentMessages` alone is a count, not a size bound. When the last few
  messages can be large, set `keepRecentTokens` so the protected tail has a
  real ceiling; the pass then truncates the oldest results inside the window
  only when the older results were not enough.
- Ephemeral retrieval evidence is injected at the tail of the request only in
  opt-in `retrievalMode: "inject"` and only under budget pressure; shadow stays
  the default until field validation. Durable objective/decision state in
  session instructions remains follow-up work. Phase 1 captures, indexes, and
  ranks; phase 2 adds the bounded, repeat-guarded evidence block.
