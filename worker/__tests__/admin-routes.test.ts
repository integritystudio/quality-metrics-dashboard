/**
 * Admin API route tests — GET/POST/DELETE /api/admin/*
 *
 * Tests permission enforcement and basic request validation for the staff-only global routes.
 * Staff tests use withAdminAuth() to compose fetch mocks: auth middleware calls
 * are handled by the helper layer; route-specific calls are handled by the test.
 * Non-staff tests use mockOrgOwnerAuthSequence: an org owner holds dashboard.admin in their
 * own org and must still be refused.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import app from '../index.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../../src/lib/http-constants.js';
import { serveSignedSession, type FetchMock } from './support/signed-session.js';
import { ORG_ID_HEADER } from '../../src/lib/worker-contract.js';
import { ORG_BINDINGS, TEST_MEMBER_ORG_ID, makeCtx, makeWorkerEnv, membershipRows, staffMembershipRows } from './support/worker-env.js';

const MOCK_AUTH0_ID = 'auth0|test-admin-user';
const MOCK_APP_USER_ID = 'a0000000-0000-4000-8000-000000000002';

const staffEnv = () => makeWorkerEnv(ORG_BINDINGS);
const orgOwnerEnv = () => makeWorkerEnv(ORG_BINDINGS);

const VALID_USER_UUID = 'b1111111-1111-4111-8111-111111111111';
const VALID_ROLE_UUID = 'c2222222-2222-4222-8222-222222222222';
const VALID_KEY_UUID = 'd3333333-3333-4333-8333-333333333333';

/**
 * Wraps a route-level fetch handler with auth middleware responses.
 * The auth middleware makes 3 Supabase calls (the token is verified against the served JWKS first):
 *   1. GET /rest/v1/users?auth0_id=eq.{auth0Id}&limit=1 — resolve appUserId
 *   2. GET /rest/v1/user_roles?select=roles(name,permissions)&... — load role names
 *   3. GET /rest/v1/organization_memberships?... — owner of the home org, which makes the caller staff
 * This helper intercepts those by URL pattern and delegates everything else
 * to the provided routeHandler.
 */
function withAdminAuth(
  routeHandler: (url: string, init?: RequestInit) => Promise<Response>,
): (url: string, init?: RequestInit) => Promise<Response> {
  return (url: string, init?: RequestInit) => {
    // Auth user lookup: has auth0_id= and limit=1
    if (url.includes('/rest/v1/users') && url.includes('auth0_id=') && url.includes('limit=1')) {
      return Promise.resolve(new Response(JSON.stringify([{ id: MOCK_APP_USER_ID, email: 'admin@test.com' }]), { status: HttpStatus.Ok }));
    }
    // Auth roles: has roles(name,permissions)
    if (url.includes('/rest/v1/user_roles') && decodeURIComponent(url).includes('roles(name,permissions)')) {
      return Promise.resolve(new Response(JSON.stringify([{ roles: { name: 'admin', permissions: [] } }]), { status: HttpStatus.Ok }));
    }
    if (url.includes('/rest/v1/organization_memberships')) {
      return Promise.resolve(new Response(JSON.stringify(staffMembershipRows()), { status: HttpStatus.Ok }));
    }
    return routeHandler(url, init);
  };
}

/** Mock a non-staff auth sequence: the owner of their own org. */
function mockOrgOwnerAuthSequence(fetchMock: FetchMock) {
  fetchMock.mockImplementation((url: string) => {
    if (url.includes('/rest/v1/users') && url.includes('auth0_id=')) {
      return Promise.resolve(
        new Response(JSON.stringify([{ id: MOCK_APP_USER_ID, email: 'owner@test.com' }]), { status: HttpStatus.Ok }),
      );
    }
    if (url.includes('/rest/v1/user_roles')) {
      return Promise.resolve(
        new Response(JSON.stringify([{ roles: { name: 'admin', permissions: ['dashboard.admin'] } }]), { status: HttpStatus.Ok }),
      );
    }
    if (url.includes('/rest/v1/organization_memberships')) {
      return Promise.resolve(new Response(JSON.stringify(membershipRows('owner')), { status: HttpStatus.Ok }));
    }
    return Promise.resolve(new Response(null, { status: HttpStatus.Ok }));
  });
}


