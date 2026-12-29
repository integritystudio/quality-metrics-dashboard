import { EXPLANATION_QUALITY_CRITERIA, JUDGE_METRIC_NAMES, JUDGE_PRODUCERS, META_EVAL_ORIGINAL_EVALUATION_ATTR, META_EVAL_SAMPLE_RATE } from 'observability-toolkit-judge-provider';
import { evaluationIdOf, JUDGE_METHODS } from 'observability-toolkit-judge-provider/evaluation-record';
import { describe, it, expect } from 'vitest';
import { toOTelRecord, type EvalRecord } from '../eval-record.js';
import { recordEvaluationId } from '../evaluation-delivery.js';
import { buildMetaEvalPrompt, estimateMetaEvalBacklog, metaEvalRecord, metaEvalSample, type MetaEvalOriginal } from '../judge-meta-eval.js';
import { judgedKeys, metaEvalCandidates, missingMetaEvals } from '../judge-cloud-source.js';
import type { EvaluationResult } from '../../../src/backends/index.js';
import { EST_OUTPUT_TOKENS_PER_EVAL } from '../../src/lib/judge-estimate-constants.js';
import { charsToTokens, judgePricing, listCostUsd } from '../judge-usage.js';
import { DEFAULT_JUDGE_SPEC, withMethod, type JudgeSpec } from '../judge-spec.js';
import { judgeRecord, turnKey, type Turn } from '../judge-turns.js';
import { makeToolTurn, makeTurn, metaEvalOriginal } from './support/fixtures.js';
import { defined } from '../../src/__tests__/support/defined.js';

const META = JUDGE_METRIC_NAMES.EXPLANATION_QUALITY;
const ALL = 1;
const NONE = 0;
const META_SCORE = 2;
/** A 2 on the 1 to 5 scale, normalised. */
const META_SCORE_NORMALIZED = 0.25;
const META_REASONING = 'The explanation names no passage of the output.';
const RELEVANCE_SCORE = 0.75;
const RELEVANCE_EXPLANATION = 'The answer addresses the question about the config.';
const JUDGED_AT_MS = Date.parse('2026-02-09T06:00:00.000Z');
/** A judge model no record here was written by. */
const OTHER_JUDGE_MODEL = 'claude-other-model';

const verdict = JSON.stringify({ reasoning: META_REASONING, score: META_SCORE });

function baseRecords(turn: Turn, judge: JudgeSpec = DEFAULT_JUDGE_SPEC): EvalRecord[] {
  return [JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE].map(evaluationName => judgeRecord(turn, JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED, judge, {
    evaluationName,
    scoreValue: RELEVANCE_SCORE,
    explanation: RELEVANCE_EXPLANATION,
    judgedAtMs: JUDGED_AT_MS,
  }));
}

/** The records as their meta-evaluation reads them. */
const originalsOf = (turn: Turn): MetaEvalOriginal[] => baseRecords(turn).map(record => metaEvalOriginal(record));

/** The meta-evaluation of `original` a judge's reply gives. */
const metaOf = (turn: Turn, original: MetaEvalOriginal, judge: JudgeSpec = DEFAULT_JUDGE_SPEC, text: string = verdict): EvalRecord | undefined =>
  metaEvalRecord(turn, original, { text, judgedAtMs: JUDGED_AT_MS }, judge);

