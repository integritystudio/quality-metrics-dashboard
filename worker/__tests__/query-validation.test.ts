/**
 * Query-string validation on the data routes: each bad field answers 400 with its own error
 * string (the frontend shows it), defaults pick the KV key, a repeated key reads its first
 * value, and an empty ?role= means no role. Also: a handler that throws still answers in the
 * JSON error shape.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HTTPException } from 'hono/http-exception';
import app from '../index.js';
import { HttpStatus } from '../../src/lib/http-constants.js';
import { captureConsoleErrors } from './support/console.js';
import type { MemoryKv } from './support/memory-kv.js';
import { BYPASS_BINDINGS, BYPASS_HEADERS, BYPASS_ORG_ID, makeCtx, makeWorkerEnv, orgKv } from './support/worker-env.js';

function pipelinePayload(period: string) {
  return { period, stages: [{ name: `stage-${period}` }], totalEvaluations: 1 };
}

function correlationsPayload(period: string) {
  return { correlations: [{ period }], metrics: [] };
}

const TREND_24H = { metric: 'm', period: '24h', bucketCount: 1, totalEvaluations: 1, trendData: [], narrowed: false };
const DASHBOARD_7D = { overallStatus: 'healthy', metrics: [] };
const EVALUATIONS_30D = { rows: [{ score: 3, label: 'pass' }, { score: 1, label: 'pass' }, { score: 2, label: 'fail' }] };
/** As the KV sync stores them: an evaluation without a score holds 0 and says `unscored`. */
const WITH_UNSCORED_24H = { rows: [{ score: 2 }, { score: 0, unscored: true }, { score: 1 }] };
const EVALUATIONS_7D = { rows: [{ score: 9, label: 'pass' }] };

/** Every period's key holds its own payload, so a response shows which key was read. */
function syncedKv(): MemoryKv {
  return orgKv(BYPASS_ORG_ID, {
    'pipeline:24h': pipelinePayload('24h'),
    'pipeline:7d': pipelinePayload('7d'),
    'pipeline:30d': pipelinePayload('30d'),
    'correlations:7d': correlationsPayload('7d'),
    'correlations:30d': correlationsPayload('30d'),
    'trend:m:24h': TREND_24H,
    'dashboard:7d': DASHBOARD_7D,
    'metric:evaluations:m:30d': EVALUATIONS_30D,
    'metric:evaluations:m:7d': EVALUATIONS_7D,
    'metric:evaluations:m:24h': WITH_UNSCORED_24H,
  });
}

/** A KV binding whose every read fails with `err`. */
function failingKv(err: Error) {
  return { get: () => Promise.reject(err) };
}

function makeEnv(kv: unknown = syncedKv()) {
  return makeWorkerEnv({ DASHBOARD: kv, ...BYPASS_BINDINGS });
}

function get(path: string, env = makeEnv()): Promise<Response> {
  return Promise.resolve(app.request(path, { headers: BYPASS_HEADERS }, env, makeCtx()));
}

async function bodyOf(path: string): Promise<unknown> {
  return (await get(path)).json();
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: HttpStatus.Created })));
});

describe('400 with the failing field\'s error', () => {
  it.each([
    ['/api/trends/m?period=1y', 'Invalid period. Must be 24h, 7d, 30d, or 90d.'],
    ['/api/dashboard?period=', 'Invalid period. Must be 24h, 7d, 30d, or 90d.'],
    ['/api/dashboard?role=ceo', 'Invalid role. Must be executive, operator, or auditor.'],
    ['/api/metrics/m/evaluations?limit=0', 'Invalid pagination params. limit must be 1–200, offset must be >= 0.'],
    ['/api/metrics/m/evaluations?offset=-1', 'Invalid pagination params. limit must be 1–200, offset must be >= 0.'],
    ['/api/metrics/m/evaluations?sortBy=random', 'Invalid sortBy. Must be timestamp_desc, score_asc, or score_desc.'],
    ['/api/coverage?inputKey=spanId', 'Invalid inputKey. Must be traceId or sessionId.'],
  ])('%s', async (path, error) => {
    const res = await get(path);
    expect(res.status).toBe(HttpStatus.BadRequest);
    expect(await res.json()).toEqual({ error });
  });

  it('reports period before the fields after it', async () => {
    const res = await get('/api/metrics/m/evaluations?period=1y&sortBy=random');
    expect(await res.json()).toEqual({ error: 'Invalid period. Must be 24h, 7d, 30d, or 90d.' });
  });
});

describe('accepted queries', () => {
  it('defaults period to 7d, and to 30d on /api/correlations', async () => {
    expect(await bodyOf('/api/pipeline')).toEqual(pipelinePayload('7d'));
    expect(await bodyOf('/api/correlations')).toEqual(correlationsPayload('30d'));
  });

  it('reads the first value of a repeated key', async () => {
    expect(await bodyOf('/api/trends/m?period=24h&period=bogus')).toEqual(TREND_24H);
  });

  it('treats an empty role as no role', async () => {
    const res = await get('/api/dashboard?role=');
    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual(DASHBOARD_7D);
  });

  it('treats an empty ?scoreLabel= as no filter', async () => {
    expect(await bodyOf('/api/metrics/m/evaluations?period=30d&scoreLabel=')).toMatchObject({ total: EVALUATIONS_30D.rows.length });
  });

  it('pages, sorts and filters metric evaluations', async () => {
    const res = await get('/api/metrics/m/evaluations?period=30d&sortBy=score_asc&scoreLabel=pass&limit=1&offset=1');
    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).toEqual({ rows: [{ score: 3, label: 'pass' }], total: 2, limit: 1, offset: 1, hasMore: false });
  });

  it.each([
    ['score_asc', [{ score: 1 }, { score: 2 }, { score: 0, unscored: true }]],
    ['score_desc', [{ score: 2 }, { score: 1 }, { score: 0, unscored: true }]],
  ])('puts an unscored evaluation last under %s', async (sortBy, rows) => {
    expect(await bodyOf(`/api/metrics/m/evaluations?period=24h&sortBy=${sortBy}`)).toMatchObject({ rows });
  });
});

describe('unhandled errors', () => {
  it('answer a JSON 500, not Hono\'s plain-text default', async () => {
    const errors = captureConsoleErrors();
    const res = await get('/api/pipeline', makeEnv(failingKv(new Error('KV unavailable'))));
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(errors()).toContain('KV unavailable');
  });

  it('pass an HTTPException\'s own response through', async () => {
    const res = await get('/api/pipeline', makeEnv(failingKv(new HTTPException(HttpStatus.PayloadTooLarge))));
    expect(res.status).toBe(HttpStatus.PayloadTooLarge);
  });
});
