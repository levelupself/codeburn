# Pricing and cache contract

Codex session caches reuse parsed, normalized tokens and metadata. On every cache
hit the provider recalculates `costUSD` with the loaded rates and model aliases,
which also registers unknown models for the CLI warning. The stored cost is a
snapshot, never authoritative. Repricing preserves the cold parser's existing
charging semantics: noncached input, cache reads, and output plus reasoning.
Estimated calls retain their token counts and estimate marker. Source JSONL files
are never rewritten. Cache schema versions still govern parsed-data changes;
atomic persistence and recovery remain in `src/codex-cache.ts`.

Daily costs cannot be reconstructed accurately from daily token totals: aggregation
has discarded per-call speed, reasoning, and web-search details. Before hydration,
callers must load pricing and set aliases (`src/cli.ts` does this). Hydration keys
derived days by a hash of the effective price table, built-in aliases, and saved
aliases. A missing or changed key drops all derived days and rebuilds the normal
365-day backfill from provider calls. Yesterday still refreshes on ordinary warm
runs. Identical rates with a newer fetch timestamp retain the cache. This covers
alias additions, target changes, removals, and live/snapshot rate changes; it does
not require deleting either source data or parsed Codex entries. Unknown-model
names are retained with daily aggregates and replayed under the matching context,
including when old source mtimes exclude those files from today's parse. Changes
to parsing, aggregation, or charging formulas still require the appropriate cache version/floor
bump; the context hash detects data changes, not arbitrary code changes.

Daily caches produced before prototype-safe aggregation are rejected even when
their pricing context matches: model names such as `__proto__`, `constructor`,
and `toString` may have been lost from their breakdowns. The existing loader
attempts a version-suffixed backup before hydration rebuilds the normal backfill
from provider calls. The version floor is defined in `src/daily-cache.ts`; the
historical-cache upgrade regression is in `tests/cli-prototype-keys.test.ts`.

## Cursor parsed cache

Cursor's parsed cache (`src/cursor-cache.ts`, version 3) follows the Codex
contract: every cached call is repriced with the loaded rates and aliases, which
also replays unknown-model diagnostics, and the stored cost is only a snapshot.
Each call keeps its `pricingModel` beside the display `model`, because rows with
a null or `default` model are priced as `claude-sonnet-4-5` but displayed as
`cursor-auto`; pricing the display label could apply a `cursor-auto` alias and
break cold/warm parity. Entries from older versions, or with any call lacking a
pricing model, are discarded and rebuilt from the unchanged database. Daily
pricing-context invalidation then rebuilds history from repriced provider calls.

An entry is reused only for the same canonical database path while the size and
mtime of both the main file and its `-wal` sibling match. In WAL mode a commit
can change only the `-wal` file, so the main file alone cannot show new rows; the
same reason keeps `parseProviderSources` from skipping a source by date when its
`-wal` file is newer than the range start. The fingerprint is taken before the
database opens and checked again before writing; a database that changed during
the parse is not cached. Writes use a unique sibling temporary file, fsync and
atomic rename; a failed write warns that the disk cache may be stale and keeps the
last complete file, and dead writers' temporary files are removed. The cache
honors `CODEBURN_CACHE_DIR`. It holds one database at a time: parsing another
database path replaces the entry rather than merging, and concurrent processes
are not merged either (the last complete write wins). A pre-version-3 file left
in `~/.cache/codeburn` while `CODEBURN_CACHE_DIR` points elsewhere is not read.

Separate-process regressions against an unchanged synthetic SQLite database are
in `tests/cli-cursor-repricing.test.ts`; source identity, WAL freshness and
write-failure recovery are in `tests/cursor-cache-source.test.ts` and
`tests/cursor-cache-write.test.ts`.

## Price table loading

`loadPricing` in `src/models.ts` uses a fresh cached table, otherwise fetches LiteLLM
within `PRICING_FETCH_TIMEOUT_MS` (10 s, response body included), otherwise keeps the
bundled snapshot and records the fallback reason. Every fetched or cached rate record
passes one validator: finite, non-negative rates (zero is a valid free rate) and a
finite, positive fast multiplier. Before validation, absent or null fetched cache
rates are derived from the input rate (write × 1.25, read × 0.1), and an absent or
null fast multiplier defaults to 1. Invalid fetched entries are dropped; a fetched table with no
usable entries is a refresh failure. A cache whose timestamp is non-finite, in the
future, or expired, whose data is not an object or is empty, or which holds any invalid entry is ignored
and refetched. The live table is applied before it is persisted, so a cache write
failure keeps `source: live` and is reported only under `--verbose`. Regressions are in
`tests/pricing-load.test.ts`.

