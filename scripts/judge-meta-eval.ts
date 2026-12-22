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
import { turnJudgedKey, turnKeyOf } from 'observability-toolkit-judge-provider/evaluation-record';
import { PROMPT_SANITIZER } from '../../src/lib/judge/llm-judge-security.js';
import { SESSION_ID_PREVIEW_LEN, type EvalRecord } from './eval-record.js';
import { recordEvaluationId } from './evaluation-delivery.js';
import { settleBatchedTurns } from './judge-batch-provider.js';
import {
  cachedEvaluationSteps,
  structuredReply,
  type BatchedJudge,
  type EvaluationStepsCache,
} from './judge-consolidated.js';
import { EST_OUTPUT_TOKENS_PER_EVAL } from '../src/lib/judge-estimate-constants.js';
import type { LLMJudge } from '../../src/lib/judge/llm-judge-config.js';
import { metaEvalCandidateTurn, type MetaEvalCandidate } from './judge-cloud-source.js';
import { META_EVAL_ENABLED } from './judge-criteria.js';
import { sessionTurnKey } from './judge-dedup.js';
import { trackFailure } from './judge-failures.js';
import type { JudgeSpec } from './judge-spec.js';
import { judgeRecord, turnKey, type Turn } from './judge-turns.js';
import { charsToTokens, judgePricing, listCostUsd, type JudgeRunEstimate } from './judge-usage.js';

const META_EVAL_NAME = JUDGE_METRIC_NAMES.EXPLANATION_QUALITY;

/** A score as its meta-evaluation reads it: a run's own record, or a stored score explained again (`metaEvalBacklog`). */
export type MetaEvalOriginal = Pick<EvalRecord, 'timestamp' | 'sessionId' | 'evaluationName' | 'scoreValue' | 'explanation' | 'evaluator' | 'judgeModel'> & {
  /** The id the score is stored under. */
  evaluationId: string;
};

/** One of the run's own records as its meta-evaluation reads it. */
export function metaEvalOriginal(record: EvalRecord): MetaEvalOriginal {
  const { timestamp, sessionId, evaluationName, scoreValue, explanation, evaluator, judgeModel } = record;
  return { timestamp, sessionId, evaluationName, scoreValue, explanation, evaluator, ...(judgeModel !== undefined && { judgeModel }), evaluationId: recordEvaluationId(record) };
}

type SampledRecord = Pick<EvalRecord, 'timestamp' | 'sessionId' | 'evaluationName' | 'judgeModel'>;

/** Where a record sits in the sample: its already-judged key, the same for the same turn, criterion and judge on every run and prompt version. */
function sampleKey(record: SampledRecord): string {
  return turnJudgedKey(record, record.evaluationName, record.judgeModel ?? '');
}

/** The records whose explanation is meta-evaluated: base scores in the sample, none while META_EVAL_ENABLED is off. */
export function metaEvalSample<T extends SampledRecord>(records: readonly T[], rate: number = META_EVAL_SAMPLE_RATE): T[] {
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
  original: Pick<MetaEvalOriginal, 'evaluationName' | 'evaluator' | 'evaluationId'>,
  reply: { text: string; judgedAtMs: number },
  judge: JudgeSpec,
): EvalRecord | undefined {
  const verdict = parseGEvalVerdict(reply.text);
  if (verdict === undefined) return undefined;
  return judgeRecord(turn, original.evaluator, judge, {
    evaluationName: META_EVAL_NAME,
    scoreValue: toNormalizedScore(verdict.score),
    explanation: verdict.reasoning,
    judgedAtMs: reply.judgedAtMs,
    explains: { name: original.evaluationName, id: original.evaluationId },
  });
}

/**
 * Stored scores whose `explanation_quality` record is missing, as originals on
 * the turns in `turns` they scored, at most `limit`: what a run meta-evaluates
 * again beside its own records. A score whose turn is not in `turns` is passed over.
 */
export function metaEvalBacklog(missing: readonly MetaEvalCandidate[], turns: readonly Turn[], limit: number): MetaEvalOriginal[] {
  const byTurn = new Map(turns.map(turn => [sessionTurnKey(turn.sessionId, turnKeyOf(turn.timestamp)), turn]));
  const originals: MetaEvalOriginal[] = [];
  for (const candidate of missing) {
    if (originals.length >= limit) break;
    const turn = byTurn.get(metaEvalCandidateTurn(candidate));
    if (turn === undefined) continue;
    const { sessionId, evaluationName, scoreValue, explanation, evaluator, judgeModel, evaluationId } = candidate;
    originals.push({ timestamp: turn.timestamp, sessionId, evaluationName, scoreValue, explanation, evaluator, judgeModel, evaluationId });
  }
  return originals;
}

/**
 * What meta-evaluating a backlog should cost: one call per original the round would send (`metaEvaluateRecords`),
 * with its turn's input and its stored explanation, answered with one verdict.
 */
export function estimateMetaEvalBacklog(originals: readonly MetaEvalOriginal[], turns: readonly Turn[], judge: Pick<JudgeSpec, 'model' | 'mode'>): JudgeRunEstimate {
  const byKey = new Map(turns.map(turn => [turnKey(turn), turn]));
  let evals = 0;
  let inputTokens = 0;
  for (const original of metaEvalSample(originals)) {
    const turn = byKey.get(turnKey(original));
    if (turn === undefined) continue;
    evals += 1;
    inputTokens += charsToTokens(turn.userText.length + original.explanation.length);
  }
  const outputTokens = evals * EST_OUTPUT_TOKENS_PER_EVAL;
  return { evals, inputTokens, outputTokens, costUsd: listCostUsd(inputTokens, outputTokens, judgePricing(judge.model), judge.mode === 'batch' ? 'batch' : 'call') };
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
  judge: LLMJudge,
  records: readonly MetaEvalOriginal[],
  turns: readonly Turn[],
  { judge: spec, concurrency = Infinity, rate, stepsCache = new Map() }: MetaEvalRoundOptions,
): Promise<EvalRecord[]> {
  const sample = metaEvalSample(records, rate);
  if (sample.length === 0) return [];
  const byKey = new Map(turns.map(turn => [turnKey(turn), turn]));
  const limit = pLimit(concurrency);
  const scored = await Promise.all(sample.map(async original => limit(async (): Promise<EvalRecord | undefined> => {
    const turn = byKey.get(turnKey(original));
    if (turn === undefined) return undefined;
    try {
      const steps = await cachedEvaluationSteps(judge, EXPLANATION_QUALITY_CRITERIA, stepsCache);
      const { text } = await judge.generate(buildMetaEvalPrompt(original, turn.userText, steps), structuredReply(G_EVAL_SCORE_SCHEMA));
      const meta = metaEvalRecord(turn, original, { text, judgedAtMs: Date.now() }, spec);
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
  { batch, judge }: BatchedJudge,
  records: readonly MetaEvalOriginal[],
  turns: readonly Turn[],
  options: Omit<MetaEvalRoundOptions, 'concurrency'>,
): Promise<EvalRecord[]> {
  const [scored = []] = await settleBatchedTurns(batch, [metaEvaluateRecords(judge, records, turns, options)]);
  return scored;
}
