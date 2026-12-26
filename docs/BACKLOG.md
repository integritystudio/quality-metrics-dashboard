# Dashboard Backlog

Open items from code reviews and deferred work.

## Open Items

### Behaviour

| ID | Title | Priority | Notes |
|----|-------|----------|-------|
| DASH-SYNC-90D-PERIOD | Write the `90d` KV entries and lift the header's 90d data gate | P3 | `'90d'` is a full period in code, but the parent's `kv-sync` Workflow caps `maxDays` at 30, so no `:90d` entry exists and `DATA_GATED_PERIOD` hides the button. Split out of DASH-LINT-PARENT-PARITY on 2026-10-21. Source: session 2026-10-18 |
| DASH-ROUTING-TELEMETRY-WRITER | Build the writer behind the Routing telemetry page | P3 | The page, hook, route and schema exist, but nothing writes their KV key, so the page is always empty. Source: session 2026-12-22 |
| DASH-AGENT-DETAIL-UI | Design and build the UI for `/api/agents/detail/:agentId` | P3 | The KV sync writes the data and the Worker serves it, but no page reads it. Source: session 2026-12-22 |
| DEVAPI-DEGRADATION-DRIFT | Make the dev `/api/degradation-signals` match what the KV sync writes | P3 | The dev route has its own bucketing: other row dates, no axis narrowing, more metrics. Source: /simplify src/api 2026-12-22 |
| DEVAPI-AGENTS-PERIOD-CUT | Cut the dev `/api/agents` spans at the period's start | P3 | The read starts at midnight UTC and only the KV writer trims it to the exact instant. Source: /simplify src/api 2026-12-22 |
| DEVAPI-SESSION-SPANS-TWO-LOADERS | Read a session's spans through one loader that reports truncation | P3 | The dev `/api/agents/:sessionId` routes stop at 500 spans with no signal. Source: /simplify src/api 2026-12-22 |
| DEVAPI-SESSION-WINDOW-LOCAL-DATE | Stop using the local date as a UTC date in the dev `/api/sessions/:sessionId` | P3 | On evenings west of UTC the default window misses the newest spans. Source: /simplify src/api 2026-12-22 |
| DEVAPI-AGENTS-EVAL-FANOUT | Investigate one evaluations read for the dev `/api/agents` | P3 | It sends one request per trace, up to 1,000 a page load, against the org's API quota. Source: /simplify src/api 2026-12-22 |
| COMPLIANCE-SLA-ALWAYS-EMPTY | Configure SLAs or drop the SLA results | P3 | No SLA is passed to the dashboard summary, so `results` is always empty; the dev route still reads every evaluation. Source: /simplify src/api 2026-12-22 |

**DASH-SYNC-90D-PERIOD.** `DEFAULT_LOOKBACK_90D` is `PERIOD_MS['90d']`: `'90d'` is a full period
(`PERIOD_KEYS`, `VALID_PERIODS`, `PERIOD_MS`, the header selector, shortcut `4`, and the Workflow's
`periodWindows`, which filters `PERIOD_KEYS` instead of keeping its own copy of the list). ⚠️ **The
parent's `kv-sync` Workflow caps `maxDays` at `LONGEST_PERIOD_DAYS` (30)**
(`services/kv-sync-workflow/src/index.ts`), and `periodWindows` skips a period longer than the window,
so no `:90d` KV entry is written. The cap was left alone deliberately: the whole-org build held
~1.65 GB in memory at 30 days, and the evaluation read spans `METRIC_DETAIL_WINDOWS` × the window. The
parity tests' `it.each` period lists do not cover `90d`.
- **So the header hides 90d until it has data.** `DATA_GATED_PERIOD` (`constants.ts`) names it;
  `Layout` asks `useOfferPeriod` — `useDashboard` for that period, which maps the worker's
  `ERR_NO_DATA` 404 to a `no_data` summary — and shows the button, and registers shortcut `4`, once a
  real summary comes back, when the check **fails** (so an outage never hides a period that has data),
  or while 90d is the selected period; it stays hidden only while the first check loads and on a
  no-data answer. `Layout.test.tsx` covers those five states against the real query stack. The gate
  re-checks every `DATA_GATE_POLL_INTERVAL_MS` (an hour, the KV refresh cadence) rather than the
  page's 30 s; react-query polls at the shortest interval among a key's observers, so it drops to
  30 s only while the 90d page itself is open.