describe('metaEvalSample', () => {
  const SESSIONS = 40;
  const turns = Array.from({ length: SESSIONS }, (_, i) => makeTurn({ sessionId: `session-${i}` }));
  const records = turns.flatMap(turn => baseRecords(turn));

  it('draws the same sample from the same records every time, and a share near the rate', () => {
    const first = metaEvalSample(records);
    const SHARE_TOLERANCE = META_EVAL_SAMPLE_RATE;

    expect(metaEvalSample([...records].reverse()).map(record => record.stableEvaluationKey).toSorted()).toEqual(first.map(record => record.stableEvaluationKey).toSorted());
    expect(Math.abs(first.length / records.length - META_EVAL_SAMPLE_RATE)).toBeLessThan(SHARE_TOLERANCE);
  });

  it('samples the same scores whatever the method and prompt version', () => {
    const perCriterion = turns.flatMap(turn => baseRecords(turn, withMethod(DEFAULT_JUDGE_SPEC, JUDGE_METHODS.PER_CRITERION)));
    const scored = (sample: readonly EvalRecord[]): string[] => sample.map(record => `${record.sessionId}:${record.evaluationName}`);

    expect(perCriterion.map(record => record.stableEvaluationKey)).not.toEqual(records.map(record => record.stableEvaluationKey));
    expect(scored(metaEvalSample(perCriterion))).toEqual(scored(metaEvalSample(records)));
  });

  it('takes every base score at rate 1 and none at rate 0, and never a meta-evaluation', () => {
    const meta = { ...defined(records[0]), evaluationName: META };

    expect(metaEvalSample([...records, meta], ALL)).toEqual(records);
    expect(metaEvalSample(records, NONE)).toEqual([]);
  });
});

describe('buildMetaEvalPrompt', () => {
  it('asks about the explanation against its score and the turn\'s input, by the fixed steps', () => {
    const turn = makeToolTurn();

    const prompt = buildMetaEvalPrompt(defined(baseRecords(turn)[0]), turn.userText);

    expect(prompt).toContain(EXPLANATION_QUALITY_CRITERIA.steps);
    expect(prompt).toContain(`Evaluation: ${JUDGE_METRIC_NAMES.RELEVANCE} (score: ${RELEVANCE_SCORE})\nOriginal input: ${turn.userText}`);
    // Every meta-eval prompt fences its parts (judge-provider `metaEvalTestCase`): the explanation sits between its own tags.
    expect(prompt).toContain(`Output:\n<output>\n${RELEVANCE_EXPLANATION}\n</output>`);
  });
});

describe('metaEvalRecord', () => {
  it('records explanation_quality on the scored turn, by the original\'s producer, naming the evaluation it explains', () => {
    const turn = makeTurn();

    const meta = metaOf(turn, defined(originalsOf(turn)[0]));

    expect(meta).toMatchObject({
      evaluationName: META,
      scoreValue: META_SCORE_NORMALIZED,
      explanation: META_REASONING,
      evaluator: JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED,
      sessionId: turn.sessionId,
      timestamp: turn.timestamp,
      judgeModel: DEFAULT_JUDGE_SPEC.model,
      metaOriginalEvaluation: JUDGE_METRIC_NAMES.RELEVANCE,
    });
    expect((toOTelRecord(defined(meta)) as { attributes: Record<string, unknown> }).attributes[META_EVAL_ORIGINAL_EVALUATION_ATTR]).toBe(JUDGE_METRIC_NAMES.RELEVANCE);
  });

  it('keys each turn\'s meta-evaluations apart by the evaluation they explain', () => {
    const turn = makeTurn();

    const keys = originalsOf(turn).map(original => metaOf(turn, original)?.stableEvaluationKey);

    expect(new Set(keys).size).toBe(keys.length);
  });

  it('records nothing for a reply with no score', () => {
    const turn = makeTurn();

    expect(metaOf(turn, defined(originalsOf(turn)[0]), DEFAULT_JUDGE_SPEC, 'I cannot say.')).toBeUndefined();
  });
});

