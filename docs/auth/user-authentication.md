## Status: Done (Auth0 migration 2026-03-26; org scoping P5/P6 live and unconditional: the `ORG_SCOPING_ENABLED` flag was removed 2026-11-21; staff as home org owners, one read permission and no `billing_admin` role live in production since 2026-12-22)

Auth0 Universal Login is the canonical identity provider. Supabase stores user records, org memberships and RBAC. The Worker reaches it with the service role key only. The browser makes one direct read, the signed-in user's own `users` row (`src/hooks/useOwnUserRow.ts`, `src/lib/postgrest-client.ts`), with the Auth0 **ID token** under RLS; an access token does not work there, because Auth0 strips its `role` claim and PostgREST treats it as anonymous.

Org-scoping design and phases: parent [`docs/roadmap/org-scoped-multi-tenancy.md`](../../../docs/roadmap/org-scoped-multi-tenancy.md).

---

## Architecture

### Identity Flow

1. User authenticates via Auth0 Universal Login (redirect flow)
2. Auth0 issues JWT; frontend obtains it via `@auth0/auth0-react` (`getAccessTokenSilently`)
3. Worker verifies JWT via Auth0 JWKS (`jose.jwtVerify()`, issuer + audience) and reads `sub` directly from the payload. Two issuers are accepted: the tenant's (`AUTH0_DOMAIN`) and, when set, the custom domain's (`AUTH0_CUSTOM_DOMAIN`)
4. Worker looks up `public.users` by `auth0_id` (Auth0 subject identifier); no row → 401
5. Worker resolves the session (see [Session Resolution](#session-resolution)) and builds `AppSession`
6. `/api/me` returns `{ email, roles, permissions, allowedViews, activeOrg, memberships, role, isStaff }` — no internal user IDs. `roles` is always `[]`: `user_roles` grants nothing, so sign-in does not read it, and the field stays only for clients and e2e suites that require it

A 401 means the token was rejected or has no `public.users` row. A 503 means the Worker could not decide: Auth0's JWKS was unreachable, the user or membership read failed, or `AUTH0_AUDIENCE` is unset (every token is then refused, since `jose` would skip the audience check).

`ALLOW_TEST_BYPASS=true` lets the literal bearer token `test-token` in as a fixed test owner. **Never set it in production**; as a backstop the Worker answers such a request 401 when `HOME_ORG_ID` holds a value.

### Session Resolution

The worker refuses every authenticated request (500) if `HOME_ORG_ID` is empty.

1. **Active org** — first match wins:
   - `X-Org-Id` header (must be a UUID the user is a member of, or the user is staff; otherwise 403)
   - `users.default_organization_id`, re-validated against memberships
   - first membership
2. **Org path** — permissions derive only from the active org's `organization_memberships.role`, mapped in `src/lib/org-rbac.ts`. Staff resolve as `owner` in every org. Staff are the active `owner`s of the home org (`HOME_ORG_ID`), read on every request (`isHomeOrgOwner`, `worker/auth.ts`).
3. **No active org** — a user with no active membership gets 403 `No organization membership` on every `/api/*` route but `/api/health`, whatever their `user_roles`. Until 2026-10-01 a user with `user_roles` rows fell back to the old global path and read the home org's bare keys; since the `on_user_created` trigger gives every new user a role, that meant every user who had not yet provisioned an org (`AUTH-NO-ORG-LEGACY-SESSION`). That global path (`user_roles → roles.permissions`) went with the `ORG_SCOPING_ENABLED` flag on 2026-11-21.

| Membership role | Dashboard role | Permissions |
|---|---|---|
| `owner` | `owner` | all five |
| `admin` | `admin` | all except `executive`/`operator`/`auditor` |
| `member` | `read` | `dashboard.read` |
| `viewer` | `e2e-dashboard-reader` | all except `dashboard.admin` |

### Key Components

- **`worker/auth.ts`** — the `/api/*` auth middleware: JWKS JWT verification, session resolution, staff check, test bypass
- **`worker/index.ts`** — data routes and their permission guards, `/api/me`, `/api/org/switch`, `/api/activity`, `/api/logout`, `GET /api/org/privacy`
- **`worker/admin-routes.ts`** — members, keys, and the staff-only users and roles routes; **`worker/judge-config-routes.ts`**, **`worker/judge-settings-routes.ts`**, **`worker/privacy-routes.ts`** — the org's judge and privacy settings
- **`src/lib/org-rbac.ts`** — `DASHBOARD_ROLE_BY_MEMBERSHIP`, `PERMISSIONS_BY_DASHBOARD_ROLE`, `viewsForPermissions` (worker-safe; shared by worker, API server and frontend)
- **`src/contexts/AuthContext.tsx`** — Auth0 session state, `/api/me` fetch with `MeResponseSchema.safeParse()`, posts one `login` activity event per browser session
- **`src/contexts/OrgContext.tsx`** + **`src/lib/api-client.ts`** — active org state; org-scoped requests send `X-Org-Id` through the shared api-client, while `/api/me`, `/api/logout` and `/api/activity` send none
- **`src/components/RequireAuth.tsx`** — route guard: signed out → `/login`, signed in with no org → `NoOrganizationPage`. It checks no permission; `AdminGuard` and `StaffGuard` show access denied
- **`src/pages/LoginPage.tsx`** — Auth0 Universal Login redirect
- **`src/lib/validation/auth-schemas.ts`** — Zod schemas for auth request/response types

### RBAC Model

Permission strings:
```
dashboard.read | dashboard.executive | dashboard.operator | dashboard.auditor
dashboard.admin
```

`dashboard.read` covers every data route. Traces, sessions, agents, pipeline and compliance each had their own read permission until 2026-12-22 (owner decision); a `member`, who holds only `dashboard.read`, could not open them before.

Billing is outside these permissions: checkout and the billing portal are api-gateway's and need an `owner` membership of that org, which being staff does not stand in for. Staff change a customer's plan through a separate route (see [Admin](#admin)). An `admin` may only read the org's billing event log (`billing_event_log`, by RLS). The `billing_admin` membership role was removed on 2026-12-22.

`dashboard.admin` passes every `hasPermission` check. `allowedViews` is derived server-side (`viewsForPermissions`), strictly from `dashboard.executive`/`operator`/`auditor` — no admin shortcut, so an org `admin` gets `[]` views but keeps data-route access.

### Intended design: global roles and org memberships

**Status: owner decision, 2026-12-22. (A) is not built; (B) is how the Worker already behaves.** Everything else in this document describes what the code does today.

**(A) Global roles (`user_roles` → `roles.permissions`) are only assignable to internal users, meaning Integrity Studio employees, and the permissions they grant apply across all orgs.** Customers get their access from `organization_memberships.role` alone.

**Internal means an active membership of an Integrity Studio org** (owner decision, 2026-12-22), in any role; an `invited` or `suspended` one does not count. An employee's personal org is not an Integrity Studio org. Being internal grants nothing across orgs by itself: it makes a user eligible to be given a global role, which staff still assign. When the membership ends, so do the global role's grants.

**The Integrity Studio orgs are the home org and its children** (owner decision, 2026-12-22): `Integrity Studio — Home` (`f4286657-da73-4174-9e49-937f1bb6097f`, the production `HOME_ORG_ID`) and every org whose `organizations.parent_organization_id` is that id. On 2026-12-22 the only child was the `integritystudio.ai` team org (`38567a26-c19c-4b34-9c42-d377761bb50c`). The link only decides who is internal; a membership's own permissions still stop at its org, parent or child.

**A global role may carry `dashboard.admin`, but only for active members of the home org itself** (owner decision, 2026-12-22). Membership of a child org, such as the `integritystudio.ai` team, is not enough. Global roles for the child orgs' members are set separately: they get nothing from the home org's roles, and theirs never grant `dashboard.admin`. It allows changing members, judge settings and privacy settings in every customer's org. The limit is on global roles only: an `owner` or `admin` membership still grants `dashboard.admin` inside its own org.

**(B) Org membership permissions only apply within that org.** A role in one org grants nothing in any other: an `owner` of org X who is a `member` of org Y has only `dashboard.read` while Y is active. Only a global role under (A) reaches across orgs.

The Worker does (B) today: `orgGrant` (`worker/auth.ts`) reads the active org's membership alone, and the org-admin routes act on `session.activeOrgId`, never on an org the client names in a path or body. Only memberships whose `status` is `active` count (`fetchGrants`): an `invited` or `suspended` one grants nothing and is not listed in `/api/me`.

**(A) and (B) combine** (owner decision, 2026-12-22): in the active org, an internal user has every permission that either their global roles or their membership there grants. Neither one narrows the other, so a `viewer` membership does not limit a global role. In an org where they have no membership, they have the global permissions alone.

(A) replaces the org-scoping plan's rule that permissions derive only from the active org's membership (parent `docs/roadmap/org-scoped-multi-tenancy.md`).

For global roles:

| | Today | Intended |
|---|---|---|
| Who holds a global role | Every user: the `on_user_created` trigger and API-key provisioning both assign `provisioned-dashboard-viewer` | Internal users only |
| Who can be given one | Anyone; the assign route checks that the caller is staff, not who the target is | Internal users only, and a role with `dashboard.admin` only to active home org members; any other target is refused |
| What it grants | Nothing; sign-in does not read it | Its `roles.permissions` |
| Where it applies | Nowhere | Every org, with or without a membership there |

**What (A) has to change, in this order.** 🔴 Enforcing global permissions before steps 1 to 3 are done would give existing customers four permissions in every other customer's org.

1. **Decide internal from `HOME_ORG_ID` and `parent_organization_id`, in one place.** The Worker does not read `parent_organization_id` today; `loadMemberships` would add it to the org columns it selects. Never match on an org's name or slug, or a customer's org could pass as one. Setting an org's parent to the home org makes all its active members eligible, so only staff may write that column, and a customer's org must never be placed under the home org. As of 2026-12-22 no application code writes it, and the migrations give browser users read access only.
2. **Stop assigning global roles to customers:** the `assign_default_role()` trigger (IntegrityLandingPage migrations), and in the parent's `services/api-provisioning-receiver`, `grantDashboardAccess` and `scripts/seed-dashboard-viewer-role.ts`.
3. **Remove the `user_roles` rows customers already hold**, and refuse new ones for non-internal users. A database constraint or trigger covers every writer; a check in `POST /api/admin/users/:userId/roles` covers only that route.
4. **Enforce the grants in `worker/auth.ts`:** read the user's `roles.permissions` (sign-in has not fetched `user_roles` since 2026-12-22), add them to the active org's membership permissions, let holders enter any org, and stop refusing holders who have no membership. Check again there, from the memberships already read, that the holder is internal, so a stray or outlived row grants nothing, and drop a global `dashboard.admin` unless the holder has an active membership of `HOME_ORG_ID` itself. Accept only the five known permissions, since the column takes any string. The five retired read permissions were removed from every stored role on 2026-12-22, in dev and production.
5. **Update what assumes the old rule:** the integration tests give their test user the global `e2e-dashboard-reader` role, and `src/lib/org-rbac.ts` and `AdminPage.tsx` describe `user_roles` as legacy.

**Who can become internal.** A user joins a team org through api-gateway's `POST /v1/me/team`, which needs an address on the org's domain that Auth0 reports as verified, and always joins them as `member`. The `integritystudio.ai` team org has its domain set, so anyone with a verified address on it can become internal unaided. To offboard someone, suspend the membership: the dashboard's Remove deletes the row, and while their mailbox works they could join again. A suspended row blocks that (409), but no dashboard control sets it yet.

**Staff sit beside global roles** (owner decision, 2026-12-22, built the same day). The `STAFF_USER_IDS` lists here and in api-gateway are gone: an active `owner` membership of the home org makes a user staff. Staff act as `owner` in every org, so they may change or remove any org's owners, and they alone may open the customer admin pages and the global user and role routes. No global role grants those. An owner role is required, not just any membership, because dev's e2e users are home org `viewer`s. Suspending or demoting a home org owner ends their staff access on their next request.

### Protected Routes

| Route | Required permission |
|---|---|
| `/api/health` | none (skips auth) |
| `/api/dashboard` | `dashboard.read`; `?role=` must be in `allowedViews` |
| `/api/metrics/:name`, `/api/metrics/:name/evaluations`, `/api/trends/:name` | `dashboard.read` |
| `/api/correlations`, `/api/degradation-signals`, `/api/coverage`, `/api/calibration`, `/api/routing-telemetry`, `/api/quality/live` | `dashboard.read` |
| `/api/traces/:traceId`, `/api/evaluations/trace/:traceId` | `dashboard.read` |
| `/api/sessions/:sessionId` | `dashboard.read` |
| `/api/agents`, `/api/agents/detail/:agentId`, `/api/agents/:sessionId`, `/api/agents/:sessionId/graph` | `dashboard.read` |
| `/api/pipeline` | `dashboard.read` |
| `/api/compliance/sla`, `/api/compliance/verifications` | `dashboard.read` |
| `/api/admin/members*`, `/api/admin/keys*` | `dashboard.admin` in the active org |
| `/api/admin/judge`, `/api/admin/judge/keys/:vendor` | `dashboard.admin` in the active org |
| `/api/org/privacy`, `/api/org/privacy/categories/:category` | `dashboard.admin` in the active org |
| `/api/org/judge-settings` | GET: member of the active org, or staff; PUT: also `dashboard.admin` |
| `/api/admin/users*`, `/api/admin/roles` | staff only (`session.isStaff`) |
| `/api/me`, `/api/org/switch`, `/api/activity`, `/api/logout` | any authenticated session |

### Org Switch

`POST /api/org/switch` (`OrgSwitchRequestSchema`): the target org must be one of the user's memberships (or the user is staff). Persists it as `users.default_organization_id` and returns the updated `/api/me` payload. Later requests carry the active org in `X-Org-Id`.

### Cache Policy

All `/api/*` responses: `Cache-Control: private, no-store`.

### Activity Logging

Fire-and-forget writes to `user_activity` (`USER_ACTIVITY_EVENTS` in `src/types/activity.ts`):
- **Client-posted** via `POST /api/activity` — accepts only `login`/`logout` (`FRONTEND_ACTIVITY_EVENTS`); `AuthContext` posts `login`
- **Worker-logged** — `logout` (`/api/logout`), `dashboard_view`, `trace_view`, `session_view`, `compliance_view` on the matching routes

### Admin

Successful admin mutations, judge and privacy changes included, write to `audit_log` (`AuditAction` in `worker/supabase.ts`). The write is best effort: a failure is swallowed, so a missing row does not prove nothing changed. Frontend: `AdminPage.tsx`, `JudgeSettingsPage.tsx` and `PrivacySettingsPage.tsx`, wrapped by `AdminGuard` (`src/App.tsx`).

- **Staff only, enforced elsewhere** (`/admin/customers*`) — the admin customer view (`StaffGuard`, `src/components/StaffGuard.tsx`) is gated on `session.isStaff`, not `dashboard.admin`, and calls api-gateway's `/v1/admin/orgs*` routes directly, which apply the same home org owner rule themselves and write `admin.org_viewed` to `audit_log` there. This worker serves none of its data. Its one write is the plan change on Billing, `POST /v1/admin/orgs/:id/plan`: it reprices the customer's Stripe subscription, which can charge their card at once, and writes `admin.plan_change_requested`. See CLAUDE.md § Admin customer view.

- **Org-scoped** (`/api/admin/members`) — bound to `session.activeOrgId`, never a client parameter:
  - `GET /api/admin/members` — list members of the active org, each with its `status` (`active`, `invited` or `suspended`; only `active` has access)
  - `POST /api/admin/members/:userId/role` — change membership role (`member.role_change`)
  - `DELETE /api/admin/members/:userId` — remove member (`member.remove`)
  - Granting, changing or removing an `owner` membership requires `owner` or staff
  - `GET /api/admin/keys` — list the caller's own active API keys in the active org, not other members'
  - `POST /api/admin/keys/:keyId/rotate` — rotate one of them (`key.rotate`)
- **Global** (`/api/admin/users`, `/api/admin/roles`, `/api/admin/users/:userId/roles[/:roleId]`) — `user_roles` management (`role.assign`/`role.revoke`); staff only (`requireGlobalAdmin`, `worker/admin-routes.ts`), since `dashboard.admin` is an org-scoped grant. No page reaches these routes today: `AdminPage` shows its global table only to a session with no memberships, which the Worker now refuses

Upstream Supabase failures return a generic message with 500 so schema details never reach the client.

---

## Zod Validation Schemas

The schemas below are in `src/lib/validation/auth-schemas.ts`; judge and privacy payloads have their own files beside it (`judge-config-schemas.ts`, `judge-settings-schemas.ts`, `privacy-schemas.ts`).

| Schema | Validates |
|---|---|
| `PublicUserSchema` | `public.users` rows — lookup by `auth0_id` |
| `OwnUserRowSchema`, `OwnUserRowsSchema` | the caller's own `users` row, as the browser reads it |
| `OrgMembershipRoleSchema`, `OrgMembershipStatusSchema`, `DashboardRoleSchema` | membership role, membership status and derived dashboard role enums |
| `OrgMembershipRowSchema`, `OrgMembershipSummarySchema` | `organization_memberships` rows and their session summary |
| `OrgSwitchRequestSchema` | `POST /api/org/switch` payload |
| `MeResponseSchema` | `/api/me` response (email, roles, permissions, allowedViews; the org fields are still `.optional()` in the schema, though every session now sends them) |
| `ActivityRequestSchema` | `POST /api/activity` payload |
| `AdminMemberRowSchema`, `AdminMemberSchema`, `UpdateMemberRoleRequestSchema` | org-scoped admin payloads |
| `AdminRoleSchema`, `AdminUserRoleRowSchema`, `AdminUserSchema`, `AssignRoleRequestSchema` | global admin payloads |
| `ApiKeySchema`, `RotateKeyResponseSchema` | `/api/admin/keys` rows and the rotated token |

Removed on Auth0 migration: `AuthUserResponseSchema`, `AuthTokenResponseSchema`, `LoginRequestSchema`, `RefreshTokenRequestSchema` — all replaced by Auth0 SDK.

---

## DB State (historical, as of 2026-03-26 Auth0 migration)

- 2 orphaned `public.users` rows deleted (no matching `auth.users`)
- 7 `auth.users`-only accounts provisioned into `public.users`
- `user_profiles.role` column dropped (denormalized, zero non-null rows)
- `auth0_id` column retained — correct name; holds Auth0 subject identifiers (`auth0|...`); backfill verified complete 2026-09-27

## Dev tenant configuration (integration tests and dev Worker)

Moved verbatim from `CLAUDE.md` on 2026-10-06.

- **2026-12-14:** the `password` grant was removed from the dev SPA and from `API Explorer Application` (now `client_credentials` only). The integration setup signs in through `integrity-dev-ropc` (`AUTH0_CLIENT_ID` + `AUTH0_CLIENT_SECRET`), the only app with the grant. The ROPC notes below describe the SPA's former setup.
- Auth0 tenant: **dev** (`dev-njjmghdzm23uy0p7.us.auth0.com`), SPA `integritystudio-dashboard-dev` (`w4KMCpBAhSCnKjRlF7bWAycefJGwetya`). ROPC needs ALL of: `password` in `grant_types`, **`token_endpoint_auth_method: "none"`** (a `null` value makes the token endpoint demand client auth and every secret-less exchange fails `access_denied — Unauthorized` with an EMPTY `user_id` in the `fepft` log — the same generic error this tenant returns for a wrong password, so it is undiagnosable from the error body alone), `skip_consent_for_verifiable_first_party_clients: true` on the API, tenant default directory `Username-Password-Authentication`, and the connection enabled for the client. All set 2026-08-17; before that this suite had never run against the dev tenant. **Browser sign-in to the dev Worker** needs more than ROPC does: `https://quality-metrics-api-dev.alyshia-b38.workers.dev` (+ `/callback`) was added to the client's callbacks, logout URLs, allowed origins and web origins on 2026-10-06 — until then only the two localhost origins were listed and the first browser login there failed with "Callback URL mismatch". The same day **refresh token rotation was enabled on the client** (rotating, expiring, 30 d / 15 d idle, leeway 0): the SPA's `useRefreshTokens` asks for `offline_access`, and Auth0 issues no refresh token to a public client without rotation, so the code exchange failed (`feacft`, "Failed to exchange a Rotating Refresh Token when Refresh Token Rotation is not enabled"; the UI said "Unknown or invalid refresh token"). ROPC never needed either setting, which is why both went unnoticed. *The prior claim here — ROPC enabled on the production SPA `CNfd6xPPr2aLmvNyiearhmaLknAYvtnq` — is stale: that client has no `password` grant today.*
