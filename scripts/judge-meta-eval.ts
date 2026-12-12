/**
 * Meta-evaluation of a judge run's scores, as `observability-toolkit-judge-provider`
 * sets it: a deterministic sample of the run's records has its explanation judged
 * with EXPLANATION_QUALITY_CRITERIA, each result an `explanation_quality` record on
 * the same turn that names the evaluation it explains. The CLI runs it as a round
 * after its verdicts; the judge Workflow builds its prompts and records here.
 */

import pLimit from 'p-limit';
import {
  buildCriterionPrompt,
  EXPLANATION_QUALITY_CRITERIA,
  G_EVAL_SCORE_SCHEMA,
  inMetaEvalSample,
  isMetaEvalTarget,
  JUDGE_METRIC_NAMES,
  META_EVAL_SAMPLE_RATE,
  metaEvalTestCase,
  parseGEvalVerdict,
  toNormalizedScore,
} from 'observability-toolkit-judge-provider';
import { PROMPT_SANITIZER } from '../../src/lib/judge/llm-judge-security.js';
import { SESSION_ID_PREVIEW_LEN, type EvalRecord } from './eval-record.js';
import { settleBatchedTurns, type BatchLLMProvider } from './judge-batch-provider.js';
import {
  adaptBatchProvider,
  cachedEvaluationSteps,
  type ConsolidatedProvider,
  type EvaluationStepsCache,
} from './judge-consolidated.js';
import { META_EVAL_ENABLED } from './judge-criteria.js';
import { turnJudgedKey } from './judge-dedup.js';
import { trackFailure } from './judge-failures.js';
import type { JudgeSpec } from './judge-spec.js';
import { judgeRecord, turnKey, type Turn } from './judge-turns.js';

const META_EVAL_NAME = JUDGE_METRIC_NAMES.EXPLANATION_QUALITY;

/** Where a record sits in the sample: its stable key, the same for the same turn, criterion and judge on every run. */
function sampleKey(record: EvalRecord): string {
  return record.stableEvaluationKey ?? turnJudgedKey(record, record.evaluationName, record.judgeModel ?? '');
}

/** The records whose explanation is meta-evaluated: base scores in the sample, none while META_EVAL_ENABLED is off. */
export function metaEvalSample(records: readonly EvalRecord[], rate: number = META_EVAL_SAMPLE_RATE): EvalRecord[] {
  if (!META_EVAL_ENABLED) return [];
  return records.filter(record => isMetaEvalTarget(record.evaluationName) && inMetaEvalSample(sampleKey(record), rate));
}

/** The meta-evaluation prompt for one record's explanation, given the turn's input and EXPLANATION_QUALITY_CRITERIA's steps. */
export function buildMetaEvalPrompt(record: Pick<EvalRecord, 'evaluationName' | 'scoreValue' | 'explanation'>, userText: string, steps: string): string {
  const testCase = metaEvalTestCase(record.evaluationName, record.scoreValue, record.explanation, userText);
  return buildCriterionPrompt(EXPLANATION_QUALITY_CRITERIA, testCase, steps, PROMPT_SANITIZER);
}

/**
 * The `explanation_quality` record for a meta-evaluation reply, or undefined when
 * the reply holds no score. Written by the original's producer and keyed by the
 * evaluation it explains, so two scores of one turn get two records.
 */
export function metaEvalRecord(
  turn: Turn,
  original: Pick<EvalRecord, 'evaluationName' | 'evaluator'>,
  reply: string,
  judge: JudgeSpec,
): EvalRecord | undefined {
  const verdict = parseGEvalVerdict(reply);
  if (verdict === undefined) return undefined;
  const record = judgeRecord(turn, original.evaluator, judge, {
    evaluationName: META_EVAL_NAME,
    scoreValue: toNormalizedScore(verdict.score),
    explanation: verdict.reasoning,
  });
  return {
    ...record,
    metaOriginalEvaluation: original.evaluationName,
    stableEvaluationKey: turnJudgedKey(turn, `${META_EVAL_NAME}:${original.evaluationName}`, judge.model),
  };
}

export type MetaEvalRoundOptions = {
  judge: JudgeSpec;
  /** Calls in flight at once; unbounded by default, which a batch provider needs. */
  concurrency?: number;
  rate?: number;
  stepsCache?: EvaluationStepsCache;
};

/**
 * Meta-evaluate the sample of `records`, each against the turn it scored. A
 * failed call or an unscored reply is tracked under explanation_quality and
 * never thrown; a record whose turn is not in `turns` is passed over.
 */
export async function metaEvaluateRecords(
  provider: ConsolidatedProvider,
  records: readonly EvalRecord[],
  turns: readonly Turn[],
  { judge, concurrency = Infinity, rate, stepsCache = new Map() }: MetaEvalRoundOptions,
): Promise<EvalRecord[]> {
  const sample = metaEvalSample(records, rate);
  if (sample.length === 0) return [];
  const byKey = new Map(turns.map(turn => [turnKey(turn), turn]));
  const limit = pLimit(concurrency);
  const scored = await Promise.all(sample.map(async original => limit(async (): Promise<EvalRecord | undefined> => {
    const turn = byKey.get(turnKey(original));
    if (turn === undefined) return undefined;
    try {
      const steps = await cachedEvaluationSteps(provider, EXPLANATION_QUALITY_CRITERIA, stepsCache);
      const { text } = await provider.generate(buildMetaEvalPrompt(original, turn.userText, steps), { schema: G_EVAL_SCORE_SCHEMA });
      const meta = metaEvalRecord(turn, original, text, judge);
      if (meta === undefined) throw new Error(`Could not parse verdict for ${META_EVAL_NAME}: the reply states no score`);
      return meta;
    } catch (err) {
      trackFailure(META_EVAL_NAME, err, original.sessionId.slice(0, SESSION_ID_PREVIEW_LEN));
      return undefined;
    }
  })));
  return scored.filter((record): record is EvalRecord => record !== undefined);
}

/** The --batch meta-evaluation round: every call issued at once, then one flush drains them. Only a provider `failure` throws. */
export async function metaEvaluateRecordsBatched(
  batch: BatchLLMProvider,
  records: readonly EvalRecord[],
  turns: readonly Turn[],
  options: Omit<MetaEvalRoundOptions, 'concurrency'>,
): Promise<EvalRecord[]> {
  const [scored = []] = await settleBatchedTurns(batch, [metaEvaluateRecords(adaptBatchProvider(batch), records, turns, options)]);
  return scored;
}
