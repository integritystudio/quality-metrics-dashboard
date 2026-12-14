import { defineConfig, devices } from '@playwright/test';
import { STORAGE_STATE_PATH } from './e2e/signin-prod/constants.js';

/**
 * Production sign-in tests: real Chromium through Auth0's hosted login page on the
 * production tenant, no SDK stub. Kept apart from playwright.config.ts so its projects
 * never start the local dev servers and never run by accident.
 *
 * Projects, in order (dependencies):
 *   signin-prod-setup   the run's one password sign-in, saved as storage state
 *   signin-prod         read-only tests over that state, plus fresh-session tests
 *   signin-prod-signout ends the shared Auth0 session, so it runs after them
 *   signin-prod-log     the tenant log shows the login and no failure
 *   signin-prod-daily   a new user's first login (scheduled daily)
 *   tenant-config       Management API reads only; no browser, no login
 */

const BASE_URL = process.env.SIGNIN_PROD_BASE_URL;
const TEST_TIMEOUT_MS = 60_000;
const EXPECT_TIMEOUT_MS = 10_000;
const desktopChrome = devices['Desktop Chrome'];

export default defineConfig({
  testDir: './e2e/signin-prod',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  // No retries: each attempt is a production login, and a wrong password repeated every
  // hour walks the test user into brute-force protection.
  retries: 0,
  timeout: TEST_TIMEOUT_MS,
  expect: { timeout: EXPECT_TIMEOUT_MS },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report-signin-prod' }]],
  use: {
    ...(BASE_URL ? { baseURL: BASE_URL } : {}),
    // No traces: they would hold the typed password, tokens, the session cookie and
    // authorization codes, and failed runs upload their results.
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'signin-prod-setup',
      testMatch: /sign-in\.setup\.ts$/,
      use: { ...desktopChrome },
    },
    {
      name: 'signin-prod',
      testMatch: /(session|fresh-session)\.spec\.ts$/,
      dependencies: ['signin-prod-setup'],
      use: { ...desktopChrome, storageState: STORAGE_STATE_PATH },
    },
    {
      name: 'signin-prod-signout',
      testMatch: /sign-out\.spec\.ts$/,
      dependencies: ['signin-prod'],
      use: { ...desktopChrome },
    },
    {
      name: 'signin-prod-log',
      testMatch: /auth0-log\.check\.ts$/,
      dependencies: ['signin-prod-signout'],
    },
    {
      name: 'signin-prod-daily',
      testMatch: /new-user\.daily\.ts$/,
      use: { ...desktopChrome },
    },
    {
      name: 'tenant-config',
      testMatch: /tenant-config\.spec\.ts$/,
    },
  ],
});
