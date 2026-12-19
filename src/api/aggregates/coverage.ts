/**
 * Coverage matrix (`GET /api/coverage`), built once for both the API route
 * (`routes/coverage.ts`) and the KV sync Workflow.
 *
 * Callers load the evaluations; this module filters and projects them.
 */

import { computeCoverageMatrix, type CoverageInput } from '../parent/quality-visualization.js';
import { COVERAGE_EXCLUDED_METRICS, RULE_EVALUATOR_TYPE } from '../api-constants.js';
import type { EvaluationResult } from '../../types.js';
import type { InputKey } from '../../lib/query-schemas.js';

/** What the coverage matrix reads from a row; a full `EvaluationResult` qualifies. */
export type CoverageRow = CoverageInput & KindFields;

/** The fields that say whether a row is rule-based: the OBP16 kind, and the legacy key older rows carry. */
type KindFields = Pick<EvaluationResult, 'evaluatorKind' | 'evaluatorType'>;

/** Rule-based by its kind (OBP16+) or, on a legacy row with no kind, by `evaluatorType`, as `CloudBackend` matches. */
function isRuleEval(e: KindFields): boolean {
  return e.evaluatorKind === RULE_EVALUATOR_TYPE || e.evaluatorType === RULE_EVALUATOR_TYPE;
}

/**
 * Remove rule-based evaluations before computing the coverage matrix.
 * Rule evals have per-span traceId granularity that inflates the input universe
 * (CVG-RULE-FILTER). Keeps LLM judge evals and seed evals (no `rule` in
 * `evaluatorKind` or the legacy `evaluatorType`), and drops every metric in
 * `COVERAGE_EXCLUDED_METRICS`.
 */
export function filterJudgeEvals<Row extends KindFields>(
  byMetric: Map<string, Row[]>,
): Map<string, Row[]> {
  const filtered = new Map<string, Row[]>();
  for (const [metric, evals] of byMetric) {
    if (COVERAGE_EXCLUDED_METRICS.has(metric)) continue;
    const judgeEvals = evals.filter(e => !isRuleEval(e));
    if (judgeEvals.length > 0) filtered.set(metric, judgeEvals);
  }
  return filtered;
}

/**
 * Coverage matrix: metrics × inputs (traceId or sessionId) counts.
 * The route and the sync both call `filterJudgeEvals` then `computeCoverageMatrix`,
 * so one fixture through both yields the same value.
 */
export function computeCoverage(
  evaluationsByMetric: Map<string, CoverageRow[]>,
  options: {
    inputKey: InputKey;
    maxInputs?: number;
  },
): ReturnType<typeof computeCoverageMatrix> {
  const judgeOnly = filterJudgeEvals(evaluationsByMetric);
  return computeCoverageMatrix(judgeOnly, options);
}
