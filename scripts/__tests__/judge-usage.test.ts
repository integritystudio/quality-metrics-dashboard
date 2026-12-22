import { describe, it, expect } from 'vitest';
import { rowRequestCostUsd, type ModelPricingEntry } from '../../../src/lib/core/constants-models.js';
import {
  addCallUsage,
  charsToTokens,
  createCallUsageTotals,
  addUsage,
  createUsageTotals,
  describeBatchRate,
  judgePricing,
  toJudgeTokenUsage,
  tokenUsageCostUsd,
  totalChars,
} from '../judge-usage.js';

const PRICING: ModelPricingEntry = { input: 2, output: 10, provider: 'anthropic', cacheReadMultiplier: 0.25 };
const USAGE = { inputTokens: 1_000, outputTokens: 200, cacheCreationInputTokens: 300, cacheReadInputTokens: 4_000 };
/** The same usage as the catalog's token counts: every cache write is a 5-minute one, the judge's only kind. */
const COUNTS = { input: 1_000, output: 200, cacheRead: 4_000, cacheWrite5m: 300 };

// The prices themselves (rates, cache reads, write premiums, batch rates) are the catalog's
// rowRequestCostUsd, tested in packages/model-catalog. These cover only what judge-usage adds.
describe('tokenUsageCostUsd', () => {
  it('prices a usage as the catalog prices its token counts, in either mode', () => {
    expect(tokenUsageCostUsd(USAGE, PRICING)).toBe(rowRequestCostUsd(PRICING, COUNTS));
    expect(tokenUsageCostUsd(USAGE, PRICING, 'batch')).toBe(rowRequestCostUsd(PRICING, COUNTS, 'batch'));
  });

  it('prices a summed usage at the base tier, though its total crosses the long-context threshold', () => {
    const tiered: ModelPricingEntry = { ...PRICING, longContext: { thresholdTokens: 1, input: PRICING.input * 2, output: PRICING.output * 2 } };
    expect(tokenUsageCostUsd(USAGE, tiered)).toBe(rowRequestCostUsd(PRICING, COUNTS));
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
    const first = { inputTokens: 10, outputTokens: 2, cacheCreationInputTokens: 1, cacheReadInputTokens: 0 };
    const second = { inputTokens: 5, outputTokens: 3, cacheCreationInputTokens: 0, cacheReadInputTokens: 4 };
    addCallUsage(totals, first);
    addCallUsage(totals, second);
    expect(totals).toEqual({ calls: 2, perCallInputTokens: [first.inputTokens, second.inputTokens], inputTokens: 15, outputTokens: 5, cacheCreationInputTokens: 1, cacheReadInputTokens: 4 });
  });
});

describe('judgePricing', () => {
  it('prices the judge model by default and throws for an unpriced model', () => {
    expect(judgePricing().input).toBeGreaterThan(0);
    expect(() => judgePricing('no-such-model')).toThrow(/No pricing data for model no-such-model/);
    expect(() => judgePricing('toString')).toThrow(/No pricing data/);
  });
});

describe('describeBatchRate', () => {
  it.each([
    ['claude-haiku-5-5', '50% off list'],
    ['grok-4.6', '20% off list'],
    ['grok-build-0.1', 'no discount'],
  ])('states what a batch on %s saves by the catalog: %s', (model, expected) => {
    expect(describeBatchRate(model)).toBe(expected);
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
