/**
 * The admin customer view's queries (ADMIN-CV-API-CLIENT) and its one mutation, the plan change. Built on `useQuery` directly
 * rather than `useApiQuery`, which keys every query on the admin's active org and sends
 * `X-Org-Id`; neither applies to a cross-origin read of some other org.
 *
 * Errors carry `DashboardService`'s wording (`GatewayError`), and the retry policy is its
 * too: two retries on a server status or a transport failure, none on anything else.
 */
import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from '@tanstack/react-query';
import type { ZodType } from 'zod';
import { useAuth } from '../contexts/AuthContext.js';
import { STALE_TIME } from '../lib/constants.js';
import { HttpStatus } from '../lib/http-constants.js';
import {
  GATEWAY_MAX_RETRIES,
  GATEWAY_TIMEOUT_MS,
  PLAN_CHANGE_POLL_ATTEMPTS,
  PLAN_CHANGE_POLL_INTERVAL_MS,
  USAGE_POLL_INTERVAL_MS,
} from '../lib/admin-customer-constants.js';
import {
  GatewayError,
  gatewayErrorForException,
  gatewayErrorForStatus,
  gatewayFetch,
  gatewayPaths,
  isRetryableGatewayError,
  withTimeout,
} from '../lib/gateway.js';
import {
  AdminOrgDirectorySchema,
  AdminPlanSchema,
  BillingStatusSchema,
  EntitlementsSchema,
  GatewayRefusalSchema,
  QuotaStatusSchema,
  UsageSummarySchema,
  type AdminOrgSummary,
  type AdminPlanData,
  type BillingStatusData,
  type EntitlementsData,
  type QuotaStatusData,
  type UsageSummaryData,
} from '../lib/validation/admin-customer-schemas.js';

/** Leads every key here, so the admin reads never share a cache entry with the org-scoped queries. */
export const ADMIN_CUSTOMER_QUERY_SCOPE = 'admin-customer';

function gatewayRetry(failureCount: number, error: unknown): boolean {
  return isRetryableGatewayError(error) && failureCount < GATEWAY_MAX_RETRIES;
}

type GatewayQueryOptions<T> = {
  refetchInterval?: number;
  refetchOnWindowFocus?: boolean;
  /**
   * A parsed answer this reader will not take. It fails the fetch instead, which leaves the
   * last accepted answer in place — how a poll keeps good data when a later answer is not.
   */
  accept?: (data: T) => boolean;
}

/** One authenticated request: the response, whatever its status, or the `GatewayError` that stopped it. */
async function sendGatewayRequest(
  getAccessToken: () => Promise<string>,
  path: string | null,
  { signal, body }: { signal?: AbortSignal; body?: unknown } = {},
): Promise<Response> {
  if (path === null) throw new GatewayError('unexpected');
  let token: string;
  try {
    token = await getAccessToken();
  } catch {
    throw new GatewayError('auth');
  }
  const timed = withTimeout(signal, GATEWAY_TIMEOUT_MS);
  try {
    return await gatewayFetch(path, token, timed, body);
  } catch (error) {
    throw gatewayErrorForException(error, timed);
  }
}

/**
 * One gateway read, parsed through `schema`. A null `path` is an org id the client refuses
 * to put in a URL: the query fails at once with the unexpected-error message, as
 * `DashboardService` does, and nothing is sent.
 */
function useGatewayQuery<T>(
  key: readonly unknown[],
  path: string | null,
  schema: ZodType<T>,
  options: GatewayQueryOptions<T> = {},
): UseQueryResult<T, GatewayError> {
  const { getAccessToken } = useAuth();
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- callers derive `path` and `accept` from the key they pass
  return useQuery<T, GatewayError>({
    // The key names the reader as well as the org, so the Usage page's quota poll and the
    // Quota page's plain read never share an entry: they accept different answers.
    queryKey: [ADMIN_CUSTOMER_QUERY_SCOPE, ...key],
    queryFn: async ({ signal }) => {
      const res = await sendGatewayRequest(getAccessToken, path, { signal });
      if (!res.ok) throw gatewayErrorForStatus(res.status);
      // A 200 that is not JSON reads as an empty map, which parses to the Dart defaults.
      const body: unknown = await res.json().catch(() => ({}));
      const parsed = schema.safeParse(body);
      if (!parsed.success) throw new GatewayError('unexpected');
      if (options.accept && !options.accept(parsed.data)) throw new GatewayError('unexpected');
      return parsed.data;
    },
    // react-query's default backoff (1 s, then 2 s) is `DashboardService`'s.
    retry: gatewayRetry,
    staleTime: STALE_TIME.DETAIL,
    ...(options.refetchInterval !== undefined ? { refetchInterval: options.refetchInterval } : {}),
    ...(options.refetchOnWindowFocus !== undefined ? { refetchOnWindowFocus: options.refetchOnWindowFocus } : {}),
  });
}

/** `GET /v1/admin/orgs`: every org, for the hub. */
export function useAdminOrgDirectory(): UseQueryResult<AdminOrgSummary[], GatewayError> {
  return useGatewayQuery(['directory'], gatewayPaths.adminOrgs(), AdminOrgDirectorySchema);
}

const billingKey = (orgId: string) => [orgId, 'billing'] as const;

