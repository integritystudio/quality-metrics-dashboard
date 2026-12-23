/**
 * The admin customer hooks against the real `useQuery` + `fetch` path, with `useAuth`
 * substituted (ADMIN-CV-API-CLIENT). What is pinned: the request goes to api-gateway with
 * `Authorization` only — no `X-Org-Id`, even under an active org — and each failure maps to
 * `DashboardService`'s message, with retries only where it retries.
 */
import { describe, it, expect, vi, onTestFinished } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  ADMIN_CUSTOMER_QUERY_SCOPE,
  useAdminBillingStatus,
  useAdminEntitlements,
  useAdminOrgDirectory,
  useChangeAdminPlan,
  useAdminQuotaStatus,
  useAdminUsageQuota,
  useAdminUsageSummary,
} from '../hooks/useAdminCustomer.js';
import {
  API_GATEWAY_URL,
  DEFAULT_API_GATEWAY_URL,
  DEV_API_GATEWAY_URL,
  GatewayError,
  gatewayErrorForException,
  gatewayErrorForStatus,
  isRetryableGatewayError,
  isSafeOrgId,
  resolveGatewayUrl,
  withTimeout,
} from '../lib/gateway.js';
import { CUSTOMER_VIEW } from '../lib/admin-customer-strings.js';
import { GATEWAY_MAX_RETRIES } from '../lib/admin-customer-constants.js';
import { TEST_ACCESS_TOKEN } from './support/query-harness.js';
import { makeOrgQueryWrapper } from './support/org-query-harness.js';
import { startFakeGateway } from './support/fake-gateway.js';
import {
  BILLING_ACTIVE, ENTITLEMENTS_EMPTY, ORG_A, ORG_B, QUOTA_GROWTH, QUOTA_UNINITIALIZED, STAFF_SESSION, USAGE_SUMMARY,
} from './support/admin-customer-fixtures.js';
import { assertDefined, defined } from './support/defined.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../lib/http-constants.js';

const getAccessToken = vi.fn(() => Promise.resolve(TEST_ACCESS_TOKEN));

vi.mock('../contexts/AuthContext.js', () => ({
  useAuth: () => ({ session: STAFF_SESSION, isLoading: false, getAccessToken }),
}));

const SETTLE_POLL_MS = 5;
const SHORT_TIMEOUT_MS = 1;
const LONG_TIMEOUT_MS = 60_000;
const EXPECTED_USAGE_POLL_INTERVAL_MS = 30_000;

/**
 * Render a query hook and wait for its first `data` or `error`. `renderHook` mutates no DOM,
 * so `waitFor` only sees the answer on its next poll: hence the short interval.
 */
async function renderSettled<R extends { data: unknown; error: unknown }>(useHook: () => R, outcome: 'data' | 'error' = 'data') {
  const { wrapper, queryClient } = makeOrgQueryWrapper();
  const { result } = renderHook(useHook, { wrapper });
  await waitFor(() => { expect(result.current[outcome] ?? undefined).toBeDefined(); }, { interval: SETTLE_POLL_MS });
  return { result, queryClient };
}