describe('a meta-evaluation re-derived from stored rows', () => {
  const TURNS = 60;
  const TURN_SPACING_MS = 60_000;
  const FIRST_TURN_MS = Date.parse('2026-12-01T09:00:00.250Z');
  const NS_PER_MS = 1_000_000n;
  const turns = Array.from({ length: TURNS }, (_, n) => makeTurn({ timestamp: new Date(FIRST_TURN_MS + n * TURN_SPACING_MS).toISOString() }));
  const records = turns.flatMap(turn => baseRecords(turn));

  /** A record as D1 serves it back; a meta-evaluation names what it explains by its canonical attribute. */
  function stored(record: EvalRecord): EvaluationResult {
    const original = record.metaOriginalEvaluation;
    const attributes = original === undefined ? {} : { [META_EVAL_ORIGINAL_EVALUATION_ATTR]: original };
    return {
      timestamp: BigInt(Date.parse(record.timestamp)) * NS_PER_MS,
      evaluationId: recordEvaluationId(record),
      evaluationName: record.evaluationName,
      scoreValue: record.scoreValue,
      explanation: record.explanation,
      evaluator: record.evaluator,
      judgeModel: record.judgeModel,
      cohort: record.cohort,
      sessionId: record.sessionId,
      attributes,
    };
  }

  const originals = records.map(record => metaEvalOriginal(record));
  const sampledIds = (scores: ReadonlyArray<{ evaluationId: string }>): string[] => scores.map(score => score.evaluationId).toSorted();

  it('finds the sampled scores whose explanation_quality is missing', () => {
    const rows = records.map(record => stored(record));

    const missing = missingMetaEvals(metaEvalCandidates(rows), judgedKeys(rows), DEFAULT_JUDGE_SPEC.model);

    expect(missing.length).toBeGreaterThan(0);
    expect(sampledIds(missing)).toEqual(sampledIds(metaEvalSample(originals)));
  });

  it('takes up no score whose explanation_quality is stored, nor another model\'s', () => {
    const turnOf = new Map(turns.map(turn => [turnKey(turn), turn]));
    const meta = metaEvalSample(originals).map(original => defined(metaOf(defined(turnOf.get(turnKey(original))), original)));
    const rows = [...records, ...meta].map(record => stored(record));
    const candidates = metaEvalCandidates(rows);

    expect(candidates.length).toBeGreaterThan(0);
    expect(missingMetaEvals(candidates, judgedKeys(rows), DEFAULT_JUDGE_SPEC.model)).toEqual([]);
    expect(missingMetaEvals(candidates, new Set(), OTHER_JUDGE_MODEL)).toEqual([]);
  });

  it('names the stored row\'s own id when it explains a score of an id-versioned judge', () => {
    const turn = makeTurn();
    const original = { ...defined(originalsOf(turn)[0]), evaluationId: evaluationIdOf('row-1') };

    const meta = metaOf(turn, original, withMethod(DEFAULT_JUDGE_SPEC, JUDGE_METHODS.PER_CRITERION));

    expect(meta?.stableEvaluationKey?.split(':')[2]).toBe(`${META}/${original.evaluationId}`);
  });

  it('passes over a score with no explanation or id and a score of another cohort', () => {
    const rows = metaEvalSample(records).flatMap(record => [stored({ ...record, explanation: '' }), stored({ ...record, cohort: 'seed' }), { ...stored(record), evaluationId: undefined }]);

    expect(rows.length).toBeGreaterThan(0);
    expect(metaEvalCandidates(rows)).toEqual([]);
  });

  describe('its estimate', () => {
    it('counts one call per sampled score, each with its turn\'s input and the stored explanation', () => {
      const calls = metaEvalSample(originals).length;
      const inputTokens = calls * charsToTokens(defined(turns[0]).userText.length + RELEVANCE_EXPLANATION.length);
      const outputTokens = calls * EST_OUTPUT_TOKENS_PER_EVAL;

      expect(calls).toBeGreaterThan(0);
      expect(estimateMetaEvalBacklog(originals, turns, DEFAULT_JUDGE_SPEC)).toEqual({ evals: calls, inputTokens, outputTokens, costUsd: listCostUsd(inputTokens, outputTokens, judgePricing(), 'call') });
    });

    it('is priced at the batch rate for a batched judge, and is zero for no backlog or a turn not in the run', () => {
      const batched = estimateMetaEvalBacklog(originals, turns, { ...DEFAULT_JUDGE_SPEC, mode: 'batch' });
      expect(batched.costUsd).toBe(listCostUsd(batched.inputTokens, batched.outputTokens, judgePricing(), 'batch'));
      const nothing = { evals: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
      expect(estimateMetaEvalBacklog([], turns, DEFAULT_JUDGE_SPEC)).toEqual(nothing);
      expect(estimateMetaEvalBacklog(originals, [], DEFAULT_JUDGE_SPEC)).toEqual(nothing);
    });
  });
});
