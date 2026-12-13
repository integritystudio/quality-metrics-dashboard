/**
 * The dashboard judges' slots, one per model and machine-wide: a run's calls to one model go one at
 * a time and queue behind other runs' calls (`observability-toolkit-judge-provider/judge-slot`),
 * instead of each racing a timeout and being retried by the judge.
 */

import { join } from 'node:path';
import { createJudgeSlot, DEFAULT_SLOT_POLL_MS, type JudgeSlot } from 'observability-toolkit-judge-provider/judge-slot';
import { MAX_TIMEOUT_MS } from '../../src/lib/judge/llm-judge-constants.js';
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
};

/**
 * The timeout of a judge whose calls run in a slot: only a backstop. The slot's wait deadline and
 * the SDK's attempt timeouts bound every call, and a judge timeout tighter than their sum could
 * abort a call the slot is still serving, since time spent behind this process's own earlier calls
 * counts against it but not against the slot.
 */
export const SLOTTED_JUDGE_TIMEOUT_MS = MAX_TIMEOUT_MS;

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
  };
}
