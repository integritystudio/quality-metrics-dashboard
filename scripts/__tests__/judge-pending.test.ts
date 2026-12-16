import { JUDGE_METRIC_NAMES } from 'observability-toolkit-judge-provider';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

import { toOTelRecord, type EvalRecord } from '../eval-record.js';
import { HAIKU_MODEL } from '../judge-criteria.js';
import { turnJudgedKey } from 'observability-toolkit-judge-provider/evaluation-record';
import { addPendingKeys, readPendingEvaluations, writePendingEvaluations } from '../judge-pending.js';
import { makeTurn } from './support/fixtures.js';
import { useTempDir } from './support/temp-dir.js';
import { emptyAccountIndex, routeEvaluationRecords } from '../post-evaluations.js';
import { DEFAULT_JUDGE_SPEC, withMethod } from '../judge-spec.js';
import { judgeRecord } from '../judge-turns.js';

/** Two lines as a CLI from before prompt versions were kept per method wrote them, and the ids it posted them under. */
const OLDER_PENDING_LINES = [
  '{"timestamp":"2026-12-13T09:14:27.318Z","evaluationName":"relevance","scoreValue":0.75,"scoreLabel":"partial","explanation":"why","evaluator":"dashboard:judge-evaluations","evaluatorType":"llm","evaluatorKind":"llm","cohort":"normal","judgeModel":"claude-haiku-5-5","judgeProvider":"anthropic","judgeTier":"specified","judgePromptVersion":"3","judgeMode":"sync","stableEvaluationKey":"3f6c1d1e-8a52-4d0b-9a41-5f2d7c90ab13:relevance:2026-12-13T09:14:27@claude-haiku-5-5","traceId":"0123456789abcdef0123456789abcdef","sessionId":"3f6c1d1e-8a52-4d0b-9a41-5f2d7c90ab13","spanId":"00000000000000b1","identityKeyRef":"OBTOOL_API_KEY_TEST"}',
  '{"timestamp":"2026-12-13T09:14:27.318Z","evaluationName":"explanation_quality","scoreValue":0.25,"scoreLabel":"fail","explanation":"r","evaluator":"dashboard:judge-evaluations","evaluatorType":"llm","evaluatorKind":"llm","cohort":"normal","judgeModel":"claude-haiku-5-5","judgeProvider":"anthropic","judgeTier":"specified","judgePromptVersion":"3","judgeMode":"sync","stableEvaluationKey":"3f6c1d1e-8a52-4d0b-9a41-5f2d7c90ab13:explanation_quality:relevance:2026-12-13T09:14:27@claude-haiku-5-5","traceId":"0123456789abcdef0123456789abcdef","sessionId":"3f6c1d1e-8a52-4d0b-9a41-5f2d7c90ab13","spanId":"00000000000000b1","identityKeyRef":"OBTOOL_API_KEY_TEST","metaOriginalEvaluation":"relevance"}',
];
const OLDER_PENDING_IDS = ['e640d22e58b30a7493012029509a5ecd', 'ed99cd3fa421ee62ae1d4162eca374d0'];
const OLDER_JUDGED_KEYS = [
  '3f6c1d1e-8a52-4d0b-9a41-5f2d7c90ab13:relevance:2026-12-13T09:14:27@claude-haiku-5-5',
  '3f6c1d1e-8a52-4d0b-9a41-5f2d7c90ab13:explanation_quality:relevance:2026-12-13T09:14:27@claude-haiku-5-5',
];

const turn = makeTurn();

function pendingRecord(overrides: Partial<EvalRecord> = {}): EvalRecord {
  return {
    timestamp: turn.timestamp,
    evaluationName: JUDGE_METRIC_NAMES.RELEVANCE,
    scoreValue: 0.75,
    explanation: 'on topic',
    evaluator: 'dashboard:judge-consolidated',
    evaluatorKind: 'llm',
    cohort: 'normal',
    judgeModel: HAIKU_MODEL,
    traceId: turn.traceId,
    sessionId: turn.sessionId,
    stableEvaluationKey: turnJudgedKey(turn, JUDGE_METRIC_NAMES.RELEVANCE, HAIKU_MODEL),
    ...overrides,
  };
}

describe('judge pending file', () => {
  // A temp path, never the default: that is the file the scheduled judge reads.
  const dir = useTempDir('judge-pending-');
  const pendingFile = (): string => join(dir(), 'pending.jsonl');

  it('reads no records when no post has failed', () => {
    expect(readPendingEvaluations(pendingFile())).toEqual({ records: [], dropped: 0 });
  });

  it('gives back the records a failed post left', () => {
    const records = [pendingRecord(), pendingRecord({ evaluationName: 'coherence', stableEvaluationKey: 'k2' })];

    writePendingEvaluations(records, pendingFile());

    expect(readPendingEvaluations(pendingFile())).toEqual({ records, dropped: 0 });
  });

  it('removes the file once nothing is pending', () => {
    writePendingEvaluations([pendingRecord()], pendingFile());

    writePendingEvaluations([], pendingFile());

    expect(existsSync(pendingFile())).toBe(false);
  });

  it('drops and counts lines it cannot post again with a stable id', () => {
    const { stableEvaluationKey: _key, ...unkeyed } = pendingRecord();
    writeFileSync(pendingFile(), `${JSON.stringify(pendingRecord())}\nnot json\n${JSON.stringify(unkeyed)}\n`);

    const { records, dropped } = readPendingEvaluations(pendingFile());

    expect(records).toEqual([pendingRecord()]);
    expect(dropped).toBe(2);
  });

  it('marks a pending record\'s turn and criterion as judged by its model', () => {
    const keys = new Set<string>();

    addPendingKeys(keys, [pendingRecord()]);

    expect(keys.has(turnJudgedKey(turn, JUDGE_METRIC_NAMES.RELEVANCE, HAIKU_MODEL))).toBe(true);
  });

  it('posts the lines an older CLI left under their first ids, and counts their turns as judged', () => {
    writeFileSync(pendingFile(), `${OLDER_PENDING_LINES.join('\n')}\n`);
    const keys = new Set<string>();

    const { records, dropped } = readPendingEvaluations(pendingFile());
    addPendingKeys(keys, records);
    const routed = routeEvaluationRecords(records.map(record => toOTelRecord(record)), emptyAccountIndex());

    expect(dropped).toBe(0);
    expect(routed.map(entry => entry.skip ?? [entry.route, entry.payload.evaluationId]))
      .toEqual(OLDER_PENDING_IDS.map(id => [{ kind: 'keyed', ref: 'OBTOOL_API_KEY_TEST' }, id]));
    expect([...keys]).toEqual(OLDER_JUDGED_KEYS);
  });

  it('marks a versioned record\'s turn as judged by the key every prompt version shares', () => {
    const keys = new Set<string>();
    const record = judgeRecord(turn, 'dashboard:judge-evaluations', withMethod(DEFAULT_JUDGE_SPEC, 'per_criterion'), {
      evaluationName: JUDGE_METRIC_NAMES.RELEVANCE, scoreValue: 0.75, explanation: 'on topic', judgedAtMs: Date.parse(turn.timestamp),
    });

    addPendingKeys(keys, [record]);

    expect([...keys]).toEqual([turnJudgedKey(turn, JUDGE_METRIC_NAMES.RELEVANCE, HAIKU_MODEL)]);
  });
});
