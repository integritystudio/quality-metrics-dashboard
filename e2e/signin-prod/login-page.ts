import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  CAPTCHA_SELECTOR,
  LOGIN_LABELS,
  LOGIN_PAGE_PATH,
  LOG_OUT_BUTTON_NAME,
  STORAGE_STATE_PATH,
  TIMEOUT_MS,
} from './constants.js';
import { ENV, loginOrigin, requireEnv } from './env.js';

/** Matches the hosted login screen on the tenant's custom domain. */
export function loginPageUrl(): RegExp {
  const origin = loginOrigin().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${origin}${LOGIN_PAGE_PATH}(\\?|$)`);
}

export async function expectNoCaptcha(page: Page): Promise<void> {
  const captchas = await page.locator(CAPTCHA_SELECTOR).count();
  if (captchas > 0) {
    throw new Error(
      'A CAPTCHA appeared on the Auth0 login page: bot detection or attack protection now challenges this login. '
      + 'Check the tenant\'s Attack Protection settings before rerunning.',
    );
  }
}

/** Fill and submit the hosted login form; the page must already be on it. */
export async function submitLoginForm(page: Page, email: string, password: string): Promise<void> {
  await expect(page).toHaveURL(loginPageUrl());
  await expectNoCaptcha(page);
  await page.getByLabel(LOGIN_LABELS.email).fill(email);
  await page.getByLabel(LOGIN_LABELS.password, { exact: false }).first().fill(password);
  await page.getByRole('button', { name: LOGIN_LABELS.submit, exact: true }).click();
}

/** The dashboard shows its sign-out button only to a signed-in user. */
export async function expectSignedIn(page: Page, baseUrl: string): Promise<void> {
  await page.waitForURL((url) => url.href.startsWith(baseUrl), { timeout: TIMEOUT_MS.redirect });
  await expect(page.getByRole('button', { name: LOG_OUT_BUTTON_NAME })).toBeVisible({ timeout: TIMEOUT_MS.redirect });
}

type SavedState = Awaited<ReturnType<BrowserContext['storageState']>>;

function readSavedState(): SavedState {
  return JSON.parse(readFileSync(STORAGE_STATE_PATH, 'utf8')) as SavedState;
}

function isLoginHostCookie(cookie: { domain: string }): boolean {
  return cookie.domain.replace(/^\./, '') === requireEnv(ENV.loginDomain);
}

/**
 * A browser context holding only the run's Auth0 session cookie, not the dashboard's cached
 * tokens. Opening the dashboard in it signs in through Auth0's session, without the password,
 * and gets its own refresh token, so a test that refreshes or signs out cannot rotate or end
 * the shared state other tests read.
 */
export async function contextWithAuth0SessionOnly(browser: Browser): Promise<BrowserContext> {
  const cookies = readSavedState().cookies.filter(isLoginHostCookie);
  return browser.newContext({ storageState: { cookies, origins: [] } });
}

/**
 * Auth0 rotates the session cookie on every interactive /authorize that reuses the session,
 * and the old value stops working. Write the context's current Auth0 cookies back to the
 * saved state so later contexts start from the live session.
 */
async function keepRotatedSession(context: BrowserContext): Promise<void> {
  const rotated = (await context.storageState()).cookies.filter(isLoginHostCookie);
  const saved = readSavedState();
  const kept = saved.cookies.filter((cookie) => !isLoginHostCookie(cookie));
  writeFileSync(STORAGE_STATE_PATH, JSON.stringify({ ...saved, cookies: [...kept, ...rotated] }));
}

/** Open a dashboard path in a session-only context and fail if Auth0 asks for the password. */
export async function openSignedInThroughSession(page: Page, baseUrl: string, path: string): Promise<void> {
  await page.goto(path);
  const signedIn = page.getByRole('button', { name: LOG_OUT_BUTTON_NAME });
  const loginForm = page.getByLabel(LOGIN_LABELS.password);
  await expect(signedIn.or(loginForm).first()).toBeVisible({ timeout: TIMEOUT_MS.redirect });
  if (loginPageUrl().test(page.url())) {
    throw new Error('Auth0 showed the login form: the run\'s Auth0 session was not reused');
  }
  await expectSignedIn(page, baseUrl);
  await keepRotatedSession(page.context());
}