const { fetchMock, authHeaders } = serveSignedSession(MOCK_AUTH0_ID);

beforeEach(() => {
  // Default: staff auth succeeds; route handler returns 200 for unmatched calls.
  fetchMock.mockImplementation(withAdminAuth(() => Promise.resolve(new Response(null, { status: HttpStatus.Ok }))));
});

// ─── Authentication (every /api/admin/* route) ─────────────────────────────────

/**
 * Pins the wiring, not the guards: registerAdminRoutes is exported, so nothing in the type
 * system stops a caller mounting these routes on an app without the /api/* authenticate
 * middleware. An unauthenticated request must be refused before any handler runs.
 */
const ADMIN_ROUTES: ReadonlyArray<readonly [method: string, path: string]> = [
  ['GET', '/api/admin/members'],
  ['POST', `/api/admin/members/${VALID_USER_UUID}/role`],
  ['DELETE', `/api/admin/members/${VALID_USER_UUID}`],
  ['GET', '/api/admin/users'],
  ['GET', '/api/admin/roles'],
  ['POST', `/api/admin/users/${VALID_USER_UUID}/roles`],
  ['DELETE', `/api/admin/users/${VALID_USER_UUID}/roles/${VALID_ROLE_UUID}`],
  ['GET', '/api/admin/keys'],
  ['POST', `/api/admin/keys/${VALID_KEY_UUID}/rotate`],
];

describe.each(ADMIN_ROUTES)('%s %s', (method, path) => {
  it('returns 401 without a bearer token', async () => {
    const res = await app.request(path, { method }, makeWorkerEnv());
    expect(res.status).toBe(HttpStatus.Unauthorized);
    // No Supabase call may precede the refusal.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── GET /api/admin/members ────────────────────────────────────────────────────

describe('GET /api/admin/members', () => {
  it('lists every membership of the org with its status, active or not', async () => {
    const statuses = ['active', 'invited', 'suspended'];
    const rows = statuses.map((status, i) => {
      const id = `f0000000-0000-4000-8000-00000000000${i}`;
      return { user_id: id, role: 'member', status, users: { id, email: `${status}@test.com` } };
    });
    const authenticated = withAdminAuth(() => Promise.resolve(new Response(null, { status: HttpStatus.Ok })));
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const select = url.includes('/rest/v1/organization_memberships') ? new URL(url).searchParams.get('select') : null;
      // Rows carry only the columns asked for, as PostgREST answers.
      if (!select?.includes('users(id,email)')) return authenticated(url, init);
      const answered = select.split(',').includes('status') ? rows : rows.map(({ status: _status, ...row }) => row);
      return Promise.resolve(new Response(JSON.stringify(answered), { status: HttpStatus.Ok }));
    });

    const res = await app.request('/api/admin/members', { headers: authHeaders() }, staffEnv());

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual(rows.map(({ user_id, status }) => ({
      userId: user_id, email: `${status}@test.com`, status, membershipRole: 'member', dashboardRole: 'read',
    })));
  });
});

// ─── Owner changes ────────────────────────────────────────────────────────────

describe('changing an org owner', () => {
  const MEMBER_PATH = `/api/admin/members/${VALID_USER_UUID}`;

  /** The caller's own memberships are `callerRows`; the target is an owner of the org being acted on. */
  function targetIsOwner(callerRows: unknown[]) {
    const authenticated = withAdminAuth(() => Promise.resolve(new Response(null, { status: HttpStatus.Ok })));
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.includes('/rest/v1/organization_memberships')) return authenticated(url, init);
      if (init?.method === 'PATCH' || init?.method === 'DELETE') return Promise.resolve(new Response(null, { status: HttpStatus.NoContent }));
      const isTarget = new URL(url).searchParams.get('user_id') === `eq.${VALID_USER_UUID}`;
      return Promise.resolve(new Response(JSON.stringify(isTarget ? [{ role: 'owner' }] : callerRows), { status: HttpStatus.Ok }));
    });
  }

  const demote = () => app.request(`${MEMBER_PATH}/role`, {
    method: 'POST',
    headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: ContentType.Json, [ORG_ID_HEADER]: TEST_MEMBER_ORG_ID },
    body: JSON.stringify({ membershipRole: 'member' }),
  }, staffEnv(), makeCtx());
  const remove = () => app.request(MEMBER_PATH, {
    method: 'DELETE', headers: { ...authHeaders(), [ORG_ID_HEADER]: TEST_MEMBER_ORG_ID },
  }, staffEnv(), makeCtx());

  it.each([['demote', demote], ['remove', remove]] as const)('a home org owner may %s an owner of any org', async (_name, act) => {
    targetIsOwner(staffMembershipRows());

    expect((await act()).status).toBe(HttpStatus.NoContent);
  });

  it.each([['demote', demote], ['remove', remove]] as const)('an admin of the org may not %s its owner', async (_name, act) => {
    targetIsOwner(membershipRows('admin'));

    expect((await act()).status).toBe(HttpStatus.Forbidden);
  });
});

