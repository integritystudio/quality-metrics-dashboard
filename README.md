# Quality Metrics Dashboard

v3.0.14

React 19 + Vite 8 dashboard with Hono API, backed by a Cloudflare Worker. Displays 7 quality metrics derived from Claude Code session telemetry. **Auth: Auth0 Universal Login with role-based access control backed by Supabase DB.**

## Quick Start

```bash
npm install
npm run dev          # Vite + Hono API on :3001
```

## Authentication

The dashboard uses **Auth0 Universal Login** for sign-in and **JWKS JWT verification** on the worker. Supabase remains the application database.

- **Login**: Auth0 Universal Login redirect from `/login` (PKCE flow)
- **Token management**: Auth0 React SDK (`@auth0/auth0-react`) — silent refresh via `getAccessTokenSilently`
- **Token injection**: All data hooks include `Authorization: Bearer <token>` header
- **Worker verification**: JWT verified via Auth0 JWKS (`jose` — `createRemoteJWKSet` + `jwtVerify`), no Supabase Auth dependency
- **User lookup**: Worker looks up `public.users` by `auth0_id` using Supabase service role key
- **Validation**: Request/response types validated using Zod schemas (`src/lib/validation/auth-schemas.ts`)
- **Permissions**: Derived on every request from the user's active `organization_memberships.role` in the active org (`src/lib/org-rbac.ts`). `user_roles` grants nothing and is not read at sign-in, and the Worker reads only `sub` from the JWT
- **Staff**: Active `owner`s of the home org (`HOME_ORG_ID`) may enter any org and act as `owner` there

Full model: [`docs/auth/user-authentication.md`](docs/auth/user-authentication.md).

### Permissions

Dashboard permissions are defined in `src/lib/org-rbac.ts`:

```
dashboard.read                 # All data: metrics, traces, sessions, agents, pipeline, compliance
dashboard.executive            # Executive view
dashboard.operator             # Operator view
dashboard.auditor              # Auditor view
dashboard.admin                # Org admin pages and routes, for the active org only
```

| Membership role | Permissions |
|-----------------|-------------|
| `owner` | All five |
| `admin` | `dashboard.read`, `dashboard.admin` (no view tabs) |
| `member` | `dashboard.read` |
| `viewer` | All but `dashboard.admin` |

### Environment Variables

**Frontend (`.env` — generated from Doppler `dev` by running `zsh .auth0_cli`):**
```
VITE_AUTH0_DOMAIN=dev-njjmghdzm23uy0p7.us.auth0.com
VITE_AUTH0_CLIENT_ID=w4KMCpBAhSCnKjRlF7bWAycefJGwetya
VITE_AUTH0_AUDIENCE=https://api.integritystudio.dev
VITE_SUPABASE_URL=https://tumhmtshahktumhqqamk.supabase.co   # direct PostgREST reads with the Auth0 ID token (CR62)
VITE_SUPABASE_ANON_KEY=sb_publishable_...                    # the publishable key; RLS decides what the token sees
VITE_API_GATEWAY_URL=https://api-gateway-dev.alyshia-b38.workers.dev   # api-gateway for /admin/customers
```

`zsh .auth0_cli` only writes `.env`. `--deploy-tenant` also imports `local/tenant.yaml` (gitignored)
into the **dev** Auth0 tenant, and adding `--allow-delete` lets that import delete whatever the file
leaves out.

`VITE_API_GATEWAY_URL` is optional: unset, the dev server uses the dev gateway and `npm run build`
uses the **production** one (`https://api.integritystudio.dev`).

The two `VITE_SUPABASE_*` values are optional: without both, `useOwnUserRow` stays disabled and
the header's account badge never renders. With them, the SPA makes its one direct database
read — its own `users` row — through `src/lib/postgrest-client.ts` with the **ID token** (the
post-login Action puts `role = authenticated` on it for this client only; the access token
has no such claim and reads as anon). Everything else still goes through the Worker.

**Worker (wrangler.toml vars + secrets):**
```
# wrangler.toml [vars]:
AUTH0_DOMAIN=dev-68gg87ow4mg4kzyo.us.auth0.com
AUTH0_AUDIENCE=https://api.integritystudio.dev

# secrets (wrangler secret put):
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJhbGc...   # all Worker DB access; the browser's own read uses the ID token under RLS (above)
```

> **Never set `ALLOW_TEST_BYPASS` in production.** This binding enables the `Bearer test-token` auth bypass used in worker unit tests (`makeEnv()` sets it to `'true'`). Leave the binding absent in wrangler.toml and production secrets.

### Integration Tests

