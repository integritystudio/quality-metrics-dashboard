/**
 * The evaluation record derive and the judge write, and its OTel log-record
 * serialization. Kept apart from judge-evaluations.ts so a stage that only
 * writes records does not load the judge.
 */

import { META_EVAL_ORIGINAL_EVALUATION_ATTR } from 'observability-toolkit-judge-provider';
import type { EvaluatorType, EvaluatorKind, EvaluationCohort } from '../../src/lib/core/shared-schemas.js';
import { GENAI_EVALUATION_ATTRIBUTES, GENAI_RESPONSE_ATTRIBUTES } from '../../src/lib/otel/genai-attributes.js';
import { SESSION_ATTRIBUTES } from '../../src/lib/otel/constants-otel.js';
import { knownLabelSchema, type KnownLabel } from '../../src/lib/quality/qfe-label-ordinals.js';
import { IDENTITY_KEY_REF_FIELD, type AccountRef } from './account-index.js';
import { RULE_EVALUATOR_TYPE as _RULE_EVALUATOR_TYPE, SCORE_ROUND_FACTOR } from '../src/api/api-constants.js';

export const SESSION_ID_PREVIEW_LEN = 8;

export const EVAL_SCORE_PRECISION = 4;

/** Decimal places in a record's fallback reason line. Restated here rather than
 * imported from `src/lib/constants.ts`, which is Vite-only and unreachable from scripts. */
export const SCORE_PREVIEW_DECIMALS = 2;

/** Producer recorded on every record this script writes. */
export const PRODUCER = 'dashboard:judge-evaluations';

export const RULE_EVALUATOR_TYPE = _RULE_EVALUATOR_TYPE;

/** The kind of a score no model produced. What marks a record as not-real-data is its cohort, never its kind. */
export const SYNTHETIC_EVALUATOR_KIND: EvaluatorKind = 'rule';

export const LLM_EVALUATOR_KIND: EvaluatorKind = 'llm';

/**
 * The deprecated `evaluatorType` field for a kind, to spread into a record; the
 * one place that writes it. Three of the four kinds are also members of the
 * older enum; the fourth, `ground_truth`, is not, and is left unset rather than
 * coerced.
 */
export function legacyEvaluatorTypeField(kind: EvaluatorKind): Pick<EvalRecord, 'evaluatorType'> {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- still written so the query/export surface keeps filtering
  return kind === 'ground_truth' ? {} : { evaluatorType: kind };
}

export const NORMAL_COHORT: EvaluationCohort = 'normal';

export const SEED_COHORT: EvaluationCohort = 'seed';

export const BACKFILL_COHORT: EvaluationCohort = 'backfill';

/**
 * On-disk attribute keys. **Every key the hooks also write must stay identical
 * to their `EVALUATION_ATTRS` (`hooks/lib/evaluation-attrs.ts`, re-exported by
 * `quality-signals.ts`)** — both writers' records land in the same D1
 * `evaluations` table, so a divergence splits the corpus into two shapes that
 * no single reader handles.
 *
 * Two optional keys here have no hooks counterpart, on purpose:
 * - `SCORE_UNIT`: the hooks dropped theirs (OBP20) because all their scores are
 *   `ratio_0_1`, but derive's `evaluation_latency` is in `seconds`.
 * - `JUDGE_MODEL`: the hooks dropped theirs (OBP22) because their records link to
 *   a judge span that carries `gen_ai.request.model`; this judge records no span.
 *
 * Custom keys live under `integritystudio.*`: OTel semconv defines none of them
 * and advises against inventing keys under a namespace it owns.
 */
