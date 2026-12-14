import { test, expect, type Browser } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { ROUTE_PATHS } from '../../src/lib/routes.js';
import { TIMEOUT_MS } from './constants.js';
import { ENV, requireEnv } from './env.js';
import { loginPageUrl, submitLoginForm } from './login-page.js';
import { management } from './management-api.js';

/**
 * Daily: the only case that reaches the login Action's first-login branch. A user made
 * through the Management API signs in once; its users row must exist afterwards, holding
 * the real address when verified and the `.invalid` placeholder when not. Both the Auth0
 * user and the row are deleted however the test ends.
 */

const DATABASE_CONNECTION = 'Username-Password-Authentication';
const TEST_EMAIL_DOMAIN = 'example.com';
const TEST_EMAIL_LOCAL_PREFIX = 'signin-daily+';
const UNVERIFIED_EMAIL_DOMAIN = '@invalid';
const PASSWORD_BYTES = 24;
/** Satisfies any password policy: the random part plus every character class. */
const PASSWORD_CLASS_SUFFIX = 'Aa1!';
const CALLBACK_PATH = ROUTE_PATHS.callback;

interface CreatedUser {
  user_id: string;
  email: string;
}

interface UsersRow {
  id: string;
  email: string;
}

function supabaseHeaders(): Record<string, string> {
  const key = requireEnv(ENV.supabaseServiceRoleKey);
  return { apikey: key, Authorization: `Bearer ${key}` };
}

function usersRowUrl(auth0Id: string): string {
  return `${requireEnv(ENV.supabaseUrl)}/rest/v1/users?auth0_id=eq.${encodeURIComponent(auth0Id)}`;
}

async function readUsersRow(auth0Id: string): Promise<UsersRow | undefined> {
  const res = await fetch(`${usersRowUrl(auth0Id)}&select=id,email`, { headers: supabaseHeaders() });
  if (!res.ok) throw new Error(`users read answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as UsersRow[])[0];
}

async function deleteUsersRow(auth0Id: string): Promise<void> {
  const res = await fetch(usersRowUrl(auth0Id), { method: 'DELETE', headers: supabaseHeaders() });
  if (!res.ok) throw new Error(`users delete for ${auth0Id} answered ${res.status}: ${await res.text()}`);
}

async function signInAsNewUser(browser: Browser, emailVerified: boolean): Promise<{ user: CreatedUser; row: UsersRow | undefined }> {
  const password = `${randomBytes(PASSWORD_BYTES).toString('base64url')}${PASSWORD_CLASS_SUFFIX}`;
  const user = await management<CreatedUser>('/users', {
    method: 'POST',
    body: JSON.stringify({
      connection: DATABASE_CONNECTION,
      email: `${TEST_EMAIL_LOCAL_PREFIX}${randomBytes(6).toString('hex')}@${TEST_EMAIL_DOMAIN}`,
      password,
      email_verified: emailVerified,
      verify_email: false,
    }),
  });
  try {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const callback = page.waitForRequest(
        (req) => new URL(req.url()).pathname === CALLBACK_PATH,
        { timeout: TIMEOUT_MS.redirect },
      );
      await page.goto(ROUTE_PATHS.home);
      await expect(page).toHaveURL(loginPageUrl(), { timeout: TIMEOUT_MS.redirect });
      await submitLoginForm(page, user.email, password);
      const params = new URL((await callback).url()).searchParams;
      expect(params.get('error'), params.get('error_description') ?? '').toBeNull();
      expect(params.get('code')).toBeTruthy();
    } finally {
      await context.close();
    }
    return { user, row: await readUsersRow(user.user_id) };
  } catch (error) {
    await cleanUp(user.user_id);
    throw error;
  }
}

/** Deletes the users row and the Auth0 user; both are attempted even if one fails. */
async function cleanUp(auth0Id: string): Promise<void> {
  const results = await Promise.allSettled([
    deleteUsersRow(auth0Id),
    management(`/users/${encodeURIComponent(auth0Id)}`, { method: 'DELETE' }),
  ]);
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failures.length > 0) {
    throw new Error(`Cleanup of ${auth0Id} incomplete: ${failures.map((failure) => String(failure.reason)).join('; ')}`);
  }
}

/** Removes throwaway users an interrupted run left behind (the job was cancelled mid-test). */
async function sweepLeftoverUsers(): Promise<void> {
  const q = encodeURIComponent(`email:${TEST_EMAIL_LOCAL_PREFIX.replace('+', '\\+')}*`);
  const leftovers = await management<CreatedUser[]>(`/users?q=${q}&search_engine=v3&fields=user_id,email`);
  for (const leftover of leftovers.filter((user) => user.email.startsWith(TEST_EMAIL_LOCAL_PREFIX))) {
    await cleanUp(leftover.user_id);
  }
}

test.beforeAll(sweepLeftoverUsers);

test.describe('New user (daily)', () => {
  test('a verified first login creates its users row with the real address', async ({ browser }) => {
    const { user, row } = await signInAsNewUser(browser, true);
    try {
      expect(row, 'users row created on first login').toBeDefined();
      expect(row?.email).toBe(user.email);
    } finally {
      await cleanUp(user.user_id);
    }
  });

  test('an unverified first login stores the placeholder address', async ({ browser }) => {
    const { user, row } = await signInAsNewUser(browser, false);
    try {
      expect(row, 'users row created on first login').toBeDefined();
      expect(row?.email.endsWith(UNVERIFIED_EMAIL_DOMAIN)).toBe(true);
    } finally {
      await cleanUp(user.user_id);
    }
  });
});
