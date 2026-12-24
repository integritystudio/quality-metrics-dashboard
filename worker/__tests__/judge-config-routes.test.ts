/**
 * /api/admin/judge and /api/admin/judge/keys/:vendor: the org's specified judge. Reads come from
 * Supabase `org_judge_configs` and `org_judge_keys`; saves and removals go, signed, to the
 * provisioning receiver, which is the network boundary stood in for here.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import app from '../index.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../../src/lib/http-constants.js';
import { JUDGE_CONFIG_API_PATH, JUDGE_HISTORY_API_PATH, JUDGE_HISTORY_LIMIT, JUDGE_KEY_API_PATH } from '../../src/lib/validation/judge-config-schemas.js';
import { CLIENT_IP_HEADER, RECEIVER_HEADER, signReceiverMessage } from '../receiver-client.js';
import { captureConsoleErrors } from './support/console.js';
import { jsonResponse } from './support/http.js';
import { serveSignedSession } from './support/signed-session.js';
import { withSupabaseAuth } from './support/supabase-auth.js';
import { makeCtx, makeWorkerEnv, membershipRows } from './support/worker-env.js';
import type { OrgMembershipRole } from '../../src/types/auth.js';

const AUTH0_ID = 'auth0|judge-config-admin';
const APP_USER_ID = 'a0000000-0000-4000-8000-0000000000c1';
const ORG_ID = 'b0000000-0000-4000-8000-0000000000c1';
const RECEIVER_URL = 'https://receiver.test';
const SIGNING_KEY_ID = 'dashboard-v1';
const SIGNING_SECRET = 'test-dashboard-signing-secret';
const PROVIDER_KEY = 'sk-ant-org-provider-key';
const MODEL = 'claude-haiku-5-5';
const UPDATED_AT = '2026-11-22T10:00:00.000000+00:00';

type ReceiverCall = { url: string; headers: Headers; body: Record<string, unknown> };

const { fetchMock, authHeaders, bearerToken } = serveSignedSession(AUTH0_ID);

type ServeOptions = {
  membershipRole?: OrgMembershipRole;
  configRows?: unknown[];
  keyRows?: unknown[];
  receiverStatus?: number;
  receiverBody?: unknown;
};

function receiverCall(url: string, init?: RequestInit): ReceiverCall {
  return { url, headers: new Headers(init?.headers), body: JSON.parse(typeof init?.body === 'string' ? init.body : 'null') as Record<string, unknown> };
}

/**
 * Supabase as the auth middleware and the read routes see it, and the receiver answering
 * `receiverStatus`. `configRows` is `org_judge_configs`; `keyRows` is `org_judge_keys`.
 */
function serve({ membershipRole = 'owner', configRows = [], keyRows = [], receiverStatus = HttpStatus.Ok, receiverBody = { ok: true } }: ServeOptions = {}): { receiverCalls: ReceiverCall[]; configReads: string[]; keyReads: string[] } {
  const receiverCalls: ReceiverCall[] = [];
  const configReads: string[] = [];
  const keyReads: string[] = [];
  const caller = { userId: APP_USER_ID, defaultOrgId: ORG_ID, memberships: membershipRows(membershipRole, ORG_ID) };
  fetchMock.mockImplementation(withSupabaseAuth(caller, (url, init) => Promise.resolve(answer(url, init))));
  function answer(url: string, init?: RequestInit): Response {
    if (url.startsWith(RECEIVER_URL)) {
      receiverCalls.push(receiverCall(url, init));
      return jsonResponse(receiverBody, receiverStatus);
    }
    if (url.includes('/rest/v1/org_judge_configs')) {
      configReads.push(decodeURIComponent(url));
      return jsonResponse(configRows);
    }
    if (url.includes('/rest/v1/org_judge_keys')) {
      keyReads.push(decodeURIComponent(url));
      return jsonResponse(keyRows);
    }
    return jsonResponse(null);
  }
  return { receiverCalls, configReads, keyReads };
}

function env(overrides: Record<string, unknown> = {}) {
  return makeWorkerEnv({
    HOME_ORG_ID: ORG_ID,
    PROVISIONING_RECEIVER_URL: RECEIVER_URL,
    PROVISIONING_SIGNING_KEY_ID: SIGNING_KEY_ID,
    PROVISIONING_SIGNING_SECRET: SIGNING_SECRET,
    ...overrides,
  });
}