// ─── GET /api/admin/users ──────────────────────────────────────────────────────

describe('GET /api/admin/users', () => {
  it('returns 403 for a non-staff org owner', async () => {
    mockOrgOwnerAuthSequence(fetchMock);

    const res = await app.request(
      '/api/admin/users',
      { headers: authHeaders() },
      orgOwnerEnv(),
    );
    expect(res.status).toBe(HttpStatus.Forbidden);
  });

  it('returns 200 with user list for a staff user', async () => {
    const mockUsers = [
      { id: VALID_USER_UUID, email: 'user@test.com', created_at: '2026-03-26T05:56:23.812873+00:00' }, // PostgREST format
    ];
    const mockRoleRows = [
      { user_id: VALID_USER_UUID, role_id: VALID_ROLE_UUID, roles: { id: VALID_ROLE_UUID, name: 'auditor' } },
    ];

    fetchMock.mockImplementation(withAdminAuth((url) => {
      // Admin route fetches all users (order=created_at.desc) and role assignments (user_id,role_id)
      if (url.includes('/rest/v1/users')) {
        return Promise.resolve(new Response(JSON.stringify(mockUsers), { status: HttpStatus.Ok }));
      }
      if (url.includes('/rest/v1/user_roles')) {
        return Promise.resolve(new Response(JSON.stringify(mockRoleRows), { status: HttpStatus.Ok }));
      }
      return Promise.resolve(new Response(null, { status: HttpStatus.Ok }));
    }));

    const res = await app.request(
      '/api/admin/users',
      { headers: authHeaders() },
      staffEnv(),
    );
    expect(res.status).toBe(HttpStatus.Ok);
    const data = await res.json();
    expect(Array.isArray(data)).toBe(true);
    // The route drops any row that fails AdminUserSchema, so an empty array is the failure mode.
    expect(data).toEqual([expect.objectContaining({ id: VALID_USER_UUID })]);
  });
});

// ─── GET /api/admin/roles ──────────────────────────────────────────────────────

describe('GET /api/admin/roles', () => {
  it('returns 403 for a non-staff org owner', async () => {
    mockOrgOwnerAuthSequence(fetchMock);

    const res = await app.request(
      '/api/admin/roles',
      { headers: authHeaders() },
      orgOwnerEnv(),
    );
    expect(res.status).toBe(HttpStatus.Forbidden);
  });

  it('returns 200 with roles list for a staff user', async () => {
    const mockRoles = [
      { id: VALID_ROLE_UUID, name: 'auditor', permissions: ['dashboard.read', 'dashboard.auditor'] },
    ];

    fetchMock.mockImplementation(withAdminAuth((url) => {
      if (url.includes('/rest/v1/roles')) {
        return Promise.resolve(new Response(JSON.stringify(mockRoles), { status: HttpStatus.Ok }));
      }
      return Promise.resolve(new Response(null, { status: HttpStatus.Ok }));
    }));

    const res = await app.request(
      '/api/admin/roles',
      { headers: authHeaders() },
      staffEnv(),
    );
    expect(res.status).toBe(HttpStatus.Ok);
    const data = await res.json();
    expect(Array.isArray(data)).toBe(true);
    expect(data).toHaveLength(1);
  });

  it('returns its own 500 when Supabase is unreachable', async () => {
    fetchMock.mockImplementation(withAdminAuth(() => Promise.reject(new TypeError('Network connection lost.'))));

    const res = await app.request('/api/admin/roles', { headers: authHeaders() }, staffEnv());
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(await res.json()).toEqual({ error: 'Failed to fetch roles' });
  });
});

