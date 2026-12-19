/**
 * Coverage matrix (`GET /api/coverage`), built once for both the API route
 * (`routes/coverage.ts`) and the KV sync Workflow.
 *
 * Callers load the evaluations; this module filters and projects them.
 */

import { computeCoverageMatrix, type CoverageInput } from '../parent/quality-visualization.js';
import { COVERAGE_EXCLUDED_METRICS } from '../api-constants.js';
import type { InputKey } from '../../lib/query-schemas.js';

/** What the coverage matrix reads from a row; a full `EvaluationResult` qualifies. */
export type CoverageRow = CoverageInput;

/** Drop every metric in `COVERAGE_EXCLUDED_METRICS`; every evaluator kind counts toward coverage. */
export function filterCoverageMetrics<Row>(byMetric: Map<string, Row[]>): Map<string, Row[]> {
  const filtered = new Map<string, Row[]>();
  for (const [metric, evals] of byMetric) {
    if (COVERAGE_EXCLUDED_METRICS.has(metric) || evals.length === 0) continue;
    filtered.set(metric, evals);
  }
  return filtered;
}

/**
 * Coverage matrix: metrics × inputs (traceId or sessionId) counts.
 * The route and the sync both call `filterCoverageMetrics` then `computeCoverageMatrix`,
 * so one fixture through both yields the same value.
 */
export function computeCoverage(
  evaluationsByMetric: Map<string, CoverageRow[]>,
  options: {
    inputKey: InputKey;
    maxInputs?: number;
  },
): ReturnType<typeof computeCoverageMatrix> {
  return computeCoverageMatrix(filterCoverageMetrics(evaluationsByMetric), options);
}