async function request(method: string, path: string, body?: unknown, bindings = env()): Promise<Response> {
  return app.request(path, {
    method,
    headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: ContentType.Json },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }, bindings, makeCtx());
}

const SAVE = { provider: 'anthropic', model: MODEL, apiKey: PROVIDER_KEY };
const ACTIVE_ROW = { provider: 'anthropic', model: MODEL, updated_at: UPDATED_AT };
const KEY_ROW = { provider: 'anthropic', key_preview: 'sk-...-key', updated_at: UPDATED_AT, last_rejected_at: null };
const GROK_MODEL = 'grok-4.6';
const GROK_ACTIVE_ROW = { ...ACTIVE_ROW, provider: 'grok', model: GROK_MODEL };
const GROK_KEY_ROW = { ...KEY_ROW, provider: 'grok' };

beforeEach(() => {
  serve();
});

describe('signReceiverMessage', () => {
  it('produces lowercase hex HMAC-SHA256 (RFC 4231 test case 2)', async () => {
    expect(await signReceiverMessage('Jefe', 'what do ya want for nothing?')).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  });
});

describe(`GET ${JUDGE_CONFIG_API_PATH}`, () => {
  it('reports no active judge and no keys when both tables are empty', async () => {
    const res = await request('GET', JUDGE_CONFIG_API_PATH);

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual({ active: null, keys: [] });
  });

  it('reports the active model and stored keys, read for the active org only', async () => {
    const { configReads, keyReads } = serve({ configRows: [ACTIVE_ROW], keyRows: [KEY_ROW] });

    const res = await request('GET', JUDGE_CONFIG_API_PATH);

    expect(await res.json()).toEqual({
      active: { vendor: 'anthropic', model: MODEL },
      keys: [{ vendor: 'anthropic', keyPreview: 'sk-...-key', updatedAt: UPDATED_AT, lastRejectedAt: null }],
    });
    expect(configReads).toEqual([expect.stringContaining(`organization_id=eq.${ORG_ID}`)]);
    expect(keyReads).toEqual([expect.stringContaining(`organization_id=eq.${ORG_ID}`)]);
  });

  it('maps the grok provider slug to the x_ai vendor id', async () => {
    serve({ configRows: [GROK_ACTIVE_ROW], keyRows: [GROK_KEY_ROW] });

    const res = await request('GET', JUDGE_CONFIG_API_PATH);

    expect(await res.json()).toMatchObject({ active: { vendor: 'x_ai', model: GROK_MODEL }, keys: [{ vendor: 'x_ai' }] });
  });

  it('reports when the provider last refused a key', async () => {
    serve({ keyRows: [{ ...KEY_ROW, last_rejected_at: UPDATED_AT }] });

    const res = await request('GET', JUDGE_CONFIG_API_PATH);

    expect(await res.json()).toMatchObject({ keys: [{ vendor: 'anthropic', lastRejectedAt: UPDATED_AT }] });
  });

  it('reports keys even when there is no active selection', async () => {
    serve({ keyRows: [KEY_ROW] });

    const res = await request('GET', JUDGE_CONFIG_API_PATH);

    expect(await res.json()).toEqual({ active: null, keys: [{ vendor: 'anthropic', keyPreview: 'sk-...-key', updatedAt: UPDATED_AT, lastRejectedAt: null }] });
  });

  it('refuses a session without dashboard.admin', async () => {
    serve({ membershipRole: 'member' });

    expect((await request('GET', JUDGE_CONFIG_API_PATH)).status).toBe(HttpStatus.Forbidden);
  });
});

