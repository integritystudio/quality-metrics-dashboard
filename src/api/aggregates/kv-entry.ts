/**
 * A KV entry as the sync writers hand it to Cloudflare: the serialised value and,
 * when the value carries run-time fields, the basis change detection hashes
 * instead. The parent's KV sync Workflow
 * (`services/kv-sync-workflow`) writes these.
 */

import { bigintReplacer, KV_SCHEMA_VERSION } from '../api-constants.js';
import { SECONDS } from '../parent/units.js';
import { PRIVACY_KV_KEY } from '../../lib/validation/privacy-schemas.js';

/** The org's privacy status (REDACTION-CONTENT-LEVELS step 3); the Worker reads it at GET /api/org/privacy. */
export { PRIVACY_KV_KEY };

const LOG_PREFIX = '[kv-entry]';

/** `hashBasis`, when set, is what change detection hashes instead of `value`. */
export type KVEntry = { key: string; value: string; expirationTtl?: number; hashBasis?: string };

const ORG_KEY_PREFIX = 'org:';

/** The key an org's copy of a logical key is stored under. */
export function orgPrefixedKey(orgId: string, key: string): string {
  return `${ORG_KEY_PREFIX}${orgId}:${key}`;
}

/**
 * The stored form of an entry's value, as the dashboard worker's `getKv()` unwraps it.
 * `value` is already JSON (`toKVValue`), so the version envelope is spliced
 * around it as text; parsing and re-serializing gave the same bytes.
 */
export function envelopedValue(entry: Pick<KVEntry, 'value'>): string {
  return `{"v":${JSON.stringify(KV_SCHEMA_VERSION)},"data":${entry.value}}`;
}

/** The literal `worker/index.ts` reads at GET /api/degradation-signals; keep the two in step. */
export const DEGRADATION_KV_KEY = 'meta/dashboard/degradation-signals';

/**
 * The key families and whole keys the parent's KV sync Workflow writes, as each
 * logical key's prefix (no `org:<id>:`). It takes a change here at its next deploy.
 */
export const WORKFLOW_OWNED_FAMILIES: readonly string[] = ['correlations:', 'coverage:', 'pipeline:', 'dashboard:', 'metric:', 'trend:', `${DEGRADATION_KV_KEY}:`, 'session:', 'trace:', 'evaluations:trace:', 'agent:', 'meta:agents:', 'meta:lastSync', 'system:lastSync', PRIVACY_KV_KEY];

/** A family entry ending in this is a key prefix; any other entry names one exact key. */
const FAMILY_PREFIX_END = ':';

/**
 * Whether the Workflow is the writer of this logical key (org prefix already stripped). An entry
 * ending in `:` owns every key under it; any other entry (`privacy`, `meta:lastSync`) owns that key
 * alone, so a later key that merely starts with the same text is not claimed.
 */
export function isWorkflowOwnedKey(logicalKey: string, families: readonly string[] = WORKFLOW_OWNED_FAMILIES): boolean {
  return families.some(family => (family.endsWith(FAMILY_PREFIX_END) ? logicalKey.startsWith(family) : logicalKey === family));
}

/**
 * TTL for per-trace and per-session KV entries (seconds).
 * Must exceed the longest `--days` query window so entries are not prematurely expired.
 * 90 days is 3x the default 30-day window and prevents unbounded key accumulation.
 */
export const KV_ENTRY_TTL_DAYS = 90;
export const KV_ENTRY_TTL_SECONDS = SECONDS.DAY * KV_ENTRY_TTL_DAYS;

/**
 * Serialize a KV entry value. Backend spans and evaluations carry `bigint`
 * timestamps (`startTimeUnixNano`, `endTimeUnixNano`, `timestamp`) that
 * `JSON.stringify` throws on; the replacer writes them in their decimal-string
 * wire form, which `timestampToMs` on the read side already accepts. Every KV
 * entry value must be built through this, never bare `JSON.stringify` — the
 * bigint-bearing types nest at varying depth (SYNC-KV-BIGINT). A replacer
 * rather than `jsonSafe`, which deep-copies the value before it is serialized.
 *
 * Throws when the value has no JSON form (`undefined`, a function, a symbol):
 * `JSON.stringify` returns `undefined` for those, and `kvBulkPut` splices the
 * value into its envelope as text, so nothing later would catch it
 * (KV-VALUE-NOT-JSON-UNGUARDED).
 */
export function toKVValue(value: unknown): string {
  const json: string | undefined = JSON.stringify(value, bigintReplacer);
  if (typeof json !== 'string') throw new TypeError(`${LOG_PREFIX} KV value has no JSON form (${typeof value})`);
  return json;
}

/** The view's own run-time stamp; a nested `timestamp` (`worstExplanation.timestamp`) is event time, i.e. data. */
const DASHBOARD_RUN_STAMP_FIELD = 'timestamp';
/** Each metric's query window, built from the run's `now`, at any depth. */
const DASHBOARD_PERIOD_FIELD = 'period';
/**
 * Sparkline bucket indices shift with the exact `now` — two runs on the same UTC
 * day over the same data disagree on which bucket holds an evaluation unless the
 * boundaries are day-aligned. Exclude from the hash so the key is not rewritten
 * solely because the run time moved within the same day (SYNC-DASHBOARD-TIMESTAMP-WRITES).
 */
const DASHBOARD_SPARKLINES_FIELD = 'sparklines';

/**
 * A dashboard summary or role view as a KV entry. The view's top-level `timestamp`,
 * each metric's `period`, and `sparklines` come from the run's clock, so the change
 * hash leaves them out and a sync over unchanged data rewrites no `dashboard:*` key
 * (SYNC-DASHBOARD-TIMESTAMP-WRITES). The stored value keeps them, so they show the
 * run that last changed the data, not the latest run.
 */
export function dashboardEntry(key: string, view: object): KVEntry {
  const hashBasis = JSON.stringify(view, function (this: unknown, field: string, v: unknown) {
    if (field === DASHBOARD_PERIOD_FIELD) return undefined;
    if (field === DASHBOARD_SPARKLINES_FIELD) return undefined;
    if (field === DASHBOARD_RUN_STAMP_FIELD && this === view) return undefined;
    return bigintReplacer(field, v);
  });
  return { key, value: toKVValue(view), hashBasis };
}
