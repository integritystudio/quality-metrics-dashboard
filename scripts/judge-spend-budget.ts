/**
 * A run's judge spend cap as the shared budget (`observability-toolkit-judge-provider/budget`, the
 * hooks' daily budget): each call reserves its worst-case cost before it is sent and is trued up
 * from the usage it reports, so a call that is billed and then fails still counts against the cap.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJudgeBudget, type BudgetLockOptions, type JudgeBudget } from 'observability-toolkit-judge-provider/budget';
import type { RequestPricing } from '../../src/lib/core/constants-models.js';
import { charsToTokens, tokenUsageCostUsd, type JudgeTokenUsage } from './judge-usage.js';

const CENTS_PER_USD = 100;
const BUDGET_DIR_PREFIX = 'judge-run-budget-';
const BUDGET_FILENAME = 'budget.json';
/** One run is one period: the counters never roll over inside it. */
const RUN_PERIOD = 'run';

/** The hooks' budget lock: a reservation holds it for milliseconds. */
const RUN_BUDGET_LOCK: BudgetLockOptions = {
  maxRetries: 60,
  retryDelayMs: 25,
  maxDelayMs: 100,
  maxWaitMs: 250,
  staleMs: 30_000,
};

/** The cap was reached: a call that would cross it is not sent. */
export class SpendCapReachedError extends Error {
  constructor(limitUsd: number) {
    super(`skipped, measured spend reached $${limitUsd}`);
    this.name = 'SpendCapReachedError';
  }
}

export type RunSpendBudget = {
  budget: JudgeBudget;
  limitUsd: number;
  pricing: RequestPricing;
  /** Remove the run's counter file. */
  dispose: () => void;
};

/** A budget of `limitUsd` for this run alone, in a scratch directory. */
export function createRunSpendBudget(limitUsd: number, pricing: RequestPricing): RunSpendBudget {
  const dir = mkdtempSync(join(tmpdir(), BUDGET_DIR_PREFIX));
  const file = join(dir, BUDGET_FILENAME);
  return {
    budget: createJudgeBudget({
      path: () => file,
      limitCents: limitUsd * CENTS_PER_USD,
      periodKey: () => RUN_PERIOD,
      lock: RUN_BUDGET_LOCK,
    }),
    limitUsd,
    pricing,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** What `usage` cost, in cents. */
export function usageCents(usage: JudgeTokenUsage, pricing: RequestPricing): number {
  return tokenUsageCostUsd(usage, pricing) * CENTS_PER_USD;
}

/**
 * Reserve a call's worst case, its prompt by TOKENS_PER_CHAR and a full `maxOutputTokens` reply,
 * and return it in cents for the true-up. Throws SpendCapReachedError when the reservation would
 * cross the cap, or when the counter cannot be written (fail closed).
 */
export function reserveCall(spend: RunSpendBudget, promptChars: number, maxOutputTokens: number): number {
  const worstCase: JudgeTokenUsage = {
    inputTokens: charsToTokens(promptChars),
    outputTokens: maxOutputTokens,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  };
  const cents = usageCents(worstCase, spend.pricing);
  if (!spend.budget.tryReserve(cents)) throw new SpendCapReachedError(spend.limitUsd);
  return cents;
}
