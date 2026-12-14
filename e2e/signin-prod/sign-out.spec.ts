import { test, expect } from '@playwright/test';
import { ROUTE_PATHS } from '../../src/lib/routes.js';
import { LOG_OUT_BUTTON_NAME, TIMEOUT_MS } from './constants.js';
import { ENV, requireEnv } from './env.js';
import { contextWithAuth0SessionOnly, loginPageUrl, openSignedInThroughSession } from './login-page.js';

/**
 * Signing out ends the Auth0 session the whole run shares, so this runs in its own project
 * after every test that relies on that session.
 */
test('Sign out', async ({ browser }) => {
  const baseUrl = requireEnv(ENV.baseUrl);
  const context = await contextWithAuth0SessionOnly(browser);
  const page = await context.newPage();
  await openSignedInThroughSession(page, baseUrl, ROUTE_PATHS.home);

  await page.getByRole('button', { name: LOG_OUT_BUTTON_NAME }).click();
  await page.waitForURL((url) => url.href.startsWith(baseUrl), { timeout: TIMEOUT_MS.redirect });
  await page.reload();
  await expect(page).toHaveURL(loginPageUrl(), { timeout: TIMEOUT_MS.redirect });
  await context.close();
});
