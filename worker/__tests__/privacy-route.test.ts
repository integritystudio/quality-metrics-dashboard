/**
 * /api/org/privacy: the active org's privacy status, as the parent's KV sync Workflow wrote it to
 * `org:<id>:privacy` (REDACTION-CONTENT-LEVELS step 3). Org admins only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../index.js';
import { HttpStatus } from '../../src/lib/http-constants.js';
import { orgPrefixedKey } from '../../src/api/aggregates/kv-entry.js';
import { PRIVACY_API_PATH, PRIVACY_KV_KEY, type PrivacyStatus } from '../../src/lib/validation/privacy-schemas.js';
import { serveSignedSession } from './support/signed-session.js';
import { NO_STAFF_USER_IDS, makeCtx, makeWorkerEnv } from './support/worker-env.js';
import { MemoryKv } from './support/memory-kv.js';

const AUTH0_ID = 'auth0|privacy-admin';
const APP_USER_ID = 'a0000000-0000-4000-8000-0000000000e1';
const ORG_ID = 'b0000000-0000-4000-8000-0000000000e1';
const HOME_ORG_ID = 'b0000000-0000-4000-8000-0000000000e2';

const STATUS: PrivacyStatus = {
  orgId: ORG_ID,
  contentLevel: 'metadata',
  description: 'ids, names, counts, durations and outcomes; no free text',
  storesTurnText: false,
  omitsFreeText: true,
  levelSetAt: '2026-12-11T21:13:57.000Z',
  turnContentOptedOut: false,
  rulesetVersion: 8,
  disabledCategories: ['email'],
  disableableCategories: ['email', 'phone', 'ipAddress'],
  changes: [{ setting: 'content_level', oldValue: null, newValue: 'metadata', changedAt: '2026-12-11T21:13:57.000Z', changedBy: 'operator' }],
  levels: [{ level: 'redacted', description: 'text after redaction' }, { level: 'metadata', description: 'no free text' }],
};

const { fetchMock, authHeaders } = serveSignedSession(AUTH0_ID);

const json = (body: unknown, status: number = HttpStatus.Ok): Response => new Response(JSON.stringify(body), { status });

function serve(membershipRole: string): void {
  fetchMock.mockImplementation((input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/rest/v1/users')) return Promise.resolve(json([{ id: APP_USER_ID, email: 'admin@acme.com', default_organization_id: ORG_ID }]));
    if (url.includes('/rest/v1/user_roles')) return Promise.resolve(json([]));
    if (url.includes('/rest/v1/organization_memberships')) {
      return Promise.resolve(json([{ role: membershipRole, organization_id: ORG_ID, organizations: { id: ORG_ID, slug: 'acme', name: 'Acme' } }]));
    }
    return Promise.resolve(json(null));
  });
}

async function get(kv: MemoryKv): Promise<Response> {
  return app.request(PRIVACY_API_PATH, { headers: authHeaders() },
    makeWorkerEnv({ DASHBOARD: kv, HOME_ORG_ID, STAFF_USER_IDS: NO_STAFF_USER_IDS }), makeCtx());
}


/** The schema envelope the KV sync Workflow writes (`KV_SCHEMA_VERSION` 1, as `worker/index.ts` reads it). */
const enveloped = (data: unknown): { v: number; data: unknown } => ({ v: 1, data });

beforeEach(() => {
  serve('admin');
});

describe(`GET ${PRIVACY_API_PATH}`, () => {
  it('answers the active org\'s synced status', async () => {
    const kv = new MemoryKv({ [orgPrefixedKey(ORG_ID, PRIVACY_KV_KEY)]: enveloped(STATUS) });

    const res = await get(kv);

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual(STATUS);
  });

  it('answers 404 before a sync has written the org\'s status, and never another org\'s', async () => {
    const kv = new MemoryKv({
      [orgPrefixedKey(HOME_ORG_ID, PRIVACY_KV_KEY)]: enveloped({ ...STATUS, orgId: HOME_ORG_ID }),
      [PRIVACY_KV_KEY]: enveloped({ ...STATUS, orgId: HOME_ORG_ID }),
    });

    const res = await get(kv);

    expect(res.status).toBe(HttpStatus.NotFound);
  });

  it('refuses a member who is not an org admin', async () => {
    serve('member');
    const kv = new MemoryKv({ [orgPrefixedKey(ORG_ID, PRIVACY_KV_KEY)]: enveloped(STATUS) });

    const res = await get(kv);

    expect(res.status).toBe(HttpStatus.Forbidden);
  });

  it('answers 500 for a stored value that is not a privacy status', async () => {
    const kv = new MemoryKv({ [orgPrefixedKey(ORG_ID, PRIVACY_KV_KEY)]: enveloped({ orgId: ORG_ID }) });

    const res = await get(kv);

    expect(res.status).toBe(HttpStatus.InternalServerError);
  });
});
