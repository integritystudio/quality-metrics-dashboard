/**
 * API route tests: /api/metrics/:name and /api/metrics/:name/evaluations.
 *
 * Approach C — fixture HTTP server. The real data-loader and CloudBackend run,
 * and so do the parent's metric registry, aggregation, detail and dynamics
 * computations.
 *
 * The fixture ignores the date window, so `/metrics/:name`'s current- and
 * previous-period loads receive the same rows: with data the trend is `stable`.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { installFixtureServer, evalToWire } from './support/fixture-server.js';

import { metricsRoutes } from '../api/routes/metrics.js';
import type { ErrorResponse, MetricDetailResponse, MetricEvaluationsResponse } from './support/api-responses.js';
import type { EvaluationResult } from '../types.js';
import { defined } from './support/defined.js';
import { skipRetryBackoff } from './support/skip-retry-backoff.js';
import { captureConsoleWarnings } from '../../worker/__tests__/support/console.js';
import { HttpStatus } from '../lib/http-constants.js';

const fixture = installFixtureServer();

/**
 * Fixtures typed off real parent types — drift-detecting.
 */
const EVAL_NANOS = 1737000000000000000n;
const ONE_HOUR_NANOS = 3_600_000_000_000n;
const DEFAULT_SCORE = 0.85;
const CLOSE_TO_DIGITS = 3;
const SCORES_ASCENDING = [0.3, 0.6, 0.9];
const SCORES_DESCENDING = SCORES_ASCENDING.toReversed();

function makeMockEval(overrides: Partial<EvaluationResult> = {}): EvaluationResult {
  return {
    evaluationName: 'relevance',
    scoreValue: DEFAULT_SCORE,
    timestamp: EVAL_NANOS,
    traceId: 'trace-001',
    evaluatorType: 'seed',
    scoreLabel: 'relevant',
    explanation: 'Response is relevant.',
    evaluator: 'seed-hash',
    spanId: 'span-001',
    sessionId: 'sess-001',
    agentName: 'general-purpose',
    trajectoryLength: 3,
    ...overrides,
  };
}

// /metrics/:name route

