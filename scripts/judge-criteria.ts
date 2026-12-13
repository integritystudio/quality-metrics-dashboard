/** Model settings and record names shared by every dashboard judge path; the criteria are `observability-toolkit-judge-provider`'s. */

import { JUDGE_METRIC_NAMES } from 'observability-toolkit-judge-provider';
import { TIME_MS } from '../../src/lib/core/units.js';
import { QAG_EVALUATION_NAMES } from '../../src/lib/judge/llm-judge-constants.js';
import type { QagVerificationMode } from '../../src/lib/judge/llm-as-judge.js';

/**
 * Whether the CLI and the judge Workflow meta-evaluate a sample of their scores'
 * explanations (`META_EVAL_SAMPLE_RATE` of them) after the verdicts are collected.
 */
export const META_EVAL_ENABLED: boolean = true;

/**
 * How each QAG verification mode is recorded: under its own name, apart from the
 * `criterion` series the shared G-Eval verdicts fill, so a QAG row neither counts
 * as that turn's G-Eval score nor is averaged with it. `fabrication` is the QAG
 * reading of `hallucination`.
 */
export const QAG_MODE_RECORDS = {
  faithfulness: { evalName: QAG_EVALUATION_NAMES.FAITHFULNESS, criterion: JUDGE_METRIC_NAMES.FAITHFULNESS, label: 'Faithfulness' },
  fabrication: { evalName: QAG_EVALUATION_NAMES.HALLUCINATION, criterion: JUDGE_METRIC_NAMES.HALLUCINATION, label: 'Hallucination' },
} as const satisfies Record<QagVerificationMode, { evalName: string; criterion: string; label: string }>;

const QAG_RECORD_NAME_BY_CRITERION: ReadonlyMap<string, string> = new Map(
  Object.values(QAG_MODE_RECORDS).map(({ criterion, evalName }) => [criterion, evalName]),
);
const CRITERION_BY_QAG_RECORD_NAME: ReadonlyMap<string, string> = new Map(
  Object.values(QAG_MODE_RECORDS).map(({ criterion, evalName }) => [evalName, criterion]),
);

/** The name the per-criterion path records a criterion under: QAG's own for the two it scores with QAG. */
export function perCriterionRecordName(criterionName: string): string {
  return QAG_RECORD_NAME_BY_CRITERION.get(criterionName) ?? criterionName;
}

/** The criterion a per-criterion record scores: the inverse of `perCriterionRecordName`. */
export function criterionOfPerCriterionRecord(recordName: string): string {
  return CRITERION_BY_QAG_RECORD_NAME.get(recordName) ?? recordName;
}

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
