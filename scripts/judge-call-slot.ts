/**
 * The dashboard judges' slots, one per model and machine-wide: a run's calls to one model go one at
 * a time and queue behind other runs' calls (`observability-toolkit-judge-provider/judge-slot`),
 * instead of each racing a timeout and being retried by the judge.
 */

import { join } from 'node:path';
import { createJudgeSlot, DEFAULT_SLOT_POLL_MS, slotBudgetMs, type JudgeSlot } from 'observability-toolkit-judge-provider/judge-slot';
import { getTelemetryDir } from './evaluation-constants.js';

/** Runs that may queue for one model's slot at once, the one running included. */
export const JUDGE_SLOT_QUEUE_LIMIT = 5;
/** The SDK's own retries of one call (429, 5xx, connection errors and its timeout), all inside the call's hold. */
export const JUDGE_SDK_MAX_RETRIES = 2;
const SDK_ATTEMPTS_PER_CALL = JUDGE_SDK_MAX_RETRIES + 1;
const SLOTS_DIRNAME = '.judge-slots';
const UNSAFE_DIRNAME_CHARS = /[^\w.-]/g;
const DIRNAME_REPLACEMENT = '_';

export type JudgeCallSlot = {
  slot: JudgeSlot;
  /** Each SDK attempt's timeout: the client's `timeout`. */
  attemptTimeoutMs: number;
  /** The longest a call can take, waiting in the queue included: the judge's own timeout around it. */
  budgetMs: number;
};

/** `model`'s slot under `dir`. A call holds it for at most its SDK attempts, each up to `attemptTimeoutMs`. */
export function judgeCallSlot(model: string, attemptTimeoutMs: number, dir: string = join(getTelemetryDir(), SLOTS_DIRNAME)): JudgeCallSlot {
  const maxHoldMs = attemptTimeoutMs * SDK_ATTEMPTS_PER_CALL;
  return {
    slot: createJudgeSlot({
      dir: join(dir, model.replace(UNSAFE_DIRNAME_CHARS, DIRNAME_REPLACEMENT)),
      queueLimit: () => JUDGE_SLOT_QUEUE_LIMIT,
      wait: { maxHoldMs, pollMs: DEFAULT_SLOT_POLL_MS },
    }),
    attemptTimeoutMs,
    budgetMs: slotBudgetMs(JUDGE_SLOT_QUEUE_LIMIT, maxHoldMs),
  };
}
