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
import { YES_FLAG, YES_REQUIRED_ERROR } from '../one-shot-eval.js';
import { estimatePerCriterionTurn, estimateTurnTokens, listCostUsd } from '../judge-usage.js';
import { EST_OUTPUT_TOKENS_PER_EVAL } from '../../src/lib/judge-estimate-constants.js';
import { selectCriteria } from '../judge-consolidated.js';
import type { Turn } from '../judge-turns.js';
import { COST_CLOSE_TO_DIGITS, makeTurn, TEST_PRICING } from './support/fixtures.js';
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

  it('refuses a run without --yes, since every run spends real API money', () => {
    expect(parseArgs([])).toMatchObject({ yes: false, error: YES_REQUIRED_ERROR });
    expect(parseArgs([LIMIT_FLAG, '5']).error).toBe(YES_REQUIRED_ERROR);
  });

  it('refuses an unknown argument and says there is no --force', () => {
    const error = parseArgs([YES_FLAG, '--force']).error;
    expect(error).toMatch(/Unknown argument: --force/);
    expect(error).toMatch(/there is no --force/);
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

  it('rounds a half-point up on the 5-point scale when deciding exact match', () => {
    // 0.625 → 3.5 → 4: it agrees with 0.75 (4) and not with 0.5 (3), though both are 0.5 points away.
    const HALF_POINT = 0.625;
    const HALF_POINT_GAP = 0.5;
    const turns: TurnScores[] = [
      { perCriterion: { [JUDGE_METRIC_NAMES.FAITHFULNESS]: HALF_POINT }, consolidated: { [JUDGE_METRIC_NAMES.FAITHFULNESS]: 0.75 } },
      { perCriterion: { [JUDGE_METRIC_NAMES.FAITHFULNESS]: HALF_POINT }, consolidated: { [JUDGE_METRIC_NAMES.FAITHFULNESS]: 0.5 } },
    ];
    const faithfulness = defined(computeAgreement(turns).byCriterion[JUDGE_METRIC_NAMES.FAITHFULNESS]);
    expect(faithfulness).toMatchObject({ paired: 2, exactMatches: 1 });
    expect(faithfulness.meanAbsDiff).toBeCloseTo(HALF_POINT_GAP);
  });

  it('reports null rates, not zero, when nothing was paired', () => {
    expect(computeAgreement([])).toEqual({
      byCriterion: {},
      overall: { paired: 0, exactMatches: 0, exactMatchRate: null, meanAbsDiff: null, perCriterionOnly: 0, consolidatedOnly: 0 },
    });
  });

  it('totals one-sided scores into overall and lists criteria in name order', () => {
    const turns: TurnScores[] = [
      { perCriterion: { [JUDGE_METRIC_NAMES.RELEVANCE]: 1 }, consolidated: { [JUDGE_METRIC_NAMES.COHERENCE]: 1 } },
      { perCriterion: { [JUDGE_METRIC_NAMES.FAITHFULNESS]: 1 }, consolidated: {} },
    ];
    const { byCriterion, overall } = computeAgreement(turns);
    expect(overall).toMatchObject({ paired: 0, perCriterionOnly: 2, consolidatedOnly: 1, exactMatchRate: null });
    const names = Object.keys(byCriterion);
    expect(names).toEqual([JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE, JUDGE_METRIC_NAMES.FAITHFULNESS].toSorted());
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

  it('sums missing records across turns and ignores scores nothing expected', () => {
    const outcome = (perCriterion: Record<string, number>): TurnOutcome => ({
      sessionId: 's', timestamp: 't', hasTools: false,
      expected: [JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE],
      perCriterion,
      consolidated: {},
    });
    const outcomes = [
      outcome({ [JUDGE_METRIC_NAMES.FAITHFULNESS]: 1 }),
      outcome({ [JUDGE_METRIC_NAMES.RELEVANCE]: 1 }),
    ];
    expect(countMissing(outcomes, 'perCriterion')).toEqual({ [JUDGE_METRIC_NAMES.RELEVANCE]: 1, [JUDGE_METRIC_NAMES.COHERENCE]: 2 });
  });
});

describe('estimateSpend call and token counts', () => {
  const criteriaOf = (turn: Turn): string[] => selectCriteria(turn, new Set()).recordNames;
  const plainTurn = makeTurn();
  const TOOL_RESULT_CHARS = 400;
  const toolTurn = makeTurn({ toolResults: ['x'.repeat(TOOL_RESULT_CHARS)] });

  it('is all zeros for no turns', () => {
    expect(estimateSpend([], TEST_PRICING)).toEqual({
      perCriterionInputTokens: 0, perCriterionCalls: 0, consolidatedInputTokens: 0, consolidatedCalls: 0,
      perCriterionUsd: 0, consolidatedUsd: 0, totalUsd: 0,
    });
  });

  it('takes its per-criterion half from the judge\'s own per-criterion estimate', () => {
    const turns = [plainTurn, toolTurn];
    const perTurn = turns.map(turn => estimatePerCriterionTurn(turn));
    expect(estimateSpend(turns, TEST_PRICING)).toMatchObject({
      perCriterionInputTokens: perTurn.reduce((total, t) => total + t.inputTokens, 0),
      perCriterionCalls: perTurn.reduce((total, t) => total + t.calls, 0),
    });
  });

  it('sends the consolidated judge each turn\'s content once, with one steps call per criterion', () => {
    expect(estimateSpend([plainTurn], TEST_PRICING)).toMatchObject({
      consolidatedInputTokens: estimateTurnTokens(plainTurn),
      consolidatedCalls: 1 + criteriaOf(plainTurn).length,
    });
  });

  it('counts each consolidated steps call once across the run, not once per turn', () => {
    const plainCriteria = criteriaOf(plainTurn);
    const toolCriteria = criteriaOf(toolTurn);
    expect(toolCriteria).toEqual(expect.arrayContaining(plainCriteria));
    expect(estimateSpend([plainTurn, plainTurn], TEST_PRICING).consolidatedCalls).toBe(2 + plainCriteria.length);
    expect(estimateSpend([plainTurn, toolTurn], TEST_PRICING).consolidatedCalls).toBe(2 + toolCriteria.length);
  });

  it('prices each side at list rates, a consolidated reply at one verdict per criterion, and totals the two', () => {
    // Each turn's verdicts, then one steps reply per criterion: the tool turn's criteria include the plain turn's.
    const consolidatedReplies = criteriaOf(plainTurn).length + 2 * criteriaOf(toolTurn).length;
    const estimate = estimateSpend([plainTurn, toolTurn], TEST_PRICING);
    expect(estimate.perCriterionUsd).toBeCloseTo(
      listCostUsd(estimate.perCriterionInputTokens, estimate.perCriterionCalls * EST_OUTPUT_TOKENS_PER_EVAL, TEST_PRICING), COST_CLOSE_TO_DIGITS);
    expect(estimate.consolidatedUsd).toBeCloseTo(
      listCostUsd(estimate.consolidatedInputTokens, consolidatedReplies * EST_OUTPUT_TOKENS_PER_EVAL, TEST_PRICING), COST_CLOSE_TO_DIGITS);
    expect(estimate.totalUsd).toBeCloseTo(estimate.perCriterionUsd + estimate.consolidatedUsd, COST_CLOSE_TO_DIGITS);
  });
});
