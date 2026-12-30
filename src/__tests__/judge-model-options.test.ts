/**
 * The judge model list against the real catalog and the real vendor registry. Every call pins
 * `now`, so a catalog release that adds or retires a model, or ages a price, cannot turn a test.
 */
import { describe, it, expect } from 'vitest';
import { MODEL_PRICING, MODEL_PRICING_METADATA, batchMultiplierFor, requestCostUsd, resolveModelPricing } from 'observability-toolkit-model-catalog';
import { turnCriteria } from 'observability-toolkit-judge-provider';
import {
  JUDGE_ESTIMATE_CRITERIA,
  JUDGE_ESTIMATE_INPUT_TOKENS,
  batchesOnStoredKey,
  describeJudgeEstimateRequest,
  formatEstimateUsd,
  formatJudgeBatchPrice,
  formatJudgePriceDate,
  formatJudgeRequestEstimate,
  judgeEstimateRequest,
  listJudgeModelGroups,
  type JudgeModelOption,
} from '../lib/judge-model-options.js';
import { EST_OUTPUT_TOKENS_PER_EVAL } from '../lib/judge-estimate-constants.js';

const NOW = new Date('2026-12-17T12:00:00Z');
const MS_PER_DAY = 86_400_000;
const TOKENS_PER_MILLION = 1_000_000;
/** Decimal places `toBeCloseTo` compares the hand-computed estimate to: floating-point noise only. */
const ESTIMATE_PRECISION_DIGITS = 12;
/** USD amounts and how the page prints them. */
const USD_FORMAT_CASES: ReadonlyArray<readonly [number, string]> = [
  [0.00136, '$0.0014'],
  [0.047, '$0.047'],
  [0.47, '$0.47'],
  [0.999, '$1.00'],
  [1.254, '$1.25'],
  [0, '$0.00'],
];
const HAIKU_ESTIMATE_USD = 0.00136;
const PERCENT_PER_UNIT = 100;

function fail(id: string): never {
  throw new Error(`${id} has no catalog row`);
}

function options(now: Date = NOW): JudgeModelOption[] {
  return listJudgeModelGroups(now).flatMap((group) => group.options);
}

function option(id: string, now: Date = NOW): JudgeModelOption {
  const found = options(now).find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`${id} is not offered at ${now.toISOString()}`);
  return found;
}

function daysAfter(isoDate: string, days: number): Date {
  return new Date(new Date(`${isoDate}T12:00:00Z`).getTime() + days * MS_PER_DAY);
}

describe('listJudgeModelGroups: batch mark', () => {
  // Today's registry: OpenAI and xAI batch on a stored key, Anthropic does not. When Anthropic's
  // stored-key batches are proven this test is meant to fail, and its expectation to move.
  it('marks an xAI and an OpenAI model as batching on a stored key, an Anthropic model as not', () => {
    expect(option('grok-4.6').batchesOnStoredKey).toBe(true);
    expect(option('gpt-5.4-nano').batchesOnStoredKey).toBe(true);
    expect(option('claude-haiku-5-5').batchesOnStoredKey).toBe(false);
  });

  it('takes every mark from the vendor registry', () => {
    for (const candidate of options()) expect(candidate.batchesOnStoredKey).toBe(batchesOnStoredKey(candidate.id));
  });
});

describe('listJudgeModelGroups: stale price', () => {
  const threshold = MODEL_PRICING_METADATA.staleThresholdDays;
  const verifiedAt = MODEL_PRICING['claude-haiku-5-5']?.verifiedAt ?? MODEL_PRICING_METADATA.lastUpdated;

  it('flags a price once the catalog threshold has passed since it was verified', () => {
    const stale = option('claude-haiku-5-5', daysAfter(verifiedAt, threshold + 1));
    expect(stale.priceIsStale).toBe(true);
    expect(stale.priceVerifiedAt).toBe(verifiedAt);
  });

  it('does not flag a price verified within the threshold', () => {
    const fresh = option('claude-haiku-5-5', daysAfter(verifiedAt, threshold - 1));
    expect(fresh.priceIsStale).toBe(false);
    expect(fresh.priceVerifiedAt).toBe(verifiedAt);
  });

  it('keeps a stale model in the list rather than hiding it', () => {
    const now = daysAfter(verifiedAt, threshold + 1);
    expect(options(now).map((candidate) => candidate.id)).toContain('claude-haiku-5-5');
  });

  it('formats a catalog date as the same calendar day', () => {
    expect(formatJudgePriceDate('2026-08-13')).toBe('Aug 13, 2026');
  });
});