describe(`PUT ${JUDGE_CONFIG_API_PATH}`, () => {
  it('forwards the save to the receiver, signed, with the caller\'s token and the active org', async () => {
    const { receiverCalls } = serve({ configRows: [ACTIVE_ROW], keyRows: [KEY_ROW] });

    const res = await request('PUT', JUDGE_CONFIG_API_PATH, SAVE);

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toMatchObject({ active: { model: MODEL }, keys: [{ vendor: 'anthropic' }] });
    expect(receiverCalls).toHaveLength(1);
    const [call] = receiverCalls;
    expect(call?.url).toBe(`${RECEIVER_URL}/inbox`);
    expect(call?.body).toEqual({ action: 'set_judge_config', jwt: bearerToken(), organization_id: ORG_ID, provider: 'anthropic', model: MODEL, api_key: PROVIDER_KEY });
    const timestamp = call?.headers.get(RECEIVER_HEADER.TIMESTAMP) ?? '';
    expect(call?.headers.get(RECEIVER_HEADER.KEY_ID)).toBe(SIGNING_KEY_ID);
    expect(call?.headers.get(RECEIVER_HEADER.SIGNATURE)).toBe(await signReceiverMessage(SIGNING_SECRET, `${timestamp}.${JSON.stringify(call?.body)}`));
  });

  it('forwards the browser\'s address, which a binding call does not carry, and none when there is none', async () => {
    const { receiverCalls } = serve({ configRows: [ACTIVE_ROW], keyRows: [KEY_ROW] });
    const fromBrowser = await app.request(JUDGE_CONFIG_API_PATH, {
      method: 'PUT',
      headers: { ...authHeaders(), [CONTENT_TYPE_HEADER]: ContentType.Json, [CLIENT_IP_HEADER]: '203.0.113.7' },
      body: JSON.stringify(SAVE),
    }, env(), makeCtx());
    await request('PUT', JUDGE_CONFIG_API_PATH, SAVE);

    expect(fromBrowser.status).toBe(HttpStatus.Ok);
    expect(receiverCalls.map(({ headers }) => headers.get(RECEIVER_HEADER.FORWARDED_FOR))).toEqual(['203.0.113.7', null]);
  });

  it('forwards an xAI judge to the receiver as grok', async () => {
    const { receiverCalls } = serve({ configRows: [GROK_ACTIVE_ROW], keyRows: [{ ...GROK_KEY_ROW, key_preview: null }] });

    const res = await request('PUT', JUDGE_CONFIG_API_PATH, { ...SAVE, provider: 'grok', model: GROK_MODEL });

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toMatchObject({ active: { vendor: 'x_ai', model: GROK_MODEL } });
    expect(receiverCalls[0]?.body).toMatchObject({ action: 'set_judge_config', provider: 'grok', model: GROK_MODEL });
  });

  it('never returns the provider key', async () => {
    serve({ configRows: [ACTIVE_ROW], keyRows: [KEY_ROW] });

    const res = await request('PUT', JUDGE_CONFIG_API_PATH, SAVE);

    expect(await res.text()).not.toContain(PROVIDER_KEY);
  });

  it.each([
    ['an unknown provider', { ...SAVE, provider: 'gemini' }],
    ['a model id with spaces', { ...SAVE, model: 'claude haiku' }],
    ['an empty key', { ...SAVE, apiKey: '   ' }],
  ])('rejects %s before calling the receiver', async (_label, body) => {
    const { receiverCalls } = serve();

    expect((await request('PUT', JUDGE_CONFIG_API_PATH, body)).status).toBe(HttpStatus.BadRequest);
    expect(receiverCalls).toEqual([]);
  });

  it.each([
    [HttpStatus.Forbidden, HttpStatus.Forbidden, ''],
    [HttpStatus.ServiceUnavailable, HttpStatus.ServiceUnavailable, ''],
    [HttpStatus.InternalServerError, HttpStatus.BadGateway, '[judge-config] receiver set_judge_config returned 500'],
    [HttpStatus.Unauthorized, HttpStatus.BadGateway, '[judge-config] receiver set_judge_config returned 401'],
  ])('answers a receiver %i with %i, logging "%s"', async (receiverStatus, expected, logged) => {
    const errors = captureConsoleErrors();
    serve({ receiverStatus });

    expect((await request('PUT', JUDGE_CONFIG_API_PATH, SAVE)).status).toBe(expected);
    expect(errors()).toBe(logged);
  });

  it('calls a bound receiver through its service binding, never the global fetch', async () => {
    const { receiverCalls } = serve({ configRows: [ACTIVE_ROW], keyRows: [KEY_ROW] });
    const bound: ReceiverCall[] = [];
    const binding = { fetch: vi.fn((input: string, init?: RequestInit) => {
      bound.push(receiverCall(input, init));
      return Promise.resolve(jsonResponse({ ok: true }));
    }) };

    const res = await request('PUT', JUDGE_CONFIG_API_PATH, SAVE, env({ PROVISIONING_RECEIVER: binding }));

    expect(res.status).toBe(HttpStatus.Ok);
    expect(receiverCalls).toEqual([]);
    expect(bound).toHaveLength(1);
    expect(bound[0]?.url).toBe(`${RECEIVER_URL}/inbox`);
    expect(bound[0]?.body).toMatchObject({ action: 'set_judge_config', organization_id: ORG_ID });
    expect(bound[0]?.headers.get(RECEIVER_HEADER.KEY_ID)).toBe(SIGNING_KEY_ID);
  });

  it('answers 502, logged, when the bound receiver cannot be reached', async () => {
    const errors = captureConsoleErrors();
    const binding = { fetch: vi.fn(() => Promise.reject(new Error('binding down'))) };

    const res = await request('PUT', JUDGE_CONFIG_API_PATH, SAVE, env({ PROVISIONING_RECEIVER: binding }));

    expect(res.status).toBe(HttpStatus.BadGateway);
    expect(errors()).toContain('binding down');
  });

  it('forwards a model change without a key as a save that names no api_key', async () => {
    const { receiverCalls } = serve({ configRows: [ACTIVE_ROW], keyRows: [KEY_ROW] });

    const res = await request('PUT', JUDGE_CONFIG_API_PATH, { provider: 'anthropic', model: 'claude-sonnet-5-5' });

    expect(res.status).toBe(HttpStatus.Ok);
    expect(receiverCalls[0]?.body).toEqual({ action: 'set_judge_config', jwt: bearerToken(), organization_id: ORG_ID, provider: 'anthropic', model: 'claude-sonnet-5-5' });
  });

  it.each([
    ['JUDGE_KEY_MISSING', 'No key is stored for this provider; enter one'],
    ['JUDGE_CONFIG_CONFLICT', 'The judge changed while this was saving; reload and try again'],
    ['JUDGE_KEY_REJECTED', 'The provider refused this key, so it was not saved. Your stored keys and active judge are unchanged. Check that the whole key was copied, that it is still active and that it belongs to this provider, then paste it again.'],
  ])('answers 409 in its own words for the receiver\'s %s', async (code, message) => {
    serve({ receiverStatus: HttpStatus.Conflict, receiverBody: { error: 'receiver wording', code } });

    const res = await request('PUT', JUDGE_CONFIG_API_PATH, { provider: 'anthropic', model: MODEL });

    expect(res.status).toBe(HttpStatus.Conflict);
    expect(await res.json()).toEqual({ error: message });
  });

  it('answers 502 for a receiver 409 it does not know', async () => {
    serve({ receiverStatus: HttpStatus.Conflict, receiverBody: { error: 'no such user', code: 'USER_NOT_FOUND' } });
    const errors = captureConsoleErrors();

    expect((await request('PUT', JUDGE_CONFIG_API_PATH, SAVE)).status).toBe(HttpStatus.BadGateway);
    expect(errors()).toContain('returned 409');
  });

  it('answers 503 and sends nothing when the receiver is not configured', async () => {
    const { receiverCalls } = serve();

    const res = await request('PUT', JUDGE_CONFIG_API_PATH, SAVE, env({ PROVISIONING_SIGNING_SECRET: undefined }));

    expect(res.status).toBe(HttpStatus.ServiceUnavailable);
    expect(receiverCalls).toEqual([]);
  });

  it('refuses a session without dashboard.admin before reading the body', async () => {
    const { receiverCalls } = serve({ membershipRole: 'member' });

    expect((await request('PUT', JUDGE_CONFIG_API_PATH, SAVE)).status).toBe(HttpStatus.Forbidden);
    expect(receiverCalls).toEqual([]);
  });
});