// ─── POST /api/admin/users/:userId/roles ──────────────────────────────────────

describe('POST /api/admin/users/:userId/roles', () => {
  it('returns 400 for invalid (non-UUID) userId', async () => {
    const res = await app.request(
      '/api/admin/users/not-a-uuid/roles',
      {
        method: 'POST',
        headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: ContentType.Json },
        body: JSON.stringify({ role_id: VALID_ROLE_UUID }),
      },
      staffEnv(),
    );
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 400 for invalid request body (missing role_id)', async () => {
    const res = await app.request(
      `/api/admin/users/${VALID_USER_UUID}/roles`,
      {
        method: 'POST',
        headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: ContentType.Json },
        body: JSON.stringify({}),
      },
      staffEnv(),
    );
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 204 on successful role assignment', async () => {
    fetchMock.mockImplementation(withAdminAuth((url, init) => {
      // Route handler POSTs to user_roles with no query params
      if (url.includes('/rest/v1/user_roles') && init?.method === 'POST') {
        return Promise.resolve(new Response(null, { status: HttpStatus.Created }));
      }
      return Promise.resolve(new Response(null, { status: HttpStatus.Ok }));
    }));

    const res = await app.request(
      `/api/admin/users/${VALID_USER_UUID}/roles`,
      {
        method: 'POST',
        headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: ContentType.Json },
        body: JSON.stringify({ role_id: VALID_ROLE_UUID }),
      },
      staffEnv(),
      makeCtx(),
    );
    expect(res.status).toBe(HttpStatus.NoContent);
  });

  it('returns 403 for a non-staff org owner', async () => {
    mockOrgOwnerAuthSequence(fetchMock);

    const res = await app.request(
      `/api/admin/users/${VALID_USER_UUID}/roles`,
      {
        method: 'POST',
        headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: ContentType.Json },
        body: JSON.stringify({ role_id: VALID_ROLE_UUID }),
      },
      orgOwnerEnv(),
    );
    expect(res.status).toBe(HttpStatus.Forbidden);
  });
});

// ─── DELETE /api/admin/users/:userId/roles/:roleId ────────────────────────────

describe('DELETE /api/admin/users/:userId/roles/:roleId', () => {
  it('returns 400 for invalid userId', async () => {
    const res = await app.request(
      `/api/admin/users/bad-id/roles/${VALID_ROLE_UUID}`,
      { method: 'DELETE', headers: authHeaders() },
      staffEnv(),
    );
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 400 for invalid roleId', async () => {
    const res = await app.request(
      `/api/admin/users/${VALID_USER_UUID}/roles/bad-role-id`,
      { method: 'DELETE', headers: authHeaders() },
      staffEnv(),
    );
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 204 on successful role revocation', async () => {
    fetchMock.mockImplementation(withAdminAuth((url, init) => {
      // Route handler DELETEs from user_roles with user_id/role_id params
      if (url.includes('/rest/v1/user_roles') && init?.method === 'DELETE') {
        return Promise.resolve(new Response(null, { status: HttpStatus.Ok }));
      }
      return Promise.resolve(new Response(null, { status: HttpStatus.Ok }));
    }));

    const res = await app.request(
      `/api/admin/users/${VALID_USER_UUID}/roles/${VALID_ROLE_UUID}`,
      { method: 'DELETE', headers: authHeaders() },
      staffEnv(),
      makeCtx(),
    );
    expect(res.status).toBe(HttpStatus.NoContent);
  });

  it('returns 403 for a non-staff org owner', async () => {
    mockOrgOwnerAuthSequence(fetchMock);

    const res = await app.request(
      `/api/admin/users/${VALID_USER_UUID}/roles/${VALID_ROLE_UUID}`,
      { method: 'DELETE', headers: authHeaders() },
      orgOwnerEnv(),
    );
    expect(res.status).toBe(HttpStatus.Forbidden);
  });
});
