import { test, expect } from '@playwright/test';
import { ROUTE_PATHS } from '../../src/lib/routes.js';
import { OAUTH_TOKEN_PATH, REFRESH_GRANT, TIMEOUT_MS } from './constants.js';
import { ENV, loginOrigin, requireEnv } from './env.js';
import { contextWithAuth0SessionOnly, openSignedInThroughSession } from './login-page.js';
import { expireAccessToken, readTokenEntry } from './spa-cache.js';

/**
 * Tests that rotate a refresh token. Each runs in its own context started from the Auth0
 * session cookie, so it gets its own refresh-token family: reusing the shared state's
 * already-rotated token would make Auth0 revoke every refresh token the user holds.
 */
test.describe('fresh session', () => {
  test('Refresh', async ({ browser }) => {
    const baseUrl = requireEnv(ENV.baseUrl);
    const clientId = requireEnv(ENV.dashboardClientId);
    const audience = requireEnv(ENV.apiAudience);
    const context = await contextWithAuth0SessionOnly(browser);
    const page = await context.newPage();
    await openSignedInThroughSession(page, baseUrl, ROUTE_PATHS.home);

    const before = await readTokenEntry(page, clientId, audience);
    expect(before.body.refresh_token, 'the SPA holds a refresh token').toBeTruthy();
    await expireAccessToken(page, before);

    const refresh = page.waitForResponse((res) => {
      const req = res.request();
      return res.url() === `${loginOrigin()}${OAUTH_TOKEN_PATH}`
        && req.method() === 'POST'
        && (req.postData() ?? '').includes(`grant_type=${REFRESH_GRANT}`);
    }, { timeout: TIMEOUT_MS.redirect });
    await page.reload();
    expect((await refresh).status()).toBe(200);

    await expect.poll(async () => (await readTokenEntry(page, clientId, audience)).body.refresh_token)
      .not.toBe(before.body.refresh_token);
    const after = await readTokenEntry(page, clientId, audience);
    expect(after.body.access_token).not.toBe(before.body.access_token);
    await context.close();
  });

  test('Return path', async ({ browser }) => {
    const baseUrl = requireEnv(ENV.baseUrl);
    const deepLink = ROUTE_PATHS.coverage;
    const context = await contextWithAuth0SessionOnly(browser);
    const page = await context.newPage();
    await openSignedInThroughSession(page, baseUrl, deepLink);
    await expect(page).toHaveURL(new URL(deepLink, baseUrl).href);
    await context.close();
  });
});
