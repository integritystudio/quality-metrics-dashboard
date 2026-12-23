/**
 * /api/org/privacy: the active org's privacy status, as the parent's KV sync Workflow wrote it to
 * `org:<id>:privacy` (REDACTION-CONTENT-LEVELS step 3), and a category change, which goes, signed,
 * to the provisioning receiver: the network boundary stood in for here. Org admins only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../index.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../../src/lib/http-constants.js';
import { RECEIVER_HEADER, signReceiverMessage } from '../receiver-client.js';
import { orgPrefixedKey } from '../../src/api/aggregates/kv-entry.js';
import { PRIVACY_API_PATH, PRIVACY_CATEGORY_API_PATH, PRIVACY_KV_KEY, type PrivacyStatus } from '../../src/lib/validation/privacy-schemas.js';
import { captureConsoleErrors } from './support/console.js';
import { jsonResponse } from './support/http.js';
import type { FetchLike } from './support/jwt.js';
import { serveSignedSession } from './support/signed-session.js';
import { emptyOk, withSupabaseAuth } from './support/supabase-auth.js';
import { makeCtx, makeWorkerEnv, membershipRows } from './support/worker-env.js';
import type { OrgMembershipRole } from '../../src/types/auth.js';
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

const { fetchMock, authHeaders, bearerToken } = serveSignedSession(AUTH0_ID);

/** The caller holding `role` in the active org; `others` answers what is not the auth middleware's. */
function serve(role: OrgMembershipRole, others?: FetchLike): void {
  fetchMock.mockImplementation(withSupabaseAuth({ userId: APP_USER_ID, defaultOrgId: ORG_ID, memberships: membershipRows(role, ORG_ID) }, others));
}

async function get(kv: MemoryKv): Promise<Response> {
  return app.request(PRIVACY_API_PATH, { headers: authHeaders() },
    makeWorkerEnv({ DASHBOARD: kv, HOME_ORG_ID }), makeCtx());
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
    const errors = captureConsoleErrors();
    const kv = new MemoryKv({ [orgPrefixedKey(ORG_ID, PRIVACY_KV_KEY)]: enveloped({ orgId: ORG_ID }) });

    const res = await get(kv);

    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(errors()).toContain('schema validation failed');
  });
});

