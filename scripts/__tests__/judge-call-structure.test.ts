import type Anthropic from '@anthropic-ai/sdk';
import { JUDGE_METRIC_NAMES, toStoredScore } from 'observability-toolkit-judge-provider';
import { describe, expect, it } from 'vitest';
import { ARMS, callsFor, estimateArm, parseArgs, projectedSpendUsd, runArm, summarize, type ArmRun } from '../judge-call-structure.js';
import { createBatchProvider } from '../judge-batch-provider.js';
import { selectCriteria } from '../judge-consolidated.js';
import { HAIKU_MODEL } from '../judge-criteria.js';
import { YES_REQUIRED_ERROR } from '../one-shot-eval.js';
import { batchApi } from './support/anthropic-batch-api.js';
import { makeTurn, TEST_PRICING } from './support/fixtures.js';

type BatchRequest = Anthropic.Messages.BatchCreateParams.Request;

const TURN = makeTurn({ toolResults: ['the file has 3 lines'] });
const NAMES = selectCriteria(TURN, new Set()).recordNames;
const TOP = 5;
const MIDDLE = 3;
const PROVIDER = { model: HAIKU_MODEL, maxTokens: 100, pollIntervalMs: 0, idleFlushMs: 0 };

/** A judge that gives each criterion its schema asks for the top score, or no JSON at all for `unreadable`. */
function scoringApi(submitted: BatchRequest[], unreadable?: string): ReturnType<typeof batchApi> {
  const batch = (status: string): Anthropic.Messages.MessageBatch => ({ id: 'batch', processing_status: status }) as Anthropic.Messages.MessageBatch;
  const replyTo = ({ params }: BatchRequest): string => {
    const names = Object.keys((params.output_config?.format?.schema as { properties: object }).properties);
    return names.includes(unreadable ?? '') ? 'no verdict' : JSON.stringify(Object.fromEntries(names.map(name => [name, { reasoning: 'fine', score: TOP }])));
  };
  return batchApi({
    create: async ({ requests }) => { submitted.push(...requests); return Promise.resolve(batch('in_progress')); },
    retrieve: async () => Promise.resolve(batch('ended')),
    cancel: async () => Promise.resolve(batch('ended')),
    results: async () => Promise.resolve(ReadableStream.from(submitted.map(request => ({
      custom_id: request.custom_id,
      result: { type: 'succeeded', message: { content: [{ type: 'text', text: replyTo(request) }], usage: { input_tokens: 1, output_tokens: 1 } } },
    }) as unknown as Anthropic.Messages.MessageBatchIndividualResponse))),
  });
}

describe('parseArgs', () => {
  it('stops at the estimate without --yes', () => {
    expect(parseArgs([]).error).toBe(YES_REQUIRED_ERROR);
  });
});

describe('the arms', () => {
  it('ask one criterion a call, or all in one', () => {
    expect(callsFor(TURN, ARMS['per-criterion']).map(call => call.names)).toEqual(NAMES.map(name => [name]));
    expect(callsFor(TURN, ARMS['consolidated+think']).map(call => call.names)).toEqual([NAMES]);
  });

  it('send the same per-criterion prompts with and without thinking', () => {
    expect(callsFor(TURN, ARMS['per-criterion'])).toEqual(callsFor(TURN, ARMS['per-criterion+think']));
  });

  it('are priced by their own calls, never above their worst case', () => {
    const estimate = estimateArm([TURN, TURN], ARMS['per-criterion'], TEST_PRICING);

    expect(estimate.calls).toBe(2 * NAMES.length);
    expect(estimate.usd).toBeLessThan(estimate.worstCaseUsd);
  });
});

describe('runArm', () => {
  it.each(['per-criterion', 'per-criterion+think', 'consolidated+think'] as const)('scores every criterion with the thinking %s names', async (arm) => {
    const submitted: BatchRequest[] = [];
    const provider = await createBatchProvider({ ...PROVIDER, reasoning: { thinking: ARMS[arm].thinking }, vendorClient: scoringApi(submitted) });

    expect(await runArm(provider, [TURN], ARMS[arm])).toEqual([{ scores: Object.fromEntries(NAMES.map(name => [name, toStoredScore(name, 1)])), failures: {} }]);
    expect(new Set(submitted.map(({ params }) => params.thinking?.type))).toEqual(new Set([ARMS[arm].thinking]));
  });

  it('counts an unreadable reply against its criterion and does not ask again', async () => {
    const submitted: BatchRequest[] = [];
    const provider = await createBatchProvider({ ...PROVIDER, vendorClient: scoringApi(submitted, JUDGE_METRIC_NAMES.RELEVANCE) });

    const [result] = await runArm(provider, [TURN], ARMS['per-criterion']);

    expect(Object.keys(result?.failures ?? {})).toEqual([JUDGE_METRIC_NAMES.RELEVANCE]);
    expect(submitted).toHaveLength(NAMES.length);
  });
});

describe('summarize', () => {
  const usage = { calls: 1, inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, perCallInputTokens: [1], usd: 1 };
  const armRun = (arm: ArmRun['arm'], run: number, score: number): ArmRun => ({ arm, run, usage, turns: [{ scores: { [JUDGE_METRIC_NAMES.RELEVANCE]: score }, failures: {} }] });

  it('sets the gap between two arms beside each arm\'s gap with its own second run', () => {
    const { arms, comparisons } = summarize([
      armRun('per-criterion+think', 1, 1), armRun('per-criterion+think', 2, 1),
      armRun('consolidated+think', 1, 1 / 2), armRun('consolidated+think', 2, 1),
    ]);

    expect(arms['per-criterion+think']).toMatchObject({ meanScores: { [JUDGE_METRIC_NAMES.RELEVANCE]: TOP }, usd: 2, retest: { overall: { paired: 1, meanAbsDiff: 0 } } });
    expect(arms['consolidated+think'].retest.overall).toEqual({ paired: 1, exactMatchRate: 0, meanAbsDiff: TOP - MIDDLE });
    expect(comparisons.callStructure.overall).toEqual({ paired: 4, exactMatchRate: 1 / 2, meanAbsDiff: (TOP - MIDDLE) / 2 });
  });
});

describe('projectedSpendUsd', () => {
  it('raises the next batch by how far the finished ones ran over, and never lowers it', () => {
    expect(projectedSpendUsd(2, 1, 1)).toBe(2 + 2);
    expect(projectedSpendUsd(1, 2, 1)).toBe(1 + 1);
    expect(projectedSpendUsd(0, 0, 1)).toBe(1);
  });
});