- **The Workflow's limits are the blocker, not the flag.** Raising `LONGEST_PERIOD_DAYS` triples each
  evaluation partition's read; a step gets 128 MB and its output 1 MiB (parent
  `docs/archive/kv-sync-in-worker.md`). Measure a 90-day run against the dev Workflow before raising
  the cap. The prune step's `config.maxDays < LONGEST_PERIOD_DAYS` guard moves with it.
- **Measured 2026-11-21: D1, not the Worker, is the limit.** There is no dev Workflow, so a throwaway
  `dashboard-kv-sync-measure` (cap raised to 90, `crons = []`, preview KV bound, prod D1) ran
  `{dryRun: true, maxDays: 90}`, then was deleted. Every evaluation step passed (90d partitions hold
  ~3.4× the 30d rows: 3,948 relevance samples against 1,166; `metric:*:90d` steps 12–15 s, no memory
  or 1 MiB output error). The home org's first `sessions:` step failed every retry with
  `D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window` and the run
  errored after 7 min. `computeSessionsStep` reads each session's spans by
  `attributeFilter: { session.id }` over the whole window, 25 sessions a step, and at 90 days one step
  exceeds D1's per-window budget.
- **Cause: the planner's index choice, not a missing index.** `EXPLAIN QUERY PLAN` on prod showed the
  per-session span read and both trace-batch reads (`queryTraceSpans`, `queryTraceEvaluations`)
  taking `(org_id, time)` and walking the org's whole window per session or per 90-id chunk:
  216,859 rows per session read at 90 days (32,418 at 30) against 778 through
  `idx_traces_session_time`, and 216,859 / 158,264 per trace chunk against 6,998 / 6,040 by
  `trace_id`. The parent's `d1-read-backend.ts` now steers all three (`INDEXED BY` for sessions,
  unary-`+` org and window for trace batches), with plan tests that fail on the old choice. With the
  session fix alone a 90-day dry run passed every `sessions:` step and failed at `traces:2`.
  A first attempt ran 30d and 90d concurrently and both hit the same error on prod D1 between
  20:05 and 20:14 local; the 20:00 production run had already finished. Never run two syncs at once.
- **Checked 2026-11-22: still no `:90d` entry** in production KV, bare or under the home org
  (`dashboard:90d`, `metric:relevance:90d`). The next step is unchanged: a 90-day dry run on prod D1 with
  the trace-batch plan fix, through a rebuilt throwaway measurement Workflow, never beside a scheduled sync.

