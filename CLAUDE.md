# Quality Metrics Dashboard

React 19 + Vite 8 dashboard with Hono API, backed by a Cloudflare Worker. Displays 7 quality metrics derived from Claude Code session telemetry. Auth: Auth0 Universal Login with role-based access control backed by Supabase DB.

## Commands

```bash
npm run dev          # Vite + Hono API on :3001
npm run dev:worker   # wrangler dev (local Worker)
npm test             # Vitest — src/__tests__ + worker/__tests__
npm run test:scripts # Vitest for scripts/ (separate config)
npm run typecheck    # TS 7 — use this, NOT bare `npx tsc` (see TypeScript versions)
npm run typecheck:scripts    # TS 7 against scripts/ (tsconfig.scripts.json); add `-- --pretty false` for greppable output
npm run lint         # ESLint (src/, scripts/, worker/); --max-warnings 0, so a warning fails it too
npm run build        # Production build
npm run populate             # Data pipeline, no judge; `-- --judge` adds the paid one (needs LLM_JUDGE_ANTHROPIC_KEY or ANTHROPIC_API_KEY)
npm run test:e2e             # Playwright, chromium project (Auth0 stubbed; see E2E)
npm run deploy:worker        # Deploy Cloudflare Worker
doppler run --project integrity-studio --config dev -- npm run test:e2e:integration  # Auth0 integration tests
```

## Local environment (`.auth0_cli`)

`zsh .auth0_cli` writes `.env` from Doppler `dev` (dev Auth0 tenant, dev Supabase, dev api-gateway) and does nothing else. **`--deploy-tenant` changes the shared dev Auth0 tenant**: it imports `local/tenant.yaml` (gitignored, so absent on most machines). Adding `--allow-delete` lets that import delete whatever the file leaves out. Never pass either unless the user asked for a tenant deploy.

## TypeScript versions (7 + 6 side-by-side)

