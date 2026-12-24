import { JUDGE_METRIC_NAMES } from 'observability-toolkit-judge-provider';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import type Anthropic from '@anthropic-ai/sdk';
import { createBatchProvider, type BatchLLMProvider } from '../judge-batch-provider.js';
import type { EvalRecord } from '../eval-record.js';
import {
  evaluateTurnsConsolidatedBatched,
  CONSOLIDATED_MAX_TOKENS,
} from '../judge-consolidated.js';
import { createLLMJudge } from '../judge-evaluations.js';
import { estimateJudgeRun, judgePricing } from '../judge-usage.js';
import { batchMultiplierFor } from '../../../src/lib/core/constants-models.js';

const BATCH_PRICE_RATIO = batchMultiplierFor(judgePricing(), 'batch');
import { resetFailureTracking } from '../judge-failures.js';
import { turnJudgedKey } from 'observability-toolkit-judge-provider/evaluation-record';
import { HAIKU_MODEL, JUDGE_EFFORT } from '../judge-criteria.js';
import { type Turn } from '../judge-turns.js';
import { G_EVAL_MIN_SCORE, G_EVAL_SCORE_RANGE } from '../../../src/lib/judge/llm-judge-constants.js';
import { COST_CLOSE_TO_DIGITS, makeTurn as makeBaseTurn } from './support/fixtures.js';
import { batchApi, type BatchClient } from './support/anthropic-batch-api.js';
import { assertDefined, defined } from '../../src/__tests__/support/defined.js';

type MessageBatch = Anthropic.Messages.MessageBatch;
type ResultLine = Anthropic.Messages.MessageBatchIndividualResponse;
type BatchRequests = Parameters<BatchClient['create']>[0]['requests'];
type BatchRequest = BatchRequests[number];

const MODEL = 'claude-haiku-4-5-20251001';
const PROVIDER_MAX_TOKENS = 1024;
const FAST_MS = 5;
const BASE = { model: MODEL, maxTokens: PROVIDER_MAX_TOKENS, pollIntervalMs: FAST_MS, idleFlushMs: FAST_MS };
const VERDICT_SCORE = 4;
const VERDICT_FAITHFULNESS = (VERDICT_SCORE - G_EVAL_MIN_SCORE) / G_EVAL_SCORE_RANGE;
/** Large enough that resending the content per criterion outweighs the consolidated reply's extra verdicts. */
const TOOL_RESULT_CHARS = 20_000;
const STEPS_TEXT = '1. Read the input.\n2. Read the output.\n3. Compare them.';
const STEPS_PROMPT_MARKER = 'Generate detailed evaluation steps';

