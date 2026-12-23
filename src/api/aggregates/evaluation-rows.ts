/**
 * Per-metric evaluation row projection (`GET /api/metrics/:name/evaluations`),
 * shared by the API route (`routes/metrics.ts`) and the KV sync Workflow.
 *
 * Callers sort (`newestFirst`) and slice; this module projects one evaluation record.
 */

import { resolveScoreLabelWithSource } from '../parent/qfe-label-ordinals.js';
import type { EvaluationResult } from '../../types.js';

export type EvaluationRow = {
  /** 0 when the evaluation carries no score; `unscored` then says so. */
  score: number;
  unscored?: true;
  explanation: string | undefined;
  traceId: string | undefined;
  timestamp: bigint | string | number;
  evaluator: string | undefined;
  label: string | undefined;
  labelDerived: boolean;
  evaluatorType: string | undefined;
  evaluatorKind: string | undefined;
  cohort: string | undefined;
  spanId: string | undefined;
  sessionId: string | undefined;
  agentName: string | undefined;
  trajectoryLength: number | undefined;
  stepScores: unknown;
  toolVerifications: unknown;
}

/** Sort order of the stored rows, which the dev API must match. A comparator because d3's `descending` takes no bigint. */
export function newestFirst(a: Pick<EvaluationResult, 'timestamp'>, b: Pick<EvaluationResult, 'timestamp'>): number {
  return a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0;
}

/** Project one `EvaluationResult` into the row shape the evaluations table reads. */
export function projectEvaluationRow(e: EvaluationResult): EvaluationRow {
  const { label, derived } = resolveScoreLabelWithSource(e);
  return {
    score: e.scoreValue ?? 0,
    ...(e.scoreValue == null && { unscored: true as const }),
    explanation: e.explanation,
    traceId: e.traceId,
    timestamp: e.timestamp,
    evaluator: e.evaluator,
    label,
    labelDerived: derived,
    evaluatorType: e.evaluatorType,
    evaluatorKind: e.evaluatorKind,
    cohort: e.cohort,
    spanId: e.spanId,
    sessionId: e.sessionId,
    agentName: e.agentName,
    trajectoryLength: e.trajectoryLength,
    stepScores: e.stepScores,
    toolVerifications: e.toolVerifications,
  };
}