export function useAdminBillingStatus(orgId: string): UseQueryResult<BillingStatusData, GatewayError> {
  return useGatewayQuery(billingKey(orgId), gatewayPaths.adminBillingStatus(orgId), BillingStatusSchema);
}

/** Polls every 30 s and on focus, as the Flutter Usage page does on its timer and on resume. */
export function useAdminUsageSummary(orgId: string): UseQueryResult<UsageSummaryData, GatewayError> {
  return useGatewayQuery([orgId, 'usage'], gatewayPaths.adminUsageSummary(orgId), UsageSummarySchema, {
    refetchInterval: USAGE_POLL_INTERVAL_MS,
    refetchOnWindowFocus: true,
  });
}

/** The Quota page's read: every answer, the uninitialized one included, since the page renders it. */
export function useAdminQuotaStatus(orgId: string): UseQueryResult<QuotaStatusData, GatewayError> {
  return useGatewayQuery([orgId, 'quota'], gatewayPaths.adminQuotaStatus(orgId), QuotaStatusSchema);
}

/** `_fetchQuota`'s rule: a quota with no plan would read as "no limit", so it is refused. */
const hasPlan = (quota: QuotaStatusData): boolean => quota.planKey !== null;

/**
 * The Usage page's quota: polled with the summary (`_refresh` fetches both), and an answer
 * without a plan — the Durable Object's uninitialized state — is treated as a failed poll,
 * so the last accepted quota stays on screen rather than reading as unlimited.
 */
export function useAdminUsageQuota(orgId: string): UseQueryResult<QuotaStatusData, GatewayError> {
  return useGatewayQuery([orgId, 'usage-quota'], gatewayPaths.adminQuotaStatus(orgId), QuotaStatusSchema, {
    refetchInterval: USAGE_POLL_INTERVAL_MS,
    refetchOnWindowFocus: true,
    accept: hasPlan,
  });
}

export function useAdminEntitlements(orgId: string): UseQueryResult<EntitlementsData, GatewayError> {
  return useGatewayQuery([orgId, 'entitlements'], gatewayPaths.adminEntitlements(orgId), EntitlementsSchema);
}

/** The org's subscription and the plans it can move to, with Stripe's prices. */
export function useAdminPlan(orgId: string): UseQueryResult<AdminPlanData, GatewayError> {
  return useGatewayQuery([orgId, 'plan'], gatewayPaths.adminPlan(orgId), AdminPlanSchema);
}

/** The refusal's own message, which says what to do about it; the generic one for a session or access error. */
async function planChangeError(res: Response): Promise<GatewayError> {
  const generic = gatewayErrorForStatus(res.status);
  if (generic.kind === 'auth' || generic.kind === 'forbidden') return generic;
  const refusal = GatewayRefusalSchema.safeParse(await res.json().catch(() => null));
  return refusal.success ? new GatewayError(generic.kind, res.status, refusal.data.error.message) : generic;
}

/** Whether a failed change may have reached Stripe anyway: no answer, or a server-side failure. */
export function planChangeOutcomeUnknown(error: GatewayError): boolean {
  return error.kind === 'network' || error.kind === 'timeout'
    || (error.status !== undefined && error.status >= HttpStatus.InternalServerError);
}

const delay = async (ms: number): Promise<void> => { await new Promise((resolve) => { setTimeout(resolve, ms); }); };

/** `applied` is false when Stripe took the change but billing-status still showed the old plan at the last look. */
export type PlanChangeResult = { plan: string; applied: boolean };

/**
 * Moves the org to another plan, then waits for it. The gateway only changes the Stripe
 * subscription; stripe-webhook writes the plan when Stripe reports the change, so the
 * mutation re-reads billing-status until the new plan shows, and settles as not applied
 * after `PLAN_CHANGE_POLL_ATTEMPTS`. It is never retried: it can charge a customer.
 */
export function useChangeAdminPlan(orgId: string): UseMutationResult<PlanChangeResult, GatewayError, string> {
  const { getAccessToken } = useAuth();
  const queryClient = useQueryClient();
  return useMutation<PlanChangeResult, GatewayError, string>({
    // A confirmed change must fail offline, not wait and charge the customer on reconnect.
    networkMode: 'always',
    retry: false,
    mutationFn: async (plan) => {
      const res = await sendGatewayRequest(getAccessToken, gatewayPaths.adminPlan(orgId), { body: { plan } });
      if (!res.ok) throw await planChangeError(res);

      const queryKey = [ADMIN_CUSTOMER_QUERY_SCOPE, ...billingKey(orgId)];
      /* eslint-disable no-await-in-loop -- a poll: each look waits for the one before it */
      for (let attempt = 0; attempt < PLAN_CHANGE_POLL_ATTEMPTS; attempt++) {
        if (attempt > 0) await delay(PLAN_CHANGE_POLL_INTERVAL_MS);
        await queryClient.refetchQueries({ queryKey });
        if (queryClient.getQueryData<BillingStatusData>(queryKey)?.planKey === plan) return { plan, applied: true };
      }
      /* eslint-enable no-await-in-loop */
      return { plan, applied: false };
    },
    // The plan sets the org's quota and entitlements, and the hub lists it.
    onSettled: async () => queryClient.invalidateQueries({ queryKey: [ADMIN_CUSTOMER_QUERY_SCOPE] }),
  });
}