function makeBatch(status: MessageBatch['processing_status']): MessageBatch {
  return {
    id: 'msgbatch_test',
    type: 'message_batch',
    processing_status: status,
    request_counts: { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
    created_at: '2026-09-22T06:00:00Z',
    expires_at: '2026-09-23T06:00:00Z',
    ended_at: null,
    archived_at: null,
    cancel_initiated_at: null,
    results_url: null,
  };
}

function promptOf(request: BatchRequest): string {
  const content = request.params.messages[0]?.content;
  return typeof content === 'string' ? content : '';
}

/** The criterion names a verdict request's schema requires. */
function schemaKeys(request: BatchRequest): string[] {
  const format = request.params.output_config?.format as { schema?: { required?: string[] } } | undefined;
  return format?.schema?.required ?? [];
}

/** Steps requests get a numbered list; verdict requests get one JSON verdict per required criterion. */
function answer(request: BatchRequest): ResultLine {
  const text = promptOf(request).includes(STEPS_PROMPT_MARKER)
    ? STEPS_TEXT
    : JSON.stringify(Object.fromEntries(schemaKeys(request).map(name => [name, { reasoning: 'ok', score: VERDICT_SCORE }])));
  const message = { content: [{ type: 'text', text }] } as unknown as Anthropic.Messages.Message;
  return { custom_id: request.custom_id, result: { type: 'succeeded', message } };
}

function fakeClient() {
  const submitted: BatchRequests[] = [];
  const client = {
    create: vi.fn((params: { requests: BatchRequests }) => {
      submitted.push(params.requests);
      return Promise.resolve(makeBatch('in_progress'));
    }),
    retrieve: vi.fn(() => Promise.resolve(makeBatch('ended'))),
    results: vi.fn(() => Promise.resolve(Readable.from(defined(submitted.at(-1)).map(request => answer(request))))),
    cancel: vi.fn(() => Promise.resolve(makeBatch('canceling'))),
  } satisfies BatchClient;
  return { client, submitted };
}

const makeTurn = (overrides: Partial<Turn> = {}): Turn => makeBaseTurn({ timestamp: '2026-09-22T01:11:15.525Z', userText: 'What does this function do?', assistantText: 'It parses the config file.', ...overrides });

beforeEach(() => {
  resetFailureTracking();
});

/** The pipeline's batch judge over `batch`, and the turns judged through it. */
async function judgeBatched(batch: BatchLLMProvider, turns: readonly Turn[], existing = new Set<string>()): Promise<EvalRecord[][]> {
  return evaluateTurnsConsolidatedBatched({ batch, judge: createLLMJudge(batch, true) }, turns, existing);
}

describe('evaluateTurnsConsolidatedBatched', () => {
  it('gives the verdict call the consolidated budget and schema, and a steps call the provider budget', async () => {
    const { client, submitted } = fakeClient();
    await judgeBatched(await createBatchProvider({ ...BASE, vendorClient: batchApi(client) }), [makeTurn()]);
    const [stepsRequest] = defined(submitted[0]);
    const [verdictRequest] = defined(submitted[1]);
    assertDefined(stepsRequest);
    assertDefined(verdictRequest);
    expect(stepsRequest.params.max_tokens).toBe(PROVIDER_MAX_TOKENS);
    expect(stepsRequest.params.output_config).toEqual({ effort: JUDGE_EFFORT });
    expect(verdictRequest.params.max_tokens).toBe(CONSOLIDATED_MAX_TOKENS);
    expect(verdictRequest.params.output_config).toMatchObject({ effort: JUDGE_EFFORT, format: { type: 'json_schema' } });
  });

  it('ships the steps in one round and every turn\'s verdict in the next', async () => {
    const { client, submitted } = fakeClient();
    const batch = await createBatchProvider({ ...BASE, vendorClient: batchApi(client) });
    const turns = [makeTurn(), makeTurn({ sessionId: 'def67890-session' })];

    const records = await judgeBatched(batch, turns);

    expect(submitted).toHaveLength(2);
    // Two criteria without tool results; steps are shared across turns through the cache.
    expect(defined(submitted[0]).map(request => promptOf(request)).every(p => p.includes(STEPS_PROMPT_MARKER))).toBe(true);
    expect(submitted[0]).toHaveLength(2);
    // One verdict call per turn, not one per criterion.
    expect(submitted[1]).toHaveLength(turns.length);
    expect(records.map(perTurn => perTurn.map(r => r.evaluationName))).toEqual([
      [JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE],
      [JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE],
    ]);
  });

  it('records faithfulness and hallucination on a turn with tool results', async () => {
    const { client } = fakeClient();
    const batch = await createBatchProvider({ ...BASE, vendorClient: batchApi(client) });

    const [records] = await judgeBatched(batch, [makeTurn({ toolResults: ['config.yaml: port 8080'] })]);

    const byName = Object.fromEntries(defined(records).map(r => [r.evaluationName, r.scoreValue]));
    expect(byName[JUDGE_METRIC_NAMES.FAITHFULNESS]).toBe(VERDICT_FAITHFULNESS);
    expect(byName).toHaveProperty(JUDGE_METRIC_NAMES.HALLUCINATION);
  });

  it('skips criteria that already have a record', async () => {
    const { client, submitted } = fakeClient();
    const batch = await createBatchProvider({ ...BASE, vendorClient: batchApi(client) });
    const turn = makeTurn();
    const existing = new Set([turnJudgedKey(turn, JUDGE_METRIC_NAMES.RELEVANCE, HAIKU_MODEL)]);

    const [records] = await judgeBatched(batch, [turn], existing);

    expect(defined(records).map(r => r.evaluationName)).toEqual([JUDGE_METRIC_NAMES.COHERENCE]);
    expect(schemaKeys(defined(defined(submitted[1])[0]))).toEqual([JUDGE_METRIC_NAMES.COHERENCE]);
  });
});

describe('estimateJudgeRun (consolidated)', () => {
  it('counts one call per turn and prices below the per-criterion estimate', () => {
    const turns = [makeTurn(), makeTurn({ toolResults: ['x'.repeat(TOOL_RESULT_CHARS)] })];
    const consolidated = estimateJudgeRun(turns, false, true);
    const perCriterion = estimateJudgeRun(turns, false, false);
    expect(consolidated.evals).toBe(turns.length);
    expect(consolidated.costUsd).toBeLessThan(perCriterion.costUsd);
  });

  it('prices at the batch rate under --batch', () => {
    const turns = [makeTurn({ toolResults: ['x'.repeat(4000)] })];
    expect(estimateJudgeRun(turns, true, true).costUsd).toBeCloseTo(estimateJudgeRun(turns, false, true).costUsd * BATCH_PRICE_RATIO, COST_CLOSE_TO_DIGITS);
  });
});