`e2e/integration/` tests hit the deployed worker with real Auth0 JWTs. A permanent test account (`AUTH0_TEST_EMAIL` in Doppler `dev`) is used — Auth0 ROPC against the **dev** tenant via the confidential `integrity-dev-ropc` app (`AUTH0_CLIENT_ID` and `AUTH0_CLIENT_SECRET` in Doppler `dev`). It is the only app with the `password` grant; neither dashboard SPA client has it. Test DB rows are upserted on setup and deleted on teardown; the Auth0 user is never touched.

Failures are reported to Sentry (`SENTRY_DSN` from Doppler) via `e2e/integration/sentry-reporter.ts`.

## Populating Data

`npm run populate` runs the first three stages below in one command, and the judge with `--judge`. It writes no dashboard KV aggregate: the
parent's `kv-sync` Workflow builds those hourly from the cloud.

| Step | Script | Output |
|------|--------|--------|
| 0. Hook gap check | `hook-gap-check.ts` | Flags background sessions whose turns ran without hooks (local transcripts, read-only) |
| 1. Derive | `derive-evaluations.ts` | The five agent heuristics from local transcripts and, only with `--derive-rules`, the rule metrics (tool_correctness, evaluation_latency, task_completion, handoff_correctness), over spans the cloud holds for the last 7 days (`--days=7 --post-days=2`); the last 2 days are POSTed straight to ingest. Never posts a record dated before 2026-11-22T01:01Z (`DERIVE_NO_REPOST_BEFORE_MS`) |
| 2. Ship turns | `ship-turn-content.ts` | Redacts each judge turn from this machine's transcripts and POSTs it to ingest `/v1/turns` under its own account. It applies the built-in rules, the client config the file `OBTOOL_REDACTION_CONFIG` names (custom rules, path denylist) and the categories the account's org turned off, and withholds a tool result whose call path is gone from disk; `--preview=N` shows what changed. Since `observability-toolkit-hooks` 2.9.2 (2026-12-22) the hooks' detached shipper sends each turn at Stop (env-settings `docs/roadmap/STOP_TIME_TURN_SHIPPER.md` step 6b); this stage is the backfill for older turns and for machines without that release, and needs no regular run |
| 3. Judge (`--judge` only) | `judge-evaluations.ts` | LLM-based: relevance and coherence on every turn; faithfulness, hallucination and the four tool metrics (`tool_correctness`, `tool_selection`, `tool_arguments`, `tool_integration`) on turns with tool results; then `explanation_quality` on a 10% sample of the scores. Over turns the cloud lists for the last 7 days (`--days=7`; turn text is read back from `GET /v1/turns`, never a local transcript), POSTed straight to ingest; a failed post waits in `.judge-pending.jsonl` for the next run |

The parent's `services/dashboard-pipeline-workflow` runs the four rule metrics, calibration, the
input-drift check and the judge on a cron, so since 2026-12-22 both are opt-in here.
`--derive-rules` never publishes `meta:calibration`, which is the Workflow's; `--judge` pays to judge turns the
Workflow also covers. A judge option (`--batch`, `--limit`, …) without `--judge` is an error. The
old opt-outs, `--skip-derive-rules` and `--skip-judge-scoring`, are still accepted.

```bash
npm run populate                    # hook gaps, agent heuristics, turn shipping; spends nothing
npm run populate -- --judge         # and the local judge (needs a judge API key, see below)
npm run populate -- --derive-rules  # and the rule metrics and calibration
npm run populate -- --dry-run      # preview only, no writes
npm run populate -- --skip-judge    # derive only
npm run populate -- --judge --limit 5 # judge at most 5 turns
npm run populate -- --judge --batch # judge through the Message Batches API: 50% off, minutes not seconds
npm run populate -- --judge --per-criterion # one call per criterion (~10x cost)
npm run populate -- --judge-days=30 # ship (and judge) turns from the last 30 days instead of 7
npm run populate -- --derive-days=14      # derive over the last 14 days instead of 7
```

**Judge credentials.** The judge prefers `LLM_JUDGE_ANTHROPIC_KEY` and falls back to
`ANTHROPIC_API_KEY`, so judge spend is attributable to its own key in the Usage and Cost
Admin API rather than blended into a shared one. With neither set, `populate -- --judge` fails closed
(exit 1) rather than publishing synthetic scores; `--judge --dry-run` prices a run without one. The `[judge] summary:` line reports the key's variable name (never its
value) alongside real `response.usage` totals, the USD they imply, and the pre-run estimate.

**Judge cost modes.** `--batch` is the cheap default for unattended runs and is what
`../scripts/run-dashboard-pipeline.sh` passes when it runs the judge: every token is half price, results are
matched back by `custom_id`, and the judge's per-call retry is off because a retry would
land in a later batch. Scoring is consolidated by default (JCP4): one prompt per turn
carrying the turn content once plus every applicable criterion, which measured ~10x cheaper
than one call per criterion but does not agree closely with the per-criterion scores — see
`docs/judge-agreement-2026-09-22.json`. `--per-criterion` on `judge-evaluations.ts` opts out.

