/**
 * API route tests: /api/pipeline.
 *
 * Approach C — fixture HTTP server. The real data-loader and CloudBackend run,
 * and so do the parent's computeDashboardSummary and computePipelineView.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { installFixtureServer, evalToWire } from './support/fixture-server.js';

import { pipelineRoutes } from '../api/routes/pipeline.js';
import type { PipelineResult } from '../types.js';
import { recentEvalNanos } from './support/fixtures.js';
import { skipRetryBackoff } from './support/skip-retry-backoff.js';
import { captureConsoleWarnings } from '../../worker/__tests__/support/console.js';
import { HttpStatus } from '../lib/http-constants.js';

const fixture = installFixtureServer();

type PipelineResponse = PipelineResult & { period: string };

/** An `llm` evaluation counts as evidence; the summary drops makeEvaluation's `seed` default. */
const EVIDENCE_EVALUATOR_TYPE = 'llm';
/** Above relevance's warning threshold, so no stage reaches `alerted`. */
const HEALTHY_SCORES = [0.9, 0.95, 0.92];

beforeEach(() => {
  fixture.setEvals(HEALTHY_SCORES.map((scoreValue, i) => evalToWire({
    evaluationName: 'relevance',
    scoreValue,
    evaluatorType: EVIDENCE_EVALUATOR_TYPE,
    timestamp: recentEvalNanos(),
  }, i + 1)));
});

describe('GET /pipeline', () => {

  it('rejects invalid period with 400', async () => {
    const res = await pipelineRoutes.request('/pipeline?period=99d');
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 200 with period and pipeline data', async () => {
    const res = await pipelineRoutes.request('/pipeline?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<PipelineResponse>();
    expect(body.period).toBe('7d');
    expect(body.stages.map((stage) => stage.name)).toEqual(['ingested', 'scored', 'evaluated', 'alerted']);
  });

  it('carries every served evaluation through to evaluated, none alerted', async () => {
    const res = await pipelineRoutes.request('/pipeline?period=7d');
    const body = await res.json<PipelineResponse>();
    const entryCounts = Object.fromEntries(body.stages.map((stage) => [stage.name, stage.entryCount]));
    expect(entryCounts).toEqual({ ingested: 3, scored: 3, evaluated: 3, alerted: 0 });
  });

  it('reports empty stages when there is no data', async () => {
    fixture.reset();
    const res = await pipelineRoutes.request('/pipeline?period=7d');
    const body = await res.json<PipelineResponse>();
    expect(body.stages.every((stage) => stage.entryCount === 0)).toBe(true);
  });

  it.each(['24h', '7d', '30d', '90d'])('accepts period %s', async (period) => {
    const res = await pipelineRoutes.request(`/pipeline?period=${period}`);
    expect(res.status).toBe(HttpStatus.Ok);
  });

  it('returns 500 when backend throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await pipelineRoutes.request('/pipeline?period=7d');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});
