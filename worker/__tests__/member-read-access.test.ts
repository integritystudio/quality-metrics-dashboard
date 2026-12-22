/**
 * `dashboard.read` is the one read permission: a plain `member`, who holds nothing else, reaches
 * every data route that traces, sessions, agents, pipeline and compliance once gated separately,
 * and still no admin route.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../index.js';
import { jsonResponse } from './support/http.js';
import { serveSignedSession } from './support/signed-session.js';
import { ORG_BINDINGS, makeCtx, makeWorkerEnv, membershipRows } from './support/worker-env.js';
import { HttpStatus } from '../../src/lib/http-constants.js';

const READ_ROUTES = [
  '/api/dashboard?period=7d',
  '/api/traces/trace-1',
  '/api/evaluations/trace/trace-1',
  '/api/sessions/session-1',
  '/api/agents',
  '/api/agents/detail/code-reviewer',
  '/api/agents/session-1',
  '/api/agents/session-1/graph',
  '/api/pipeline?period=7d',
  '/api/compliance/sla?period=7d',
  '/api/compliance/verifications?period=7d',
];

const { fetchMock, authHeaders } = serveSignedSession('auth0|plain-member');

beforeEach(() => {
  fetchMock.mockImplementation((url: string) => {
    if (url.includes('/rest/v1/users?')) return Promise.resolve(jsonResponse([{ id: 'a0000000-0000-4000-8000-000000000041', email: 'member@test.com' }]));
    if (url.includes('/rest/v1/user_roles?')) return Promise.resolve(jsonResponse([]));
    if (url.includes('/rest/v1/organization_memberships?')) return Promise.resolve(jsonResponse(membershipRows('member')));
    return Promise.resolve(new Response(null, { status: HttpStatus.Ok }));
  });
});

function get(path: string) {
  return app.request(path, { headers: authHeaders() }, makeWorkerEnv(ORG_BINDINGS), makeCtx());
}

describe('a plain member', () => {
  // The KV is empty, so a route that lets the member in answers no data: 404, or 200 with an empty body.
  it.each(READ_ROUTES)('passes the permission check on %s', async (path) => {
    expect([HttpStatus.Ok, HttpStatus.NotFound]).toContain((await get(path)).status);
  });

  it('holds dashboard.read and nothing else', async () => {
    expect(await (await get('/api/me')).json()).toMatchObject({ permissions: ['dashboard.read'], allowedViews: [] });
  });

  it('is refused the org admin routes', async () => {
    expect((await get('/api/admin/members')).status).toBe(HttpStatus.Forbidden);
  });
});
