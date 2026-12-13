/** Model settings and record names shared by every dashboard judge path; the criteria are `observability-toolkit-judge-provider`'s. */

import { JUDGE_METRIC_NAMES } from 'observability-toolkit-judge-provider';
import { TIME_MS } from '../../src/lib/core/units.js';
import type { QagVerificationMode } from '../../src/lib/judge/llm-as-judge.js';

/**
 * Whether the CLI and the judge Workflow meta-evaluate a sample of their scores'
 * explanations (`META_EVAL_SAMPLE_RATE` of them) after the verdicts are collected.
 */
export const META_EVAL_ENABLED: boolean = true;

/**
 * How each QAG verification mode is recorded. The judge names the modes after what
 * they measure; the dashboard names the metrics after what they mean, and
 * `fabrication` is recorded as `hallucination` because that is the series every
 * consumer already reads.
 */
export const QAG_MODE_RECORDS = {
  faithfulness: { evalName: JUDGE_METRIC_NAMES.FAITHFULNESS, label: 'Faithfulness' },
  fabrication: { evalName: JUDGE_METRIC_NAMES.HALLUCINATION, label: 'Hallucination' },
} as const satisfies Record<QagVerificationMode, { evalName: string; label: string }>;

export const HAIKU_MODEL = 'claude-haiku-5-5';

/** The judge of every stored row written before `judgeModel` was recorded. */
export const LEGACY_HAIKU_MODEL = 'claude-haiku-4-5-20251001';

/** Thinking counts toward this cap, so it leaves room for both the thinking and the verdict. */
export const JUDGE_MAX_TOKENS = 4096;

/** A synchronous judge call's budget, each attempt, at `JUDGE_MAX_TOKENS` of output. */
export const JUDGE_TIMEOUT_MS = TIME_MS.MINUTE;

/**
 * Haiku 5.5 rejects sampling parameters (`temperature`), so the request shape is
 * the only lever: adaptive thinking at medium effort. With thinking off at low
 * effort the consolidated call flagged 5 of 13 fabricating tool turns; with this
 * setting, 12 of 13 (docs/hallucination-probes/, 2026-11-22). Scores on either
 * side of a change here are different series.
 */
export const JUDGE_THINKING = 'adaptive';
export const JUDGE_EFFORT = 'medium';
