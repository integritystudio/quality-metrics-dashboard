/**
 * API route tests: /api/dashboard and /api/quality/live.
 *
 * Approach C — fixture HTTP server. The real data-loader and CloudBackend run,
 * and so do the parent's computeDashboardSummary, computeRoleView and computeCQI.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { installFixtureServer, evalToWire } from './support/fixture-server.js';

import { dashboardRoutes } from '../api/routes/dashboard.js';
import { qualityRoutes } from '../api/routes/quality.js';
import type {
  DashboardResponse,
  ErrorResponse,
  HealthResponse,
  RoleViewResponse,
} from './support/api-responses.js';
import { EVAL_NANOS, makeEvaluation, recentEvalNanos } from './support/fixtures.js';
import { skipRetryBackoff } from './support/skip-retry-backoff.js';
import { captureConsoleWarnings } from '../../worker/__tests__/support/console.js';
import { HttpStatus } from '../lib/http-constants.js';
import type { QualityLiveData } from '../types.js';

const fixture = installFixtureServer();

/** An `llm` evaluation: the dashboard summary drops the `seed` cohort makeEvaluation defaults to. */
const EVIDENCE_EVALUATOR_TYPE = 'llm';
const RELEVANCE_SCORE = 0.85;
const COHERENCE_SCORE = 0.9;
const AVG_CLOSE_TO_DIGITS = 3;

function makeMockEval(name = 'relevance', score = RELEVANCE_SCORE, timestamp = EVAL_NANOS) {
  return makeEvaluation({ evaluationName: name, scoreValue: score, timestamp, evaluatorType: EVIDENCE_EVALUATOR_TYPE });
}

// /dashboard route

