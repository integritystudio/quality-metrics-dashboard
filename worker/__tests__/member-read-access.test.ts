/**
 * `dashboard.read` is the one read permission: a plain `member`, who holds nothing else, reaches
 * every data route that traces, sessions, agents, pipeline and compliance once gated separately,
 * and is still refused the org member list.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../index.js';
import { DATA_ROUTES } from './support/api-routes.js';
import { serveSignedSession } from './support/signed-session.js';
import { withSupabaseAuth } from './support/supabase-auth.js';
import { ORG_BINDINGS, makeCtx, makeWorkerEnv, membershipRows } from './support/worker-env.js';
import { HttpStatus } from '../../src/lib/http-constants.js';

const MEMBER_ID = 'a0000000-0000-4000-8000-000000000041';

const { fetchMock, authHeaders } = serveSignedSession('auth0|plain-member');

beforeEach(() => {
  fetchMock.mockImplementation(withSupabaseAuth({ userId: MEMBER_ID, memberships: membershipRows('member') }));
});

function get(path: string) {
  return app.request(path, { headers: authHeaders() }, makeWorkerEnv(ORG_BINDINGS), makeCtx());
}

describe('a plain member', () => {
  // The KV is empty, so a route that lets the member in answers no data: 404, or 200 with an empty body.
  it.each(DATA_ROUTES)('passes the permission check on %s', async (path) => {
    const { status } = await get(path);
    expect([HttpStatus.Ok, HttpStatus.NotFound]).toContain(status);
  });

  it('holds dashboard.read and nothing else', async () => {
    const res = await get('/api/me');
    expect(await res.json()).toMatchObject({ permissions: ['dashboard.read'], allowedViews: [] });
  });

  it('is refused the org member list', async () => {
    const { status } = await get('/api/admin/members');
    expect(status).toBe(HttpStatus.Forbidden);
  });
});