describe(`PUT ${PRIVACY_CATEGORY_API_PATH}/:category`, () => {
  const RECEIVER_URL = 'https://receiver.test';
  const SIGNING_KEY_ID = 'dashboard-v1';
  const SIGNING_SECRET = 'test-dashboard-signing-secret';
  const CHANGED: PrivacyStatus = { ...STATUS, disabledCategories: ['email', 'phone'] };
  type ReceiverCall = { headers: Headers; text: string };

  /** `serve(role)` plus the receiver answering `reply`; returns the calls it received. */
  function serveReceiver(status: number, reply: unknown, role: OrgMembershipRole = 'admin'): ReceiverCall[] {
    const calls: ReceiverCall[] = [];
    serve(role, (url, init) => {
      if (!url.startsWith(RECEIVER_URL)) return emptyOk(url, init);
      calls.push({ headers: new Headers(init?.headers), text: init?.body as string });
      return Promise.resolve(jsonResponse(reply, status));
    });
    return calls;
  }

  async function put(kv: MemoryKv, category: string, body: unknown, bindings: Record<string, unknown> = {}): Promise<Response> {
    return app.request(`${PRIVACY_CATEGORY_API_PATH}/${category}`, {
      method: 'PUT',
      headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: ContentType.Json },
      body: JSON.stringify(body),
    }, makeWorkerEnv({
      DASHBOARD: kv, HOME_ORG_ID,
      PROVISIONING_RECEIVER_URL: RECEIVER_URL, PROVISIONING_SIGNING_KEY_ID: SIGNING_KEY_ID, PROVISIONING_SIGNING_SECRET: SIGNING_SECRET, ...bindings,
    }), makeCtx());
  }

  it("sends the active org's change signed with the caller's token, and a reload reads the new status", async () => {
    const calls = serveReceiver(HttpStatus.Ok, { ok: true, changed: true, status: CHANGED });
    const kv = new MemoryKv({ [orgPrefixedKey(ORG_ID, PRIVACY_KV_KEY)]: enveloped(STATUS) });

    const res = await put(kv, 'phone', { redacted: false, organization_id: HOME_ORG_ID });

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual(CHANGED);
    expect(calls).toHaveLength(1);
    const { headers, text } = calls[0] as ReceiverCall;
    expect(JSON.parse(text)).toEqual({ action: 'set_redaction_category', jwt: bearerToken(), organization_id: ORG_ID, category: 'phone', redacted: false });
    expect(headers.get(RECEIVER_HEADER.SIGNATURE)).toBe(await signReceiverMessage(SIGNING_SECRET, `${headers.get(RECEIVER_HEADER.TIMESTAMP)}.${text}`));
    expect(await (await get(kv)).json()).toEqual(CHANGED);
  });

  it.each([[true, 1], [false, 0]])('writes an audit row only for a real change (changed: %s)', async (changed, rows) => {
    serveReceiver(HttpStatus.Ok, { ok: true, changed, status: CHANGED });

    expect((await put(new MemoryKv(), 'phone', { redacted: false })).status).toBe(HttpStatus.Ok);

    const auditWrites = fetchMock.mock.calls.filter(([, init]) => typeof init?.body === 'string' && init.body.includes('privacy.category_off'));
    expect(auditWrites).toHaveLength(rows);
  });

  it('refuses a member who is not an org admin before calling the receiver', async () => {
    const calls = serveReceiver(HttpStatus.Ok, { ok: true, changed: true, status: CHANGED }, 'member');

    const res = await put(new MemoryKv(), 'phone', { redacted: false });

    expect(res.status).toBe(HttpStatus.Forbidden);
    expect(calls).toEqual([]);
  });

  it.each([['secret', { redacted: false }], ['phone', { redacted: 'no' }], ['phone', {}]])('answers 400 for %s with %j and calls nothing', async (category, body) => {
    const calls = serveReceiver(HttpStatus.Ok, { ok: true, changed: true, status: CHANGED });

    const res = await put(new MemoryKv(), category, body);

    expect(res.status).toBe(HttpStatus.BadRequest);
    expect(calls).toEqual([]);
  });

  it.each([
    [HttpStatus.Forbidden, HttpStatus.Forbidden, ''],
    [HttpStatus.TooManyRequests, HttpStatus.TooManyRequests, ''],
    [HttpStatus.ServiceUnavailable, HttpStatus.ServiceUnavailable, ''],
    [HttpStatus.InternalServerError, HttpStatus.BadGateway, '[privacy] receiver set_redaction_category returned 500'],
  ])('maps a receiver %i to %i, never its body, and keeps the stored status, logging "%s"', async (receiverStatus, expected, logged) => {
    const errors = captureConsoleErrors();
    serveReceiver(receiverStatus, { error: 'receiver detail' });
    const kv = new MemoryKv({ [orgPrefixedKey(ORG_ID, PRIVACY_KV_KEY)]: enveloped(STATUS) });

    const res = await put(kv, 'phone', { redacted: false });

    expect(res.status).toBe(expected);
    expect(await res.text()).not.toContain('receiver detail');
    expect(errors()).toBe(logged);
    expect(await (await get(kv)).json()).toEqual(STATUS);
  });

  it("answers 502 and stores nothing when the reply is another org's status", async () => {
    const errors = captureConsoleErrors();
    serveReceiver(HttpStatus.Ok, { ok: true, changed: true, status: { ...CHANGED, orgId: HOME_ORG_ID } });
    const kv = new MemoryKv();

    const res = await put(kv, 'phone', { redacted: false });

    expect(res.status).toBe(HttpStatus.BadGateway);
    expect(errors()).toContain('[privacy] receiver set_redaction_category returned 200');
    expect((await get(kv)).status).toBe(HttpStatus.NotFound);
  });

  it('answers 503 when the receiver is not configured', async () => {
    serveReceiver(HttpStatus.Ok, { ok: true, changed: true, status: CHANGED });

    const res = await put(new MemoryKv(), 'phone', { redacted: false }, { PROVISIONING_RECEIVER_URL: undefined });

    expect(res.status).toBe(HttpStatus.ServiceUnavailable);
  });
});
