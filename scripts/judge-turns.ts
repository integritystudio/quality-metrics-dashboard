/**
 * Turns as the judge holds them: their shape, their key and anchoring to spans. Extraction,
 * content blocks and fitting to the judge's caps are `observability-toolkit-turn-content`.
 * Imports no Node built-in itself, and loads under workerd (the parent's `pipeline-loads.workers.test.ts`);
 * reading turns out of transcripts is `transcript-turns.ts`.
 */

import { group } from 'd3-array';
import { evaluationContentHash, JUDGE_PROVIDER_VERSION, stableEvaluationKey, type ExplainedEvaluation } from 'observability-toolkit-judge-provider/evaluation-record';
import { turnSpan, turnStamps, type AccountIndex, type AccountRef } from './account-index.js';
import {
  LLM_EVALUATOR_KIND,
  NORMAL_COHORT,
  legacyEvaluatorTypeField,
  normalizeScore,
  type EvalRecord,
} from './eval-record.js';
import type { JudgeSpec } from './judge-spec.js';
import { scoreLabelForMetric } from '../../src/lib/quality/qfe-label-ordinals.js';
import { turnContentKey, type TranscriptTurn } from 'observability-toolkit-turn-content';
import type { TurnToolPart } from '../../src/lib/validation/api-schemas.js';

/**
 * A turn as the judge and the shipper hold it: the package's transcript turn, anchored. Its
 * tool parts are the contract's, since turns read back from GET /v1/turns carry them too.
 */
export type Turn = Omit<TranscriptTurn, 'toolParts'> & {
  /** The trace of the turn's first span (`anchorTurns`); empty until anchored. */
  traceId: string;
  /** The turn's tool calls and their results, in order. Absent on turns shipped before 2026-12-11. */
  toolParts?: TurnToolPart[];
  /** Account the turn ran under (`anchorTurns`); absent when no stamped span covers it. */
  identityKeyRef?: AccountRef;
  /** The turn's first span (`anchorTurns`), which its evaluations are parented to. */
  spanId?: string;
  /**
   * Every distinct stamp in the turn's window, first-stamped first
   * (`anchorTurns`); absent when none. Shipping decides the account from these
   * (`turnAccount`), so a window holding two never ships.
   */
  accountStamps?: AccountRef[];
};

/**
 * What a record built from a turn carries to link it to that turn: its span
 * (Phase 2), the judged completion's response id, and its account stamp
 * (Phase 1).
 *
 * Spread, not assigned: an unstamped turn must yield a record with no
 * `identityKeyRef` key at all, which routing reads as "use the span's stamp, else the webhook";
 * `null` is a real stamp (unmapped account, withheld). The response id goes with
 * a known span too: that span is the turn's first, not the completion itself.
 */
export function turnSourceFields(turn: Turn): Pick<EvalRecord, 'identityKeyRef' | 'spanId' | 'responseId'> {
  return {
    ...(turn.spanId && { spanId: turn.spanId }),
    ...(turn.responseId && { responseId: turn.responseId }),
    ...(turn.identityKeyRef !== undefined && { identityKeyRef: turn.identityKeyRef }),
  };
}

/** One judge criterion's result on a turn: the raw score, before normalisation. */
export type ScoredCriterion = {
  evaluationName: string;
  scoreValue: number;
  explanation: string;
  /** When the judge's answer was read: for a batch, when its results were. */
  judgedAtMs: number;
  /** On a meta-evaluation, the score whose explanation it judges. */
  explains?: ExplainedEvaluation;
};

/**
 * The record a judge path writes for one criterion on one turn; `producer` (the record's `evaluator`) and the
 * judge's method are the only differences between the per-criterion and consolidated paths. Field order is part of a record's
 * identity when it has no `stableEvaluationKey` (`eval-record.ts`), so keep it.
 */
