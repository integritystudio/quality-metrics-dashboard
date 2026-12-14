import { test as setup, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { RUN_START_PATH, STORAGE_STATE_PATH } from './constants.js';
import { ENV, requireEnv } from './env.js';
import { expectSignedIn, loginPageUrl, submitLoginForm } from './login-page.js';

/**
 * The run's one password sign-in. Its browser storage (Auth0 session cookie, the SPA's
 * cached tokens) is saved for the read-only tests; tests that refresh or sign out start
 * from the session cookie alone (login-page.ts).
 */
setup('Sign in', async ({ page }) => {
  const baseUrl = requireEnv(ENV.baseUrl);
  mkdirSync(dirname(STORAGE_STATE_PATH), { recursive: true });
  writeFileSync(RUN_START_PATH, JSON.stringify({ startedAt: new Date().toISOString() }));

  await page.goto('/');
  await expect(page).toHaveURL(loginPageUrl());
  await submitLoginForm(page, requireEnv(ENV.testEmail), requireEnv(ENV.testPassword));
  await expectSignedIn(page, baseUrl);

  await page.context().storageState({ path: STORAGE_STATE_PATH });
});
