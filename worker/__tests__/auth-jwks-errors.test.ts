/**
 * 401 versus 503 when token verification fails.
 *
 * The client never retries a 401 and does retry a 503, so an error that means "Auth0 is
 * unreachable" must not come back as 401. Each case drives real jose against a served key set:
 * a token Auth0 did not issue, or one that has lapsed, is 401; a JWKS endpoint that answers
 * 5xx, garbage, nothing or too late is 503.
 * The same split holds for the Supabase reads that follow: a failed read is 503, a missing
 * user row is 401.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { SignJWT } from 'jose';
import app from '../index.js';
import { captureConsoleErrors } from './support/console.js';
import { jsonResponse } from './support/http.js';
import { TEST_AUTH0_DOMAIN, createTestIssuer, jwksUrlFor, type FetchLike, type TestIssuer } from './support/jwt.js';
import { withSupabaseAuth } from './support/supabase-auth.js';
import { ORG_BINDINGS, makeCtx, makeWorkerEnv } from './support/worker-env.js';
import { HttpStatus } from '../../src/lib/http-constants.js';

const HMAC_SECRET_BYTES = 32;

/** A second tenant whose JWKS endpoint each upstream case breaks; a failed fetch is never cached. */
const UNREACHABLE_DOMAIN = 'unreachable.us.auth0.com';
const AUTH0_ID = 'auth0|u';

function noUpstream(): Promise<Response> {
  return Promise.reject(new TypeError('unexpected request'));
}

let tenant: TestIssuer;
let unreachable: TestIssuer;

async function getMe(token: string, env = makeWorkerEnv()): Promise<Response> {
  return app.request('/api/me', { headers: { Authorization: `Bearer ${token}` } }, env, makeCtx());
}

beforeAll(async () => {
  [tenant, unreachable] = await Promise.all([createTestIssuer(TEST_AUTH0_DOMAIN), createTestIssuer(UNREACHABLE_DOMAIN)]);
});

beforeEach(() => {
  vi.stubGlobal('fetch', tenant.serveJwks(noUpstream));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('token rejections are 401', () => {
  it.each<[string, () => Promise<string>]>([
    ['expired', () => tenant.sign({ sub: AUTH0_ID, expiresAt: '1m ago' })],
    ['wrong issuer', () => tenant.sign({ sub: AUTH0_ID, issuer: 'https://evil.example/' })],
    ['wrong audience', () => tenant.sign({ sub: AUTH0_ID, audience: 'https://other.api.dev' })],
    ['bad signature', async () => (await createTestIssuer(TEST_AUTH0_DOMAIN, { kid: tenant.kid })).sign({ sub: AUTH0_ID })],
    ['unknown kid', async () => (await createTestIssuer(TEST_AUTH0_DOMAIN)).sign({ sub: AUTH0_ID })],
    ['malformed JWS', () => Promise.resolve('not.a.jwt')],
    ['payload that is not a claims set', () => tenant.signPayload('[]')],
    ['symmetric alg', () => new SignJWT({ sub: AUTH0_ID }).setProtectedHeader({ alg: 'HS256', kid: tenant.kid }).sign(new Uint8Array(HMAC_SECRET_BYTES))],
    ['a verified token without a subject', () => tenant.sign()],
  ])('%s', async (_label, mint) => {
    expect((await getMe(await mint())).status).toBe(HttpStatus.Unauthorized);
  });
});

describe('upstream failures are 503', () => {
  const jwksUrl = jwksUrlFor(UNREACHABLE_DOMAIN);

  it.each<[string, () => Promise<Response>]>([
    ['JWKS timeout', () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))],
    ['non-200 JWKS response', () => Promise.resolve(new Response('upstream', { status: HttpStatus.BadGateway }))],
    ['unparseable JWKS', () => Promise.resolve(new Response('<html>', { status: HttpStatus.Ok }))],
    ['JWKS that is not a key set', () => Promise.resolve(jsonResponse({ keys: 'none' }))],
    ['network failure', () => Promise.reject(new TypeError('Network connection lost.'))],
  ])('%s', async (_label, answerJwks) => {
    vi.stubGlobal('fetch', (url: string) => (url === jwksUrl ? answerJwks() : noUpstream()));
    const errors = captureConsoleErrors();

    const res = await getMe(await unreachable.sign({ sub: AUTH0_ID }), makeWorkerEnv({ AUTH0_DOMAIN: UNREACHABLE_DOMAIN }));

    expect(res.status).toBe(HttpStatus.ServiceUnavailable);
    expect(errors()).toContain('JWKS fetch failed');
  });
});

// Auth review F2, error-and-limit-handling.md step 9: jose skips the `aud` check when given no
// audience, so an unset AUTH0_AUDIENCE must refuse every token rather than accept any the tenant issued.
describe('an unset AUTH0_AUDIENCE refuses every token', () => {
  it.each<[string, () => Promise<string>]>([
    ['a token for this API', () => tenant.sign({ sub: AUTH0_ID })],
    ['a token the tenant issued for another API', () => tenant.sign({ sub: AUTH0_ID, audience: 'https://other.api.dev' })],
  ])('answers 503 to %s, and fetches no key set', async (_label, mint) => {
    const fetchMock = vi.fn(noUpstream);
    vi.stubGlobal('fetch', fetchMock);
    const errors = captureConsoleErrors();

    const res = await getMe(await mint(), makeWorkerEnv({ AUTH0_AUDIENCE: '' }));

    expect(res.status).toBe(HttpStatus.ServiceUnavailable);
    expect(await res.json()).toEqual({ error: 'Authentication is not configured' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errors()).toContain('AUTH0_AUDIENCE is not set');
  });
});

describe('Supabase reads during auth', () => {
  const APP_USER_ID = 'a0000000-0000-4000-8000-000000000051';

  async function status(fetchImpl: FetchLike): Promise<number> {
    vi.stubGlobal('fetch', tenant.serveJwks(fetchImpl));
    return (await getMe(await tenant.sign({ sub: AUTH0_ID }), makeWorkerEnv(ORG_BINDINGS))).status;
  }

  it.each<[string, FetchLike]>([
    ['cannot connect', () => Promise.reject(new TypeError('Network connection lost.'))],
    ['answers 500', () => Promise.resolve(jsonResponse({ message: 'upstream' }, HttpStatus.InternalServerError))],
  ])('503 when the user lookup %s', async (_label, lookUpUser) => {
    const errors = captureConsoleErrors();

    expect(await status(lookUpUser)).toBe(HttpStatus.ServiceUnavailable);
    expect(errors()).toContain('user lookup failed');
  });

  it('401 when the user has no app record', async () => {
    expect(await status(() => Promise.resolve(jsonResponse([])))).toBe(HttpStatus.Unauthorized);
  });

  it('503 when the membership read fails, rather than a session with no orgs', async () => {
    const signedIn = withSupabaseAuth({ userId: APP_USER_ID, memberships: [] });
    const errors = captureConsoleErrors();

    expect(await status((url, init) => (url.includes('/rest/v1/organization_memberships')
      ? Promise.reject(new TypeError('Network connection lost.'))
      : signedIn(url, init)))).toBe(HttpStatus.ServiceUnavailable);
    expect(errors()).toContain('membership fetch for user');
  });
});