describe('an org admin who is not an owner', () => {
  it.each([
    ['PUT', JUDGE_CONFIG_API_PATH, SAVE],
    ['DELETE', JUDGE_CONFIG_API_PATH, undefined],
    ['PUT', `${JUDGE_KEY_API_PATH}/anthropic`, { apiKey: PROVIDER_KEY }],
    ['DELETE', `${JUDGE_KEY_API_PATH}/anthropic`, undefined],
  ])('may not %s %s, and the receiver is never asked', async (method, path, body) => {
    const { receiverCalls } = serve({ membershipRole: 'admin' });

    const res = await request(method, path, body);

    expect(res.status).toBe(HttpStatus.Forbidden);
    expect(await res.json()).toEqual({ error: 'Only an org owner may change the judge' });
    expect(receiverCalls).toEqual([]);
  });

  it('may read the settings', async () => {
    serve({ membershipRole: 'admin', configRows: [ACTIVE_ROW], keyRows: [KEY_ROW] });

    expect((await request('GET', JUDGE_CONFIG_API_PATH)).status).toBe(HttpStatus.Ok);
  });
});

describe(`GET ${JUDGE_HISTORY_API_PATH}`, () => {
  const ACTOR_ID = 'a0000000-0000-4000-8000-0000000000d1';
  const GONE_ID = 'a0000000-0000-4000-8000-0000000000d2';
  const ACTOR_EMAIL = 'dana@acme.example';
  const row = (over: Record<string, unknown> = {}) => ({ action: 'key_replaced', provider: 'grok', model: null, actor: ACTOR_ID, changed_at: UPDATED_AT, ...over });

  /** `users` holds ACTOR_ID only; `failUsers` fails the read of actors, not the sign-in's own. */
  function serveHistory(membershipRole: OrgMembershipRole, historyRows: unknown, { failUsers = false } = {}): string[] {
    const reads: string[] = [];
    const caller = { userId: APP_USER_ID, defaultOrgId: ORG_ID, memberships: membershipRows(membershipRole, ORG_ID) };
    fetchMock.mockImplementation(withSupabaseAuth(caller, (requested) => {
      const url = decodeURIComponent(requested);
      reads.push(url);
      if (url.includes('/rest/v1/org_judge_config_history')) return Promise.resolve(jsonResponse(historyRows));
      if (failUsers) return Promise.resolve(jsonResponse({ message: 'boom' }, HttpStatus.InternalServerError));
      return Promise.resolve(jsonResponse([{ id: ACTOR_ID, email: ACTOR_EMAIL }]));
    }));
    return reads;
  }

  it.each(['owner', 'admin'] as const)('answers an %s the active org\'s changes, newest first, with who made each', async (role) => {
    const reads = serveHistory(role, [row(), row({ action: 'model_set', model: GROK_MODEL, actor: null }), row({ actor: GONE_ID })]);

    const res = await request('GET', JUDGE_HISTORY_API_PATH);

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual({ changes: [
      { action: 'key_replaced', vendor: 'x_ai', model: null, actor: { id: ACTOR_ID, email: ACTOR_EMAIL }, changedAt: UPDATED_AT },
      { action: 'model_set', vendor: 'x_ai', model: GROK_MODEL, actor: null, changedAt: UPDATED_AT },
      { action: 'key_replaced', vendor: 'x_ai', model: null, actor: { id: GONE_ID, email: null }, changedAt: UPDATED_AT },
    ] });
    const history = reads.find((url) => url.includes('org_judge_config_history'));
    expect(history).toContain(`organization_id=eq.${ORG_ID}`);
    expect(history).toContain('order=changed_at.desc,id.desc');
    expect(history).toContain(`limit=${JUDGE_HISTORY_LIMIT}`);
    expect(history).not.toContain('key_fingerprint');
  });

  it('refuses a member', async () => {
    serveHistory('member', [row()]);

    expect((await request('GET', JUDGE_HISTORY_API_PATH)).status).toBe(HttpStatus.Forbidden);
  });

  it.each([
    ['a row that is not a judge change', [row({ action: 'renamed' })], {}],
    ['a failed read of who made the changes', [row()], { failUsers: true }],
  ])('answers 500 for %s, never a shorter or nameless list', async (_what, rows, options) => {
    captureConsoleErrors();
    serveHistory('owner', rows, options);

    expect((await request('GET', JUDGE_HISTORY_API_PATH)).status).toBe(HttpStatus.InternalServerError);
  });
});