describe('what the hooks send', () => {
  it('reads the directory from api-gateway with the bearer token and no X-Org-Id', async () => {
    const gateway = startFakeGateway({ directory: () => ({ organizations: [ORG_A, ORG_B] }) });

    const { result } = await renderSettled(() => useAdminOrgDirectory());

    expect(result.current.data?.map((o) => o.name)).toEqual(['Acme', 'Beta Labs']);
    const [request] = gateway.gatewayRequests();
    expect(request).toMatchObject({ method: 'GET', url: `${API_GATEWAY_URL}/v1/admin/orgs` });
    assertDefined(request);
    expect(request.headers).toEqual({ Authorization: `Bearer ${TEST_ACCESS_TOKEN}` });
  });

  it.each([
    ['billing', useAdminBillingStatus, 'billing-status'],
    ['usage', useAdminUsageSummary, 'usage/summary'],
    ['quota', useAdminQuotaStatus, 'quota/status'],
    ['entitlements', useAdminEntitlements, 'entitlements'],
  ])('%s: puts the viewed org in the path, not in a header', async (_name, useHook, path) => {
    const gateway = startFakeGateway({
      billing: () => BILLING_ACTIVE,
      usage: () => USAGE_SUMMARY,
      quota: () => QUOTA_GROWTH,
      entitlements: () => ENTITLEMENTS_EMPTY,
    });

    await renderSettled(() => useHook(ORG_A.id));

    const [request] = gateway.gatewayRequests();
    assertDefined(request);
    expect(request.url).toBe(`${API_GATEWAY_URL}/v1/admin/orgs/${ORG_A.id}/${path}`);
    expect(request.headers).toEqual({ Authorization: `Bearer ${TEST_ACCESS_TOKEN}` });
  });

  it('keys the queries under their own scope, apart from the org-scoped ones', async () => {
    startFakeGateway({ billing: () => BILLING_ACTIVE });

    const { queryClient } = await renderSettled(() => useAdminBillingStatus(ORG_A.id));

    const keys = queryClient.getQueryCache().findAll().map((q) => q.queryKey);
    expect(keys).toEqual([[ADMIN_CUSTOMER_QUERY_SCOPE, ORG_A.id, 'billing']]);
  });

  it('polls the usage summary every 30 s', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const gateway = startFakeGateway({ usage: () => USAGE_SUMMARY });
    const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

    renderHook(() => useAdminUsageSummary(ORG_A.id), makeOrgQueryWrapper());
    await advance(EXPECTED_USAGE_POLL_INTERVAL_MS - 1);
    expect(gateway.requestsFor('usage')).toHaveLength(1);

    await advance(1);
    expect(gateway.requestsFor('usage')).toHaveLength(2);
  });
});

describe('useChangeAdminPlan', () => {
  it('posts JSON with the bearer token and no X-Org-Id', async () => {
    const gateway = startFakeGateway({ changePlan: () => ({}), billing: () => ({ ...BILLING_ACTIVE, current_plan: 'starter' }) });
    const { result } = renderHook(() => ({ change: useChangeAdminPlan(ORG_A.id), billing: useAdminBillingStatus(ORG_A.id) }), makeOrgQueryWrapper());

    await expect(result.current.change.mutateAsync('starter')).resolves.toEqual({ plan: 'starter', applied: true });

    const [request] = gateway.requestsFor('changePlan');
    expect(request).toMatchObject({ url: `${API_GATEWAY_URL}/v1/admin/orgs/${ORG_A.id}/plan`, body: { plan: 'starter' } });
    expect(defined(request).headers).toEqual({ Authorization: `Bearer ${TEST_ACCESS_TOKEN}`, [CONTENT_TYPE_HEADER]: ContentType.Json });
  });
});

describe('what the client refuses to send', () => {
  it.each(['a/b', 'a?b', 'a#b', 'a%2Fb', ''])('an org id of %j, as DashboardService does', async (orgId) => {
    const gateway = startFakeGateway({});
    expect(isSafeOrgId(orgId)).toBe(false);

    const { result } = await renderSettled(() => useAdminBillingStatus(orgId), 'error');

    expect(result.current.error?.message).toBe(CUSTOMER_VIEW.errors.unexpected);
    expect(gateway.gatewayRequests()).toEqual([]);
  });
});

describe('resolveGatewayUrl', () => {
  it.each([
    ['unset under the dev server', undefined, true, DEV_API_GATEWAY_URL],
    ['blank under the dev server', ' ', true, DEV_API_GATEWAY_URL],
    ['unset in a build', undefined, false, DEFAULT_API_GATEWAY_URL],
    ['configured, trimmed', ' https://gateway.example/ ', true, 'https://gateway.example'],
  ])('%s', (_case, configured, isDevServer, expected) => {
    expect(resolveGatewayUrl(configured, isDevServer)).toBe(expected);
  });
});

