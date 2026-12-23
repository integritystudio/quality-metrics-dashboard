/**
 * The per-trace KV entries, one builder per trace. The parent's KV sync
 * Workflow (`services/kv-sync-workflow`) calls it over one batch of trace ids
 * per step.
 */

import type { EvaluationResult, TraceSpan } from '../../types.js';
import { KV_ENTRY_TTL_SECONDS, toKVValue, type KVEntry } from './kv-entry.js';

export const TRACE_KEY_PREFIX = 'trace:';
export const TRACE_EVALS_KEY_PREFIX = 'evaluations:trace:';

/**
 * `evaluations:trace:<id>` and `trace:<id>` for one trace, each in the order its
 * read returned: spans newest start first; evaluations newest id first from the
 * Worker's D1 reader, and newest timestamp then newest id from obtool-api.
 * Spans/evaluations carry bigint timestamps, hence toKVValue. Both values hold the
 * same evaluations, so their JSON is built once and spliced in as text.
 */
export function traceEntries(traceId: string, evaluations: EvaluationResult[], spans: TraceSpan[]): KVEntry[] {
  const evaluationsJson = toKVValue(evaluations);
  return [
    {
      key: `${TRACE_EVALS_KEY_PREFIX}${traceId}`,
      value: `{"evaluations":${evaluationsJson}}`,
      expirationTtl: KV_ENTRY_TTL_SECONDS,
    },
    {
      key: `${TRACE_KEY_PREFIX}${traceId}`,
      value: `{"traceId":${JSON.stringify(traceId)},"spans":${toKVValue(spans)},"evaluations":${evaluationsJson}}`,
      expirationTtl: KV_ENTRY_TTL_SECONDS,
    },
  ];
}

/** The pair for every trace in `traceIds`, in that order, from maps of a whole org's evaluations and spans. */
export function buildTraceEntries(
  traceIds: string[],
  evalsByTrace: Map<string, EvaluationResult[]>,
  spansByTrace: Map<string, TraceSpan[]>,
): KVEntry[] {
  return traceIds.flatMap(traceId => traceEntries(traceId, evalsByTrace.get(traceId) ?? [], spansByTrace.get(traceId) ?? []));
}
