# Dashboard Backlog

Open items from code reviews and deferred work.

## Open Items

### Behaviour

| ID | Title | Priority | Notes |
|----|-------|----------|-------|
| DASH-SYNC-90D-PERIOD | Write the `90d` KV entries and lift the header's 90d data gate | P3 | `'90d'` is a full period in code, but the parent's `kv-sync` Workflow caps `maxDays` at 30, so no `:90d` entry exists and `DATA_GATED_PERIOD` hides the button. Split out of DASH-LINT-PARENT-PARITY on 2026-10-21. Source: session 2026-10-18 |
| DASH-ROUTING-TELEMETRY-WRITER | Build the writer behind the Routing telemetry page | P3 | The page, hook, route and schema exist, but nothing writes their KV key, so the page is always empty. Source: session 2026-12-22 |
| DASH-AGENT-DETAIL-UI | Design and build the UI for `/api/agents/detail/:agentId` | P3 | The KV sync writes the data and the Worker serves it, but no page reads it. Source: session 2026-12-22 |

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

No open items.

Completed items are migrated to [docs/changelog/](changelog/) — most recently
[v3.0.14](changelog/3.0.14/CHANGELOG.md) (2026-11-22).

Parent-repo backlog: [`../../docs/BACKLOG.md`](../../docs/BACKLOG.md).
