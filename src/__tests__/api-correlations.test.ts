/**
 * API route tests: /api/correlations.
 *
 * Approach C — fixture HTTP server. The real data-loader (isoToNs, grouping
 * by evaluationName) runs against CloudBackend pointing at the local fixture,
 * and the real computeCorrelationMatrix correlates what it loads.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { installFixtureServer, evalToWire } from './support/fixture-server.js';

import { correlationRoutes } from '../api/routes/correlations.js';
import { makeEvaluation } from './support/fixtures.js';
import { skipRetryBackoff } from './support/skip-retry-backoff.js';
import { captureConsoleWarnings } from '../../worker/__tests__/support/console.js';
import type { CorrelationsResult } from '../api/aggregates/correlations.js';
import { HttpStatus } from '../lib/http-constants.js';

const fixture = installFixtureServer();

describe('GET /correlations', () => {
  beforeEach(() => {
    fixture.setEvals([
      evalToWire(makeEvaluation({ evaluationName: 'relevance', scoreValue: 0.8, traceId: 't1' }), 1),
      evalToWire(makeEvaluation({ evaluationName: 'coherence', scoreValue: 0.9, traceId: 't1' }), 2),
    ]);
  });

  it('rejects invalid period with 400', async () => {
    const res = await correlationRoutes.request('/correlations?period=99d');
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 200 with correlations and metrics', async () => {
    const res = await correlationRoutes.request('/correlations?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<CorrelationsResult>();
    expect(body).toHaveProperty('correlations');
    expect(body).toHaveProperty('metrics');
  });

  it('metrics array contains metric names from data', async () => {
    const res = await correlationRoutes.request('/correlations?period=7d');
    const body = await res.json<CorrelationsResult>();
    expect(body.metrics.toSorted()).toEqual(['coherence', 'relevance']);
  });

  it('correlates each metric pair once, in name order', async () => {
    const res = await correlationRoutes.request('/correlations?period=7d');
    const body = await res.json<CorrelationsResult>();
    expect(body.correlations).toHaveLength(1);
    expect(body.correlations[0]).toMatchObject({ metricA: 'coherence', metricB: 'relevance' });
  });

  it('returns no correlations when there is no data', async () => {
    fixture.reset();
    const res = await correlationRoutes.request('/correlations?period=7d');
    const body = await res.json<CorrelationsResult>();
    expect(body).toEqual({ correlations: [], metrics: [] });
  });

  it.each(['24h', '7d', '30d', '90d'])('accepts period %s', async (period) => {
    fixture.reset();
    const res = await correlationRoutes.request(`/correlations?period=${period}`);
    expect(res.status).toBe(HttpStatus.Ok);
  });

  it('returns 500 when backend throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await correlationRoutes.request('/correlations?period=7d');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});