export function judgeRecord(
  turn: Turn,
  producer: string,
  judge: JudgeSpec,
  { evaluationName, scoreValue, explanation, judgedAtMs, explains }: ScoredCriterion,
): EvalRecord {
  const score = normalizeScore(scoreValue);
  const label = scoreLabelForMetric(evaluationName, scoreValue);
  return {
    timestamp: turn.timestamp,
    evaluationName,
    scoreValue: score,
    scoreLabel: label,
    explanation,
    evaluator: producer,
    ...legacyEvaluatorTypeField(LLM_EVALUATOR_KIND),
    evaluatorKind: LLM_EVALUATOR_KIND,
    cohort: NORMAL_COHORT,
    judgeModel: judge.model,
    judgeProvider: judge.provider,
    judgeTier: judge.tier,
    judgeMethod: judge.method,
    judgePromptVersion: String(judge.promptVersion),
    judgeMode: judge.mode,
    judgeCompletedAt: new Date(judgedAtMs).toISOString(),
    contentHash: evaluationContentHash({ score, label, explanation }),
    writerVersion: JUDGE_PROVIDER_VERSION,
    ...(explains && { metaOriginalEvaluation: explains.name }),
    stableEvaluationKey: stableEvaluationKey({ turn, evaluationName, judge, ...(explains && { explains }) }),
    traceId: turn.traceId,
    sessionId: turn.sessionId,
    ...turnSourceFields(turn),
  };
}

export function turnKey(turn: { sessionId: string; timestamp: string }): string {
  return turnContentKey(turn.sessionId, turn.timestamp);
}

/**
 * Where a turn's spans end: at the next turn's start, or before it at the turn's
 * own `accountWindowEnd`, so an account signed in while the session sat idle is
 * not counted as the turn's. Never before `accountWindowFloor`: a queued prompt can
 * be dated before the reply it waited for. A turn read back from the cloud has neither.
 */
function turnWindowEndMs({ accountWindowEnd, accountWindowFloor }: Turn, nextMs: number | undefined): number | undefined {
  const end = accountWindowEnd === undefined ? nextMs : Math.min(Date.parse(accountWindowEnd), nextMs ?? Number.POSITIVE_INFINITY);
  return end === undefined || accountWindowFloor === undefined ? end : Math.max(end, Date.parse(accountWindowFloor));
}

/**
 * Drops the tool calls and results `turn` carries from before its prompt unless
 * every stamp of the session while they ran is the turn's one account: after a
 * `/login` between the two, they are the other account's. Dropped too when they
 * ran before the first span the index covers, since that account cannot be seen.
 */
function dropForeignTools(turn: Turn, index: AccountIndex): void {
  if (turn.carriedTools === undefined) return;
  const { window, own } = turn.carriedTools;
  const covered = window !== undefined && Date.parse(window.from) >= (index.coversFromMs ?? Number.NEGATIVE_INFINITY);
  const ranUnder = covered ? turnStamps(index, turn.sessionId, Date.parse(window.from), Date.parse(window.until)) : [];
  const accounts = new Set([...ranUnder, ...(turn.accountStamps ?? [])]);
  if (ranUnder.length > 0 && accounts.size === 1) return;
  Object.assign(turn, own);
}

/**
 * Anchor each turn to its own spans: the session's spans between the turn's
 * start and `turnWindowEndMs`. The first of them gives the turn its trace and
 * the span its evaluations are parented to (Phase 2); the first stamped one
 * gives its account (Phase 1). Spans that started together count in span id
 * order. A window whose spans carry two stamps keeps the first for its
 * evaluations; `accountStamps` holds both, so its text is never shipped. Tool
 * results carried from another account's turn are dropped (`dropForeignTools`).
 *
 * Never from the transcript's trace id. A transcript's turns all share the
 * trace id of whichever prompt the token-metrics log recorded first, so it
 * names the wrong prompt for every turn but one — `extractTurns` no longer
 * copies it. And never from the account signed in now: the judge runs hours
 * after the turn, often under another account.
 */
export function anchorTurns(turns: Turn[], index: AccountIndex): void {
  for (const [sessionId, sessionTurns] of group(turns, turn => turn.sessionId)) {
    const timed = sessionTurns
      .map((turn) => ({ turn, atMs: Date.parse(turn.timestamp) }))
      .toSorted((a, b) => a.atMs - b.atMs);
    timed.forEach(({ turn, atMs }, i) => {
      const endMs = turnWindowEndMs(turn, timed[i + 1]?.atMs);
      const stamps = turnStamps(index, sessionId, atMs, endMs);
      const [ref] = stamps;
      if (ref !== undefined) {
        turn.identityKeyRef = ref;
        turn.accountStamps = stamps;
      }
      dropForeignTools(turn, index);
      const span = turnSpan(index, sessionId, atMs, endMs);
      if (span) {
        turn.traceId = span.traceId;
        turn.spanId = span.spanId;
      }
    });
  }
}