describe('GET /dashboard', () => {
  beforeEach(() => {
    fixture.setEvals([evalToWire(makeMockEval('relevance', RELEVANCE_SCORE, recentEvalNanos()))]);
  });

  it('rejects invalid period with 400', async () => {
    const res = await dashboardRoutes.request('/dashboard?period=99d');
    expect(res.status).toBe(HttpStatus.BadRequest);
    const body = await res.json<ErrorResponse>();
    expect(body).toHaveProperty('error');
  });

  it('rejects invalid role with 400', async () => {
    const res = await dashboardRoutes.request('/dashboard?period=7d&role=superadmin');
    expect(res.status).toBe(HttpStatus.BadRequest);
    const body = await res.json<ErrorResponse>();
    expect(body).toHaveProperty('error');
  });

  it('returns 200 with metrics, cqi, sparklines for valid period', async () => {
    const res = await dashboardRoutes.request('/dashboard?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<DashboardResponse>();
    expect(body).toHaveProperty('metrics');
    expect(body).toHaveProperty('cqi');
    expect(body).toHaveProperty('sparklines');
    const relevance = body.metrics.find((m) => m.name === 'relevance');
    expect(relevance?.values.avg).toBeCloseTo(RELEVANCE_SCORE, AVG_CLOSE_TO_DIGITS);
    expect(relevance?.sampleCount).toBe(1);
    expect(body.cqi?.contributions.map((entry) => entry.metric)).toEqual(['relevance']);
  });

  it('accepts 24h period', async () => {
    const res = await dashboardRoutes.request('/dashboard?period=24h');
    expect(res.status).toBe(HttpStatus.Ok);
  });

  it('accepts 30d period', async () => {
    const res = await dashboardRoutes.request('/dashboard?period=30d');
    expect(res.status).toBe(HttpStatus.Ok);
  });

  it('returns the executive view with cqi for executive role', async () => {
    const res = await dashboardRoutes.request('/dashboard?period=7d&role=executive');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<RoleViewResponse>();
    expect(body.role).toBe('executive');
    expect(body).toHaveProperty('cqi');
  });

  it('returns the operator view without cqi for operator role', async () => {
    const res = await dashboardRoutes.request('/dashboard?period=7d&role=operator');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<RoleViewResponse>();
    expect(body.role).toBe('operator');
    expect(body).not.toHaveProperty('cqi');
  });

  it('returns sparklines as object keyed by metric name', async () => {
    const res = await dashboardRoutes.request('/dashboard?period=7d');
    const body = await res.json<DashboardResponse>();
    const sparklines = body.sparklines;
    expect(typeof sparklines).toBe('object');
    // sparklines keys come from the evaluation Map returned by loadEvaluationsByMetric;
    // the fixture serves a 'relevance' evaluation so 'relevance' is a key.
    expect(sparklines).toHaveProperty('relevance');
    const vals = sparklines.relevance as Array<number | null>;
    expect(Array.isArray(vals)).toBe(true);
    expect(vals.length).toBeGreaterThan(0);
    expect(vals.every(v => v === null || typeof v === 'number')).toBe(true);
  });

  it('returns 500 when data-loader throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await dashboardRoutes.request('/dashboard?period=7d');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});

// /health route

describe('GET /health', () => {
  it('returns 200 with status and hasData', async () => {
    // fixture /health returns { status: 'ok' }, /v1/evaluations returns []
    const res = await dashboardRoutes.request('/health');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<HealthResponse>();
    expect(body).toHaveProperty('status');
    expect(body).toHaveProperty('hasData');
  });

  it('returns 500 when the evaluations query throws', async () => {
    // healthCheck() catches errors from be.healthCheck() internally (returns
    // error status instead of throwing). be.queryEvaluations() is NOT caught
    // by healthCheck(), so failing /v1/evaluations propagates to the route.
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await dashboardRoutes.request('/health');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});

// /quality/live route

describe('GET /quality/live', () => {
  const ONE_HOUR_NANOS = 3_600_000_000_000n;

  beforeEach(() => {
    fixture.setEvals([
      evalToWire(makeMockEval('relevance', RELEVANCE_SCORE, EVAL_NANOS + ONE_HOUR_NANOS), 1),
      evalToWire(makeMockEval('coherence', COHERENCE_SCORE, EVAL_NANOS), 2),
    ]);
  });

  it('returns 200 with metrics, sessionCount, lastUpdated', async () => {
    const res = await qualityRoutes.request('/quality/live');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<QualityLiveData>();
    expect(body).toHaveProperty('metrics');
    expect(body).toHaveProperty('sessionCount');
    expect(body).toHaveProperty('lastUpdated');
  });

  it('returns metrics sorted by name', async () => {
    const res = await qualityRoutes.request('/quality/live');
    const body = await res.json<QualityLiveData>();
    const names = body.metrics.map((m) => m.name);
    expect(names).toEqual(names.toSorted());
  });

  it('each metric has name, score, evaluatorType, timestamp', async () => {
    const res = await qualityRoutes.request('/quality/live');
    const body = await res.json<QualityLiveData>();
    for (const m of body.metrics) {
      expect(m).toHaveProperty('name');
      expect(m).toHaveProperty('score');
      expect(m).toHaveProperty('evaluatorType');
      expect(m).toHaveProperty('timestamp');
    }
  });

  it('reports the newest evaluation time as ISO 8601', async () => {
    const NS_PER_MS = 1_000_000n;
    const res = await qualityRoutes.request('/quality/live');
    const body = await res.json<QualityLiveData>();
    expect(body.lastUpdated).toBe(new Date(Number((EVAL_NANOS + ONE_HOUR_NANOS) / NS_PER_MS)).toISOString());
  });

  it('handles empty evaluation map gracefully', async () => {
    fixture.reset(); // empty evals
    const res = await qualityRoutes.request('/quality/live');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<QualityLiveData>();
    expect(body.metrics).toHaveLength(0);
  });

  it('returns 500 when data-loader throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await qualityRoutes.request('/quality/live');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});

describe('GET /degradation-signals', () => {
  const DAY_MS = 86_400_000;
  const DAYS = 6;

  it('reports each metric on the headline judge\'s scores alone', async () => {
    const daily = (evaluator: string, score: number, firstId: number): Array<ReturnType<typeof evalToWire>> =>
      Array.from({ length: DAYS }, (_, day) => evalToWire({ ...makeMockEval('relevance', score, recentEvalNanos((day + 1 / 2) * DAY_MS)), evaluator }, firstId + day));
    fixture.setEvals([...daily('dashboard:judge-consolidated', RELEVANCE_SCORE, 1), ...daily('hook:stop-quality-evaluation', 0, 1 + DAYS)]);

    const res = await qualityRoutes.request('/degradation-signals?period=7d');

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toMatchObject({ period: '7d', reports: [{ metricName: 'relevance', evaluationCount: DAYS, signal: { ewmaDriftDetected: false } }] });
  });
});
