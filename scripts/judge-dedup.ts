/**
 * The already-judged set: one `judgedByKey` per criterion a model judged on a turn, so a turn
 * Haiku judged is still judged by a different model. Intentional: each model keeps its own series,
 * and every judge producer's rows count, the hooks judge's included. A hooks row stops a run of its
 * own model only, so a turn the hooks scored with their local model is still scored by the
 * Workflow's Haiku, once. The key leaves out the method and prompt version, which an evaluation id
 * names from version 4 on (`stableEvaluationKey`).
 */

import { judgedByKey, metaEvaluationKeyName, turnJudgedKey } from 'observability-toolkit-judge-provider/evaluation-record';
import { NORMAL_COHORT, BACKFILL_COHORT, type EvalRecord } from './eval-record.js';
import { LEGACY_HAIKU_MODEL } from './judge-criteria.js';

/** One scored turn of a session, at `turnKey`'s second: what a stored score and the turn it scored share. */
export function sessionTurnKey(sessionId: string, turnKey: string): string {
  return `${sessionId}:${turnKey}`;
}

/** The already-judged key of a record `judgeModel` wrote; a meta-evaluation's names the evaluation it explains. */
export function recordJudgedKey(
  record: Pick<EvalRecord, 'sessionId' | 'timestamp' | 'evaluationName' | 'metaOriginalEvaluation'>,
  judgeModel: string,
): string {
  const { evaluationName, metaOriginalEvaluation } = record;
  return turnJudgedKey(record, metaOriginalEvaluation === undefined ? evaluationName : metaEvaluationKeyName(metaOriginalEvaluation), judgeModel);
}

/**
 * Add the key for one stored judge row. Rows written before the model was
 * recorded are all Haiku 4.5, so one with no model and no cohort, or a
 * `normal` or `backfill` one, counts as Haiku; any other has no key.
 */
export function addJudgedKey(
  keys: Set<string>,
  row: { sessionId: string; evaluationName: string; turnKey: string; judgeModel?: string | undefined; cohort?: string | undefined },
): void {
  const mayBeLegacyHaiku = row.cohort === undefined || row.cohort === NORMAL_COHORT || row.cohort === BACKFILL_COHORT;
  const judgeModel = row.judgeModel ?? (mayBeLegacyHaiku ? LEGACY_HAIKU_MODEL : undefined);
  if (judgeModel) keys.add(judgedByKey(row.sessionId, row.evaluationName, row.turnKey, judgeModel));
}