describe(`DELETE ${JUDGE_CONFIG_API_PATH}`, () => {
  it('forwards the clear for the active org and answers 204', async () => {
    const { receiverCalls } = serve();

    const res = await request('DELETE', JUDGE_CONFIG_API_PATH);

    expect(res.status).toBe(HttpStatus.NoContent);
    expect(receiverCalls.map(({ body }) => body)).toEqual([{ action: 'clear_judge_config', jwt: bearerToken(), organization_id: ORG_ID }]);
  });
});

describe(`PUT ${JUDGE_KEY_API_PATH}/:vendor`, () => {
  it('forwards set_judge_key to the receiver with the vendor and key, then returns the refreshed view', async () => {
    const { receiverCalls } = serve({ keyRows: [KEY_ROW] });

    const res = await request('PUT', `${JUDGE_KEY_API_PATH}/anthropic`, { apiKey: PROVIDER_KEY });

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toMatchObject({ active: null, keys: [{ vendor: 'anthropic' }] });
    expect(receiverCalls).toHaveLength(1);
    expect(receiverCalls[0]?.body).toEqual({ action: 'set_judge_key', jwt: bearerToken(), organization_id: ORG_ID, vendor: 'anthropic', api_key: PROVIDER_KEY });
  });

  it('forwards set_judge_key for x_ai vendor', async () => {
    const { receiverCalls } = serve({ keyRows: [{ ...GROK_KEY_ROW, key_preview: null }] });

    await request('PUT', `${JUDGE_KEY_API_PATH}/x_ai`, { apiKey: PROVIDER_KEY });

    expect(receiverCalls[0]?.body).toMatchObject({ action: 'set_judge_key', vendor: 'x_ai' });
  });

  it('refuses an unknown vendor with 400 before calling the receiver', async () => {
    const { receiverCalls } = serve();

    const res = await request('PUT', `${JUDGE_KEY_API_PATH}/gemini`, { apiKey: PROVIDER_KEY });

    expect(res.status).toBe(HttpStatus.BadRequest);
    expect(receiverCalls).toEqual([]);
  });

  it('refuses an empty key with 400 before calling the receiver', async () => {
    const { receiverCalls } = serve();

    const res = await request('PUT', `${JUDGE_KEY_API_PATH}/anthropic`, { apiKey: '   ' });

    expect(res.status).toBe(HttpStatus.BadRequest);
    expect(receiverCalls).toEqual([]);
  });

  it('refuses a session without dashboard.admin', async () => {
    serve({ membershipRole: 'member' });

    expect((await request('PUT', `${JUDGE_KEY_API_PATH}/anthropic`, { apiKey: PROVIDER_KEY })).status).toBe(HttpStatus.Forbidden);
  });
});

