/**
 * API route tests: /api/trends/:name.
 *
 * Approach C — fixture HTTP server. The real data-loader and CloudBackend run,
 * and so do the parent's metric registry, percentile, detail and dynamics
 * computations over what the fixture serves.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { installFixtureServer, evalToWire } from './support/fixture-server.js';
import { trendRoutes } from '../api/routes/trends.js';
import type { ErrorResponse, TrendDetailResponse } from './support/api-responses.js';
import { recentEvalNanos } from './support/fixtures.js';
import { skipRetryBackoff } from './support/skip-retry-backoff.js';
import { captureConsoleWarnings } from '../../worker/__tests__/support/console.js';
import { DEFAULT_TREND_BUCKETS, ErrorMessage, MAX_TREND_BUCKETS, MIN_TREND_BUCKETS } from '../lib/constants.js';
import { HttpStatus } from '../lib/http-constants.js';
import { INVALID_PERIOD_MESSAGE } from '../lib/periods.js';

const fixture = installFixtureServer();

const METRIC = 'relevance';
const ONE_DAY_MS = 86_400_000;
/**
 * Scores spread over three days of the 7d window. Buckets are one day wide and
 * anchored at the request's now, so mid-day offsets keep each score clear of a
 * bucket edge.
 */
const SCORES_BY_DAYS_AGO = [
  { daysAgo: 5.5, score: 0.6 },
  { daysAgo: 3.5, score: 0.7 },
  { daysAgo: 1.5, score: 0.9 },
] as const;
const MEDIAN_SCORE = SCORES_BY_DAYS_AGO[1].score;
const CLOSE_TO_DIGITS = 3;
const ACCEPTED_BUCKET_COUNTS = [MIN_TREND_BUCKETS, 7, 15, MAX_TREND_BUCKETS];

/** One score mid-day on each of the last 7 days, so every bucket is scored and follows a scored one. */
const DAILY_DAYS_AGO = [6.5, 5.5, 4.5, 3.5, 2.5, 1.5, 0.5];
const DAILY_SCORES = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8];

function serveRelevanceScores(): void {
  fixture.setEvals(SCORES_BY_DAYS_AGO.map(({ daysAgo, score }, i) => evalToWire({
    evaluationName: METRIC,
    scoreValue: score,
    timestamp: recentEvalNanos(daysAgo * ONE_DAY_MS),
  }, i + 1)));
}

beforeEach(() => {
  serveRelevanceScores();
});

// /trends/:name

describe('GET /trends/:name', () => {
  it('returns 404 for unknown metric', async () => {
    const res = await trendRoutes.request('/trends/nonexistent?period=7d');
    expect(res.status).toBe(HttpStatus.NotFound);
    expect((await res.json<ErrorResponse>()).error).toContain('nonexistent');
  });

  it('returns 400 for invalid period', async () => {
    const res = await trendRoutes.request(`/trends/${METRIC}?period=99d`);
    expect(res.status).toBe(HttpStatus.BadRequest);
    expect((await res.json<ErrorResponse>()).error).toBe(INVALID_PERIOD_MESSAGE);
  });

  it.each(['abc', MIN_TREND_BUCKETS - 1, MAX_TREND_BUCKETS + 1])('returns 400 for buckets=%s', async (buckets) => {
    const res = await trendRoutes.request(`/trends/${METRIC}?period=7d&buckets=${buckets}`);
    expect(res.status).toBe(HttpStatus.BadRequest);
    expect((await res.json<ErrorResponse>()).error).toBe(ErrorMessage.InvalidBuckets);
  });

  it('defaults period and buckets when neither is given', async () => {
    const res = await trendRoutes.request(`/trends/${METRIC}`);
    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json<TrendDetailResponse>()).toMatchObject({
      metric: METRIC, period: '7d', bucketCount: DEFAULT_TREND_BUCKETS,
    });
  });

  it('accepts a 24h period', async () => {
    const res = await trendRoutes.request(`/trends/${METRIC}?period=24h&buckets=5`);
    expect(res.status).toBe(HttpStatus.Ok);
  });

  it('returns 200 with expected response shape', async () => {
    const res = await trendRoutes.request(`/trends/${METRIC}?period=7d`);
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<TrendDetailResponse>();
    expect(body).toMatchObject({ metric: METRIC, period: '7d', bucketCount: DEFAULT_TREND_BUCKETS });
    expect(body.trendData).toHaveLength(body.bucketCount);
  });

  it('counts every served score and computes overall percentiles from them', async () => {
    const res = await trendRoutes.request(`/trends/${METRIC}?period=7d`);
    const body = await res.json<TrendDetailResponse>();
    expect(body.totalEvaluations).toBe(SCORES_BY_DAYS_AGO.length);
    expect(body.overallPercentiles?.p50).toBeCloseTo(MEDIAN_SCORE, CLOSE_TO_DIGITS);
    expect(body.trendData.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(SCORES_BY_DAYS_AGO.length);
  });

  it('averages each scored bucket and leaves empty buckets without a trend', async () => {
    const res = await trendRoutes.request(`/trends/${METRIC}?period=7d`);
    const body = await res.json<TrendDetailResponse>();
    const scored = body.trendData.filter((bucket) => bucket.count > 0);
    expect(scored).toHaveLength(SCORES_BY_DAYS_AGO.length);
    expect(scored.map((bucket) => bucket.avg)).toEqual(SCORES_BY_DAYS_AGO.map(({ score }) => score));
    expect(body.trendData.filter((bucket) => bucket.count === 0).every((bucket) => bucket.trend === null)).toBe(true);
  });

  it('computes trend and dynamics for a bucket whose previous bucket was scored', async () => {
    fixture.setEvals(DAILY_DAYS_AGO.map((daysAgo, i) => evalToWire({
      evaluationName: METRIC,
      scoreValue: DAILY_SCORES[i],
      timestamp: recentEvalNanos(daysAgo * ONE_DAY_MS),
    }, i + 1)));
    const res = await trendRoutes.request(`/trends/${METRIC}?period=7d&buckets=${DAILY_DAYS_AGO.length}`);
    const body = await res.json<TrendDetailResponse>();
    const [first, ...rest] = body.trendData;
    expect(first?.trend).toBeNull();
    expect(first?.dynamics).toBeNull();
    for (const bucket of rest) {
      expect(bucket.trend?.direction).toBe('improving');
      expect(bucket.dynamics?.velocity).toBeGreaterThan(0);
    }
  });

  it.each(ACCEPTED_BUCKET_COUNTS)('accepts %i buckets', async (buckets) => {
    const res = await trendRoutes.request(`/trends/${METRIC}?period=7d&buckets=${buckets}`);
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<TrendDetailResponse>();
    expect(body.trendData).toHaveLength(buckets);
  });

  it('returns empty buckets and no percentiles when there is no data', async () => {
    fixture.reset();
    const res = await trendRoutes.request(`/trends/${METRIC}?period=7d`);
    const body = await res.json<TrendDetailResponse>();
    expect(body.totalEvaluations).toBe(0);
    expect(body.overallPercentiles).toBeUndefined();
    expect(body.trendData.every((bucket) => bucket.count === 0)).toBe(true);
  });

  it('returns 500 when backend throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await trendRoutes.request(`/trends/${METRIC}?period=7d`);
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});