describe('error wording (DashboardService)', () => {
  it.each([
    [HttpStatus.Unauthorized, CUSTOMER_VIEW.errors.auth, 1],
    [HttpStatus.Forbidden, CUSTOMER_VIEW.errors.forbidden, 1],
    [HttpStatus.NotFound, CUSTOMER_VIEW.errors.unexpected, 1],
    [HttpStatus.InternalServerError, CUSTOMER_VIEW.errors.server, GATEWAY_MAX_RETRIES + 1],
  ])('a %i is reported as "%s" after %i request(s)', async (status, message, requests) => {
    const gateway = startFakeGateway({});
    gateway.control.refuse = { status };

    const { result } = await renderSettled(() => useAdminBillingStatus(ORG_A.id), 'error');

    expect(result.current.error).toBeInstanceOf(GatewayError);
    expect(result.current.error?.message).toBe(message);
    expect(gateway.gatewayRequests()).toHaveLength(requests);
  });

  it('a network failure is reported as one', async () => {
    const gateway = startFakeGateway({});
    gateway.control.refuse = 'network-error';

    const { result } = await renderSettled(() => useAdminBillingStatus(ORG_A.id), 'error');

    expect(result.current.error?.message).toBe(CUSTOMER_VIEW.errors.network);
  });

  it('a missing token is an authentication error, and nothing is sent', async () => {
    const gateway = startFakeGateway({});
    getAccessToken.mockRejectedValueOnce(new Error('login_required'));

    const { result } = await renderSettled(() => useAdminBillingStatus(ORG_A.id), 'error');

    expect(result.current.error?.message).toBe(CUSTOMER_VIEW.errors.auth);
    expect(gateway.gatewayRequests()).toEqual([]);
  });

  it('classifies 500 and 504 as retried server errors and 401/403/404 as final', () => {
    expect(isRetryableGatewayError(gatewayErrorForStatus(HttpStatus.InternalServerError))).toBe(true);
    expect(isRetryableGatewayError(gatewayErrorForStatus(HttpStatus.GatewayTimeout))).toBe(true);
    expect(isRetryableGatewayError(gatewayErrorForStatus(HttpStatus.Unauthorized))).toBe(false);
    expect(isRetryableGatewayError(gatewayErrorForStatus(HttpStatus.Forbidden))).toBe(false);
    expect(isRetryableGatewayError(gatewayErrorForStatus(HttpStatus.NotFound))).toBe(false);
    expect(isRetryableGatewayError(new GatewayError('network'))).toBe(true);
    expect(isRetryableGatewayError(new GatewayError('timeout'))).toBe(true);
    expect(isRetryableGatewayError(new Error('other'))).toBe(false);
  });

  it('reads a 200 that is not JSON as the Dart defaults', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('<html>'))));

    const { result } = await renderSettled(() => useAdminBillingStatus(ORG_A.id));

    expect(result.current.data).toMatchObject({ planKey: '', billingStatus: 'inactive', hasBillingAccount: false });
  });
});

describe('the Usage page quota reader', () => {
  it('refuses an uninitialized quota, keeping the last accepted one', async () => {
    let answer: unknown = QUOTA_GROWTH;
    startFakeGateway({ quota: () => answer });

    const { result } = renderHook(() => useAdminUsageQuota(ORG_A.id), makeOrgQueryWrapper());
    await waitFor(() => { expect(result.current.data?.planKey).toBe('growth'); });

    answer = QUOTA_UNINITIALIZED;
    // The refetch's own result is read rather than `result.current.isError`: react-query
    // re-renders only for properties a render has read, and nothing read `isError` yet.
    const refetched = await result.current.refetch();

    expect(refetched.status).toBe('error');
    expect(refetched.error?.message).toBe(CUSTOMER_VIEW.errors.unexpected);
    expect(refetched.data?.planKey).toBe('growth');
    expect(result.current.data?.planKey).toBe('growth');
  });

  it('while the Quota page reader takes the uninitialized answer as data', async () => {
    startFakeGateway({ quota: () => QUOTA_UNINITIALIZED });

    const { result } = await renderSettled(() => useAdminQuotaStatus(ORG_A.id));

    expect(result.current.data?.uninitialized).toBe(true);
  });
});

describe('the request deadline', () => {
  it('maps an elapsed deadline to a timeout, which is retried', async () => {
    const signal = withTimeout(undefined, SHORT_TIMEOUT_MS);
    await waitFor(() => { expect(signal.aborted).toBe(true); }, { interval: SETTLE_POLL_MS });

    const error = gatewayErrorForException(new Error('aborted'), signal);
    expect(error.kind).toBe('timeout');
    expect(isRetryableGatewayError(error)).toBe(true);
  });

  it('maps a cancelled query to unexpected, not a timeout', () => {
    const query = new AbortController();
    const signal = withTimeout(query.signal, LONG_TIMEOUT_MS);
    query.abort();

    expect(gatewayErrorForException(new Error('aborted'), signal).kind).toBe('unexpected');
  });
});
