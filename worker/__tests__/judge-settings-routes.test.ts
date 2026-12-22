/**
 * /api/org/judge-settings: the active org's judge prompt setting, read and written in Supabase
 * `org_judge_settings`, which is the network boundary stood in for here.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../index.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../../src/lib/http-constants.js';
import { JUDGE_SETTINGS_API_PATH } from '../../src/lib/validation/judge-settings-schemas.js';
import { serveSignedSession } from './support/signed-session.js';
import { NO_STAFF_USER_IDS, makeCtx, makeWorkerEnv } from './support/worker-env.js';

const AUTH0_ID = 'auth0|judge-settings-member';
const APP_USER_ID = 'a0000000-0000-4000-8000-0000000000d1';
const ORG_ID = 'b0000000-0000-4000-8000-0000000000d1';
const SETTINGS_PATH = '/rest/v1/org_judge_settings';

type Write = { method: string; url: string; body: unknown };

const { fetchMock, authHeaders } = serveSignedSession(AUTH0_ID);

const json = (body: unknown, status: number = HttpStatus.Ok): Response => new Response(JSON.stringify(body), { status });

type ServeOptions = { membershipRole?: string; settingsRows?: unknown[]; settingsStatus?: number };

function serve({ membershipRole = 'member', settingsRows = [], settingsStatus = HttpStatus.Ok }: ServeOptions = {}): { writes: Write[]; reads: string[] } {
  const writes: Write[] = [];
  const reads: string[] = [];
  fetchMock.mockImplementation((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? 'GET';
    if (url.includes('/rest/v1/users')) return Promise.resolve(json([{ id: APP_USER_ID, email: 'member@acme.com', default_organization_id: ORG_ID }]));
    if (url.includes('/rest/v1/user_roles')) return Promise.resolve(json([]));
    if (url.includes('/rest/v1/organization_memberships')) {
      return Promise.resolve(json([{ role: membershipRole, organization_id: ORG_ID, organizations: { id: ORG_ID, slug: 'acme', name: 'Acme' } }]));
    }
    if (url.includes(SETTINGS_PATH)) return Promise.resolve(settingsAnswer(url, method, init));
    return Promise.resolve(json(null));
  });
  /** `org_judge_settings`: a read answers `settingsRows`, a write is recorded; `settingsStatus` other than 200 fails both. */
  function settingsAnswer(url: string, method: string, init: RequestInit | undefined): Response {
    if (settingsStatus !== HttpStatus.Ok) return json({ message: 'relation detail' }, settingsStatus);
    if (method === 'GET') {
      reads.push(decodeURIComponent(url));
      return json(settingsRows);
    }
    writes.push({ method, url: decodeURIComponent(url), body: JSON.parse(typeof init?.body === 'string' ? init.body : 'null') as unknown });
    return json(null, HttpStatus.Created);
  }
  return { writes, reads };
}

async function request(method: string, body?: unknown): Promise<Response> {
  return app.request(JUDGE_SETTINGS_API_PATH, {
    method,
    headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: ContentType.Json },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }, makeWorkerEnv({ HOME_ORG_ID: ORG_ID, STAFF_USER_IDS: NO_STAFF_USER_IDS }), makeCtx());
}

beforeEach(() => {
  serve();
});

describe(`GET ${JUDGE_SETTINGS_API_PATH}`, () => {
  it('reads public prompts for an org that stored no setting', async () => {
    const res = await request('GET');

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual({ promptsPrivate: false });
  });

  it('reads the stored setting, for the active org only', async () => {
    const { reads } = serve({ settingsRows: [{ prompts_private: true }] });

    const res = await request('GET');

    expect(await res.json()).toEqual({ promptsPrivate: true });
    expect(reads).toEqual([expect.stringContaining(`organization_id=eq.${ORG_ID}`)]);
  });

  it('answers 500, never the default, when the read fails', async () => {
    serve({ settingsStatus: HttpStatus.InternalServerError });

    const res = await request('GET');

    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(await res.text()).not.toContain('relation detail');
  });
});

describe(`PUT ${JUDGE_SETTINGS_API_PATH}`, () => {
  it.each(['admin', 'owner'])('lets a %s of the active org (dashboard.admin) set it, written for that org and by that user', async (membershipRole) => {
    const { writes } = serve({ membershipRole });

    const res = await request('PUT', { promptsPrivate: true });

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual({ promptsPrivate: true });
    const [settingsWrite, ...rest] = writes.filter(({ url }) => url.includes(SETTINGS_PATH));
    expect(rest).toEqual([]);
    expect(settingsWrite?.url).toContain('on_conflict=organization_id');
    expect(settingsWrite?.body).toMatchObject({ organization_id: ORG_ID, prompts_private: true, updated_by: APP_USER_ID });
  });

  it.each(['member', 'viewer'])('refuses a %s, who holds no dashboard.admin, and writes nothing', async (membershipRole) => {
    const { writes } = serve({ membershipRole });

    const res = await request('PUT', { promptsPrivate: true });

    expect(res.status).toBe(HttpStatus.Forbidden);
    expect(writes).toEqual([]);
  });

  it('still lets a member read it', async () => {
    serve({ membershipRole: 'member', settingsRows: [{ prompts_private: true }] });

    const res = await request('GET');

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual({ promptsPrivate: true });
  });

  it('refuses a body that is not a setting, and writes nothing', async () => {
    const { writes } = serve({ membershipRole: 'admin' });

    const res = await request('PUT', { promptsPrivate: 'yes' });

    expect(res.status).toBe(HttpStatus.BadRequest);
    expect(writes).toEqual([]);
  });

  it('answers 500 when the write fails', async () => {
    serve({ membershipRole: 'admin', settingsStatus: HttpStatus.InternalServerError });

    const res = await request('PUT', { promptsPrivate: true });

    expect(res.status).toBe(HttpStatus.InternalServerError);
  });
});