**Metric set and meta-eval.** The criteria and G-Eval prompts are the parent's
`observability-toolkit-judge-provider` (`../packages/judge-provider`), shared with the
judge Workflow and the hooks judge. `--direct-hallucination` fails as a removed flag:
hallucination is scored on every turn with tool results. After the verdicts, while
`META_EVAL_ENABLED` in `scripts/judge-criteria.ts` is on, the judge meta-evaluates the
explanations of a deterministic 10% of the run's scores in one more round (batched under
`--batch`) and posts them as `explanation_quality` records naming the score they explain.
Earlier sampled scores whose `explanation_quality` record is missing (a failed round, or
scores from before the meta-eval existed) join that round, oldest first, capped by
`--limit` (unlimited without it); a score stored without its explanation is never picked.

**Which turns a run judges.** Turns already judged in the cloud, and turns whose results
could not be delivered, are dropped before `--limit`, which then takes the oldest pending
turns (`judge-selection.ts`).

Requires parent `dist/` — run `npm run build` in the parent observability-toolkit first.

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Vite dev server + Hono API |
| `npm run build` | Production Vite build |
| `npm run populate` | Data pipeline (hook-gap-check + derive + ship-turn-content; judge with `--judge`) |
| `npm test` | Vitest for `src/` + `worker/` (Vite context) |
| `npm run test:scripts` | Vitest for `scripts/` (separate config; a bare `npx vitest run <path>` under `scripts/__tests__` finds no tests) |
| `npm run lint` | ESLint (`src/`, `scripts/`, `worker/`) |
| `npm run typecheck` | TS 7 `tsc --noEmit` (not bare `npx tsc`, which is TS 6) |
| `npm run typecheck:scripts` | TS 7 against `scripts/` (`tsconfig.scripts.json`); pass `-- --pretty false` to make the output greppable |
| `npm run test:e2e` | Playwright E2E tests (mocked auth, Chromium) |
| `doppler run --project integrity-studio --config dev -- npm run test:e2e:integration` | Auth0 integration tests against deployed worker |
| `npm run deploy:worker` | Deploy Cloudflare Worker |
| `npm run deploy:secrets` / `deploy:secrets:dev` | Sync Supabase secrets from Doppler to both production Workers (`--config prd`) or the dev Worker (`--config dev`); refuses a config/target mismatch |
| `npm run derive` | Run one pipeline stage |
| `npm run trace-coverage` | Trace coverage report |
| `npm run dev:worker` | `wrangler dev` (local Worker) |
| `npm run repomix` | Regenerate the repomix packs in `docs/repomix/` (gitignored) |

## Scheduling

**No agent schedules `populate` as of 2026-12-11.** The judge is the parent's `JudgeWorkflow`
(cron `0 2,14 * * *`, Haiku alone since `JUDGE_GPT_OSS = "off"` went live on 2026-12-11, up to
125 turns per org from the last seven days, 125 since 2026-12-24, 75 before), and the rule metrics are its derive Workflow's. What still
needs this machine is shipping turns and the agent heuristics. The launchd wrapper
(`../scripts/launchd/`, agent `ai.integritystudio.dashboard-pipeline`, 06:00 and 18:00 local)
is tracked with `SLIM_JOB=1`, so an installed copy runs hook-gap-check, derive and
ship-turn-content with no judge; it is installed on no machine known. Never install it at
`SLIM_JOB=0`, or Haiku judges the same turns twice. See `CLAUDE.md` § Data Pipeline.

## API Routes (Worker)

All routes except `/api/health` require `Authorization: Bearer <jwt>` header (Auth0 access token).