describe('GET /metrics/:name', () => {
  beforeEach(() => {
    fixture.setEvals([evalToWire(makeMockEval())]);
  });

  it('returns 404 for unknown metric', async () => {
    const res = await metricsRoutes.request('/metrics/nonexistent?period=7d');
    expect(res.status).toBe(HttpStatus.NotFound);
    const body = await res.json<ErrorResponse>();
    expect(body).toHaveProperty('error');
  });

  it('returns 400 for invalid period', async () => {
    const res = await metricsRoutes.request('/metrics/relevance?period=99d');
    expect(res.status).toBe(HttpStatus.BadRequest);
    const body = await res.json<ErrorResponse>();
    expect(body).toHaveProperty('error');
  });

  it('returns 400 for topN out of range', async () => {
    const res = await metricsRoutes.request('/metrics/relevance?period=7d&topN=0');
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 400 for bucketCount out of range', async () => {
    const res = await metricsRoutes.request('/metrics/relevance?period=7d&bucketCount=1');
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 200 with metric detail for valid request', async () => {
    const res = await metricsRoutes.request('/metrics/relevance?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<MetricDetailResponse>();
    expect(body).toHaveProperty('name', 'relevance');
    expect(body).toHaveProperty('values');
    expect(body).toHaveProperty('sampleCount');
    expect(body.values.avg).toBeCloseTo(DEFAULT_SCORE, CLOSE_TO_DIGITS);
    expect(body.sampleCount).toBe(1);
  });

  it('includes dynamics with a numeric velocity when trend is present', async () => {
    // A velocity of null is what the route returned in production while it
    // passed the previous trend where computeMetricDynamics takes the period length.
    const res = await metricsRoutes.request('/metrics/relevance?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<MetricDetailResponse>();
    expect(body.trend?.direction).toBe('stable');
    expect(typeof body.dynamics?.velocity).toBe('number');
  });

  it('omits trend and dynamics when there is no data', async () => {
    fixture.reset();
    const res = await metricsRoutes.request('/metrics/relevance?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<MetricDetailResponse>();
    expect(body.sampleCount).toBe(0);
    expect(body.trend).toBeUndefined();
    expect(body.dynamics).toBeUndefined();
  });

  it('returns 500 when backend throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await metricsRoutes.request('/metrics/relevance?period=7d');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});

// /metrics/:name/evaluations route

describe('GET /metrics/:name/evaluations', () => {
  // Descending timestamps, one hour apart.
  const evals = [
    makeMockEval({ scoreValue: 0.9, timestamp: EVAL_NANOS + ONE_HOUR_NANOS * 2n, scoreLabel: 'relevant' }),
    makeMockEval({ scoreValue: 0.6, timestamp: EVAL_NANOS + ONE_HOUR_NANOS, scoreLabel: 'partial' }),
    makeMockEval({ scoreValue: 0.3, timestamp: EVAL_NANOS, scoreLabel: 'irrelevant' }),
  ];

  beforeEach(() => {
    fixture.setEvals(evals.map((e, i) => evalToWire(e, i + 1)));
  });

  it('returns 404 for unknown metric', async () => {
    const res = await metricsRoutes.request('/metrics/nonexistent/evaluations?period=7d');
    expect(res.status).toBe(HttpStatus.NotFound);
  });

  it('returns 400 for invalid period', async () => {
    const res = await metricsRoutes.request('/metrics/relevance/evaluations?period=bad');
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 200 with rows, total, hasMore', async () => {
    const res = await metricsRoutes.request('/metrics/relevance/evaluations?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<MetricEvaluationsResponse>();
    expect(body).toHaveProperty('rows');
    expect(body).toHaveProperty('total');
    expect(body).toHaveProperty('hasMore');
    expect(body).toHaveProperty('limit');
    expect(body).toHaveProperty('offset');
  });

  it('total matches evaluation count', async () => {
    const res = await metricsRoutes.request('/metrics/relevance/evaluations?period=7d');
    const body = await res.json<MetricEvaluationsResponse>();
    expect(body.total).toBe(evals.length);
  });

  it('treats an empty scoreLabel as no filter, as the Worker does', async () => {
    const body = async (query: string) => (await metricsRoutes.request(`/metrics/relevance/evaluations?period=7d${query}`)).json();
    expect(await body('&scoreLabel=')).toEqual(await body(''));
  });

  it('filters by scoreLabel', async () => {
    const res = await metricsRoutes.request('/metrics/relevance/evaluations?period=7d&scoreLabel=relevant');
    const body = await res.json<MetricEvaluationsResponse>();
    expect(body.total).toBe(1);
    expect(defined(body.rows[0]).label).toBe('relevant');
  });

  it('sorts score_asc correctly', async () => {
    const res = await metricsRoutes.request('/metrics/relevance/evaluations?period=7d&sortBy=score_asc');
    const body = await res.json<MetricEvaluationsResponse>();
    expect(body.rows.map((r) => r.score)).toEqual(SCORES_ASCENDING);
  });

  it('sorts score_desc correctly', async () => {
    const res = await metricsRoutes.request('/metrics/relevance/evaluations?period=7d&sortBy=score_desc');
    const body = await res.json<MetricEvaluationsResponse>();
    expect(body.rows.map((r) => r.score)).toEqual(SCORES_DESCENDING);
  });

  it.each([['score_asc', SCORES_ASCENDING], ['score_desc', SCORES_DESCENDING]])('puts an unscored evaluation last under %s', async (sortBy, scores) => {
    const unscored = { ...evalToWire(makeMockEval({ traceId: 'trace-unscored' })), score_value: null };
    fixture.setEvals([unscored, ...evals.map((e, i) => evalToWire(e, i + 2))]);
    const res = await metricsRoutes.request(`/metrics/relevance/evaluations?period=7d&sortBy=${sortBy}`);
    const body = await res.json<MetricEvaluationsResponse>();
    expect(body.rows.map((r) => (r.unscored ? null : r.score))).toEqual([...scores, null]);
  });

  it('pagination with limit and offset', async () => {
    const res = await metricsRoutes.request('/metrics/relevance/evaluations?period=7d&limit=2&offset=1');
    const body = await res.json<MetricEvaluationsResponse>();
    expect(body.rows).toHaveLength(2);
    expect(body.total).toBe(evals.length);
    expect(body.hasMore).toBe(false);
  });

  it('hasMore is true when offset+limit < total', async () => {
    const res = await metricsRoutes.request('/metrics/relevance/evaluations?period=7d&limit=1&offset=0');
    const body = await res.json<MetricEvaluationsResponse>();
    expect(body.hasMore).toBe(true);
  });

  it('row shape has required fields', async () => {
    const res = await metricsRoutes.request('/metrics/relevance/evaluations?period=7d&limit=1');
    const body = await res.json<MetricEvaluationsResponse>();
    const row = body.rows[0];
    expect(row).toHaveProperty('score');
    expect(row).toHaveProperty('timestamp');
    expect(row).toHaveProperty('traceId');
    expect(row).toHaveProperty('evaluator');
    expect(row).toHaveProperty('label');
  });
});