export const EVALUATION_ATTRS = {
  NAME: GENAI_EVALUATION_ATTRIBUTES.NAME,
  SCORE_VALUE: GENAI_EVALUATION_ATTRIBUTES.SCORE_VALUE,
  SCORE_LABEL: GENAI_EVALUATION_ATTRIBUTES.SCORE_LABEL,
  SCORE_UNIT: 'integritystudio.evaluation.score.unit',
  EXPLANATION: GENAI_EVALUATION_ATTRIBUTES.EXPLANATION,
  EVALUATOR_KIND: 'integritystudio.evaluation.evaluator.kind',
  COHORT: 'integritystudio.evaluation.cohort',
  PRODUCER: 'integritystudio.evaluation.producer',
  JUDGE_MODEL: 'integritystudio.evaluation.judge.model',
  /** The rest of the judge's identity (judge-spec.ts), written beside JUDGE_MODEL. */
  JUDGE_PROVIDER: 'integritystudio.evaluation.judge.provider',
  JUDGE_TIER: 'integritystudio.evaluation.judge.tier',
  JUDGE_PROMPT_VERSION: 'integritystudio.evaluation.judge.prompt_version',
  JUDGE_MODE: 'integritystudio.evaluation.judge.mode',
  /** On an `explanation_quality` record: the evaluation whose explanation it scores. */
  META_ORIGINAL_EVALUATION: META_EVAL_ORIGINAL_EVALUATION_ATTR,
  SESSION_ID: SESSION_ATTRIBUTES.ID,
  /** Semconv fallback link to the scored response when no span id is known (TKR8 Phase 2). */
  RESPONSE_ID: GENAI_RESPONSE_ATTRIBUTES.ID,
} as const;

/** Legacy overloaded key, read-only — still present on every pre-OBP16 record. */
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the legacy key is what pre-OBP16 records carry
export const LEGACY_EVALUATOR_TYPE_ATTR = GENAI_EVALUATION_ATTRIBUTES.EVALUATOR_TYPE;

export const EVALUATION_RESULT_EVENT = 'gen_ai.evaluation.result';

/**
 * Schema URL stamped on every record `toOTelRecord` writes. Mirrors
 * `EVALUATION_SCHEMA_URL` in the hooks' `evaluation-attrs.ts` (the canonical
 * copy); the two must bump together. A record-level field rather than an
 * attribute, because the evaluations JSONL has no scope envelope. The file it
 * names is served by the IntegrityLandingPage site.
 */
export const EVALUATION_SCHEMA_URL = 'https://integritystudio.ai/schemas/evaluation/1.0.0';

export function normalizeScore(score: number): number {
  return Math.round(score * SCORE_ROUND_FACTOR) / SCORE_ROUND_FACTOR;
}

/** Canonical evaluation record. Also used by derive-evaluations.ts. */
export type EvalRecord = {
  timestamp: string;
  evaluationName: string;
  scoreValue: number;
  /** Categorical verdict beside the score, one of the toolkit's documented labels; omitted when the producer assigns none. */
  scoreLabel?: KnownLabel;
  /** e.g. 'seconds', 'ratio_0_1'; omitted when the score is unitless. */
  scoreUnit?: string;
  explanation: string;
  /** Producer — which component wrote this. Never a model id (OBP16). */
  evaluator: string;
  /**
   * @deprecated Overloaded field, kept so the query/export surface keeps
   * filtering. Mirrors `evaluatorKind` where the two enums overlap, and is
   * omitted for `ground_truth`, which has no legacy value — mapping it onto one
   * would be the same misstatement OBP16 removed.
   */
  evaluatorType?: EvaluatorType;
  /** How the score was produced. */
  evaluatorKind: EvaluatorKind;
  /** Whether the score describes real data. */
  cohort: EvaluationCohort;
  /** Judge model — omitted for any score no model produced. */
  judgeModel?: string;
  /** The rest of the judge's `JudgeSpec`, set with `judgeModel`. */
  judgeProvider?: string;
  judgeTier?: string;
  judgePromptVersion?: string;
  judgeMode?: string;
  /** Set on a meta-evaluation: the name of the evaluation whose explanation it scores. */
  metaOriginalEvaluation?: string;
  traceId: string;
  sessionId: string;
  /**
   * Account of the span or turn this scores, copied from its hook stamp (TKR8
   * Phase 1): a secret name, `null` for an unmapped account, absent when the
   * source carried none. Written as a record field, never an attribute, so it
   * routes the post and is never shipped.
   */
  identityKeyRef?: AccountRef;
  /**
   * The span this scores (TKR8 Phase 2): written top-level beside `traceId`, as
   * an OTel log record's span context, so the evaluation is parented to it.
   */
  spanId?: string;
  /** The scored response's id, set only when `spanId` is unknown (semconv fallback). */
  responseId?: string;
  /**
   * When set, `evaluationId()` hashes only this string rather than the full
   * record, so the server-side dedup key survives what changes between runs:
   * derive's session-level span anchor (AGENT-HEURISTIC-INPROGRESS-DUPLICATES),
   * and the judge's score and explanation when it judges a turn again before
   * its first records reach the cloud (`turnJudgedKey`).
   */
  stableEvaluationKey?: string;
}

