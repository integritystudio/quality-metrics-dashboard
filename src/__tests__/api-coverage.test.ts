/**
 * API route tests: /api/coverage.
 *
 * Approach C — fixture HTTP server. The real data-loader and CloudBackend run,
 * and the parent's computeCoverageMatrix builds the grid from what they load.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { installFixtureServer, evalToWire } from './support/fixture-server.js';

import { coverageRoutes } from '../api/routes/coverage.js';
import type { CoverageResponse, ErrorResponse } from './support/api-responses.js';
import { skipRetryBackoff } from './support/skip-retry-backoff.js';
import { captureConsoleWarnings } from '../../worker/__tests__/support/console.js';
import { PERCENT_MULTIPLIER } from '../lib/constants.js';
import { HttpStatus } from '../lib/http-constants.js';
import { COVERAGE_EXCLUDED_METRICS } from '../api/api-constants.js';

const fixture = installFixtureServer();

const JUDGE_EVALUATOR_TYPE = 'llm';
const EXCLUDED_METRIC_TRACE = 'trace-4';
/** Rule-based per-span evaluations, which count toward coverage like any other kind. */
const RULE_EVALUATOR_TYPE = 'rule';

/** relevance judged on two traces, coherence on one, plus a rule eval on a third trace. */
function serveCoverageEvals(): void {
  fixture.setEvals([
    { evaluationName: 'relevance', traceId: 'trace-1', sessionId: 'sess-1', evaluatorType: JUDGE_EVALUATOR_TYPE },
    { evaluationName: 'relevance', traceId: 'trace-2', sessionId: 'sess-1', evaluatorType: JUDGE_EVALUATOR_TYPE },
    { evaluationName: 'coherence', traceId: 'trace-1', sessionId: 'sess-1', evaluatorType: JUDGE_EVALUATOR_TYPE },
    { evaluationName: 'tool_correctness', traceId: 'trace-3', sessionId: 'sess-2', evaluatorType: RULE_EVALUATOR_TYPE },
    ...[...COVERAGE_EXCLUDED_METRICS].map(evaluationName => (
      { evaluationName, traceId: EXCLUDED_METRIC_TRACE, sessionId: 'sess-3', evaluatorType: JUDGE_EVALUATOR_TYPE }
    )),
  ].map((e, i) => evalToWire(e, i + 1)));
}

beforeEach(() => {
  serveCoverageEvals();
});

describe('GET /coverage', () => {

  it('rejects invalid period with 400', async () => {
    const res = await coverageRoutes.request('/coverage?period=99d');
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('rejects invalid inputKey with 400', async () => {
    const res = await coverageRoutes.request('/coverage?period=7d&inputKey=invalid');
    expect(res.status).toBe(HttpStatus.BadRequest);
    const body = await res.json<ErrorResponse>();
    expect(body.error).toContain('inputKey');
  });

  it('returns the columnar matrix the Worker also serves', async () => {
    const res = await coverageRoutes.request('/coverage?period=7d');

    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<CoverageResponse>();
    expect(body.period).toBe('7d');
    expect(body.metrics.toSorted()).toEqual(['coherence', 'relevance', 'tool_correctness']);
    expect(body.inputs.toSorted()).toEqual(['trace-1', 'trace-2', 'trace-3']);
    expect(body.counts).toHaveLength(body.metrics.length);
    for (const row of body.counts) expect(row).toHaveLength(body.inputs.length);
    // 4 of the 9 metric x input cells are evaluated.
    const evaluatedCells = 4;
    const totalCells = body.metrics.length * body.inputs.length;
    // The parent rounds the percentage, and 4/9 does not divide evenly.
    expect(body.overallCoveragePercent).toBeCloseTo((evaluatedCells / totalCells) * PERCENT_MULTIPLIER, 1);
  });

  it('counts rule-based evaluations toward coverage', async () => {
    const res = await coverageRoutes.request('/coverage?period=7d');
    const body = await res.json<CoverageResponse>();
    expect(body.metrics).toContain('tool_correctness');
    expect(body.inputs).toContain('trace-3');
  });

  it('drops the survival-fitness metrics and the inputs only they cover', async () => {
    const res = await coverageRoutes.request('/coverage?period=7d');
    const body = await res.json<CoverageResponse>();
    expect(body.metrics).not.toContain('code_survival_tier3');
    expect(body.metrics).not.toContain('doc_survival_tier3');
    expect(body.inputs).not.toContain(EXCLUDED_METRIC_TRACE);
  });

  it('keys inputs by session with inputKey=sessionId', async () => {
    const res = await coverageRoutes.request('/coverage?period=7d&inputKey=sessionId');
    const body = await res.json<CoverageResponse>();
    expect(body.inputs.toSorted()).toEqual(['sess-1', 'sess-2']);
  });

  it('does not ship the dense cell list that breached the KV value limit', async () => {
    const res = await coverageRoutes.request('/coverage?period=7d');

    const body = await res.json<Record<string, unknown>>();
    expect(body).not.toHaveProperty('cells');
    expect(body).not.toHaveProperty('gaps');
  });

  it('accepts inputKey=traceId', async () => {
    const res = await coverageRoutes.request('/coverage?period=7d&inputKey=traceId');
    expect(res.status).toBe(HttpStatus.Ok);
  });

  it('accepts inputKey=sessionId', async () => {
    const res = await coverageRoutes.request('/coverage?period=7d&inputKey=sessionId');
    expect(res.status).toBe(HttpStatus.Ok);
  });

  it('returns 500 when backend throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await coverageRoutes.request('/coverage?period=7d');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});
