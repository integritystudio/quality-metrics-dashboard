import { JUDGE_METRIC_NAMES } from 'observability-toolkit-judge-provider';
import { describe, it, expect } from 'vitest';
import {
  parseArgs,
  computeAgreement,
  countMissing,
  estimateSpend,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  LIMIT_FLAG,
  type TurnScores,
  type TurnOutcome,
} from '../judge-agreement.js';
import { LEGACY_HAIKU_MODEL } from '../judge-criteria.js';
import { JUDGE_MODEL_FLAG } from '../pipeline-stages.js';
import { YES_FLAG } from '../one-shot-eval.js';
import { estimateTurnTokens } from '../judge-usage.js';
import { makeTurn, TEST_PRICING } from './support/fixtures.js';
import { defined } from '../../src/__tests__/support/defined.js';


describe('parseArgs', () => {
  it('defaults the limit and accepts an explicit one', () => {
    const EXPLICIT_LIMIT = 5;
    expect(parseArgs([YES_FLAG]).limit).toBe(DEFAULT_LIMIT);
    expect(parseArgs([YES_FLAG, LIMIT_FLAG, String(EXPLICIT_LIMIT)]).limit).toBe(EXPLICIT_LIMIT);
  });

  it('refuses a limit above the hard maximum or not a positive integer', () => {
    expect(parseArgs([YES_FLAG, LIMIT_FLAG, String(MAX_LIMIT + 1)]).error).toMatch(/hard maximum/);
    expect(parseArgs([YES_FLAG, LIMIT_FLAG, '0']).error).toMatch(/positive integer/);
    expect(parseArgs([YES_FLAG, LIMIT_FLAG, 'ten']).error).toMatch(/positive integer/);
  });

  it('takes the judge model from --judge-model, and refuses one with no pricing row', () => {
    expect(parseArgs([YES_FLAG, JUDGE_MODEL_FLAG, LEGACY_HAIKU_MODEL]).judge?.model).toBe(LEGACY_HAIKU_MODEL);
    expect(parseArgs([YES_FLAG, JUDGE_MODEL_FLAG, 'no-such-model-0']).error).toMatch(/no pricing row/);
  });
});

describe('agreement math', () => {
  it('computes exact-match rate and mean absolute difference per criterion', () => {
    const turns: TurnScores[] = [
      { perCriterion: { [JUDGE_METRIC_NAMES.RELEVANCE]: 0.75, [JUDGE_METRIC_NAMES.COHERENCE]: 1 }, consolidated: { [JUDGE_METRIC_NAMES.RELEVANCE]: 0.75, [JUDGE_METRIC_NAMES.COHERENCE]: 0.5 } },
      { perCriterion: { [JUDGE_METRIC_NAMES.RELEVANCE]: 0.5 }, consolidated: { [JUDGE_METRIC_NAMES.RELEVANCE]: 1 } },
    ];
    const PAIRED_TOTAL = 3;
    const ABS_DIFF_TOTAL = 4;
    const { byCriterion, overall } = computeAgreement(turns);

    expect(byCriterion[JUDGE_METRIC_NAMES.RELEVANCE]).toMatchObject({ paired: 2, exactMatches: 1, exactMatchRate: 0.5, meanAbsDiff: 1 });
    expect(byCriterion[JUDGE_METRIC_NAMES.COHERENCE]).toMatchObject({ paired: 1, exactMatches: 0, exactMatchRate: 0, meanAbsDiff: 2 });
    expect(overall).toMatchObject({ paired: PAIRED_TOTAL, exactMatches: 1 });
    expect(overall.exactMatchRate).toBeCloseTo(1 / PAIRED_TOTAL);
    expect(overall.meanAbsDiff).toBeCloseTo(ABS_DIFF_TOTAL / PAIRED_TOTAL);
  });

  it('rounds for exact match so a QAG fraction can still agree, and counts one-sided scores', () => {
    const turns: TurnScores[] = [
      { perCriterion: { [JUDGE_METRIC_NAMES.FAITHFULNESS]: 0.8, [JUDGE_METRIC_NAMES.RELEVANCE]: 0.5 }, consolidated: { [JUDGE_METRIC_NAMES.FAITHFULNESS]: 0.75, [JUDGE_METRIC_NAMES.COHERENCE]: 1 } },
    ];
    const FAITHFULNESS_SCALE_POINT_DIFF = 0.2;
    const { byCriterion } = computeAgreement(turns);
    expect(byCriterion[JUDGE_METRIC_NAMES.FAITHFULNESS]).toMatchObject({ paired: 1, exactMatches: 1 });
    expect(defined(byCriterion[JUDGE_METRIC_NAMES.FAITHFULNESS]).meanAbsDiff).toBeCloseTo(FAITHFULNESS_SCALE_POINT_DIFF);
    expect(byCriterion[JUDGE_METRIC_NAMES.RELEVANCE]).toMatchObject({ paired: 0, exactMatchRate: null, meanAbsDiff: null, perCriterionOnly: 1 });
    expect(byCriterion[JUDGE_METRIC_NAMES.COHERENCE]).toMatchObject({ paired: 0, consolidatedOnly: 1 });
  });

  it('counts the records each side failed to produce', () => {
    const outcomes: TurnOutcome[] = [{
      sessionId: 's', timestamp: 't', hasTools: false,
      expected: [JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE],
      perCriterion: { [JUDGE_METRIC_NAMES.RELEVANCE]: 1 },
      consolidated: { [JUDGE_METRIC_NAMES.RELEVANCE]: 1, [JUDGE_METRIC_NAMES.COHERENCE]: 1 },
    }];
    expect(countMissing(outcomes, 'perCriterion')).toEqual({ [JUDGE_METRIC_NAMES.COHERENCE]: 1 });
    expect(countMissing(outcomes, 'consolidated')).toEqual({});
  });
});

describe('estimateSpend', () => {
  it('estimates per-criterion input as a multiple of the consolidated input', () => {
    const turns = [makeTurn({ toolResults: ['x'.repeat(4000)] }), makeTurn()];
    expect(estimateTurnTokens(defined(turns[1]))).toBeGreaterThan(0);
    const estimate = estimateSpend(turns, TEST_PRICING);
    expect(estimate.consolidatedInputTokens).toBe(estimateTurnTokens(defined(turns[0])) + estimateTurnTokens(defined(turns[1])));
    expect(estimate.perCriterionInputTokens).toBeGreaterThan(estimate.consolidatedInputTokens * 2);
    expect(estimate.totalUsd).toBeGreaterThan(0);
  });
});