| Route | Auth | Description |
|-------|------|-------------|
| `GET /api/me` | ✓ | Current user session (`email`, `roles`, `permissions`, `allowedViews`) |
| `POST /api/org/switch` | ✓ | Switch the active org; returns the updated `me` payload (403 unless the user is a member or staff) |
| `POST /api/logout` | ✓ | Logout + activity logging |
| `POST /api/activity` | ✓ | Log user activity event |
| `GET /api/dashboard` | ✓ | Dashboard summary (`?period=7d&role=executive`) |
| `GET /api/metrics/:name/evaluations` | ✓ | Metric evaluations (`?period=7d`) |
| `GET /api/metrics/:name` | ✓ | Metric detail (`?period=30d`); the dev route and the synced `metric:<name>:<period>` key share `src/api/aggregates/metric-detail.ts` |
| `GET /api/trends/:name` | ✓ | Metric trend data (`?period=7d`); the dev route and the synced `trend:<name>:<period>` key share `src/api/aggregates/trend.ts`, and the key holds `DEFAULT_TREND_BUCKETS` buckets whatever `?buckets=` says |
| `GET /api/evaluations/trace/:traceId` | ✓ | Evaluations for a trace |
| `GET /api/traces/:traceId` | ✓ | Trace spans + evaluations |
| `GET /api/correlations` | ✓ | Metric correlation matrix (`?period=30d`) |
| `GET /api/degradation-signals` | ✓ | Quality degradation signals (`?period=7d`) |
| `GET /api/coverage` | ✓ | Columnar coverage matrix — metrics, inputs, `counts[metric][input]`; the grid derives status and gaps (`?period=7d&inputKey=traceId`) |
| `GET /api/pipeline` | ✓ | Populate pipeline status (`?period=7d`) |
| `GET /api/sessions/:sessionId` | ✓ | Session detail |
| `GET /api/agents` | ✓ | Agent activity for a period, sorted by invocations (`?period=30d`); the dev route and the synced `meta:agents:<period>` key share `src/api/aggregates/agent-stats.ts` |
| `GET /api/agents/detail/:agentId` | ✓ | Cross-session agent stats (RED metrics, output quality, last 20 sessions) |
| `GET /api/agents/:sessionId` | ✓ | Per-session agent activity |
| `GET /api/agents/:sessionId/graph` | ✓ | Workflow view payload (session graph without evaluations) |
| `GET /api/compliance/sla` | ✓ | SLA compliance (`?period=7d`) |
| `GET /api/compliance/verifications` | ✓ | Human verifications (`?period=7d`) |
| `GET /api/calibration` | ✓ | Score calibration metadata |
| `GET /api/routing-telemetry` | ✓ | Agent routing telemetry (`?period=7d`) |
| `GET /api/quality/live` | ✓ | Latest scores per metric over the last 24 h (`QUALITY_LIVE_PERIOD`) |
| `GET /api/admin/users` | staff | List users with roles |
| `GET /api/admin/roles` | staff | List available roles |
| `POST /api/admin/users/:userId/roles` | staff | Assign role to user |
| `DELETE /api/admin/users/:userId/roles/:roleId` | staff | Remove role from user |
| `GET /api/admin/members` | org admin | List members of the active org |
| `POST /api/admin/members/:userId/role` | org admin | Change a member's role in the active org |
| `DELETE /api/admin/members/:userId` | org admin | Remove a member from the active org |
| `GET /api/admin/keys` | org admin | List the active org's API keys |
| `POST /api/admin/keys/:keyId/rotate` | org admin | Rotate an API key in the active org |
| `GET /api/admin/judge` | org admin | The active org's judge (vendor and model) and its stored vendor keys, as previews |
| `PUT /api/admin/judge` | org admin | Set the active org's judge, optionally with a new key |
| `DELETE /api/admin/judge` | org admin | Clear the active org's judge |
| `PUT /api/admin/judge/keys/:vendor` | org admin | Store or replace one vendor's key |
| `DELETE /api/admin/judge/keys/:vendor` | org admin | Remove one vendor's key; clears the judge if it used that vendor |
| `GET /api/org/judge-settings` | org member | Whether the active org's judge prompts are private |
| `PUT /api/org/judge-settings` | org admin | Change that setting |
| `GET /api/org/privacy` | org admin | The active org's redaction and content-level status |
| `PUT /api/org/privacy/categories/:category` | org admin | Turn one redaction category on or off |
| `GET /api/health` | ✗ | Health check + last sync timestamp |

"Org admin" means `dashboard.admin` in the active org; "staff" is defined under
[Authentication](#authentication).

## Admin Customer View

`/admin/customers` lets staff see any org's billing, usage, quota and entitlements, and change its
plan, which **can charge the customer**. It calls api-gateway's `/v1/admin/orgs` routes directly
(`src/lib/gateway.ts`, `VITE_API_GATEWAY_URL`), not this Worker, and the gateway checks staff
itself. Details: `CLAUDE.md` § Admin customer view.

## Project Structure

Per-file token counts: [`docs/repomix/token-tree.txt`](docs/repomix/token-tree.txt) (gitignored; generate it with `npm run repomix`).

## Production Deployment

Each deploy uploads whatever `dist/` holds, with the Auth0 tenant baked in at build time, so
build under the matching Doppler config first (a production build on the dev Worker 401s every
login):

```bash
doppler run --project integrity-studio --config prd -- npm run build
npx wrangler deploy                                # obs-toolkit-quality-metrics-api
npx wrangler deploy --name quality-metrics-api     # production (integritystudio.dev)
doppler run --project integrity-studio --config dev -- npm run build
doppler run --project integrity-studio --config dev -- npx wrangler deploy --env dev
```

The KV aggregates the Worker serves are written only by the parent's `kv-sync` Workflow
(`services/kv-sync-workflow/`), hourly, from D1.
