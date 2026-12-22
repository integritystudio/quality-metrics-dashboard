/**
 * EVAL-EVENT-TIME-JUDGE-FINISHED: a judge row is dated when the judge finished, and the
 * charts still group its score by the scored turn's own time.
 */
import { describe, it, expect } from 'vitest';
import { JUDGE_RECORD_ATTRS } from 'observability-toolkit-judge-provider/evaluation-record';
import type { EvaluationResult } from '../../../src/backends/index.js';
import { QUALITY_METRICS } from '../../../src/lib/quality/quality-metrics.js';
import { evaluationTurnMs, LEGACY_EVENT_TIME_ATTR } from '../../src/lib/evaluation-turn-time.js';
import { computeMetricSparkline } from '../../src/api/aggregates/dashboard-summary.js';
import { computeTrend } from '../../src/api/aggregates/trend.js';
import { TIME_MS } from '../../../src/lib/core/units.js';
import { defined } from '../../src/__tests__/support/defined.js';

const NOW_MS = Date.parse('2026-12-22T00:00:00.000Z');
const NS_PER_MS = 1_000_000n;
const DAYS_BEFORE_NOW = 6;
const WEEK_DAYS = 7;
const HIGH_SCORE = 0.8;
const LOW_SCORE = 0.4;
const TURN_MS = NOW_MS - DAYS_BEFORE_NOW * TIME_MS.DAY;
const JUDGED_MS = NOW_MS - TIME_MS.HOUR;

function judgeRow(turnMs: number, judgedMs: number, scoreValue = HIGH_SCORE): EvaluationResult {
  const row: EvaluationResult = {
    evaluationName: 'relevance',
    scoreValue,
    timestamp: BigInt(judgedMs) * NS_PER_MS,
    attributes: { [JUDGE_RECORD_ATTRS.TURN_TIMESTAMP]: new Date(turnMs).toISOString() },
  };
  return row;
}

describe('evaluationTurnMs', () => {
  it('reads the turn attribute, stored as an ISO string', () => {
    expect(evaluationTurnMs(judgeRow(TURN_MS, JUDGED_MS))).toBe(TURN_MS);
  });

  it('reads a numeric turn attribute as epoch ms', () => {
    expect(evaluationTurnMs({ timestamp: BigInt(JUDGED_MS) * NS_PER_MS, attributes: { [JUDGE_RECORD_ATTRS.TURN_TIMESTAMP]: TURN_MS } })).toBe(TURN_MS);
  });

  it('prefers the legacy event-time attribute', () => {
    expect(evaluationTurnMs({ timestamp: BigInt(JUDGED_MS) * NS_PER_MS, attributes: { [LEGACY_EVENT_TIME_ATTR]: TURN_MS - 1 } })).toBe(TURN_MS - 1);
  });

  it.each([['no attribute', undefined], ['a value that is no date', { [JUDGE_RECORD_ATTRS.TURN_TIMESTAMP]: 'yesterday' }]])(
    'falls back to the row\'s time with %s',
    (_case, attributes) => {
      expect(evaluationTurnMs({ timestamp: BigInt(JUDGED_MS) * NS_PER_MS, attributes })).toBe(JUDGED_MS);
    },
  );
});

describe('charts group a judge score by its turn, not by when it was judged', () => {
  it('puts a sparkline point in the turn\'s bucket', () => {
    const startMs = NOW_MS - WEEK_DAYS * TIME_MS.DAY;

    const sparkline = computeMetricSparkline([judgeRow(TURN_MS, JUDGED_MS)], startMs, NOW_MS, WEEK_DAYS);

    expect(sparkline).toEqual([null, HIGH_SCORE, null, null, null, null, null]);
  });

  it('puts a trend point in the turn\'s bucket', () => {
    const rows = [judgeRow(TURN_MS, JUDGED_MS, HIGH_SCORE), judgeRow(JUDGED_MS - TIME_MS.HOUR, JUDGED_MS, LOW_SCORE)];

    const { view } = computeTrend('relevance', rows, QUALITY_METRICS.relevance, { period: '7d', bucketCount: WEEK_DAYS, now: new Date(NOW_MS) });

    const filled = view.trendData.filter(bucket => bucket.count > 0);
    expect(filled.map(bucket => bucket.avg)).toEqual([HIGH_SCORE, LOW_SCORE]);
    const turnBucket = defined(filled[0]);
    expect(Date.parse(turnBucket.startTime)).toBeLessThanOrEqual(TURN_MS);
    expect(Date.parse(turnBucket.endTime)).toBeGreaterThan(TURN_MS);
    expect(Date.parse(turnBucket.endTime)).toBeLessThan(JUDGED_MS);
  });
});