describe(`DELETE ${JUDGE_KEY_API_PATH}/:vendor`, () => {
  it('forwards delete_judge_key to the receiver and answers 204', async () => {
    const { receiverCalls } = serve();

    const res = await request('DELETE', `${JUDGE_KEY_API_PATH}/anthropic`);

    expect(res.status).toBe(HttpStatus.NoContent);
    expect(receiverCalls[0]?.body).toEqual({ action: 'delete_judge_key', jwt: bearerToken(), organization_id: ORG_ID, vendor: 'anthropic' });
  });

  it('forwards delete_judge_key for x_ai', async () => {
    const { receiverCalls } = serve();

    await request('DELETE', `${JUDGE_KEY_API_PATH}/x_ai`);

    expect(receiverCalls[0]?.body).toMatchObject({ action: 'delete_judge_key', vendor: 'x_ai' });
  });

  it('refuses an unknown vendor with 400 before calling the receiver', async () => {
    const { receiverCalls } = serve();

    const res = await request('DELETE', `${JUDGE_KEY_API_PATH}/unknown`);

    expect(res.status).toBe(HttpStatus.BadRequest);
    expect(receiverCalls).toEqual([]);
  });

  it('refuses a session without dashboard.admin', async () => {
    serve({ membershipRole: 'member' });

    expect((await request('DELETE', `${JUDGE_KEY_API_PATH}/anthropic`)).status).toBe(HttpStatus.Forbidden);
  });
});
