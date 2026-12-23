/**
 * AUTH-NO-ORG-LEGACY-SESSION — a signed-in user with no org membership is
 * refused, and sign-in never reads their user_roles.
 *
 * The on_user_created trigger gives every new public.users row the
 * provisioned-dashboard-viewer role, so a roles-based fallback once reached every
 * user who had not yet provisioned an org and served them the home org's
 * bare (pre-tenancy) KV keys. These tests drive the real JWT middleware path
 * (a real signed token, Supabase REST stubbed), not ALLOW_TEST_BYPASS, which always
 * carries an org.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import app from '../index.js';
import { jsonResponse } from './support/http.js';
import { MemoryKv } from './support/memory-kv.js';
import { TEST_AUTH0_DOMAIN, createTestIssuer, type TestIssuer } from './support/jwt.js';
import { makeCtx, makeWorkerEnv, membershipRows } from './support/worker-env.js';
import type { OrgMembershipRole } from '../../src/types/auth.js';
import { HttpStatus } from '../../src/lib/http-constants.js';
import { ORG_ID_HEADER } from '../../src/lib/worker-contract.js';

const MOCK_AUTH0_ID = 'auth0|no-org-user';
const APP_USER_ID = 'a0000000-0000-4000-8000-000000000031';
const HOME_ORG_ID = 'a0000000-0000-4000-8000-0000000000aa';
const MEMBER_ORG_ID = 'a0000000-0000-4000-8000-0000000000bb';
const SUSPENDED_ORG_ID = 'a0000000-0000-4000-8000-0000000000cc';
const ERR_NO_ORG = 'No organization membership';
const DASHBOARD_PATH = '/api/dashboard?period=7d';
const BARE_DASHBOARD_KEY = 'dashboard:7d';

// Every /api/* data route the worker serves; the middleware refusal must reach all of them.
const DATA_ROUTES = [
  DASHBOARD_PATH,
  '/api/metrics/relevance/evaluations?period=7d',
  '/api/metrics/relevance',
  '/api/trends/relevance?period=7d',
  '/api/evaluations/trace/trace-1',
  '/api/traces/trace-1',
  '/api/correlations?period=7d',
  '/api/degradation-signals?period=7d',
  '/api/coverage?period=7d',
  '/api/pipeline?period=7d',
  '/api/sessions/session-1',
  '/api/agents',
  '/api/agents/detail/code-reviewer',
  '/api/agents/session-1',
  '/api/compliance/sla?period=7d',
  '/api/compliance/verifications',
  '/api/calibration',
  '/api/routing-telemetry',
];

// The rest of /api/* (all but /api/health): refused by the same middleware branch.
const NON_DATA_ROUTES: Array<[method: string, path: string]> = [
  ['GET', '/api/me'],
  ['POST', '/api/org/switch'],
  ['POST', '/api/logout'],
  ['POST', '/api/activity'],
  ['GET', '/api/admin/members'],
  ['POST', `/api/admin/members/${APP_USER_ID}/role`],
  ['DELETE', `/api/admin/members/${APP_USER_ID}`],
  ['GET', '/api/admin/users'],
  ['GET', '/api/admin/roles'],
  ['POST', `/api/admin/users/${APP_USER_ID}/roles`],
  ['DELETE', `/api/admin/users/${APP_USER_ID}/roles/role-1`],
];

const BARE_PAYLOAD = { overallStatus: 'pre-tenancy', metrics: [] };
const HOME_PAYLOAD = { overallStatus: 'home-org', metrics: [] };
const MEMBER_PAYLOAD = { overallStatus: 'member-org', metrics: [] };

/** The home org's pre-tenancy and scoped dashboards, and the member org's, each distinct. */
function syncedKv(): MemoryKv {
  return new MemoryKv({
    [BARE_DASHBOARD_KEY]: BARE_PAYLOAD,
    [`org:${HOME_ORG_ID}:${BARE_DASHBOARD_KEY}`]: HOME_PAYLOAD,
    [`org:${MEMBER_ORG_ID}:${BARE_DASHBOARD_KEY}`]: MEMBER_PAYLOAD,
  });
}

function makeEnv(overrides?: Partial<Record<string, unknown>>) {
  return makeWorkerEnv({ DASHBOARD: syncedKv(), HOME_ORG_ID, ...overrides });
}

function json(body: unknown): Promise<Response> {
  return Promise.resolve(jsonResponse(body));
}

let tenant: TestIssuer;
let token: string;

function stubSupabase(memberships: unknown[]) {
  vi.stubGlobal('fetch', tenant.serveJwks((url: string) => {
    if (url.includes('/rest/v1/users?')) return json([{ id: APP_USER_ID, email: 'viewer@test.com', default_organization_id: null }]);
    if (url.includes('/rest/v1/organization_memberships?')) return json(memberships);
    return Promise.resolve(new Response(null, { status: HttpStatus.Ok }));
  }));
}

/** Serves `rows` as PostgREST does: a `status=eq.<value>` filter on the request drops the others. */
function stubMembershipsByStatus(rows: Array<{ status: string }>) {
  vi.stubGlobal('fetch', tenant.serveJwks((url: string) => {
    if (url.includes('/rest/v1/users?')) return json([{ id: APP_USER_ID, email: 'viewer@test.com', default_organization_id: SUSPENDED_ORG_ID }]);
    if (url.includes('/rest/v1/organization_memberships?')) {
      const filter = new URL(url).searchParams.get('status');
      return json(rows.filter(({ status }) => filter === null || filter === `eq.${status}`));
    }
    return Promise.resolve(new Response(null, { status: HttpStatus.Ok }));
  }));
}

