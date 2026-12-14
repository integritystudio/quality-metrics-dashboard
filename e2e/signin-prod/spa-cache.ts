import type { Page } from '@playwright/test';
import { SPA_CACHE_PREFIX, SPA_CACHE_USER_SUFFIX } from './constants.js';

/** The access-token entry auth0-spa-js keeps under `@@auth0spajs@@::<client>::<audience>::<scope>`. */
export interface SpaTokenEntry {
  key: string;
  body: { access_token: string; refresh_token?: string; id_token?: string };
  expiresAt: number;
}

export type JwtClaims = Record<string, unknown>;

export function decodeJwt(token: string): JwtClaims {
  const payload = token.split('.')[1];
  if (!payload) throw new Error('Not a JWT');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as JwtClaims;
}

async function cacheEntries(page: Page): Promise<[string, string][]> {
  return page.evaluate((prefix) => Object.entries(localStorage).filter(([key]) => key.startsWith(prefix)), SPA_CACHE_PREFIX);
}

export async function readTokenEntry(page: Page, clientId: string, audience: string): Promise<SpaTokenEntry> {
  const entryPrefix = `${SPA_CACHE_PREFIX}::${clientId}::${audience}::`;
  const match = (await cacheEntries(page)).find(([key]) => key.startsWith(entryPrefix));
  if (!match) throw new Error(`No auth0-spa-js token entry for ${clientId} / ${audience}`);
  const parsed = JSON.parse(match[1]) as Omit<SpaTokenEntry, 'key'>;
  return { key: match[0], ...parsed };
}

export async function readIdToken(page: Page, clientId: string): Promise<string> {
  const userKey = `${SPA_CACHE_PREFIX}::${clientId}::${SPA_CACHE_USER_SUFFIX}`;
  const match = (await cacheEntries(page)).find(([key]) => key === userKey);
  if (!match) throw new Error(`No auth0-spa-js user entry for ${clientId}`);
  const idToken = (JSON.parse(match[1]) as { id_token?: string }).id_token;
  if (!idToken) throw new Error('auth0-spa-js user entry holds no ID token');
  return idToken;
}

/** Mark the cached access token expired so the SDK's next token read must refresh it. */
export async function expireAccessToken(page: Page, entry: SpaTokenEntry): Promise<void> {
  await page.evaluate(({ key }) => {
    const raw = localStorage.getItem(key);
    if (!raw) throw new Error(`Cache entry ${key} vanished`);
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(raw), expiresAt: 0 }));
  }, { key: entry.key });
}