Two TypeScripts are installed because typescript-eslint throws at import on TS >= 7 ([#10940](https://github.com/typescript-eslint/typescript-eslint/issues/10940)):
- `typescript7` (`npm:typescript@^7.0.2`) — compiles; used by the `typecheck` scripts
- `typescript` (`npm:@typescript/typescript6@^6.0.2`) — TS 6 API re-export; what `require('typescript')` gives typescript-eslint

**`npx tsc` is TS 6, not 7** — npm gave the `tsc` bin to the TS 6 package. Run `npm run typecheck`, which calls `node node_modules/typescript7/bin/tsc` explicitly. (`npx tsc6` is also TS 6.) Collapse back to one `typescript` dep once typescript-eslint supports TS 7.

The parent observability-toolkit is unaffected — it has its own `node_modules` on TS 6 and builds independently.

## Architecture

- **Frontend**: `src/` — React 19 + Vite 8, React Router, Auth0 React SDK (`@auth0/auth0-react`)
- **API server**: `src/api/` — Hono server on :3001, reads from Cloudflare KV via worker
- **Worker**: `worker/index.ts` — Auth0 JWKS JWT verification via `jose`, KV read-through cache, protected `/api/*` routes
- **Auth**: Auth0 Universal Login + permissions from the active org's `organization_memberships.role` in Supabase (`src/lib/org-rbac.ts`), never from `user_roles`, which sign-in does not read (only the staff users and roles routes do). The Worker uses the service role key for all DB access; the browser reads only the user's own `users` row, with the Auth0 ID token under RLS (`src/lib/postgrest-client.ts`). See [docs/auth/user-authentication.md](docs/auth/user-authentication.md)
  - **Five permissions**: `dashboard.read` (every data route), `.executive`/`.operator`/`.auditor` (the view tabs) and `.admin`. Membership roles are `owner` (all five), `admin` (read and admin), `member` (read) and `viewer` (all but admin). The separate traces, sessions, agents, pipeline and compliance reads and the `billing_admin` role were removed on 2026-12-22: do not add them back.
  - **Only `active` memberships count.** An `invited` or `suspended` one grants nothing.
  - **Staff = active `owner` of the home org** (`isStaff`), read on every request; there is no staff list. Staff act as `owner` in every org. Suspending or demoting that membership ends their access on the next request.
  - **Billing is the org `owner`'s**, enforced in api-gateway: checkout and the portal refuse an `admin`, who may only read the org's billing event log.
  - **Global roles grant nothing today.** The owner's design for them (internal users only, across all orgs) is written up in that doc and not built; its steps have a required order.
  - **Default role = `provisioned-dashboard-viewer`**: grants nothing since permissions became org-scoped, but is still assigned. Assigned two ways: the `on_user_created`/`assign_default_role()` DB trigger on signup, and `grantDashboardAccess` in the api-provisioning-receiver worker at API-key provisioning (insert-or-ignore dedupes). Replaced the former `read` role (PROV-RBAC, 2026-07-17).
  - **Migration caveat**: the migration capturing this (`IntegrityLandingPage/supabase/migrations/20260717000000_provisioned_dashboard_viewer_default_role.sql`) was authored to mirror a state already applied directly to **prd**, so it has NOT been run through the migration tooling (it's a no-op on prd). Applying migrations to other environments (staging/fresh) will bring them into line there.
- **Validation**: Zod schemas in `src/lib/validation/` for all auth and dashboard types
- **Org scoping** (always on; the `ORG_SCOPING_ENABLED` flag and the roles-only legacy session are gone, so every session has an active org and every KV read is `org:<id>:`-prefixed): `OrgContext.tsx` holds the active org and `OrgSwitcher.tsx` changes it through `POST /api/org/switch`, which persists `default_organization_id` and returns an updated `me` payload. `src/lib/org-rbac.ts` maps an org membership role to a dashboard role and that role to its permissions. **A user's org list is not fixed at provisioning**: every signup gets a personal org, and a user joins an operator-created team org later through api-gateway's `POST /v1/me/team` ("Join your team" in the landing app), so the switcher can gain an org between logins with nothing happening in this app. The receiver never creates or joins team orgs (sign-up review S1 option A, 2026-12-09; parent § Architecture, receiver).
- **Styling**: No inline styles — use CSS classes defined in `src/theme.css` or component-level selectors. Never pass `style={{...}}` props.
- **React Compiler**: not used. If `react-hooks/incompatible-library` flags a TanStack Table hook, suppress it with `// eslint-disable-next-line react-hooks/incompatible-library -- <reason>` (none are needed since the v9 migration).

## Dependencies

Key libraries:
- **`d3-array`** — aggregation (`group`, `rollup`, `ascending`); preferred over custom groupBy
- **`p-limit`** — concurrency control for parallel operations (API calls, aggregations)
- **`recharts`** — charting; replaces custom D3 visualizations
- **`@xyflow/react`** — workflow DAG visualization
- **`jose`** — Auth0 JWKS JWT verification in worker

## Constants Architecture

Three constants files with a hard module boundary — do not cross-import:
- **`src/lib/constants.ts`** — frontend + API server shared. Imported by React components, hooks, and Hono API routes.
- **`src/lib/http-constants.ts`** — the one home for `HttpStatus`, `CONTENT_TYPE_HEADER` and `ContentType`, imported by every tree in the package: frontend, API server, `worker/`, `scripts/`, `e2e/` and all three unit-test trees. It imports nothing itself, which is what makes it safe for the Worker. Never restate a status code, a header name or a media type inline; `HttpStatus` is a plain object, so a parameter defaulting to one of its members needs an explicit `: number`, and a header name used as an object key needs computed-key brackets (`[CONTENT_TYPE_HEADER]:`).
- **`src/api/api-constants.ts`** — API server only (Node context). Imported by `src/api/routes/` and `scripts/`. Cannot be imported in Vite-rendered code.
- **`worker/index.ts`** — still cannot safely import `constants.ts` (date-fns, zod) or `api-constants.ts` (Node-only), but it does import `http-constants.ts`; its former local `Http` object is gone, as is the twin in `worker/__tests__/support/http.ts`, which now only holds `jsonResponse`.

Score display precision constants (use these, never raw `.toFixed()` literals):
- `SCORE_CHIP_PRECISION = 2` — compact chips/cells
- `SCORE_DISPLAY_PRECISION = 3` — standard display
- `SCORE_FORMAT_PRECISION = 4` — raw value formatting

## Data Pipeline (`scripts/`)

`npm run populate` runs: hook-gap-check → derive → ship-turn-content, then the judge only with `--judge` (since 2026-12-22; the judge Workflow scores the same turns, and a judge option without `--judge` is an error). It writes no dashboard KV aggregate: the parent's `kv-sync` Workflow does, hourly

Per-stage detail, exit codes and history: [`docs/data-pipeline.md`](docs/data-pipeline.md). The rules:

- **`derive-evaluations.ts`** — rule-based metrics (tool_correctness, evaluation_latency, task_completion, handoff_correctness), plus the five `agent-eval-metrics` heuristics (argument_correctness, agent_overall, conversation_completeness, turn_relevancy, conversation_overall) scored from transcripts on this machine — runs or sessions without one are skipped. Reads `/v1/traces` over 7 days and POSTs the last 2 (`--days=7 --post-days=2`, `DERIVE_DEFAULT_*` in `pipeline-stages.ts`); writes no file. Never posts a record dated before 2026-11-22T01:01Z (`DERIVE_NO_REPOST_BEFORE_MS`; older D1 rows were hashed with an `org_id` field the record no longer carries, or have no `evaluation_id`, so a re-post duplicates). Backfill with `--date=`/`--days=`, from that instant on only. Exit 10 (`DERIVE_EXIT_INPUT_DRIFT`) means a hooks-side rename, not a flake. Calibration (`.calibration-state.json`) is computed from the `evaluator=rule` rows stored over 30 days, not from the 7-day read, and is rewritten on drift or once 7 days old. It stays on this machine: only the parent's derive Workflow publishes `meta:calibration`. **The rule metrics, calibration and the drift check run only with `--derive-rules`** (opt-in since 2026-12-22): they are the parent's derive Workflow's (`services/dashboard-pipeline-workflow`, cron `0 1,13 * * *`), whose state is in KV. A run with the flag works from a `.calibration-state.json` nothing keeps current: use it for a dated backfill with `--dry-run` first, not as a routine run. `--skip-derive-rules` is still accepted.
- **`judge-evaluations.ts`** — LLM metrics from the parent's `observability-toolkit-judge-provider` (`turnCriteria`): relevance and coherence on every turn; faithfulness, hallucination, `tool_correctness`, `tool_selection`, `tool_arguments` and `tool_integration` on turns with tool results (`--direct-hallucination` fails as a removed flag). Consolidated scoring (one call per turn) is the default; `--per-criterion` costs ~10x and still scores faithfulness and hallucination with one QAG sweep, `--batch` halves it. After the verdicts, while `META_EVAL_ENABLED` (`judge-criteria.ts`) is on, a deterministic 10% of the run's scores, plus earlier sampled scores whose `explanation_quality` row is missing (`missingMetaEvals`, capped by `--limit`), have their explanations judged in one more round (`judge-meta-eval.ts`; batched under `--batch`), stored as `explanation_quality` records naming the score they explain. Key precedence `LLM_JUDGE_ANTHROPIC_KEY` → `ANTHROPIC_API_KEY`, and a judge key Anthropic rejects (401/403 on a probe) also falls through, logged, with that run's spend unattributed. Discovery is the cloud over `--days=7`; turn text is the redacted turns `ship-turn-content` posted (`GET /v1/turns`), the judge's only source: it opens no transcript, and `--content` fails as a removed flag. A turn no span anchors is never shipped, so it is never judged. Those are mostly not lost: a fork copies its parent's turns into the new transcript under the new session id, so the copy has no spans while the original, under the parent id, is anchored and judged; `extractTurns` drops a fork's copied turns at its `SessionStart:fork` record, so they are not shipped twice. The rest are background sessions that ran no hooks (`hook-gap-check`) and turns from the last minutes whose spans the shipper has not sent yet. Dedup runs before `--limit`, keyed per criterion and per judge model. On the per-criterion path faithfulness and hallucination come from one QAG sweep and **do not sum to 1**.
- **`ship-turn-content.ts`** — redacts each judge turn from this machine's transcripts (R10 rules, tool results included) and POSTs it to ingest `/v1/turns` with the turn's own account key, skipping turns the cloud already holds. A turn with no account, or whose redaction was truncated, never leaves. `OBTOOL_REDACTION_CONFIG` may name a JSON file of extra `customRules` and `pathDenylist` entries (parent `packages/turn-content/src/client-config.ts`). The defaults already withhold results read from `.env*`, `*.pem`, `*.key`, `id_*` and similar, and a file that fails a check exits 1 with nothing sent. `--preview=N` prints the fields redaction changed in up to N turns (redacted text only) and each account's content level from `GET /v1/privacy`. A config file stamps `redaction.clientConfig` on each turn, which only an ingest deployed after 2026-12-11 accepts. It also reads each account's `disabledCategories` (`email`, `phone`, `ipAddress`, which the org turned off) and leaves those unredacted, saying so in `redaction.disabledCategories`; an unread status turns nothing off. Runs before the judge unless `--skip-judge`/`--skip-ship-turns`; exits 13/14 are soft. Ingest keeps them for the org's plan's `data_retention_days` from receipt (starter 30, growth 90, enterprise 365; since 2026-12-11, 30 days for every org before); an org opts out with a row in D1 `turn_content_opt_out` (403 `turn_content_opted_out`, then purged).
- **`hook-gap-check.ts`** — reads this machine's transcripts over the judge's window and flags background sessions (`sessionKind: 'bg'`) that closed turns of 5 s or more without a `stop_hook_summary`: their hooks did not run, so their spans, logs and metrics were never written and cannot be recovered. Exit 15 (soft) for a session not yet acknowledged; acknowledge one in `scripts/hook-gap-known.json` (session id, `through` = its last gap turn, reason) and those turns are still printed, as known, without failing the run; a later gap in the same session fails it again. On CLI 2.1.330 every background session launched from `~` ran no hooks (2026-11-20). Skipped with `--skip-judge`/`--skip-hook-gap-check`.
- **No upload stage.** Hook records (`hook:stop-session-summary`, `hook:stop-quality-evaluation`, `survival-fitness`) ship as log events through the span shipper. The judge saves every record to `.judge-pending.jsonl` before its post and clears the file on success, so a failed post is retried by its next run (`judge-pending.ts`); there is no log-event copy (removed 2026-12-21). Mapping, routing and sending to ingest live in `evaluation-delivery.ts`. `--skip-upload` fails as a removed flag.
- **No KV sync stage** (removed 2026-11-22, with `scripts/sync-to-kv.ts` and `npm run sync`). The parent's Workflow (`services/kv-sync-workflow/`) writes every KV aggregate hourly, from D1; the parent's derive Workflow publishes `meta:calibration`. `--skip-sync` and `--sync-budget` fail as removed flags. The whole-org build the CLI wrote from is test support now (`scripts/__tests__/support/whole-org-kv-entries.ts`, `computeOrgKvEntries`): the `*-parity.test.ts` files take the KV side of each route comparison from it, and nothing else does. The Workflow calls the same single-partition builders (`evaluation-entries.ts`, `session-entries.ts`, `trace-entries.ts`, serialisation and the per-trace TTL in `kv-entry.ts`) one partition per step; its own parity gate and parity tests were removed on 2026-11-22. `meta:calibration`'s entry is built in `src/api/aggregates/calibration-entry.ts`.
- **Exit codes 3–10 and 12–15 are soft** (`SOFT_FAILURE_EXITS` in `pipeline-stages.ts`; 11 is retired): `populate` carries on to the next stage and exits with the code. It first retries network failures in derive and `ship-turn-content` (~30 min). Re-running any stage is safe; ingest drops ids the org already has.

**Segment judge series on producer, judge model and date.** `dashboard:judge-consolidated` and `dashboard:judge-evaluations` (the record's `evaluator` field) score faithfulness and hallucination differently, and everything else on the record is identical. Records before 2026-09-22 all carry `dashboard:judge-evaluations` whichever path produced them. The judge model is a top-level `judgeModel` field since 2026-09-30.

Full run with its Doppler env: `bash ../scripts/run-dashboard-pipeline.sh`. **No agent schedules it as of 2026-12-11.** The launchd agent `ai.integritystudio.dashboard-pipeline` (wrapper tracked at `../scripts/launchd/`) is installed on no machine known, and the owner chose cloud-only over reinstalling it: since `observability-toolkit-hooks` 2.9.2 (2026-12-22) the hooks ship each turn at session Stop instead (the parent's pipeline plan, phase 4), and `ship-turn-content` is the backfill for older turns and machines without that release, with no regular run. The judge is the parent's `JudgeWorkflow`, whose cron slot (02:00Z and 14:00Z) runs Haiku alone since `JUDGE_GPT_OSS = "off"` went live on 2026-12-11 (both models before), on up to 125 turns per org from the last seven days (`JUDGE_TURN_LIMIT`, 125 since 2026-12-24, 75 before), so the tracked wrapper says `SLIM_JOB=1`: a copy installed from it ships turns and runs no judge. Never install one at `SLIM_JOB=0`, or Haiku judges the same turns twice. No turn shipped from 2026-11-30 until a manual `ship-turn-content --days=14` on 2026-12-11 shipped 701. `--judge --dry-run` prices a run without spending; its estimate quotes list rates and is a floor, since a real `--batch` run cost 1.6-2.4x it (measured 2026-10-09).

**Never loop the wrapper to clear a backlog.** Ingest drains hours behind derive's re-post, so a run that reads the cloud too soon re-judges turns and stores duplicate rows. Clear a backlog with one `--skip-derive --judge --limit N` run, then trust the next dry run's `pending` only once the `dashboard:judge-consolidated` row count is flat across two polls.

Requires parent `dist/` — run `npm run build` in observability-toolkit first.

**Test note**: `npm test` runs `src/__tests__` **and** `worker/__tests__` (Vite context). Script tests (`scripts/*.test.ts`) require parent `dist/` and are run separately with `npm run test:scripts`; no CI workflow runs them, so run them yourself. They also read the parent's `packages/*/dist`: after pulling either repo, rebuild the parent, or new fields and exports read as missing. CI runs `npm test src/ worker/` in both `.github/workflows/ci.yml` and `deploy.yml`; the parent is cloned, built and symlinked (`../dist`, and `../packages`) first. `judge-provider`, `turn-content` and `model-catalog` come from npm, while parent modules load the parent's own copies: never compare their classes or objects by identity across the two, and a package change reaches this app's own imports only once published and bumped here. A standalone checkout installs without the parent, but its tests and build need it.

## Admin customer view (`/admin/customers`)

A staff-only clone of the Flutter customer dashboard (IntegrityLandingPage `lib/pages/{dashboard,billing_status,usage_summary,quota_status,entitlements}_page.dart`) for **any** org: hub, Billing, Usage, Quota, Entitlements (ADMIN-CUSTOMER-VIEW, 2026-10-06). It never calls the portal, checkout or key routes; its one write is the plan change on Billing.

- **It reads api-gateway, not this app's worker.** `src/lib/gateway.ts` calls `GET /v1/admin/orgs` and `/v1/admin/orgs/:id/{billing-status,usage/summary,quota/status,entitlements,plan}` on `VITE_API_GATEWAY_URL` (Doppler: `prd` → `https://api.integritystudio.dev`, which is also the default of a build with it unset, while the dev server falls back to the dev gateway (`resolveGatewayUrl`); `dev` → `api-gateway-dev`; `deploy.yml` exports the prd value beside the `VITE_AUTH0_*` ones, and a dev Worker build needs `doppler run --config dev -- npm run build` so the dev tenant and dev gateway are embedded together) with `Authorization` only — never through `apiFetch`, whose `X-Org-Id` the gateway's CORS refuses and which means nothing there (the viewed org is in the path). Same Auth0 token, same audience, no second login. Those gateway routes are IntegrityLandingPage CR63 (`workers/api-gateway/src/routes/admin.ts`); they are unmetered and check staff themselves.
- **The plan change can charge a customer** (`AdminPlanCard.tsx`, `useChangeAdminPlan`, gateway `POST /v1/admin/orgs/:id/plan`). The gateway only reprices the Stripe subscription; `stripe-webhook` writes the plan seconds later, so the page re-reads billing-status until the plan moves and never says it changed before that. It is not retried. The Quota page can show the old plan until the org's next metered request, because the quota object learns a plan only from one.
- **Gate = `isStaff`, never `dashboard.admin`** (`StaffGuard`, `StaffCustomersLink`): every customer org owner holds `dashboard.admin` under org scoping. The client gate is presentation; the gateway's check is the enforcement. Staff are the active `owner`s of the home org (`HOME_ORG_ID`), a rule kept in two places, `isHomeOrgOwner` in `worker/auth.ts` and in the gateway's `routes/admin.ts`: change both together.
- **The org is the URL**: `/admin/customers?org=<id>` on the hub, `/admin/customers/<id>/<screen>` on the screens, so reloads and deep links work and sub-pages return to the hub with the org kept (`PageShell` `backHref`/`backLabel`, defaults unchanged for every other caller). Choosing an org on the hub never calls `POST /api/org/switch`; the Observability card does, deliberately — it is how staff reach a non-member org's observability at all.
- **Parity is pinned, not assumed**: `src/lib/admin-customer-strings.ts` + `-constants.ts` hold every shared string and threshold with its Dart citation; `admin-customer-parity.test.ts` fails if either side moves. Deliberate deviations: org name + id in every header, the billing CTA as a read-only label, and a "Quota not initialized" line on the uninitialized quota. **The Usage page follows the Flutter page as it is after CR52** (usage bar from the enforced quota, 30 s poll of both reads, a plan-less quota refused so the last accepted one stays), plus the telemetry bar above it: `ingest` on `/usage/summary`, the `<org id>:ingest` quota object `obtool-ingest` counts in, shown as "Unavailable" when null and with no alert because ingest refuses nothing. The chart and breakdown hold no telemetry, and the page says so — the backlog's "always `monthlyUnitsQuota: 0`" quirk predates that and is stale.
- **Hooks use `useQuery` directly**, keyed `['admin-customer', …]`, with `DashboardService`'s error wording and retry policy (`GatewayError`; two retries on 500/504/transport, none otherwise). Tests: `admin-customer-{helpers,schemas,hooks,parity}.test.*`, `AdminCustomerPages.test.tsx` (real query stack, real `OrgProvider`, memory router, fake gateway in `__tests__/support/fake-gateway.ts`), and `e2e/admin-customers.spec.ts` (gateway answered by `page.route`; `.env.test` points `VITE_API_GATEWAY_URL` at an unroutable host so a miss is loud).

## Judge settings (`/admin/judge`)

`src/pages/JudgeSettingsPage.tsx` and `worker/judge-config-routes.ts`. An org stores one key per vendor and has one active provider and model.

- **Saves go through the parent's api-provisioning-receiver**, which checks a new key with its vendor first (about 10 s). A 409 is an answer, not a fault: the key was refused, none is stored, or the judge changed meanwhile. The worker words each one (`RECEIVER_CONFLICT_MESSAGE`); 403 (not an owner) and 503 (storage not configured) pass through too. Anything else, the receiver's 429 after 20 changes an hour included, is a generic 502.
- **Only an owner changes the judge**; an admin sees the same page read-only, with its change history (decided 2026-12-23). `requireOrgOwner` in the worker and `JUDGE_CHANGE_ROLES` in the receiver both hold it.
- **Change emails link to `/admin/judge?org=<id>`**: `LinkedOrg` opens that org before `AdminGuard` reads the role, so keep it outside the guard.
- **Never say a saved key was verified**: a save whose check was inconclusive also succeeds.
- **The model form remounts when the stored keys change**, so the save confirmation lives in the parent component and is set by `useJudgeMutation`'s `onSaved`. Callbacks passed to `mutate` do not run after the remount.
- 404s in the console for `/api/dashboard?period=90d` and, outside the home org, `/api/calibration` are no-data answers the app handles.

## Org privacy settings

Two separate settings, both bound to the session's active org:

- **Judge prompt privacy** (`JudgePromptPrivacySection.tsx`, `worker/judge-settings-routes.ts`, `/api/org/judge-settings`): `promptsPrivate`, stored in Supabase `org_judge_settings`, default off. While on, the org is not judged on its own provider key, and nothing runs on the platform's key instead. Any member may read it; changing it needs `dashboard.admin`.
- **Content privacy** (`/admin/privacy`, `PrivacySettingsPage.tsx`, `worker/privacy-routes.ts`, `/api/org/privacy`): the org's content level, turn storage and redaction categories. All of it needs `dashboard.admin`.
  - The read is KV `org:<id>:privacy`, which the parent's KV sync writes hourly from D1; 404 until the first sync.
  - An org admin can only turn a redaction category off or on, through the api-provisioning-receiver, which writes D1; the worker then updates the KV copy itself. An operator sets the content level in D1.
  - Turning a category back on does not redact turns already stored.

## Worker types

`@cloudflare/workers-types` is declared once, in root `tsconfig.json` `compilerOptions.types`. Do not re-add `/// <reference types="@cloudflare/workers-types" />` to individual files, and there is no `worker/tsconfig.json` (eslint and typecheck use the root one). Removing the declaration should make `npm run typecheck` report ~14 errors (`Cannot find name 'KVNamespace'`).

## E2E (`e2e/`, chromium project)

`playwright.config.ts` starts **two** webServers — `tsx src/api/server.ts` gated on `/api/health`, and `vite --mode test` gated on the page URL. It previously ran a single `npm run dev` and waited only on vite, so specs started against a dead `/api` proxy and failed with 502s. The API port comes from `src/api/config.ts`, not a literal.

- The Vite proxy target also comes from `src/api/config.ts`, so `API_PORT` moves the health gate and the proxy together.
- The API webServer runs with `CLOUD_READ_CACHE_TTL_MS` set (`src/api/cloud-reads.ts`): identical cloud reads share one request while in flight, and for the TTL a finished read is reused across specs and retries. Keys are the day-granular request obtool-api receives, so reads whose bounds differ only by their `now` still share. Unset (the dev server), only the in-flight sharing applies.
- **`--mode test` is load-bearing**: `src/lib/auth0.ts` throws at import without `VITE_AUTH0_*`, and plain `vite` loads `.env` — untracked, so present only on developer machines. Test mode loads the tracked `.env.test` placeholders, which suffice because the SDK is stubbed under `VITE_E2E=1`.
- **Never wrap an e2e run in `doppler run`** — the webServer's `tsx` child then never binds its port, and Playwright does *not* fail the health gate: it proceeds, and every API-backed spec fails against a dead proxy (`ECONNREFUSED 127.0.0.1:3001`). Export `OBTOOL_API_URL`/`OBTOOL_API_KEY` via `doppler secrets get … --plain` instead.
- Seven specs assert on rendered metric content and **skip themselves** when `/api/health` reports `hasData: false` (worker-scoped fixture in `e2e/fixtures.ts`). Expect **36 passed / 7 skipped**.
- **Lifting the skips needs evaluations in the cloud table**, not KV: `hasData` is `checkHealth()` asking the cloud API for ≥1 evaluation in 7 days. A plain `npm run populate` under `doppler run` does it after a few minutes (ingest → R2 → `*/5` flush → D1), but under `--config prd` it writes **production** telemetry; `DEV_ORG_ID` scopes only the local API's reads, never these writes. Detail: [`docs/data-pipeline.md`](docs/data-pipeline.md#e2e-data-skips-and-the-pipeline).

## Integration Tests (`e2e/integration/`)

Run against the deployed worker with a real Auth0 JWT. Requires Doppler dev config.

- **Setup** (`setup.ts`): acquires Auth0 JWT via ROPC through the dev tenant's `integrity-dev-ropc` app (`VITE_AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `AUTH0_TEST_EMAIL/PASSWORD`), upserts `public.users`, assigns `e2e-dashboard-reader` role
- **Teardown** (`teardown.ts`): removes `user_roles`, `user_activity`, `public.users` row — Auth0 user is permanent, never deleted. A `23503` on the `users` delete is expected, not a failure: another suite's rows (an `api_keys` row from the provisioning e2e) reference it, `setup.ts` upserts the row anyway, and clearing the referencing rows would revoke credentials this suite never issued
- **Sentry** (`sentry-reporter.ts`): captures `failed`/`timedOut` tests to Sentry (`SENTRY_DSN` from Doppler); no-ops if unset
- Auth0 tenant: **dev** (`dev-njjmghdzm23uy0p7.us.auth0.com`), SPA `integritystudio-dashboard-dev` (`w4KMCpBAhSCnKjRlF7bWAycefJGwetya`). Since 2026-12-14 `integrity-dev-ropc` (`1twZh1pJmzEoW6EpVBErzHtrb19dCtsI`, confidential) is the only app in either tenant with the `password` grant; neither SPA has it.
- ⚠️ **A misconfigured client fails with the same `access_denied — Unauthorized` as a wrong password.** ROPC needs the `password` grant on the client, consent skip on the API and the connection enabled. Browser sign-in to the dev Worker also needs its origin in the client's URLs and refresh token rotation on. Full settings and symptoms: [`docs/auth/user-authentication.md` § Dev tenant configuration](docs/auth/user-authentication.md#dev-tenant-configuration-integration-tests-and-dev-worker).

## Parent boundary (`src/api/parent/`)

All parent observability-toolkit code enters through four sanctioned surfaces — everything else is an eslint `no-restricted-imports` **error** (relative `dist/` paths banned everywhere; `@parent` banned outside these files):

- **`src/api/parent/*.ts`** — re-export-only runtime barrels (Node-only), one per parent module, named after it (`quality-metrics.ts`, `error-sanitizer.ts`, `query-traces.ts`, …). Routes and `data-loader.ts` import from these, never from `@parent` directly. Tests mock the barrel path (`vi.mock('../api/parent/quality-metrics.js', …)`) — no vite virtual-module tricks needed.
- **`src/types.ts`** — the type facade. All parent *types* re-export here (`EvaluationResult`, `TraceSpan`, `LogRecord`, `StepScore`, `MetricTrend`, …); frontend and API code import types from it, keeping type-only deps out of the runtime barrels.
- **`src/lib/otel-attributes.ts`** — re-exports the parent's `GENAI_*_ATTRIBUTES` and `SESSION_ATTRIBUTES`. Use these for every `gen_ai.*` and `session.id` span-attribute key in `src/` and its tests; `scripts/` imports `../../src/lib/otel/{genai-attributes,constants-otel}.js` by source path. `gen_ai.evaluation.result` is the exception: the parent's constant sits in `evaluation-events.ts`, which pulls in the OTel SDK, so `scripts/eval-record.ts` keeps `EVALUATION_RESULT_EVENT` and `ProvenancePanel.tsx` its literal.
- **`src/lib/score-bands.ts`** — re-exports the parent's `SCORE_BAND_*` thresholds from its import-free `lib/quality/score-bands.ts`; never from `quality-constants.ts`, which reaches `process.env` at load and crashes the browser.

- **Re-exports of the parent's `src/lib/dashboard/`** — since 2026-12-24 the KV aggregate builders (`src/api/aggregates/*`, `src/api/session-detail.ts`, `src/api/api-constants.ts`), the shared constants, schemas and types (`src/lib/{constants,http-constants,periods,roles,timestamps,worker-contract,hook-attributes,query-schemas,workflow-graph,…}.ts`, `src/types.ts`) and the derive and judge modules under `scripts/` that the parent's Workflows run live in the parent. Each old path here is a two-line file that re-exports its twin (`export * from '@parent/lib/dashboard/…'` in `src/`, the parent's source path in `scripts/`); `eslint.config.mjs` lists the `src/` ones as boundary files. Edit the parent's copy, then run `npm run build` there: `src/` and `worker/` read the parent's `dist/`. A test that reads one of these files as text must read the parent's path.

`scripts/` are excepted: they may use `@parent` directly (their tsconfig/vitest configs alias it), but relative `dist/` paths are banned there too. Package deep-imports like `@xyflow/react/dist/style.css` are unaffected. Adding a new parent dependency = add one line to the matching barrel (or a new barrel named after the parent module) or to `types.ts` — the whole parent surface is greppable in one directory.

## Aliases & Stubs (`src/stubs/`)

- **`@parent`** → `../dist` — imports from the parent observability-toolkit build, allowed only in the boundary files above. Run `npm run build` in `..` first or tests will fail without the `parentDistStub` vite plugin (active in Vitest only), which stubs `@parent` to empty modules when `../dist` is absent (standalone CI).
- **`web-worker`** → `src/stubs/web-worker.ts` — always aliased; prevents bundler errors for worker imports.
- **`VITE_E2E=1`** → stubs `@auth0/auth0-react` with `src/stubs/auth0-e2e.ts` for Playwright E2E runs.
- **Vite proxy**: `/api/*` → the local Hono server (`src/api/config.ts`), or a deployed Worker when `API_PROXY_TARGET` is set (shell or `.env`; no `VITE_` prefix, so it never reaches the bundle). The SPA always calls `/api` on its own origin, so neither the Worker nor the local server allows a localhost CORS origin.

## Linting

ESLint configuration (`eslint.config.mjs`) uses `@typescript-eslint/recommendedTypeChecked` with per-context strictness:
- **`src/` and `worker/`**: strict enforcement (errors)
- **`scripts/` and `src/__tests__/`**: warnings, which still fail `npm run lint` (`--max-warnings 0`)

Run `npm run lint` to check `src/`, `scripts/`, and `worker/`. TypeScript type-aware rules enforce proper async handling, type assertions, and void floating promises.

## Deployment

Three Cloudflare Workers serve the dashboard API. The two production ones share a KV namespace:
- `quality-metrics-api` — production
- `obs-toolkit-quality-metrics-api` — wrangler.toml default
- `quality-metrics-api-dev` — dev, from the `[env.dev]` block; own KV namespace and the **dev** Auth0 tenant (`dev-njjmghdzm23uy0p7`)

**Pushing `main` deploys both production Workers** (`.github/workflows/deploy.yml`), whatever the commit changed; only dev needs a manual deploy after a push. CI builds against the parent's `main` on GitHub, so push a parent change this app needs first.

To deploy by hand, deploy all three after worker changes. **Each deploy uploads whatever `dist/` holds as the SPA**, and the tenant is baked in at build time, so build under the matching Doppler config first — a production build deployed to `--env dev` serves a SPA that logs in to the production tenant while the dev Worker verifies against the dev one (every browser login then 401s; seen 2026-10-08):
```bash
doppler run --project integrity-studio --config prd -- npm run build
npx wrangler deploy
npx wrangler deploy --name quality-metrics-api
doppler run --project integrity-studio --config dev -- npm run build
doppler run --project integrity-studio --config dev -- npx wrangler deploy --env dev
```

`AUTH0_DOMAIN` is a plaintext var, so it does **not** follow `--config dev` — that is the entire reason `[env.dev]` exists. See the parent repo's CLAUDE.md § Deployment — Dashboard Workers.