describe('listJudgeModelGroups: batch discount', () => {
  it('is one minus the catalog batch multiplier of each model', () => {
    for (const candidate of options()) {
      const row = resolveModelPricing(candidate.id, NOW) ?? fail(candidate.id);
      expect(candidate.batchDiscount).toBe(1 - batchMultiplierFor(row));
    }
  });

  it('prices the batched estimate at the catalog batch rate', () => {
    for (const candidate of options()) {
      expect(candidate.estimatedBatchRequestUsd).toBe(requestCostUsd(candidate.id, judgeEstimateRequest(candidate.provider), NOW, 'batch'));
    }
    const haiku = option('claude-haiku-5-5');
    expect(haiku.estimatedBatchRequestUsd).toBeLessThan(haiku.estimatedRequestUsd);
  });

  it('prints the discount as a whole percent beside the batched estimate', () => {
    // xAI's discount, one minus its multiplier, is not a whole percent in floating point.
    const grok = option('grok-4.6');
    const percent = Math.round(grok.batchDiscount * PERCENT_PER_UNIT);
    expect(formatJudgeBatchPrice(grok)).toBe(`batch: ${percent}% off, about ${formatEstimateUsd(grok.estimatedBatchRequestUsd)} per request`);
  });

  it('says a batch has no discount when the vendor bills it at list price', () => {
    expect(formatJudgeBatchPrice({ ...option('grok-4.6'), batchDiscount: 0 })).toBe('batch: no discount');
  });
});

describe('listJudgeModelGroups: per-request estimate', () => {
  it('pins the representative request to the pipeline sources it mirrors', () => {
    expect(JUDGE_ESTIMATE_CRITERIA).toBe(turnCriteria(true).length);
    expect(JUDGE_ESTIMATE_INPUT_TOKENS).toEqual({ anthropic: 9_500, openai: 6_000, grok: 9_500 });
    expect(judgeEstimateRequest('openai')).toEqual({ input: 6_000, output: JUDGE_ESTIMATE_CRITERIA * EST_OUTPUT_TOKENS_PER_EVAL });
    expect(describeJudgeEstimateRequest('anthropic')).toBe('about 9,500 input and 1,920 output tokens');
    expect(describeJudgeEstimateRequest('openai')).toBe('about 6,000 input and 1,920 output tokens');
  });

  it('is the catalog list price of the representative request, with no batch discount', () => {
    const haiku = option('claude-haiku-5-5');
    const request = judgeEstimateRequest('anthropic');
    expect(haiku.estimatedRequestUsd).toBe(requestCostUsd('claude-haiku-5-5', request, NOW));
    const rates = resolveModelPricing('claude-haiku-5-5', NOW);
    expect(rates).toBeDefined();
    if (rates === undefined) return;
    expect(haiku.estimatedRequestUsd).toBeCloseTo((request.input * rates.input + request.output * rates.output) / TOKENS_PER_MILLION, ESTIMATE_PRECISION_DIGITS);
    expect(haiku.estimatedRequestUsd).toBeGreaterThan(requestCostUsd('claude-haiku-5-5', request, NOW, 'batch') ?? Infinity);
  });

  it('prices every offered model on its own provider\'s request', () => {
    for (const candidate of options()) expect(candidate.estimatedRequestUsd).toBe(requestCostUsd(candidate.id, judgeEstimateRequest(candidate.provider), NOW));
  });

  it('formats fractions of a cent to two significant digits and dollars to the cent', () => {
    for (const [usd, printed] of USD_FORMAT_CASES) expect(formatEstimateUsd(usd)).toBe(printed);
    expect(formatJudgeRequestEstimate({ ...option('claude-haiku-5-5'), estimatedRequestUsd: HAIKU_ESTIMATE_USD })).toBe('about $0.0014 per request');
  });
});

describe('listJudgeModelGroups: offered models', () => {
  it('excludes a model once its retirement date has passed', () => {
    const retiredAt = MODEL_PRICING['claude-sonnet-4-5']?.retiredAt;
    expect(retiredAt).toBeDefined();
    if (retiredAt === undefined) return;
    expect(options(daysAfter(retiredAt, -1)).map((candidate) => candidate.id)).toContain('claude-sonnet-4-5');
    expect(options(daysAfter(retiredAt, 1)).map((candidate) => candidate.id)).not.toContain('claude-sonnet-4-5');
  });

  it('offers no model whose retirement date has passed', () => {
    for (const candidate of options()) {
      const retiredAt = MODEL_PRICING[candidate.id]?.retiredAt;
      expect(retiredAt === undefined || new Date(retiredAt) > NOW).toBe(true);
    }
  });
});
