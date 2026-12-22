/**
 * The evaluation record derive and the judge write, and its OTel log-record
 * serialization. Kept apart from judge-evaluations.ts so a stage that only
 * writes records does not load the judge.
 */

import { EVALUATION_RESULT_EVENT, EVALUATION_SCHEMA_URL, JUDGE_RECORD_ATTRS, type JudgeMethod } from 'observability-toolkit-judge-provider/evaluation-record';
import { INTEGRITYSTUDIO_EVALUATION_ATTRIBUTES, type EvaluatorType, type EvaluatorKind, type EvaluationCohort } from '../../src/lib/core/shared-schemas.js';
import { GENAI_EVALUATION_ATTRIBUTES } from '../../src/lib/otel/genai-attributes.js';
import { knownLabelSchema, type KnownLabel } from '../../src/lib/quality/qfe-label-ordinals.js';
import { IDENTITY_KEY_REF_FIELD, type AccountRef } from './account-index.js';
import { RULE_EVALUATOR_TYPE as _RULE_EVALUATOR_TYPE, SCORE_ROUND_FACTOR } from '../src/api/api-constants.js';

export const SESSION_ID_PREVIEW_LEN = 8;

export const EVAL_SCORE_PRECISION = 4;

/** Decimal places in a record's fallback reason line. Restated here rather than
 * imported from `src/lib/constants.ts`, which is Vite-only and unreachable from scripts. */
export const SCORE_PREVIEW_DECIMALS = 2;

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

/** Legacy overloaded key, read-only — still present on every pre-OBP16 record. */
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the legacy key is what pre-OBP16 records carry
export const LEGACY_EVALUATOR_TYPE_ATTR = GENAI_EVALUATION_ATTRIBUTES.EVALUATOR_TYPE;

export function normalizeScore(score: number): number {
  return Math.round(score * SCORE_ROUND_FACTOR) / SCORE_ROUND_FACTOR;
}

/** Canonical evaluation record. Also used by derive-evaluations.ts. */
export type EvalRecord = {
  /** The scored turn's or run's time. A judge's event is dated `judgeCompletedAt` instead (see `eventTimestamp`); this stays its turn attribute. */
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
  judgeMethod?: JudgeMethod;
  judgePromptVersion?: string;
  judgeMode?: string;
  /** When the judge's answer was read (ISO 8601); the record's `timestamp` is the judged turn's. */
  judgeCompletedAt?: string;
  /** `evaluationContentHash` of the whole score, taken before any sender cuts the explanation. */
  contentHash?: string;
  /** The judge-provider version that built the record, kept when a later run posts it. */
  writerVersion?: string;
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
  /** The judged completion's id, never the judge's own. */
  responseId?: string;
  /**
   * When set, `evaluationId()` hashes only this string rather than the full
   * record, so the server-side dedup key survives what changes between runs:
   * derive's session-level span anchor (AGENT-HEURISTIC-INPROGRESS-DUPLICATES),
   * and the judge's score and explanation when it judges a turn again before
   * its first records reach the cloud (the package's `stableEvaluationKey`).
   */
  stableEvaluationKey?: string;
}

/** The attribute each judge field of a record is written under, when the record carries it. */
const JUDGE_FIELD_ATTRS = {
  judgeModel: JUDGE_RECORD_ATTRS.JUDGE_MODEL,
  judgeProvider: JUDGE_RECORD_ATTRS.JUDGE_PROVIDER,
  judgeTier: JUDGE_RECORD_ATTRS.JUDGE_TIER,
  judgeMethod: JUDGE_RECORD_ATTRS.JUDGE_METHOD,
  judgePromptVersion: JUDGE_RECORD_ATTRS.JUDGE_PROMPT_VERSION,
  judgeMode: JUDGE_RECORD_ATTRS.JUDGE_MODE,
  judgeCompletedAt: JUDGE_RECORD_ATTRS.JUDGE_COMPLETED_AT,
  contentHash: JUDGE_RECORD_ATTRS.CONTENT_HASH,
  writerVersion: JUDGE_RECORD_ATTRS.WRITER_VERSION,
  metaOriginalEvaluation: JUDGE_RECORD_ATTRS.META_ORIGINAL_EVALUATION,
} as const satisfies Partial<Record<keyof EvalRecord, string>>;

/** What a judge's record says of its judge and turn; nothing on a score no model produced. */
function judgeAttributes(ev: EvalRecord): Record<string, string> {
  if (!ev.judgeModel) return {};
  const attrs: Record<string, string> = { [JUDGE_RECORD_ATTRS.TURN_TIMESTAMP]: ev.timestamp };
  for (const [field, attr] of Object.entries(JUDGE_FIELD_ATTRS) as Array<[keyof typeof JUDGE_FIELD_ATTRS, string]>) {
    const value = ev[field];
    if (value) attrs[attr] = value;
  }
  return attrs;
}

/** Score unit and label plus the response and session the score belongs to, each when set. */
function scoreContextAttributes(ev: EvalRecord): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};
  if (ev.scoreUnit) attrs[INTEGRITYSTUDIO_EVALUATION_ATTRIBUTES.SCORE_UNIT] = ev.scoreUnit;
  if (ev.scoreLabel) attrs[JUDGE_RECORD_ATTRS.SCORE_LABEL] = knownLabelSchema.parse(ev.scoreLabel);
  if (ev.responseId) attrs[JUDGE_RECORD_ATTRS.RESPONSE_ID] = ev.responseId;
  if (ev.sessionId) attrs[JUDGE_RECORD_ATTRS.SESSION_ID] = ev.sessionId;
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

/**
 * When the event occurred, as OpenTelemetry requires: for a judge's record, when the judge finished
 * (`judgeCompletedAt`), its turn's time being `integritystudio.evaluation.turn.timestamp`
 * (EVAL-EVENT-TIME-JUDGE-FINISHED); for every other record, its own time. The webhook's
 * `evaluatedAtMs` is read from it. Judge records carry a `stableEvaluationKey`, so their ids do
 * not hash this.
 */
function eventTimestamp(ev: EvalRecord): string {
  return ev.judgeModel && ev.judgeCompletedAt ? ev.judgeCompletedAt : ev.timestamp;
}

export function toOTelRecord(ev: EvalRecord): object {
  const attrs: Record<string, unknown> = {
    [JUDGE_RECORD_ATTRS.NAME]: ev.evaluationName,
    [JUDGE_RECORD_ATTRS.SCORE_VALUE]: ev.scoreValue,
    [JUDGE_RECORD_ATTRS.EXPLANATION]: ev.explanation,
    [JUDGE_RECORD_ATTRS.EVALUATOR_KIND]: ev.evaluatorKind,
    [JUDGE_RECORD_ATTRS.COHORT]: ev.cohort,
    [JUDGE_RECORD_ATTRS.PRODUCER]: ev.evaluator,
    ...judgeAttributes(ev),
    ...scoreContextAttributes(ev),
  };
  return {
    timestamp: eventTimestamp(ev),
    name: EVALUATION_RESULT_EVENT,
    attributes: attrs,
    // Envelope metadata, as the hooks' appendEvaluation writes it.
    schemaUrl: EVALUATION_SCHEMA_URL,
    ...envelopeContextFields(ev),
  };
}
