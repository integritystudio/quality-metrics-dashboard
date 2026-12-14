import { test, expect } from '@playwright/test';
import { randomBytes, createHash } from 'node:crypto';
import { ROUTE_PATHS } from '../../src/lib/routes.js';
import {
  CLAIM,
  SHARED_SESSION_CALLBACK_PATH,
  SHARED_SESSION_ORIGIN,
  SUPABASE_AUTHENTICATED_ROLE,
  TIMEOUT_MS,
} from './constants.js';
import { ENV, loginOrigin, requireEnv } from './env.js';
import { expectNoCaptcha, loginPageUrl } from './login-page.js';
import { decodeJwt, readIdToken, readTokenEntry } from './spa-cache.js';

const ME_PATH = '/api/me';

/** Read-only tests over the run's saved session: none refreshes, signs out or writes. */
test.describe('signed-in session', () => {
  test('Login Action ran', async ({ page }) => {
    const clientId = requireEnv(ENV.dashboardClientId);
    const audience = requireEnv(ENV.apiAudience);
    const meResponse = page.waitForResponse((res) => new URL(res.url()).pathname === ME_PATH);
    await page.goto(ROUTE_PATHS.home);

    const me = await meResponse;
    expect(me.status()).toBe(200);
    const meBody = (await me.json()) as { email: string; memberships?: unknown[]; activeOrg?: string };
    expect(meBody.email).toBe(requireEnv(ENV.testEmail));
    expect(meBody.activeOrg, 'the test user belongs to its test organization').toBeTruthy();
    expect(meBody.memberships?.length ?? 0).toBeGreaterThan(0);

    const access = decodeJwt((await readTokenEntry(page, clientId, audience)).body.access_token);
    expect(access.iss).toBe(`${loginOrigin()}/`);
    expect([access.aud].flat()).toContain(audience);
    expect(access.sub).toBe(requireEnv(ENV.testUserId));
    expect(typeof access[CLAIM.appUserId], `access token carries ${CLAIM.appUserId}`).toBe('string');

    // The dashboard is a Supabase third-party-auth client (CR62), so its ID token, and only
    // its ID token, carries the bare role claim; Auth0 strips it from access tokens.
    const id = decodeJwt(await readIdToken(page, clientId));
    expect(id[CLAIM.supabaseRole]).toBe(SUPABASE_AUTHENTICATED_ROLE);
    expect(access[CLAIM.supabaseRole]).toBeUndefined();
  });

  test('API accepts the token', async ({ page }) => {
    await page.goto(ROUTE_PATHS.home);
    const { access_token } = (await readTokenEntry(page, requireEnv(ENV.dashboardClientId), requireEnv(ENV.apiAudience))).body;
    const res = await page.request.get(ME_PATH, { headers: { Authorization: `Bearer ${access_token}` } });
    expect(res.status(), await res.text()).toBe(200);
  });

  test('Shared session across sites', async ({ page }) => {
    // integritystudio.ai signs in with the same client and Auth0 hostname
    // (auth0_config.dart). A silent /authorize for its callback must answer with a code,
    // not login_required, or users signed in on one site meet a login prompt on the other.
    const verifier = randomBytes(32).toString('base64url');
    const authorize = new URL('/authorize', loginOrigin());
    authorize.search = new URLSearchParams({
      response_type: 'code',
      client_id: requireEnv(ENV.dashboardClientId),
      redirect_uri: `${SHARED_SESSION_ORIGIN}${SHARED_SESSION_CALLBACK_PATH}`,
      audience: requireEnv(ENV.apiAudience),
      scope: 'openid',
      state: randomBytes(16).toString('base64url'),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      prompt: 'none',
    }).toString();

    const callback = page.waitForRequest(
      (req) => req.url().startsWith(`${SHARED_SESSION_ORIGIN}${SHARED_SESSION_CALLBACK_PATH}`),
      { timeout: TIMEOUT_MS.redirect },
    );
    await page.goto(authorize.href);
    const params = new URL((await callback).url()).searchParams;
    expect(params.get('error'), params.get('error_description') ?? '').toBeNull();
    expect(params.get('code')).toBeTruthy();
  });

  test('No CAPTCHA', async ({ browser }) => {
    // An empty state, not the project's saved session: a signed-out visitor meets the login page.
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const page = await context.newPage();
    await page.goto(ROUTE_PATHS.home);
    await expect(page).toHaveURL(loginPageUrl(), { timeout: TIMEOUT_MS.redirect });
    await expectNoCaptcha(page);
    await context.close();
  });
});
