# Changelog

Versions 0.1.0-0.1.7 predate this repository, so they have no tagged history
here. Entries below cover what is verifiable from the source and the field
notes; 0.1.8 is the first commit.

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
