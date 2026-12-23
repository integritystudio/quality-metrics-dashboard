/**
 * The worker ↔ client wire contract: values both sides must agree on, defined
 * once so they cannot drift. Worker-safe (no import.meta.env), like roles.ts
 * and org-rbac.ts — importable by worker/index.ts and the frontend alike.
 */

/** Request header naming the client's chosen active org (P5/P6). */
export const ORG_ID_HEADER = 'X-Org-Id';

/** Evaluation-list page size when the client sends no `limit`. */
export const DEFAULT_PAGE_LIMIT = 50;
/** Largest evaluation-list page a client may ask for. */
export const MAX_PAGE_LIMIT = 200;

/** The period whose KV rows `GET /api/quality/live` reads: the latest score per metric over a day. */
export const QUALITY_LIVE_PERIOD = '24h';
/** Newest evaluations per metric whose traces count toward the live view's session count. */
export const QUALITY_LIVE_EVAL_LIMIT = 100;

/** UUID shape. The worker rejects an X-Org-Id, userId or roleId that fails it. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The version of the `{ v, data }` envelope around every KV value. The worker treats a value
 * stored with any other version as missing, so increment it only when the payload shape changes.
 */
export const KV_SCHEMA_VERSION = 1;

/** The KV key an org's copy of a logical key is stored under. */
export function orgPrefixedKey(orgId: string, key: string): string {
  return `org:${orgId}:${key}`;
}

/** KV key families the sync writers produce and the worker reads back. */
export const METRIC_DETAIL_KEY_PREFIX = 'metric:';
export const TREND_KEY_PREFIX = 'trend:';
export const AGENT_STATS_KEY_PREFIX = 'meta:agents:';
/** Stored per period, as `<key>:<period>`. */
export const DEGRADATION_KV_KEY = 'meta/dashboard/degradation-signals';

/**
 * The worker's 403 `error` for a signed-in user with no org membership (and not staff): every
 * route, `/api/me` included. A new user has none until their first API key creates a personal
 * org, so the client shows the no-organization page for it instead of treating it as signed out.
 */
export const WORKER_ERR_NO_ORG = 'No organization membership';

/** The worker's 404 `error` when the org has no dashboard KV key synced yet. */
export const WORKER_ERR_NO_DATA = 'No data available';

/** The worker's 404 `error` when no calibration has been synced for the org. A new org has none. */
export const WORKER_ERR_NO_CALIBRATION_DATA = 'No calibration data available';

/** The worker's 404 `error` when no privacy status has been synced for the org (GET /api/org/privacy). */
export const WORKER_ERR_NO_PRIVACY_DATA = 'No privacy status has been synced for this organization yet';

/**
 * Whether a 404 body is the worker's no-data answer carrying `message`: the org
 * exists but nothing has been synced for it yet. For `useApiQuery`'s `onNotFound`,
 * so a new org reads as empty rather than as an error.
 */
export function isWorkerNoData(body: unknown, message: string): boolean {
  return body !== null && typeof body === 'object' && 'error' in body && body.error === message;
}
