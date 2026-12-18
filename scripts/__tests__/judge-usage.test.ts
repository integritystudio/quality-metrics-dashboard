import { afterEach, describe, it, expect, vi } from 'vitest';
import { ANTHROPIC_CACHE_WRITE_MULTIPLIERS, DEFAULT_BATCH_MULTIPLIERS, DEFAULT_CACHE_READ_MULTIPLIER, TOKENS_PER_MILLION, type ModelPricingEntry } from '../../../src/lib/core/constants-models.js';
import {
  addCallUsage,
  charsToTokens,
  createCallUsageTotals,
  addUsage,
  createUsageTotals,
  judgePricing,
  toJudgeTokenUsage,
  tokenUsageCostUsd,
  totalChars,
} from '../judge-usage.js';

const CACHE_READ_MULTIPLIER = 0.25;
const PRICING: ModelPricingEntry = { input: 2, output: 10, provider: 'xai', cacheReadMultiplier: CACHE_READ_MULTIPLIER };
const ANTHROPIC_PRICING: ModelPricingEntry = { ...PRICING, provider: 'anthropic' };
/** xAI charges no cache-write premium, so a write costs the input rate. */
const XAI_WRITE_MULTIPLIER = 1;
const ONE_MILLION_EACH = { inputTokens: TOKENS_PER_MILLION, outputTokens: TOKENS_PER_MILLION, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
const CACHE_TRAFFIC = { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: TOKENS_PER_MILLION, cacheReadInputTokens: TOKENS_PER_MILLION };
const ONLY_CACHE_READS = { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: TOKENS_PER_MILLION };

describe('tokenUsageCostUsd', () => {
  it('prices input and output per million at the model rate', () => {
    expect(tokenUsageCostUsd(ONE_MILLION_EACH, PRICING)).toBeCloseTo(PRICING.input + PRICING.output);
  });

  it('prices cache reads at the row\'s cache-read price and writes at the provider\'s 5-minute premium', () => {
    expect(tokenUsageCostUsd(CACHE_TRAFFIC, PRICING)).toBeCloseTo(PRICING.input * (CACHE_READ_MULTIPLIER + XAI_WRITE_MULTIPLIER));
    expect(tokenUsageCostUsd(CACHE_TRAFFIC, ANTHROPIC_PRICING))
      .toBeCloseTo(PRICING.input * (CACHE_READ_MULTIPLIER + ANTHROPIC_CACHE_WRITE_MULTIPLIERS.fiveMinute));
  });

  it('applies the provider\'s batch rate only in batch mode', () => {
    const synchronous = tokenUsageCostUsd(ONE_MILLION_EACH, ANTHROPIC_PRICING);
    expect(tokenUsageCostUsd(ONE_MILLION_EACH, ANTHROPIC_PRICING, 'call')).toBe(synchronous);
    expect(tokenUsageCostUsd(ONE_MILLION_EACH, ANTHROPIC_PRICING, 'batch')).toBeCloseTo(synchronous * (DEFAULT_BATCH_MULTIPLIERS.anthropic ?? 1));
  });

  it('prices a summed usage at the base tier, though its total crosses the long-context threshold', () => {
    const THRESHOLD = 1_000;
    const tiered: ModelPricingEntry = { ...PRICING, longContext: { thresholdTokens: THRESHOLD, input: PRICING.input * 2, output: PRICING.output * 2 } };
    expect(tokenUsageCostUsd(ONE_MILLION_EACH, tiered)).toBeCloseTo(PRICING.input + PRICING.output);
  });

  describe('a row with no cache-read price', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    it('logs an error once for the row, however often the catalog rebuilds it, and prices its reads at the default', () => {
      // stderr is the boundary the error crosses.
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const row = (): ModelPricingEntry => ({ input: 2, output: 10, provider: 'anthropic' });

      expect(tokenUsageCostUsd(ONLY_CACHE_READS, row())).toBeCloseTo(row().input * DEFAULT_CACHE_READ_MULTIPLIER);
      tokenUsageCostUsd(ONLY_CACHE_READS, row());

      expect(logged).toHaveBeenCalledTimes(1);
      expect(logged.mock.calls[0]?.[0]).toContain('anthropic price row (input 2 USD/M) has no cache-read price');
    });

    it('logs nothing for a free row, a local runtime\'s', () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const localRow: ModelPricingEntry = { input: 0, output: 0, provider: 'mlx' };

      expect(tokenUsageCostUsd(ONLY_CACHE_READS, localRow)).toBe(0);
      expect(logged).not.toHaveBeenCalled();
    });

    it('logs nothing when the usage has no cache reads', () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const row: ModelPricingEntry = { input: 2, output: 10, provider: 'anthropic' };
      tokenUsageCostUsd({ ...ONLY_CACHE_READS, cacheReadInputTokens: 0, inputTokens: 1 }, row);
      expect(logged).not.toHaveBeenCalled();
    });
  });
});

describe('usage totals', () => {
  it('prices a run with no calls at zero', () => {
    expect(tokenUsageCostUsd(createUsageTotals(), PRICING)).toBe(0);
  });

  it('toJudgeTokenUsage treats null cache counts as zero', () => {
    expect(toJudgeTokenUsage({ input_tokens: 200, output_tokens: 20, cache_read_input_tokens: null, cache_creation_input_tokens: null }))
      .toEqual({ inputTokens: 200, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 });
  });

  it('addUsage sums every response', () => {
    const totals = createUsageTotals();
    addUsage(totals, { inputTokens: 100, outputTokens: 10, cacheCreationInputTokens: 1, cacheReadInputTokens: 5 });
    addUsage(totals, { inputTokens: 200, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 });
    expect(totals).toEqual({ inputTokens: 300, outputTokens: 30, cacheCreationInputTokens: 1, cacheReadInputTokens: 5 });
  });

  it('addCallUsage accumulates usage and call counts', () => {
    const totals = createCallUsageTotals();
    addCallUsage(totals, { inputTokens: 10, outputTokens: 2, cacheCreationInputTokens: 1, cacheReadInputTokens: 0 });
    addCallUsage(totals, { inputTokens: 5, outputTokens: 3, cacheCreationInputTokens: 0, cacheReadInputTokens: 4 });
    expect(totals).toEqual({ calls: 2, inputTokens: 15, outputTokens: 5, cacheCreationInputTokens: 1, cacheReadInputTokens: 4 });
  });
});

describe('judgePricing', () => {
  it('prices the judge model by default and throws for an unpriced model', () => {
    expect(judgePricing().input).toBeGreaterThan(0);
    expect(() => judgePricing('no-such-model')).toThrow(/No pricing data for model no-such-model/);
    expect(() => judgePricing('toString')).toThrow(/No pricing data/);
  });
});

describe('token estimates', () => {
  it('sums text lengths and rounds the token estimate up', () => {
    const SUMMED_LENGTH = 5;
    expect(totalChars(['ab', '', 'cde'])).toBe(SUMMED_LENGTH);
    expect(totalChars([])).toBe(0);
    expect(charsToTokens(0)).toBe(0);
    expect(charsToTokens(1)).toBe(1);
  });
});
