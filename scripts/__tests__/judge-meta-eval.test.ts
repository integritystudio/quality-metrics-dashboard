import { EXPLANATION_QUALITY_CRITERIA, G_EVAL_SCORE_SCHEMA, JUDGE_METRIC_NAMES, META_EVAL_ORIGINAL_EVALUATION_ATTR, META_EVAL_SAMPLE_RATE } from 'observability-toolkit-judge-provider';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import type Anthropic from '@anthropic-ai/sdk';
import { createBatchProvider, type BatchClient } from '../judge-batch-provider.js';
import { CONSOLIDATED_PRODUCER, type ConsolidatedGenerateOptions, type ConsolidatedProvider } from '../judge-consolidated.js';
import { toOTelRecord, type EvalRecord } from '../eval-record.js';
import { evalFailures, resetFailureTracking } from '../judge-failures.js';
import { metaEvalSample, metaEvaluateRecords, metaEvaluateRecordsBatched } from '../judge-meta-eval.js';
import { DEFAULT_JUDGE_SPEC } from '../judge-spec.js';
import { judgeRecord, type Turn } from '../judge-turns.js';
import { makeToolTurn, makeTurn } from './support/fixtures.js';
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

const verdict = JSON.stringify({ reasoning: META_REASONING, score: META_SCORE });

function baseRecords(turn: Turn): EvalRecord[] {
  return [JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE].map(evaluationName => judgeRecord(turn, CONSOLIDATED_PRODUCER, DEFAULT_JUDGE_SPEC, {
    evaluationName,
    scoreValue: RELEVANCE_SCORE,
    explanation: RELEVANCE_EXPLANATION,
  }));
}

type Call = { prompt: string; options: ConsolidatedGenerateOptions | undefined };

function fakeProvider(reply: string = verdict): { provider: ConsolidatedProvider; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    provider: {
      generate: async (prompt, options) => {
        calls.push({ prompt, options });
        return Promise.resolve({ text: prompt.includes(STEPS_PROMPT_MARKER) ? STEPS_TEXT : reply });
      },
    },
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

  it('takes every base score at rate 1 and none at rate 0, and never a meta-evaluation', () => {
    const meta = { ...defined(records[0]), evaluationName: META };

    expect(metaEvalSample([...records, meta], ALL)).toEqual(records);
    expect(metaEvalSample(records, NONE)).toEqual([]);
  });
});

describe('metaEvaluateRecords', () => {
  it('judges each sampled explanation against its score and the turn\'s input, with steps generated once', async () => {
    const turn = makeToolTurn();
    const { provider, calls } = fakeProvider();

    const meta = await metaEvaluateRecords(provider, baseRecords(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

    const [steps, ...verdicts] = calls;
    expect(steps?.prompt).toContain(EXPLANATION_QUALITY_CRITERIA.criteria);
    expect(verdicts).toHaveLength(2);
    expect(verdicts.every(call => call.options?.schema === G_EVAL_SCORE_SCHEMA)).toBe(true);
    expect(verdicts[0]?.prompt).toContain(`Evaluation: ${JUDGE_METRIC_NAMES.RELEVANCE} (score: ${RELEVANCE_SCORE})\nOriginal input: ${turn.userText}`);
    expect(verdicts[0]?.prompt).toContain(`Output: ${RELEVANCE_EXPLANATION}`);
    expect(meta.map(record => record.metaOriginalEvaluation)).toEqual([JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE]);
  });

  it('records explanation_quality on the scored turn, by the original\'s producer, naming the evaluation it explains', async () => {
    const turn = makeTurn();

    const [meta] = await metaEvaluateRecords(fakeProvider().provider, baseRecords(turn).slice(0, 1), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

    expect(meta).toMatchObject({
      evaluationName: META,
      scoreValue: META_SCORE_NORMALIZED,
      explanation: META_REASONING,
      evaluator: CONSOLIDATED_PRODUCER,
      sessionId: turn.sessionId,
      timestamp: turn.timestamp,
      judgeModel: DEFAULT_JUDGE_SPEC.model,
      metaOriginalEvaluation: JUDGE_METRIC_NAMES.RELEVANCE,
    });
    expect((toOTelRecord(defined(meta)) as { attributes: Record<string, unknown> }).attributes[META_EVAL_ORIGINAL_EVALUATION_ATTR]).toBe(JUDGE_METRIC_NAMES.RELEVANCE);
  });

  it('keys each turn\'s meta-evaluations apart by the evaluation they explain', async () => {
    const turn = makeTurn();

    const meta = await metaEvaluateRecords(fakeProvider().provider, baseRecords(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

    expect(new Set(meta.map(record => record.stableEvaluationKey)).size).toBe(meta.length);
  });

  it('counts a reply with no score as an explanation_quality failure and records nothing for it', async () => {
    const turn = makeTurn();

    const meta = await metaEvaluateRecords(fakeProvider('I cannot say.').provider, baseRecords(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

    expect(meta).toEqual([]);
    expect(evalFailures[META]).toBe(2);
  });

  it('asks nothing when the sample is empty', async () => {
    const turn = makeTurn();
    const { provider, calls } = fakeProvider();

    expect(await metaEvaluateRecords(provider, baseRecords(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: NONE })).toEqual([]);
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
    const batch = await createBatchProvider({ model: DEFAULT_JUDGE_SPEC.model, maxTokens: PROVIDER_MAX_TOKENS, pollIntervalMs: FAST_MS, idleFlushMs: FAST_MS, client });

    const meta = await metaEvaluateRecordsBatched(batch, baseRecords(turn), [turn], { judge: DEFAULT_JUDGE_SPEC, rate: ALL });

    expect(submitted.map(requests => requests.length)).toEqual([1, 2]);
    expect(meta.map(record => [record.evaluationName, record.scoreValue])).toEqual([[META, META_SCORE_NORMALIZED], [META, META_SCORE_NORMALIZED]]);
  });
});
