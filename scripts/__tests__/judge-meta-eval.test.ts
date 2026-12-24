import { EXPLANATION_QUALITY_CRITERIA, G_EVAL_SCORE_SCHEMA, JUDGE_METRIC_NAMES, JUDGE_PRODUCERS, META_EVAL_ORIGINAL_EVALUATION_ATTR, META_EVAL_SAMPLE_RATE, type GenerateOptions } from 'observability-toolkit-judge-provider';
import { evaluationIdOf, JUDGE_METHODS } from 'observability-toolkit-judge-provider/evaluation-record';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import type Anthropic from '@anthropic-ai/sdk';
import { createBatchProvider } from '../judge-batch-provider.js';
import { CONSOLIDATED_MAX_TOKENS } from '../judge-consolidated.js';
import { createLLMJudge, estimateRun } from '../judge-evaluations.js';
import type { LLMJudge } from '../../../src/lib/judge/llm-judge-config.js';
import { toOTelRecord, type EvalRecord } from '../eval-record.js';
import { recordEvaluationId } from '../evaluation-delivery.js';
import { evalFailures, resetFailureTracking } from '../judge-failures.js';
import { estimateMetaEvalBacklog, metaEvalBacklog, metaEvalOriginal, metaEvalSample, metaEvaluateRecords, metaEvaluateRecordsBatched, type MetaEvalOriginal } from '../judge-meta-eval.js';
import { judgedKeys, metaEvalCandidates, missingMetaEvals } from '../judge-cloud-source.js';
import type { EvaluationResult } from '../../../src/backends/index.js';
import { EST_OUTPUT_TOKENS_PER_EVAL } from '../../src/lib/judge-estimate-constants.js';
import { charsToTokens, estimateJudgeRunWithMetaEval, judgePricing, listCostUsd } from '../judge-usage.js';
import { DEFAULT_JUDGE_SPEC, withMethod, type JudgeSpec } from '../judge-spec.js';
import { judgeRecord, type Turn } from '../judge-turns.js';
import { COST_CLOSE_TO_DIGITS, makeToolTurn, makeTurn } from './support/fixtures.js';
import { batchApi, type BatchClient } from './support/anthropic-batch-api.js';
import { defined } from '../../src/__tests__/support/defined.js';

const META = JUDGE_METRIC_NAMES.EXPLANATION_QUALITY;
const ALL = 1;
const NONE = 0;
const STEPS_TEXT = '1. Read the explanation.\n2. Find its evidence.\n3. Judge its specificity.';
const STEPS_PROMPT_MARKER = 'Generate detailed evaluation steps';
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

type Call = { prompt: string; options: GenerateOptions | undefined };

/** A judge over a provider that answers steps prompts with steps and every other call with `reply`. */
function fakeJudge(reply: string = verdict): { judge: LLMJudge; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    judge: createLLMJudge({
      generate: async (prompt, options) => {
        calls.push({ prompt, options });
        return Promise.resolve({ text: prompt.includes(STEPS_PROMPT_MARKER) ? STEPS_TEXT : reply });
      },
    }),
  };
}

