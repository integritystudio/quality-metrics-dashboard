/**
 * When the turn an evaluation scores happened, as opposed to when the row was
 * written. A judge's row is dated when the judge finished
 * (EVAL-EVENT-TIME-JUDGE-FINISHED), which can be days after its turn, so every
 * reader that means "the turn's time" (finding judged turns, the charts, the
 * period views) reads it here. Workers-safe: the KV sync bundles it.
 */
import { JUDGE_RECORD_ATTRS } from 'observability-toolkit-judge-provider/evaluation-record';
import { timestampToMs } from './timestamps.js';

/** Pre-EVAL-WEBHOOK-EVENT-TIME rows kept the client's event time here; their timestamp is receipt time. */
export const LEGACY_EVENT_TIME_ATTR = 'evaluatedAtMs';

export type TurnDatedRow = {
  timestamp: string | number | bigint;
  attributes?: Record<string, unknown> | undefined;
};

/**
 * The legacy event-time attribute, then `integritystudio.evaluation.turn.timestamp`
 * (written as an ISO string; a number is read as epoch ms), then the row's own time.
 * A value that does not parse as a date falls through to the row's time.
 */
export function evaluationTurnMs(row: TurnDatedRow): number {
  const legacy = row.attributes?.[LEGACY_EVENT_TIME_ATTR];
  if (typeof legacy === 'number' && Number.isFinite(legacy)) return legacy;
  const turn = row.attributes?.[JUDGE_RECORD_ATTRS.TURN_TIMESTAMP];
  if (typeof turn === 'number' && Number.isFinite(turn)) return turn;
  if (typeof turn === 'string') {
    const ms = Date.parse(turn);
    if (!Number.isNaN(ms)) return ms;
  }
  return timestampToMs(row.timestamp);
}