Acceptance: the scheduled Workflow writes the `:90d` entries, the `it.each` period lists in the parity tests
cover `90d`, `DATA_GATED_PERIOD` and `useOfferPeriod` are deleted, and e2e asserts all four periods
(today it asserts only the three always-offered ones, since the fourth depends on the environment's data).

**DASH-ROUTING-TELEMETRY-WRITER.** `RoutingTelemetryPage.tsx`, `useRoutingTelemetry.ts`,
`GET /api/routing-telemetry` and `routingTelemetryKvSchema` read KV `routing-telemetry:<period>`. Nothing
in this repo or the parent writes that key, so the Worker answers the schema's empty defaults, and the dev
API has no such route.

- **Settle the source data first.** The parent's `obs_routing_telemetry` (`src/tools/routing-telemetry.ts`)
  counts a span as routed only when its request and response models differ (a dated snapshot of the same
  model does not count). Strategy, fallback and classification time come from
  `integritystudio.routing.*` attributes, and a search on 2026-12-22 of the parent's `src/` and `services/`
  and of the installed hooks package found nothing that emits them. Count the routed spans in D1 before
  building: without an emitter, those fields stay empty whatever writes the key.
- **Writer:** the parent's KV sync Workflow (`services/kv-sync-workflow`), per org and per period, beside
  the other span families, so it must hold a whole org's spans within the Worker's memory limit.
- **Share the calculation, not the tool.** The tool samples up to `limit` spans and returns one grouping
  per call. Move its aggregation into a Worker-safe module that the tool, the Workflow and a new dev API
  route all call.

Acceptance: the scheduled Workflow writes `routing-telemetry:<period>` for each period it covers, the value
passes `routingTelemetryKvSchema`, the dev API serves the same shape with a parity test, and the page shows
non-empty data for an org that has routed spans. If no spans are routed and no emitter is planned, remove
the page, hook, route and schema instead.

**DASH-AGENT-DETAIL-UI.** The KV sync writes `agent:<name>` (`agentEntries` in
`src/api/aggregates/session-entries.ts`) and the Worker serves it at `/api/agents/detail/:agentId`, with a
404 for an unknown agent. Nothing in the app calls it, and the dev API has no such route.

- **Data available:** sessions, invocations, errors and error rate, rate-limit events, average output size,
  average and p95 duration (p95 is over per-session averages), truncated and empty output rates, last seen,
  computed-at, and the most recent sessions, each with its invocations, errors, duration, date and project.
- **Design first:** what the page adds to the Agents page, where it is opened from, and its empty, loading
  and not-found states. The figures cover the sync's whole window, not the header's period, so the page must
  say so or the writer must become per-period.
- **Path:** `/agents/:sessionId` is already the agent session page, so this needs its own pattern in
  `src/lib/routes.ts`. The API path takes only `ID_PATTERN` names; check real agent names against it.

Acceptance: an agreed design; a page reached from the Agents page, with links to each recent session; a
Zod schema for the payload shared by the writer, Worker and hook; the same route in the dev API; and unit
and e2e tests that include the 404 state.

**DEVAPI-DEGRADATION-DRIFT.** `routes/quality.ts` says it mirrors the KV-backed Worker route, but buckets the
rows itself. The KV sync takes its buckets from `computeTrend` (`trendEntry`, then `degradationEntries`, in
`src/api/aggregates/evaluation-entries.ts`).

- **Row date:** the dev route uses the row's `timestamp`; the sync uses `evaluationTurnMs`. A judge row is dated
  when the judge finished, which can be days after its turn.
- **Axis:** the sync narrows it when the data is concentrated; the dev route never does.
- **Metrics:** the sync covers `QUALITY_METRICS` only; the dev route covers every evaluation name in the window.
- Both use 10 buckets today, but from two constants (`DEFAULT_BIN_COUNT`, `DEFAULT_TREND_BUCKETS`).
- **Option:** feed `prepareDegradationInput(name, computeTrend(...).buckets)` to `finishDegradationSignals`, for
  configured metrics only. Production also carries breach counts between runs; the dev route has no history.

Acceptance: one fixture through the dev route and the sync's builders gives the same signals from an empty
breach history, and the KV values do not change.

**DEVAPI-AGENTS-PERIOD-CUT.** The cloud read rounds its start down to midnight UTC (`setDateWindow` in the
parent's `src/backends/cloud.ts`). `agentStatsEntry` then drops spans that start before `windowStart`; the dev
route calls `computeAgentStats` without that cut, so earlier spans count in its invocations, errors and sessions.

- **Option:** move the filter into `computeAgentStats`, which already computes the window. The KV bytes stay the
  same, since the same filter runs one call deeper.

Acceptance: a span between midnight and `windowStart` is left out on both paths, with a test, and
`agent-stats-parity.test.ts` passes.

**DEVAPI-SESSION-SPANS-TWO-LOADERS.** `loadTracesBySessionId` (`data-loader.ts`) stops at `LIMIT_TRACES` (500)
and says nothing, so the dev `/api/agents/:sessionId` and `/graph` can show a partial workflow graph.
`loadSessionSpans` (`routes/sessions.ts`) reads up to the parent's query cap and returns `truncated`.

- **Option:** one loader in `data-loader.ts` returning `{ spans, truncated }`, sharing its read-one-past-the-limit
  step with `loadEvaluationsBySessionId`. Decide whether the agent routes should show the flag.

Acceptance: both session views read the same spans, and a test covers a session of more than 500.

**DEVAPI-SESSION-WINDOW-LOCAL-DATE.** Without date params, `loadSessionSpans` names today with
`formatISO(now, { representation: 'date' })`, the machine's local date, and `toIsoWindowBound` reads it as a UTC
day. West of UTC in the evening that day has already ended in UTC. Logs and evaluations in the same response use
`lookbackRange`, so they do include the newest rows.

- **Option:** use the loaders' `isoQueryWindow` defaults. Best done with DEVAPI-SESSION-SPANS-TWO-LOADERS.

Acceptance: a test with a clock past midnight UTC and a timezone west of it returns that day's spans.

**DEVAPI-AGENTS-EVAL-FANOUT.** The dev `/api/agents` reads up to 1,000 agent spans, then calls
`loadEvaluationsByTraceIds`, which sends one `/v1/evaluations` request per distinct trace, 10 at a time.
`obtool-api` reads count towards the org's quota.

- **Option:** one read of the whole window; `computeAgentStats` accepts evaluations on other traces.
- **Check first:** measure both on real data. A window read pages 1,000 rows at a time, so it can be slower when
  few traces have agents. Row order would change, which can reorder `evalSummary`; and a failed read would
  return a 500, where a failed trace is silently skipped today.

Acceptance: the request count and load time of both approaches are recorded for 7d and 30d, and the better one kept.

**COMPLIANCE-SLA-ALWAYS-EMPTY.** `computeDashboardSummary` fills `slaCompliance` only when given `slas`, and
neither the dev route nor the KV sync passes any. So `/api/compliance/sla` always answers no results with
`noSLAsConfigured: true`, in production too. The dev route reads up to 100,000 evaluations to find that out.

- **Decide first** whether SLAs are planned. If so, settle where an org's SLAs are stored and pass them in both
  paths. If not, remove the route, the SLA table and its hook.

Acceptance: the page shows results for an org with a configured SLA, or the SLA code is gone.

### API client

No open items.

### Admin customer view

No open items.

### API keys

No open items.

### Security

No open items.

### Tooling and config

No open items.

### Consolidation

| ID | Title | Priority | Notes |
|----|-------|----------|-------|
| KV-KEY-BUILDERS-SHARED | Name every KV key once, for its writer and the Worker | P3 | `worker-contract.ts` holds only some of the key families. Source: /simplify src/api 2026-12-22 |
| CORRELATION-RANKS-PER-PAIR | Rank each metric's scores once in the correlation matrix | P3 | The fix is in the parent's `qfe-correlation.ts`. Source: /simplify src/api 2026-12-22 |
| SPAN-HELPER-TESTS-OBSOLETE | Decide whether the three script tests that use the parent's span helper are obsolete | P3 | Investigation. They are the only users of three parent exports that knip cannot see. Source: debugging session 2026-12-25 |

**KV-KEY-BUILDERS-SHARED.** `src/lib/worker-contract.ts` holds the `metric:`, `trend:`, `meta:agents:` and
degradation keys. The rest are typed out in both the writer (`src/api/aggregates/`) and `worker/index.ts`:
`dashboard:`, `correlations:`, `coverage:`, `pipeline:`, `metric:evaluations:`, `session:`, `agent:`, `trace:`,
`evaluations:trace:` and `meta:calibration`. Renaming one side still typechecks, and the Worker then answers with
empty data or a 404.

- **Option:** key-building functions in `worker-contract.ts`, called from both sides. Keep re-exports where the
  parent's Workflows import a name today.
- This changes the production Worker, not only the dev server.

Acceptance: no KV key literal is left in `worker/index.ts` or `src/api/aggregates/`, and every key string is unchanged.

**CORRELATION-RANKS-PER-PAIR.** `computeSpearmanR` sorts and ranks both series for every pair of metrics, so 14
metrics mean 91 pairs and 182 sorts per period. `computeCorrelations` runs it hourly in the KV sync.

- **Measure first:** the cost is counted from the code, not timed. If it is small in a real run, close this.
- **Option:** sort each series once, and rank each pair's shared length from that order. Only lag 0 is needed here;
  keep the current path for shifted series.

Acceptance: a measured saving, and the `correlations:` KV values unchanged byte for byte.

**SPAN-HELPER-TESTS-OBSOLETE.** Three script tests import `taskSpan`, `SPAN_SESSION` and `SPAN_START_SEC` through
`scripts/__tests__/support/spans.ts`, which re-exports the parent's `src/test-helpers/dashboard-spans.ts`:
`derive-rule-metrics.test.ts`, `derive-evaluations.test.ts` and `pipeline-integration.test.ts`. Nothing else uses
those three names, and the parent's knip does not scan this submodule: parent commit `98a94e68` removed them as
unused, and six tests here failed with `taskSpan is not a function` until parent commit `d135d424` restored them.

- **Question:** are these three test files, and the code they test, deprecated or obsolete? `scripts/derive-rule-metrics.ts`
  is now only a re-export of the parent's `src/lib/dashboard/pipeline/derive-rule-metrics.ts`, which the parent's
  `dashboard-pipeline-workflow` bundles and tests. Check the same for `derive-evaluations.ts`, `derive-input-drift.ts`,
  `calibration-update.ts`, `judge-evaluations.ts` and `eval-record.ts`, and whether `npm run derive` still has a caller.
- **If obsolete:** delete the tests and the code only they cover, then delete `taskSpan`, `SPAN_SESSION` and
  `SPAN_START_SEC` again in the parent's `dashboard-spans.ts`.
- **If not:** keep the exports and their `@public` tags, and close this.

Acceptance: a written verdict for each of the three files and the modules it tests. If obsolete, the parent no longer
exports the three names and both repos' test suites pass.

Completed items are migrated to [docs/changelog/](changelog/) — most recently
[v3.0.14](changelog/3.0.14/CHANGELOG.md) (2026-11-22).

Parent-repo backlog: [`../../docs/BACKLOG.md`](../../docs/BACKLOG.md).