function membership(status: string, orgId: string, role: OrgMembershipRole = 'owner') {
  return membershipRows(role, orgId).map((row) => ({ ...row, status }));
}

function request(path: string, env = makeEnv(), method = 'GET', headers: Record<string, string> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, { method, headers: { Authorization: `Bearer ${token}`, ...headers } }, env, makeCtx()));
}

beforeAll(async () => {
  tenant = await createTestIssuer(TEST_AUTH0_DOMAIN);
  token = await tenant.sign({ sub: MOCK_AUTH0_ID });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('org scoping: a user with no membership', () => {
  beforeEach(() => stubSupabase([]));

  it.each(DATA_ROUTES)('gets 403 ERR_NO_ORG from %s, not the home org\'s data', async (path) => {
    const res = await request(path);

    expect(res.status).toBe(HttpStatus.Forbidden);
    expect(await res.json()).toEqual({ error: ERR_NO_ORG });
  });

  it.each(NON_DATA_ROUTES)('gets 403 ERR_NO_ORG from %s %s', async (method, path) => {
    const res = await request(path, makeEnv(), method);

    expect(res.status).toBe(HttpStatus.Forbidden);
    expect(await res.json()).toEqual({ error: ERR_NO_ORG });
  });
});

describe('org scoping: a membership that is not active', () => {
  it.each(['suspended', 'invited'])('%s, and the user\'s only one: refused as no membership', async (status) => {
    stubMembershipsByStatus(membership(status, SUSPENDED_ORG_ID));

    const res = await request(DASHBOARD_PATH);

    expect(res.status).toBe(HttpStatus.Forbidden);
    expect(await res.json()).toEqual({ error: ERR_NO_ORG });
  });

  it('is not resolved as the default org, nor listed, beside an active one', async () => {
    stubMembershipsByStatus([...membership('suspended', SUSPENDED_ORG_ID), ...membership('active', MEMBER_ORG_ID)]);

    const res = await request('/api/me');

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toMatchObject({ activeOrg: MEMBER_ORG_ID, memberships: [{ orgId: MEMBER_ORG_ID }] });
  });

  it('cannot be entered by naming its org in X-Org-Id', async () => {
    stubMembershipsByStatus([...membership('suspended', SUSPENDED_ORG_ID), ...membership('active', MEMBER_ORG_ID)]);

    const res = await request(DASHBOARD_PATH, makeEnv(), 'GET', { [ORG_ID_HEADER]: SUSPENDED_ORG_ID });

    expect(res.status).toBe(HttpStatus.Forbidden);
  });
});

describe('org scoping: sessions that keep access', () => {
  it('signs a member in while user_roles is unreadable, without asking for it', async () => {
    const readTables: string[] = [];
    vi.stubGlobal('fetch', tenant.serveJwks((url: string) => {
      const table = new URL(url).pathname.split('/').at(-1) ?? '';
      readTables.push(table);
      if (table === 'users') return json([{ id: APP_USER_ID, email: 'viewer@test.com', default_organization_id: null }]);
      if (table === 'organization_memberships') return json(membership('active', MEMBER_ORG_ID, 'member'));
      return Promise.resolve(new Response(null, { status: HttpStatus.InternalServerError }));
    }));

    const res = await request('/api/me');

    expect(res.status).toBe(HttpStatus.Ok);
    // Clients loaded before the read was dropped reject a payload without `roles`.
    expect(await res.json()).toMatchObject({ activeOrg: MEMBER_ORG_ID, role: 'read', roles: [] });
    expect(readTables).toEqual(['users', 'organization_memberships']);
  });

  it('a member reads the org-prefixed key for their org', async () => {
    stubSupabase([{
      role: 'member',
      organization_id: MEMBER_ORG_ID,
      organizations: { id: MEMBER_ORG_ID, slug: 'member-org', name: 'Member Org' },
    }]);

    const res = await request(DASHBOARD_PATH);

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual(MEMBER_PAYLOAD);
  });
});

describe('staff: active owners of the home org', () => {
  const VIEWED_ORG = { [ORG_ID_HEADER]: MEMBER_ORG_ID };

  it('an active owner is staff, and acts as owner in an org they do not belong to', async () => {
    stubMembershipsByStatus(membership('active', HOME_ORG_ID));

    const res = await request('/api/me', makeEnv(), 'GET', VIEWED_ORG);

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toMatchObject({ activeOrg: MEMBER_ORG_ID, isStaff: true, role: 'owner' });
  });

  it.each(['admin', 'member', 'viewer'] as const)('an active home org %s is not staff', async (role) => {
    stubMembershipsByStatus(membership('active', HOME_ORG_ID, role));

    const me = await request('/api/me');
    const otherOrg = await request('/api/me', makeEnv(), 'GET', VIEWED_ORG);

    expect(await me.json()).toMatchObject({ activeOrg: HOME_ORG_ID, isStaff: false });
    expect(otherOrg.status).toBe(HttpStatus.Forbidden);
  });

  it('a suspended home org owner is not staff', async () => {
    stubMembershipsByStatus([...membership('suspended', HOME_ORG_ID), ...membership('active', MEMBER_ORG_ID)]);

    expect(await (await request('/api/me')).json()).toMatchObject({ activeOrg: MEMBER_ORG_ID, isStaff: false });
  });

  it('the owner of another org is not staff', async () => {
    stubMembershipsByStatus(membership('active', MEMBER_ORG_ID));

    expect(await (await request('/api/me')).json()).toMatchObject({ role: 'owner', isStaff: false });
  });
});
