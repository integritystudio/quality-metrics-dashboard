/**
 * API route tests: /api/evaluations/trace/:traceId.
 *
 * Approach C — fixture HTTP server in place of vi.mock, so CloudBackend's
 * query path and the real data-loader run end-to-end. A test run with
 * OBTOOL_API_URL unset fails loudly (CloudBackend constructor throws).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { installFixtureServer, evalToWire } from './support/fixture-server.js';
import { evaluationRoutes } from '../api/routes/evaluations.js';
import type { TraceEvaluationsResponse } from './support/api-responses.js';
import { makeEvaluation } from './support/fixtures.js';
import { skipRetryBackoff } from './support/skip-retry-backoff.js';
import { captureConsoleWarnings } from '../../worker/__tests__/support/console.js';
import { HttpStatus } from '../lib/http-constants.js';

const fixture = installFixtureServer();

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /evaluations/trace/:traceId', () => {
  it('returns 200 with evaluations array for valid traceId', async () => {
    const res = await evaluationRoutes.request('/evaluations/trace/abc-123');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<TraceEvaluationsResponse>();
    expect(body).toHaveProperty('evaluations');
    expect(Array.isArray(body.evaluations)).toBe(true);
  });

  it('returns evaluations from data-loader', async () => {
    fixture.setEvals([evalToWire(makeEvaluation({ traceId: 'abc-123' }))]);

    const res = await evaluationRoutes.request('/evaluations/trace/abc-123');
    const body = await res.json<TraceEvaluationsResponse>();
    expect(body.evaluations).toHaveLength(1);
  });

  it('returns 500 when backend throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await evaluationRoutes.request('/evaluations/trace/abc-123');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});
