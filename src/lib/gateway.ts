/**
 * The api-gateway client for the admin customer view (ADMIN-CV-API-CLIENT).
 *
 * The customer data lives on api-gateway, a different origin from this app, so these
 * calls are cross-origin and deliberately bypass `apiFetch`: that helper adds `X-Org-Id`,
 * which the gateway's CORS (`Authorization, Content-Type`) would make the browser refuse,
 * and which means nothing there anyway — the viewed org travels in the path, and it is not
 * the admin's active org. Only `Authorization` is sent, plus `Content-Type` on the one POST. The token already carries the
 * gateway's audience, so there is no second login.
 */
import { CUSTOMER_VIEW } from './admin-customer-strings.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from './http-constants.js';

/** Production api-gateway: what a build uses when VITE_API_GATEWAY_URL is unset. */
export const DEFAULT_API_GATEWAY_URL = 'https://api.integritystudio.dev';

/** The dev gateway: what the dev server uses when it is unset, so a local plan change never reaches a real customer. */
export const DEV_API_GATEWAY_URL = 'https://api-gateway-dev.alyshia-b38.workers.dev';

/** The configured gateway, else the dev one under the dev server and production in a build. */
export function resolveGatewayUrl(configured: string | undefined, isDevServer: boolean): string {
  // Trimmed: a Doppler value with a stray space around it must not become part of every URL.
  const url = (configured ?? '').trim().replace(/\/$/, '');
  if (url.length > 0) return url;
  return isDevServer ? DEV_API_GATEWAY_URL : DEFAULT_API_GATEWAY_URL;
}

export const API_GATEWAY_URL = resolveGatewayUrl(import.meta.env.VITE_API_GATEWAY_URL as string | undefined, import.meta.env.DEV);

/** `DashboardService`'s guard: an org id that could alter the path or query is never sent. */
const ORG_ID_UNSAFE_PATTERN = /[/?#%]/;

export function isSafeOrgId(orgId: string): boolean {
  return orgId.length > 0 && !ORG_ID_UNSAFE_PATTERN.test(orgId);
}

const ADMIN_ORGS_PATH = '/v1/admin/orgs';

/** The gateway paths, relative to {@link API_GATEWAY_URL}. Org paths are null for an unsafe id. */
export const gatewayPaths = {
  adminOrgs: () => ADMIN_ORGS_PATH,
  adminBillingStatus: (orgId: string) => orgPath(orgId, '/billing-status'),
  adminUsageSummary: (orgId: string) => orgPath(orgId, '/usage/summary'),
  adminQuotaStatus: (orgId: string) => orgPath(orgId, '/quota/status'),
  adminEntitlements: (orgId: string) => orgPath(orgId, '/entitlements'),
  /** GET reads the subscription and the plans; POST `{ plan }` changes the plan. */
  adminPlan: (orgId: string) => orgPath(orgId, '/plan'),
} as const;

function orgPath(orgId: string, subPath: string): string | null {
  return isSafeOrgId(orgId) ? `${ADMIN_ORGS_PATH}/${orgId}${subPath}` : null;
}

/** A GET against the gateway with the bearer token and nothing else, or a JSON POST when `body` is given. */
export async function gatewayFetch(path: string, token: string, signal: AbortSignal, body?: unknown): Promise<Response> {
  const authorization = { Authorization: `Bearer ${token}` };
  return fetch(`${API_GATEWAY_URL}${path}`, body === undefined
    ? { method: 'GET', headers: authorization, signal }
    : { method: 'POST', headers: { ...authorization, [CONTENT_TYPE_HEADER]: ContentType.Json }, body: JSON.stringify(body), signal });
}

export type GatewayErrorKind = 'auth' | 'forbidden' | 'server' | 'timeout' | 'network' | 'unexpected';

const GATEWAY_ERROR_MESSAGES: Record<GatewayErrorKind, string> = {
  auth: CUSTOMER_VIEW.errors.auth,
  forbidden: CUSTOMER_VIEW.errors.forbidden,
  server: CUSTOMER_VIEW.errors.server,
  timeout: CUSTOMER_VIEW.errors.timeout,
  network: CUSTOMER_VIEW.errors.network,
  unexpected: CUSTOMER_VIEW.errors.unexpected,
};

/** A gateway failure with `DashboardService`'s wording as its message, unless the caller has a better one. */
export class GatewayError extends Error {
  readonly kind: GatewayErrorKind;
  readonly status: number | undefined;

  constructor(kind: GatewayErrorKind, status?: number, message: string = GATEWAY_ERROR_MESSAGES[kind]) {
    super(message);
    this.name = 'GatewayError';
    this.kind = kind;
    this.status = status;
  }
}

/** The two statuses `DashboardService` retries before reporting a server error. */
const HTTP_RETRIED_STATUSES: ReadonlySet<number> = new Set([HttpStatus.InternalServerError, HttpStatus.GatewayTimeout]);
const TIMEOUT_ERROR_NAME = 'TimeoutError';

/** `_sanitizeReadError` plus the retried-status branch: 401, 403, 500/504, and the rest as unexpected. */
export function gatewayErrorForStatus(status: number): GatewayError {
  if (status === HttpStatus.Unauthorized) return new GatewayError('auth', status);
  if (status === HttpStatus.Forbidden) return new GatewayError('forbidden', status);
  if (HTTP_RETRIED_STATUSES.has(status)) return new GatewayError('server', status);
  return new GatewayError('unexpected', status);
}

/** The `DioException` branch: a timeout, a failed connection, or something else. */
export function gatewayErrorForException(error: unknown, signal: AbortSignal): GatewayError {
  if (signal.aborted) {
    // Matched by name: the runtime's `AbortSignal.timeout` may build its DOMException in
    // another realm (jsdom does), where `instanceof DOMException` is false.
    const reason: unknown = signal.reason;
    if (typeof reason === 'object' && reason !== null && 'name' in reason && reason.name === TIMEOUT_ERROR_NAME) return new GatewayError('timeout');
    // The query was cancelled (its key moved on); react-query discards the result either way.
    return new GatewayError('unexpected');
  }
  if (error instanceof TypeError) return new GatewayError('network');
  return new GatewayError('unexpected');
}

/** Which failures `DashboardService` retries: the server statuses and the transport errors. */
export function isRetryableGatewayError(error: unknown): boolean {
  return error instanceof GatewayError && (error.kind === 'server' || error.kind === 'timeout' || error.kind === 'network');
}

/**
 * A signal that aborts when `outer` does or when `ms` elapses, whichever is first. The
 * timeout reason is a `TimeoutError` so the caller can tell it from a cancellation.
 */
export function withTimeout(outer: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return outer ? AbortSignal.any([outer, timeout]) : timeout;
}