## Report quality and provider coverage

`report --format json` adds `pricing` (price-table `source`: `live`, `cache`, or
`bundled-snapshot`; `fallback`; nullable refresh failure `reason`) and `dataQuality`.
The same quality counts are present on project rows, top-session rows, and parsed
session summaries. Counts come from the selected calls after date/provider/project
filters, never from the process-global warning set or the number of parsing passes.
They therefore survive warm Codex caches and exclude hydration-only usage.

`report --format json` does not hydrate the daily cache: it parses only the
selected provider/range plus, for period-based reports with a configured plan,
the plan period for that plan's provider. Custom `--from`/`--to` reports do not
load plan usage. It
therefore neither creates nor refreshes `daily-cache.json`, and its stderr
unknown-model warning names only models met by those parses, matching
`today`/`month --format json`. Dashboard, `status` and menubar still hydrate.

Cache hit rate has one definition, `src/cache-hit-rate.ts`, shared by the JSON
report (`overview.cacheHitPercent`), menubar payload, dashboard overview and model
rows, and `compare`: cache reads / (fresh input + cache reads). Cache writes are
excluded because they are tokens being stored, not served. With no fresh input and
no cache reads, the report and menubar show 0, the dashboard overview `0.0%`, its
model rows `-`, and `compare` no value. `tests/cache-hit-rate.test.ts` and the
matching case in `tests/cli-report-quality.test.ts` pin this across surfaces.

Usage provenance is currently audited for Codex: `costIsEstimated: true` means the
existing character-based token approximation, and `false` means token-count events.
The marker survives normalized calls and session aggregation. Existing v2 parsed
Codex cache entries already mark approximations true; other v2 Codex calls can be
classified as observed on read without invalidating token data. Other providers
leave the marker absent and contribute to `unknownProvenanceCalls`, not
`observedCalls`. These labels describe usage provenance, not invoice verification,
model-alias accuracy, or every legacy adapter's estimation policy.

Per-call `pricingStatus` is currently audited for Claude and Codex, whose charging
paths use the model lookup directly. Positive usage with no price is `unpriced`;
a known rate (including a free rate), or genuinely zero usage, is `priced`.
Other adapters may use provider-supplied costs or a hidden pricing model, so their
missing status contributes to `unknownPricingCalls`; it is not classified from a
numeric zero or from a display label. Cursor's cached calls are repriced, but its
calls still carry no `pricingStatus`.

`dataQuality` contains `observedCalls`, `estimatedCalls`,
`unknownProvenanceCalls`, `pricedCalls`, `unpricedCalls`, `unknownPricingCalls`,
`unpricedModels` (raw selected model names), and `costComplete`. The usage counts
and the pricing counts each partition selected calls. `costComplete` means no
unpriced or unaudited pricing calls remain; it does not imply observed usage or
fresh rates. Price-table fallback is an independent dimension in `pricing`.

Existing numeric cost fields are preserved for compatibility and can be partial.
The new `overview.completeCost` is null whenever `costComplete` is false, otherwise
it equals `overview.cost` in the active currency. Unknown amounts are never encoded
as a measured zero in this new field. Empty selections are complete zero totals.

Both interactive and static dashboards display estimated-call counts, unspecified
provenance, missing/unaudited pricing, and snapshot fallback above the panels.
The interactive notice follows the displayed selection and remains visible in
comparison/optimize views; refresh loading retains the fallback warning without
showing the previous selection's counts. Stderr diagnostics still run after exit.
These additions apply to dashboard reports and parsed summaries; status/menubar and
export-v2 payload schemas are unchanged in this slice.

Synthetic, isolated-home behavior coverage lives in
`tests/cli-report-quality.test.ts`, including JSON parsing, selection scope,
cold/warm reports, the normalized parser API, and a live Ink dashboard before `q`.
