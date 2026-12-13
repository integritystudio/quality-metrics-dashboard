import { afterEach, describe, expect, it } from 'vitest';
import { createRunSpendBudget, reserveCall, SpendCapReachedError, usageCents, type RunSpendBudget } from '../judge-spend-budget.js';
import { charsToTokens, judgePricing, type JudgeTokenUsage } from '../judge-usage.js';

const PROMPT_CHARS = 4_000;
const MAX_OUTPUT_TOKENS = 16_000;
const CENTS_PER_USD = 100;
/** Room for one worst-case call and half of another. */
const CALLS_THE_CAP_ALLOWS = 1.5;
const pricing = judgePricing();

const worstCase: JudgeTokenUsage = {
  inputTokens: charsToTokens(PROMPT_CHARS),
  outputTokens: MAX_OUTPUT_TOKENS,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};
const actual: JudgeTokenUsage = { ...worstCase, outputTokens: MAX_OUTPUT_TOKENS / 4 };

let spend: RunSpendBudget | undefined;

afterEach(() => {
  spend?.dispose();
  spend = undefined;
});

describe('reserveCall', () => {
  it('reserves the call\'s worst case, which the true-up brings down to its usage', () => {
    spend = createRunSpendBudget(1, pricing);

    const reserved = reserveCall(spend, PROMPT_CHARS, MAX_OUTPUT_TOKENS);
    expect(reserved).toBeCloseTo(usageCents(worstCase, pricing));
    expect(spend.budget.usage().estimatedCostCents).toBeCloseTo(reserved);

    spend.budget.trueUp(usageCents(actual, pricing), reserved);
    expect(spend.budget.usage().estimatedCostCents).toBeCloseTo(usageCents(actual, pricing));
  });

  it('refuses a call whose worst case would cross the cap, and books nothing for it', () => {
    const limitUsd = usageCents(worstCase, pricing) * CALLS_THE_CAP_ALLOWS / CENTS_PER_USD;
    spend = createRunSpendBudget(limitUsd, pricing);

    reserveCall(spend, PROMPT_CHARS, MAX_OUTPUT_TOKENS);
    const before = spend.budget.usage();

    expect(() => reserveCall(spend as RunSpendBudget, PROMPT_CHARS, MAX_OUTPUT_TOKENS)).toThrow(SpendCapReachedError);
    expect(spend.budget.usage()).toEqual(before);
  });

  it('keeps a reservation that is never trued up, so a call billed and then failed still counts', () => {
    spend = createRunSpendBudget(1, pricing);

    const reserved = reserveCall(spend, PROMPT_CHARS, MAX_OUTPUT_TOKENS);

    expect(spend.budget.usage().estimatedCostCents).toBeCloseTo(reserved);
  });
});

describe('createRunSpendBudget', () => {
  it('starts from nothing again once dispose removes its counter', () => {
    spend = createRunSpendBudget(1, pricing);
    reserveCall(spend, PROMPT_CHARS, MAX_OUTPUT_TOKENS);
    expect(spend.budget.usage().estimatedCostCents).toBeGreaterThan(0);

    spend.dispose();

    expect(spend.budget.usage().estimatedCostCents).toBe(0);
  });
});
