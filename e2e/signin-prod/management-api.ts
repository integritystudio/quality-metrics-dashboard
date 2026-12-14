import { ENV, requireEnv } from './env.js';

/** Auth0 Management API v2 client for the suite's reads and its daily test user. */

const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

interface TokenResponse {
  access_token?: string;
  error_description?: string;
}

let cachedToken: Promise<string> | undefined;

function managementBase(): string {
  return `https://${requireEnv(ENV.managementDomain)}/api/v2`;
}

async function fetchToken(): Promise<string> {
  const res = await fetch(`https://${requireEnv(ENV.managementDomain)}/oauth/token`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: requireEnv(ENV.managementClientId),
      client_secret: requireEnv(ENV.managementClientSecret),
      audience: requireEnv(ENV.managementAudience),
    }),
  });
  const body = (await res.json()) as TokenResponse;
  if (!res.ok || !body.access_token) {
    throw new Error(`Management API token request failed (${res.status}): ${body.error_description ?? 'no detail'}`);
  }
  return body.access_token;
}

export async function management<T>(path: string, init: RequestInit = {}): Promise<T> {
  cachedToken ??= fetchToken();
  const res = await fetch(`${managementBase()}${path}`, {
    ...init,
    headers: { ...JSON_HEADERS, Authorization: `Bearer ${await cachedToken}`, ...init.headers },
  });
  if (!res.ok) throw new Error(`Management API ${init.method ?? 'GET'} ${path} answered ${res.status}: ${await res.text()}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export interface Auth0LogEvent {
  type: string;
  date: string;
  user_id?: string;
  client_id?: string;
  description?: string;
}

export function userLogsSince(userId: string, sinceIso: string): Promise<Auth0LogEvent[]> {
  const q = encodeURIComponent(`user_id:"${userId}" AND date:[${sinceIso} TO *]`);
  return management<Auth0LogEvent[]>(`/logs?q=${q}&sort=date:1&per_page=100`);
}

export interface Auth0Client {
  client_id: string;
  name: string;
  app_type?: string;
  callbacks?: string[];
  allowed_logout_urls?: string[];
  web_origins?: string[];
  grant_types?: string[];
  token_endpoint_auth_method?: string;
  refresh_token?: { rotation_type?: string };
}

export interface Auth0ResourceServer {
  identifier: string;
  enforce_policies?: boolean;
  allow_offline_access?: boolean;
}

export interface Auth0TriggerBinding {
  action: { name: string; deployed?: boolean };
}

export interface Auth0CustomDomain {
  domain: string;
  status: string;
}
