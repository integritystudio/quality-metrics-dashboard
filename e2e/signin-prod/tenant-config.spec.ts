import { test, expect } from '@playwright/test';
import { ENV, requireEnv } from './env.js';
import {
  management,
  type Auth0Client,
  type Auth0CustomDomain,
  type Auth0ResourceServer,
  type Auth0TriggerBinding,
} from './management-api.js';

/**
 * Read-only checks of the production tenant through the Management API: no browser, no
 * user, no login. Each assertion is a setting whose loss would break sign-in.
 */

/** Sites that sign in with the dashboard client and share one Auth0 session. */
const REQUIRED_CALLBACKS = ['https://integritystudio.dev/callback', 'https://integritystudio.ai/callback'];
const REQUIRED_GRANTS = ['authorization_code', 'refresh_token'];
/** Grants that skip the hosted login page; no app in the tenant may allow them. */
const FORBIDDEN_GRANTS = ['password', 'implicit', 'http://auth0.com/oauth/grant-type/password-realm'];
const PUBLIC_CLIENT_AUTH_METHOD = 'none';
const ROTATING_REFRESH_TOKENS = 'rotating';
const LOGIN_ACTION_NAME = 'Provision User and Enrich Token';
const CUSTOM_DOMAIN_READY = 'ready';
const CLIENTS_PER_PAGE = 100;

async function allClients(): Promise<Auth0Client[]> {
  const clients: Auth0Client[] = [];
  for (let page = 0; ; page += 1) {
    const { clients: batch, total } = await management<{ clients: Auth0Client[]; total: number }>(
      `/clients?fields=name,grant_types&include_totals=true&per_page=${CLIENTS_PER_PAGE}&page=${page}`,
    );
    clients.push(...batch);
    if (batch.length === 0 || clients.length >= total) return clients;
  }
}

test.describe('tenant configuration', () => {
  test('dashboard app: callbacks, grants and refresh-token rotation', async () => {
    const client = await management<Auth0Client>(`/clients/${requireEnv(ENV.dashboardClientId)}`);
    expect(client.callbacks).toEqual(expect.arrayContaining(REQUIRED_CALLBACKS));
    expect(client.grant_types).toEqual(expect.arrayContaining(REQUIRED_GRANTS));
    expect(client.token_endpoint_auth_method).toBe(PUBLIC_CLIENT_AUTH_METHOD);
    expect(client.refresh_token?.rotation_type).toBe(ROTATING_REFRESH_TOKENS);
  });

  test('no app allows a grant that skips the login page', async () => {
    const clients = await allClients();
    const offenders = clients
      .filter((client) => client.grant_types?.some((grant) => FORBIDDEN_GRANTS.includes(grant)))
      .map((client) => client.name);
    expect(offenders).toEqual([]);
  });

  test('API enforces RBAC and allows refresh tokens', async () => {
    const audience = requireEnv(ENV.apiAudience);
    const servers = await management<Auth0ResourceServer[]>('/resource-servers');
    const api = servers.find((server) => server.identifier === audience);
    expect(api, `resource server ${audience}`).toBeDefined();
    expect(api?.enforce_policies).toBe(true);
    expect(api?.allow_offline_access).toBe(true);
  });

  test('login Action is bound to post-login', async () => {
    const { bindings } = await management<{ bindings: Auth0TriggerBinding[] }>('/actions/triggers/post-login/bindings');
    expect(bindings.map((binding) => binding.action.name)).toContain(LOGIN_ACTION_NAME);
  });

  test('custom domain is ready', async () => {
    const domain = requireEnv(ENV.loginDomain);
    const domains = await management<Auth0CustomDomain[]>('/custom-domains');
    expect(domains.find((entry) => entry.domain === domain)?.status).toBe(CUSTOM_DOMAIN_READY);
  });
});
