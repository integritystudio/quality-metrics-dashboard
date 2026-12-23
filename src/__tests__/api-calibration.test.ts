/**
 * Worker route tests: GET /api/calibration.
 */

import { describe, it, expect } from 'vitest';
import app from '../../worker/index.js';
import type { ErrorResponse } from './support/api-responses.js';
// The route serves the KV value byte-for-byte, so its body type is the
// producer's contract — imported from the one place it is declared.
import type { CalibrationResponse } from '../lib/validation/dashboard-schemas.js';
import { defined } from './support/defined.js';
import { HttpStatus } from '../lib/http-constants.js';
import { captureConsoleErrors } from '../../worker/__tests__/support/console.js';
import { BYPASS_ORG_ID } from '../../worker/__tests__/support/worker-env.js';

/** Where the worker reads calibration for the bypass session's org. */
const CALIBRATION_KEY = `org:${BYPASS_ORG_ID}:meta:calibration`;

// KV mock helper

function makeKV(store: Record<string, unknown> = {}): KVNamespace {
  return {
    get: (key: string, type?: string) => {
      const value = store[key];
      if (value === undefined) return Promise.resolve(null);
      if (type === 'json') return Promise.resolve(value);
      return Promise.resolve(JSON.stringify(value));
    },
    put: async () => {},
    delete: async () => {},
    list: () => Promise.resolve({ keys: [], list_complete: true, cursor: '' }),
    getWithMetadata: () => Promise.resolve({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function makeCalibrationData(): CalibrationResponse {
  return {
    lastCalibrated: '2026-03-10T06:00:00.000Z',
    distributions: {
      relevance: { p10: 0.42, p25: 0.58, p50: 0.67, p75: 0.79, p90: 0.88 },
      faithfulness: { p10: 0.5, p25: 0.65, p50: 0.75, p75: 0.85, p90: 0.93 },
      coherence: { p10: 0.55, p25: 0.68, p50: 0.77, p75: 0.86, p90: 0.94 },
    },
    sampleCounts: {
      relevance: 312,
      faithfulness: 289,
      coherence: 301,
    },
  };
}

/** Request the route with a given KV store; the auth bypass keeps this route-focused. */
function requestCalibration(store: Record<string, unknown>) {
  return app.request(
    '/api/calibration',
    { headers: { Authorization: 'Bearer test-token' } },
    { DASHBOARD: makeKV(store), ALLOW_TEST_BYPASS: 'true' },
  );
}

// GET /api/calibration

describe('GET /api/calibration', () => {
  it('returns 200 with calibration state from KV key meta:calibration', async () => {
    const calibrationData = makeCalibrationData();
    const kv = makeKV({ [CALIBRATION_KEY]: calibrationData });
    const res = await app.request('/api/calibration', { headers: { Authorization: 'Bearer test-token' } }, { DASHBOARD: kv, ALLOW_TEST_BYPASS: 'true' });
    expect(res.status).toBe(HttpStatus.Ok);
  });

  it('returns distributions field in response body', async () => {
    const calibrationData = makeCalibrationData();
    const kv = makeKV({ [CALIBRATION_KEY]: calibrationData });
    const res = await app.request('/api/calibration', { headers: { Authorization: 'Bearer test-token' } }, { DASHBOARD: kv, ALLOW_TEST_BYPASS: 'true' });
    const body = await res.json<CalibrationResponse>();
    expect(body).toHaveProperty('distributions');
  });

  it('returns lastCalibrated field in response body', async () => {
    const calibrationData = makeCalibrationData();
    const kv = makeKV({ [CALIBRATION_KEY]: calibrationData });
    const res = await app.request('/api/calibration', { headers: { Authorization: 'Bearer test-token' } }, { DASHBOARD: kv, ALLOW_TEST_BYPASS: 'true' });
    const body = await res.json<CalibrationResponse>();
    expect(body).toHaveProperty('lastCalibrated');
  });

  it('returns distributions with per-metric percentile data', async () => {
    const calibrationData = makeCalibrationData();
    const kv = makeKV({ [CALIBRATION_KEY]: calibrationData });
    const res = await app.request('/api/calibration', { headers: { Authorization: 'Bearer test-token' } }, { DASHBOARD: kv, ALLOW_TEST_BYPASS: 'true' });
    const body = await res.json<CalibrationResponse>();
    expect(body.distributions).toHaveProperty('relevance');
    const relDist = body.distributions.relevance;
    expect(relDist).toHaveProperty('p10');
    expect(relDist).toHaveProperty('p25');
    expect(relDist).toHaveProperty('p50');
    expect(relDist).toHaveProperty('p75');
    expect(relDist).toHaveProperty('p90');
  });

  it('returns 404 with error field when no calibration data exists in KV', async () => {
    const kv = makeKV({});
    const res = await app.request('/api/calibration', { headers: { Authorization: 'Bearer test-token' } }, { DASHBOARD: kv, ALLOW_TEST_BYPASS: 'true' });
    expect(res.status).toBe(HttpStatus.NotFound);
    const body = await res.json<ErrorResponse>();
    expect(body).toHaveProperty('error');
  });

  it('returns exact lastCalibrated value from KV', async () => {
    const calibrationData = makeCalibrationData();
    const kv = makeKV({ [CALIBRATION_KEY]: calibrationData });
    const res = await app.request('/api/calibration', { headers: { Authorization: 'Bearer test-token' } }, { DASHBOARD: kv, ALLOW_TEST_BYPASS: 'true' });
    const body = await res.json<CalibrationResponse>();
    expect(body.lastCalibrated).toBe('2026-03-10T06:00:00.000Z');
  });
});

/*
 * The KV read is a trust boundary: the value may have been written by an older
 * writer than the worker serving it. These cover what the schema catches
 * there, and — just as importantly — what it deliberately lets through.
 */
describe('GET /api/calibration: malformed KV payload', () => {
  it('returns 500 when a distribution is missing a percentile', async () => {
    const errors = captureConsoleErrors();
    const data = makeCalibrationData();
    // A p50-less distribution: the shape the pre-schema loose response type
    // accepted, and that empiricalCDF would have read as NaN downstream.
    const { p50: _p50, ...withoutP50 } = defined(data.distributions.relevance);
    const res = await requestCalibration({
      [CALIBRATION_KEY]: { ...data, distributions: { relevance: withoutP50 } },
    });

    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(await res.json<ErrorResponse>()).toHaveProperty('error');
    expect(errors()).toContain('[/api/calibration] schema validation failed');
  });

  it('returns 500 when sampleCounts is absent', async () => {
    const errors = captureConsoleErrors();
    const { sampleCounts: _counts, ...withoutCounts } = makeCalibrationData();
    const res = await requestCalibration({ [CALIBRATION_KEY]: withoutCounts });

    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(errors()).toContain('[/api/calibration] schema validation failed');
  });

  it('returns 500 when a percentile is a string rather than a number', async () => {
    const errors = captureConsoleErrors();
    const data = makeCalibrationData();
    const res = await requestCalibration({
      [CALIBRATION_KEY]: {
        ...data,
        distributions: { relevance: { ...data.distributions.relevance, p50: '0.67' } },
      },
    });

    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(errors()).toContain('[/api/calibration] schema validation failed');
  });

  it('accepts percentiles outside 0–1, which unbounded metrics legitimately produce', async () => {
    // scoreValue is z.number().finite(), not a normalized 0–1 score — bounding
    // the schema would 500 a working route for any unbounded metric.
    const LATENCY_P90_MS = 1_500;
    const res = await requestCalibration({
      [CALIBRATION_KEY]: {
        lastCalibrated: '2026-03-10T06:00:00.000Z',
        distributions: { evaluation_latency: { p10: 12, p25: 40, p50: 118, p75: 402, p90: LATENCY_P90_MS } },
        sampleCounts: { evaluation_latency: 88 },
      },
    });

    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<CalibrationResponse>();
    expect(body.distributions.evaluation_latency?.p90).toBe(LATENCY_P90_MS);
  });

  it('strips unknown keys instead of rejecting, so a newer producer cannot 500 an older worker', async () => {
    const res = await requestCalibration({
      [CALIBRATION_KEY]: { ...makeCalibrationData(), futureField: { anything: true } },
    });

    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json()).not.toHaveProperty('futureField');
  });
});