beforeEach(() => {
  resetFailureTracking();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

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

describe('metaEvaluateRecords', () => {
  it('judges each sampled explanation against its score and the turn\'s input, with steps generated once', async () => {
    const turn = makeToolTurn();
    const { judge, calls } = fakeJudge();

    const meta = await metaEvaluateRecords(judge, originalsOf(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

    const [steps, ...verdicts] = calls;
    expect(steps?.prompt).toContain(EXPLANATION_QUALITY_CRITERIA.criteria);
    expect(verdicts).toHaveLength(2);
    expect(verdicts.every(call => call.options?.jsonSchema === G_EVAL_SCORE_SCHEMA && call.options.maxTokens === CONSOLIDATED_MAX_TOKENS)).toBe(true);
    expect(verdicts[0]?.prompt).toContain(`Evaluation: ${JUDGE_METRIC_NAMES.RELEVANCE} (score: ${RELEVANCE_SCORE})\nOriginal input: ${turn.userText}`);
    // Every meta-eval prompt fences its parts (judge-provider `metaEvalTestCase`): the explanation sits between its own tags.
    expect(verdicts[0]?.prompt).toContain(`Output:\n<output>\n${RELEVANCE_EXPLANATION}\n</output>`);
    expect(meta.map(record => record.metaOriginalEvaluation)).toEqual([JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE]);
  });

  it('records explanation_quality on the scored turn, by the original\'s producer, naming the evaluation it explains', async () => {
    const turn = makeTurn();

    const [meta] = await metaEvaluateRecords(fakeJudge().judge, originalsOf(turn).slice(0, 1), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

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

  it('keys each turn\'s meta-evaluations apart by the evaluation they explain', async () => {
    const turn = makeTurn();

    const meta = await metaEvaluateRecords(fakeJudge().judge, originalsOf(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

    expect(new Set(meta.map(record => record.stableEvaluationKey)).size).toBe(meta.length);
  });

  it('counts a reply with no score as an explanation_quality failure and records nothing for it', async () => {
    const turn = makeTurn();

    const meta = await metaEvaluateRecords(fakeJudge('I cannot say.').judge, originalsOf(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

    expect(meta).toEqual([]);
    expect(evalFailures[META]).toBe(2);
  });

  it('asks nothing when the sample is empty', async () => {
    const turn = makeTurn();
    const { judge, calls } = fakeJudge();

    expect(await metaEvaluateRecords(judge, originalsOf(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: NONE })).toEqual([]);
    expect(calls).toEqual([]);
  });
});

type BatchRequests = Parameters<BatchClient['create']>[0]['requests'];
type MessageBatch = Anthropic.Messages.MessageBatch;

const FAST_MS = 5;
const PROVIDER_MAX_TOKENS = 1024;

function batchOf(status: MessageBatch['processing_status']): MessageBatch {
  return {
    id: 'msgbatch_meta', type: 'message_batch', processing_status: status,
    request_counts: { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
    created_at: '2026-12-11T06:00:00Z', expires_at: '2026-12-12T06:00:00Z',
    ended_at: null, archived_at: null, cancel_initiated_at: null, results_url: null,
  };
}

/** Message Batches that answer a steps prompt with steps and anything else with the meta verdict. */
function fakeBatchClient(): { client: BatchClient; submitted: BatchRequests[] } {
  const submitted: BatchRequests[] = [];
  const reply = (request: BatchRequests[number]): Anthropic.Messages.MessageBatchIndividualResponse => {
    const content = request.params.messages[0]?.content;
    const text = typeof content === 'string' && content.includes(STEPS_PROMPT_MARKER) ? STEPS_TEXT : verdict;
    return { custom_id: request.custom_id, result: { type: 'succeeded', message: { content: [{ type: 'text', text }] } as unknown as Anthropic.Messages.Message } };
  };
  const client = {
    create: vi.fn((params: { requests: BatchRequests }) => {
      submitted.push(params.requests);
      return Promise.resolve(batchOf('in_progress'));
    }),
    retrieve: vi.fn(() => Promise.resolve(batchOf('ended'))),
    results: vi.fn(() => Promise.resolve(Readable.from(defined(submitted.at(-1)).map(request => reply(request))))),
    cancel: vi.fn(() => Promise.resolve(batchOf('canceling'))),
  } satisfies BatchClient;
  return { client, submitted };
}

describe('metaEvaluateRecordsBatched', () => {
  it('asks the steps and then every verdict by batch, and records each', async () => {
    const turn = makeTurn();
    const { client, submitted } = fakeBatchClient();
    const batch = await createBatchProvider({ model: DEFAULT_JUDGE_SPEC.model, maxTokens: PROVIDER_MAX_TOKENS, pollIntervalMs: FAST_MS, idleFlushMs: FAST_MS, vendorClient: batchApi(client) });

    const meta = await metaEvaluateRecordsBatched({ batch, judge: createLLMJudge(batch, true) }, originalsOf(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

    expect(submitted.map(requests => requests.length)).toEqual([1, 2]);
    expect(meta.map(record => [record.evaluationName, record.scoreValue])).toEqual([[META, META_SCORE_NORMALIZED], [META, META_SCORE_NORMALIZED]]);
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

  const stableKeys = (originals: ReadonlyArray<{ stableEvaluationKey?: string }>): Array<string | undefined> => originals.map(original => original.stableEvaluationKey).toSorted();

  it('finds the sampled scores whose explanation_quality is missing, and explains them as the round that lost them would have', async () => {
    const rows = records.map(record => stored(record));
    const missing = missingMetaEvals(metaEvalCandidates(rows), judgedKeys(rows), DEFAULT_JUDGE_SPEC.model);
    const backlog = metaEvalBacklog(missing, turns, Infinity);

    expect(backlog.length).toBeGreaterThan(0);
    const byId = (scores: readonly MetaEvalOriginal[]): string[] => scores.map(score => score.evaluationId).toSorted();
    expect(byId(backlog)).toEqual(byId(metaEvalSample(records).map(record => metaEvalOriginal(record))));
    const again = await metaEvaluateRecords(fakeJudge().judge, backlog, turns, { judge: DEFAULT_JUDGE_SPEC });
    const lost = await metaEvaluateRecords(fakeJudge().judge, records.map(record => metaEvalOriginal(record)), turns, { judge: DEFAULT_JUDGE_SPEC });
    expect(stableKeys(again)).toEqual(stableKeys(lost));
  });

  describe('its estimate', () => {
    const backlogOf = (): MetaEvalOriginal[] => {
      const rows = records.map(record => stored(record));
      return metaEvalBacklog(missingMetaEvals(metaEvalCandidates(rows), judgedKeys(rows), DEFAULT_JUDGE_SPEC.model), turns, Infinity);
    };

    it('counts the calls the round makes, each with its turn\'s input and the stored explanation', async () => {
      const backlog = backlogOf();
      const { judge, calls } = fakeJudge();
      await metaEvaluateRecords(judge, backlog, turns, { judge: DEFAULT_JUDGE_SPEC });
      const verdictCalls = calls.filter(({ prompt }) => !prompt.includes(STEPS_PROMPT_MARKER)).length;

      const estimate = estimateMetaEvalBacklog(backlog, turns, DEFAULT_JUDGE_SPEC);

      const inputTokens = verdictCalls * charsToTokens(defined(turns[0]).userText.length + RELEVANCE_EXPLANATION.length);
      const outputTokens = verdictCalls * EST_OUTPUT_TOKENS_PER_EVAL;
      expect(verdictCalls).toBeGreaterThan(0);
      expect(estimate).toEqual({ evals: verdictCalls, inputTokens, outputTokens, costUsd: listCostUsd(inputTokens, outputTokens, judgePricing(), 'call') });
    });

    it('is priced at the batch rate for a batched judge, and is zero for no backlog or a turn not in the run', () => {
      const batched = estimateMetaEvalBacklog(backlogOf(), turns, { ...DEFAULT_JUDGE_SPEC, mode: 'batch' });
      expect(batched.costUsd).toBe(listCostUsd(batched.inputTokens, batched.outputTokens, judgePricing(), 'batch'));
      const nothing = { evals: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
      expect(estimateMetaEvalBacklog([], turns, DEFAULT_JUDGE_SPEC)).toEqual(nothing);
      expect(estimateMetaEvalBacklog(backlogOf(), [], DEFAULT_JUDGE_SPEC)).toEqual(nothing);
    });

    it('is part of the run\'s estimate, beside the turns it judges', () => {
      const judged = [makeTurn(), makeToolTurn()];
      const originals = backlogOf();
      const alone = estimateJudgeRunWithMetaEval(judged, false, DEFAULT_JUDGE_SPEC.method === JUDGE_METHODS.CONSOLIDATED, DEFAULT_JUDGE_SPEC.model);
      const backlog = estimateMetaEvalBacklog(originals, turns, DEFAULT_JUDGE_SPEC);

      const run = estimateRun(judged, { originals, turns }, DEFAULT_JUDGE_SPEC);

      expect(run.evals).toBe(alone.evals + backlog.evals);
      expect(run.costUsd).toBeCloseTo(alone.costUsd + backlog.costUsd, COST_CLOSE_TO_DIGITS);
      expect(run.costUsd).toBeGreaterThan(alone.costUsd);
      expect(estimateRun(judged, { originals: [], turns }, DEFAULT_JUDGE_SPEC)).toEqual(alone);
    });
  });

  it('names the stored row\'s own id when it explains a score of an id-versioned judge', async () => {
    const judge = withMethod(DEFAULT_JUDGE_SPEC, JUDGE_METHODS.PER_CRITERION);
    const rows = records.map((record, n) => ({ ...stored(record), evaluationId: evaluationIdOf(`row-${n}`) }));
    const backlog = metaEvalBacklog(missingMetaEvals(metaEvalCandidates(rows), judgedKeys(rows), judge.model), turns, Infinity);

    const meta = await metaEvaluateRecords(fakeJudge().judge, backlog, turns, { judge });

    expect(meta.length).toBeGreaterThan(0);
    expect(meta.map(record => record.stableEvaluationKey?.split(':')[2])).toEqual(backlog.map(score => `${META}/${score.evaluationId}`));
    expect(rows.map(row => row.evaluationId)).toEqual(expect.arrayContaining(backlog.map(score => score.evaluationId)));
  });

  it('takes up no score whose explanation_quality is stored, nor another model\'s, and keeps to the limit', async () => {
    const meta = await metaEvaluateRecords(fakeJudge().judge, records.map(record => metaEvalOriginal(record)), turns, { judge: DEFAULT_JUDGE_SPEC });
    const rows = [...records.map(record => stored(record)), ...meta.map(record => stored(record))];
    const candidates = metaEvalCandidates(rows);

    expect(missingMetaEvals(candidates, judgedKeys(rows), DEFAULT_JUDGE_SPEC.model)).toEqual([]);
    expect(missingMetaEvals(candidates, new Set(), OTHER_JUDGE_MODEL)).toEqual([]);
    expect(metaEvalBacklog(missingMetaEvals(candidates, new Set(), DEFAULT_JUDGE_SPEC.model), turns, 1)).toHaveLength(1);
  });

  it('passes over a score with no explanation or id, a score of another cohort and a score whose turn is not in the run', () => {
    const sampled = metaEvalSample(records);
    const rows = sampled.flatMap(record => [stored({ ...record, explanation: '' }), stored({ ...record, cohort: 'seed' }), { ...stored(record), evaluationId: undefined }]);

    expect(metaEvalCandidates(rows)).toEqual([]);
    expect(metaEvalBacklog(metaEvalCandidates(sampled.map(record => stored(record))), [], Infinity)).toEqual([]);
  });
});