/** A meta-evaluation's link to the evaluation it explains; nothing on any other record. */
function metaEvalAttributes(ev: EvalRecord): Record<string, string> {
  return ev.metaOriginalEvaluation ? { [EVALUATION_ATTRS.META_ORIGINAL_EVALUATION]: ev.metaOriginalEvaluation } : {};
}

/** The judge's identity attributes, each present only when the record carries it. */
function judgeAttributes(ev: EvalRecord): Record<string, string> {
  return {
    ...(ev.judgeModel && { [EVALUATION_ATTRS.JUDGE_MODEL]: ev.judgeModel }),
    ...(ev.judgeProvider && { [EVALUATION_ATTRS.JUDGE_PROVIDER]: ev.judgeProvider }),
    ...(ev.judgeTier && { [EVALUATION_ATTRS.JUDGE_TIER]: ev.judgeTier }),
    ...(ev.judgePromptVersion && { [EVALUATION_ATTRS.JUDGE_PROMPT_VERSION]: ev.judgePromptVersion }),
    ...(ev.judgeMode && { [EVALUATION_ATTRS.JUDGE_MODE]: ev.judgeMode }),
  };
}

/** Score unit and label plus the response and session the score belongs to, each when set. */
function scoreContextAttributes(ev: EvalRecord): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};
  if (ev.scoreUnit) attrs[EVALUATION_ATTRS.SCORE_UNIT] = ev.scoreUnit;
  if (ev.scoreLabel) attrs[EVALUATION_ATTRS.SCORE_LABEL] = knownLabelSchema.parse(ev.scoreLabel);
  if (ev.responseId) attrs[EVALUATION_ATTRS.RESPONSE_ID] = ev.responseId;
  if (ev.sessionId) attrs[EVALUATION_ATTRS.SESSION_ID] = ev.sessionId;
  return attrs;
}

/**
 * Field order is part of the record's identity: evaluationId() hashes the
 * serialized record when it has no stableEvaluationKey, so moving a field
 * changes every such id and ingest stores re-posts as new rows.
 */
function envelopeContextFields(ev: EvalRecord): Record<string, unknown> {
  return {
    // Omit rather than emit '' — TraceIdSchema is optional but rejects an
    // empty string, so a written '' is silently dropped on read.
    ...(ev.traceId && { traceId: ev.traceId }),
    ...(ev.spanId && { spanId: ev.spanId }),
    ...(ev.identityKeyRef !== undefined && { [IDENTITY_KEY_REF_FIELD]: ev.identityKeyRef }),
    // Routing field only; not shipped to ingest. evaluationId() hashes this
    // when present instead of the full record, giving stable dedup keys for
    // session-level records whose span anchor changes between runs.
    ...(ev.stableEvaluationKey && { stableEvaluationKey: ev.stableEvaluationKey }),
  };
}

export function toOTelRecord(ev: EvalRecord): object {
  const attrs: Record<string, unknown> = {
    [EVALUATION_ATTRS.NAME]: ev.evaluationName,
    [EVALUATION_ATTRS.SCORE_VALUE]: ev.scoreValue,
    [EVALUATION_ATTRS.EXPLANATION]: ev.explanation,
    [EVALUATION_ATTRS.EVALUATOR_KIND]: ev.evaluatorKind,
    [EVALUATION_ATTRS.COHORT]: ev.cohort,
    [EVALUATION_ATTRS.PRODUCER]: ev.evaluator,
    ...judgeAttributes(ev),
    ...metaEvalAttributes(ev),
    ...scoreContextAttributes(ev),
  };
  return {
    timestamp: ev.timestamp,
    name: EVALUATION_RESULT_EVENT,
    attributes: attrs,
    // Envelope metadata, as the hooks' appendEvaluation writes it.
    schemaUrl: EVALUATION_SCHEMA_URL,
    ...envelopeContextFields(ev),
  };
}
