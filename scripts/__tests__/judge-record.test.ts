import { JUDGE_PRODUCERS } from 'observability-toolkit-judge-provider';
import {
  evaluationContentHash,
  evaluationIdOf,
  JUDGE_METHODS,
  JUDGE_PROVIDER_VERSION,
  evaluationEventLine,
  JUDGE_RECORD_ATTRS,
  judgeEvaluationAttributes,
  type EvaluationAttributes,
  type EvaluationEventLine,
} from 'observability-toolkit-judge-provider/evaluation-record';
import { describe, it, expect } from 'vitest';
import { WEBHOOK_MAX_EXPLANATION_LENGTH } from '../../../src/lib/core/obtool-contract.js';
import { defined } from '../../src/__tests__/support/defined.js';
import { metaEvalOriginal } from './support/fixtures.js';
import { toOTelRecord, type EvalRecord } from '../eval-record.js';
import { EVALUATION_SERVICE_NAME, recordEvaluationId, type EvaluationPayload } from '../evaluation-delivery.js';
import { verdictRecords } from '../judge-consolidated.js';
import { metaEvalRecord } from '../judge-meta-eval.js';
import { emptyAccountIndex, routeEvaluationRecords } from '../post-evaluations.js';
import { judgeRecord, type ScoredCriterion, type Turn } from '../judge-turns.js';
import { HAIKU_MODEL } from '../judge-criteria.js';
import { DEFAULT_JUDGE_SPEC, routedJudgeSpec, withMethod, type JudgeSpec } from '../judge-spec.js';

const JUDGED_AT = '2026-11-20T18:00:05.120Z';
const JUDGED_AT_MS = Date.parse(JUDGED_AT);
const BASE_TURN = { traceId: 't-1', sessionId: 's-1', timestamp: '2026-11-20T10:00:00.000Z', userText: 'u', assistantText: 'a', toolResults: [] };
const RELEVANCE: ScoredCriterion = { evaluationName: 'relevance', scoreValue: 0.75, explanation: 'why', judgedAtMs: JUDGED_AT_MS };
const PER_CRITERION_SPEC = withMethod(DEFAULT_JUDGE_SPEC, JUDGE_METHODS.PER_CRITERION);

// Key order is part of a record's identity when it has no stableEvaluationKey, so these compare JSON text.
const RECORD_HEAD = '{"timestamp":"2026-11-20T10:00:00.000Z","evaluationName":"relevance","scoreValue":0.75,"scoreLabel":"partial","explanation":"why"';
const CONTENT_HASH = evaluationContentHash({ score: 0.75, label: 'partial', explanation: 'why' });
const recordJudge = (method: string, version: string, key: string): string =>
  `"evaluatorType":"llm","evaluatorKind":"llm","cohort":"normal","judgeModel":"${HAIKU_MODEL}","judgeProvider":"anthropic","judgeTier":"specified","judgeMethod":"${method}","judgePromptVersion":"${version}","judgeMode":"sync","judgeCompletedAt":"${JUDGED_AT}","contentHash":"${CONTENT_HASH}","writerVersion":"${JUDGE_PROVIDER_VERSION}","stableEvaluationKey":"${key}","traceId":"t-1","sessionId":"s-1"`;
const CONSOLIDATED_JUDGE = recordJudge('consolidated', '6', `v2:s-1:relevance:2026-11-20T10:00:00@${HAIKU_MODEL}#consolidated/6`);
const PER_CRITERION_JUDGE = recordJudge('per_criterion', '7', `v2:s-1:relevance:2026-11-20T10:00:00@${HAIKU_MODEL}#per_criterion/7`);

describe('judgeRecord', () => {
  it('writes the per-criterion record under its own method and version', () => {
    const turn: Turn = { ...BASE_TURN, spanId: 'span-1', identityKeyRef: 'ref-1' };

    const json = JSON.stringify(judgeRecord(turn, JUDGE_PRODUCERS.DASHBOARD, PER_CRITERION_SPEC, RELEVANCE));

    expect(json).toBe(`${RECORD_HEAD},"evaluator":"dashboard:judge-evaluations",${PER_CRITERION_JUDGE},"spanId":"span-1","identityKeyRef":"ref-1"}`);
  });

  it('writes the consolidated record with the response id beside a known span', () => {
    const turn: Turn = { ...BASE_TURN, spanId: 'span-1', responseId: 'msg_1', identityKeyRef: 'ref-1' };

    const json = JSON.stringify(judgeRecord(turn, JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED, DEFAULT_JUDGE_SPEC, RELEVANCE));

    expect(json).toBe(`${RECORD_HEAD},"evaluator":"dashboard:judge-consolidated",${CONSOLIDATED_JUDGE},"spanId":"span-1","responseId":"msg_1","identityKeyRef":"ref-1"}`);
  });

  it('carries the response id and a withheld (null) stamp when the turn has no span', () => {
    const turn: Turn = { ...BASE_TURN, responseId: 'msg_1', identityKeyRef: null };

    const json = JSON.stringify(judgeRecord(turn, JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED, DEFAULT_JUDGE_SPEC, RELEVANCE));

    expect(json).toBe(`${RECORD_HEAD},"evaluator":"dashboard:judge-consolidated",${CONSOLIDATED_JUDGE},"responseId":"msg_1","identityKeyRef":null}`);
  });

  it('ends at sessionId for an unanchored turn', () => {
    const json = JSON.stringify(judgeRecord(BASE_TURN, JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED, DEFAULT_JUDGE_SPEC, RELEVANCE));

    expect(json).toBe(`${RECORD_HEAD},"evaluator":"dashboard:judge-consolidated",${CONSOLIDATED_JUDGE}}`);
  });
});

const TURN: Turn = {
  sessionId: '3f6c1d1e-8a52-4d0b-9a41-5f2d7c90ab13',
  traceId: '0123456789abcdef0123456789abcdef',
  timestamp: '2026-12-13T09:14:27.318Z',
  userText: 'u',
  assistantText: 'a',
  toolResults: [],
  spanId: '00000000000000b1',
  responseId: 'msg_01',
  identityKeyRef: 'OBTOOL_API_KEY_TEST',
};
const WORKERS_AI_MODEL = '@cf/openai/gpt-oss-120b';
const CRITERIA = ['relevance', 'hallucination', 'tool_correctness'];
/** A verdict on the judge's 1 to 5 scale. */
const VERDICT = { score: 4, reasoning: 'why' };
const META_REPLY = { text: '{"reasoning":"r","score":2}', judgedAtMs: JUDGED_AT_MS };

/** The prompt version of the records in {@link STORED_IDS}: the last whose ids leave the version out. */
const STORED_IDS_PROMPT_VERSION = 3;
/** Ids the consolidated path stored before its records were built on the package: what ingest drops a re-post by. */
const STORED_IDS: Record<string, Record<string, string>> = {
  [HAIKU_MODEL]: {
    relevance: 'e640d22e58b30a7493012029509a5ecd',
    hallucination: 'eca981abb26f92fd39fdc2572eb105d2',
    tool_correctness: 'bcf5c6bad88be1afc65a0282b11012f7',
    explanation_quality: 'ed99cd3fa421ee62ae1d4162eca374d0',
  },
  [WORKERS_AI_MODEL]: {
    relevance: 'ac4b802bf6ef11ddade61a07343d6570',
    hallucination: '7d5c7e9bb92926700870a35e6d62f6e1',
    tool_correctness: 'c22b25d48df580f64ce6562ed11dddea',
    explanation_quality: '26b588a575d070aaef94f2f6cede67e3',
  },
};
const STORED_RULE_ID = '3bc0bc336ae1bace429b7ebfe83dca18';

function consolidatedRecords(judge: JudgeSpec): EvalRecord[] {
  const parsed = { verdicts: new Map(CRITERIA.map(name => [name, VERDICT])), failures: new Map<string, Error>() };
  return verdictRecords(TURN, CRITERIA, parsed, { judge, judgedAtMs: JUDGED_AT_MS }).records;
}

const metaOf = (record: EvalRecord, judge: JudgeSpec): EvalRecord => defined(metaEvalRecord(TURN, metaEvalOriginal(record), META_REPLY, judge));

const perCriterionRecord = (evaluationName: string, explanation = 'why'): EvalRecord =>
  judgeRecord(TURN, JUDGE_PRODUCERS.DASHBOARD, PER_CRITERION_SPEC, { evaluationName, scoreValue: 0.75, explanation, judgedAtMs: JUDGED_AT_MS });

describe('evaluation ids', () => {
  it.each([DEFAULT_JUDGE_SPEC, routedJudgeSpec(HAIKU_MODEL), routedJudgeSpec(WORKERS_AI_MODEL)])('keeps every stored consolidated id: $model by $mode', (spec) => {
    const judge = { ...spec, promptVersion: STORED_IDS_PROMPT_VERSION };
    const records = consolidatedRecords(judge);
    const all = [...records, metaOf(defined(records[0]), judge)];

    expect(Object.fromEntries(all.map(record => [record.evaluationName, recordEvaluationId(record)]))).toEqual(STORED_IDS[judge.model]);
  });

  it('keeps a rule-based record\'s stored id', () => {
    const rule: EvalRecord = { timestamp: TURN.timestamp, evaluationName: 'evaluation_latency', scoreValue: 1.25, scoreUnit: 'seconds', explanation: 'ok', evaluator: 'rule', evaluatorKind: 'rule', cohort: 'normal', traceId: 'trace-1', sessionId: 'sess-1', spanId: 'span-1' };

    expect(recordEvaluationId(rule)).toBe(STORED_RULE_ID);
  });

  it('gives a per-criterion score another id than the consolidated score of the same turn, criterion and model', () => {
    expect(recordEvaluationId(perCriterionRecord('relevance'))).not.toBe(STORED_IDS[HAIKU_MODEL]?.relevance);
  });

  it('gives each meta-evaluation of one turn its own id, which names the id of the score it explains', () => {
    const originals = ['relevance', 'coherence'].map(name => perCriterionRecord(name));

    const metas = originals.map(original => metaOf(original, PER_CRITERION_SPEC));

    expect(new Set(metas.map(meta => recordEvaluationId(meta))).size).toBe(originals.length);
    expect(metas.map(meta => meta.stableEvaluationKey)).toEqual(originals.map(original =>
      `v2:${TURN.sessionId}:explanation_quality/${recordEvaluationId(original)}:2026-12-13T09:14:27@${HAIKU_MODEL}#per_criterion/7`));
  });

  it('is the same for a turn judged again with another score', () => {
    const again = judgeRecord(TURN, JUDGE_PRODUCERS.DASHBOARD, PER_CRITERION_SPEC, { evaluationName: 'relevance', scoreValue: 0, explanation: 'else', judgedAtMs: JUDGED_AT_MS + 1 });

    expect(recordEvaluationId(again)).toBe(recordEvaluationId(perCriterionRecord('relevance')));
    expect(again.contentHash).not.toBe(perCriterionRecord('relevance').contentHash);
  });
});

describe('a record as a post and as a log event', () => {
  /** Judge attributes a payload carries as a field of its own, or an event on its scope. */
  const FIELD_OF: Record<string, keyof EvaluationPayload> = {
    [JUDGE_RECORD_ATTRS.NAME]: 'evaluationName',
    [JUDGE_RECORD_ATTRS.SCORE_VALUE]: 'scoreValue',
    [JUDGE_RECORD_ATTRS.SCORE_LABEL]: 'scoreLabel',
    [JUDGE_RECORD_ATTRS.EXPLANATION]: 'explanation',
    [JUDGE_RECORD_ATTRS.EVALUATOR_KIND]: 'evaluatorType',
    [JUDGE_RECORD_ATTRS.COHORT]: 'cohort',
    [JUDGE_RECORD_ATTRS.PRODUCER]: 'evaluator',
    [JUDGE_RECORD_ATTRS.SESSION_ID]: 'sessionId',
    [JUDGE_RECORD_ATTRS.RESPONSE_ID]: 'responseId',
    [JUDGE_RECORD_ATTRS.JUDGE_MODEL]: 'judgeModel',
    [JUDGE_RECORD_ATTRS.ID]: 'evaluationId',
  };

  /** The post's payload and the package's event line for one record, as the hooks write it. */
  function bothCopies(record: EvalRecord): { payload: EvaluationPayload; event: EvaluationEventLine } {
    const entry = defined(routeEvaluationRecords([toOTelRecord(record)], emptyAccountIndex())[0]);
    if (entry.skip) throw new Error(`record not mappable: ${entry.skip}`);
    const { payload } = entry;
    const attributes = { ...(entry.record.attributes as EvaluationAttributes), [JUDGE_RECORD_ATTRS.ID]: defined(payload.evaluationId) };
    const event = evaluationEventLine(attributes, {
      eventTimeMs: defined(payload.evaluatedAtMs),
      observedMs: JUDGED_AT_MS,
      resource: { serviceName: EVALUATION_SERVICE_NAME },
    });
    return { payload, event };
  }

  const [consolidated] = consolidatedRecords(DEFAULT_JUDGE_SPEC);
  const CASES: Array<[string, EvalRecord]> = [
    ['consolidated', defined(consolidated)],
    ['consolidated meta-evaluation', metaOf(defined(consolidated), DEFAULT_JUDGE_SPEC)],
    ['per-criterion', perCriterionRecord('relevance')],
    ['per-criterion meta-evaluation', metaOf(perCriterionRecord('relevance'), PER_CRITERION_SPEC)],
  ];

  it.each(CASES)('gives the same attributes and id: %s', (_case, record) => {
    const { payload, event } = bothCopies(record);

    const posted = Object.fromEntries(Object.keys(event.attributes).map(key => [key, payload[FIELD_OF[key] ?? (key as keyof EvaluationPayload)]]));

    expect(posted).toEqual(event.attributes);
    expect(payload[JUDGE_RECORD_ATTRS.SCHEMA_URL]).toBe(event.instrumentationScope.schemaUrl);
    expect(payload).not.toHaveProperty('metadata');
  });

  it.each(CASES)('dates the event when the judge finished, keeping the turn as its attribute: %s', (_case, record) => {
    const otel = toOTelRecord(record) as { timestamp: string; attributes: Record<string, unknown> };
    const completedAt = defined(record.judgeCompletedAt);

    expect(otel.timestamp).toBe(completedAt);
    expect(otel.attributes[JUDGE_RECORD_ATTRS.TURN_TIMESTAMP]).toBe(TURN.timestamp);
    expect(bothCopies(record).payload.evaluatedAtMs).toBe(Date.parse(completedAt));
  });

  it('keeps its own time on a record no judge model produced', () => {
    const { judgeModel: _model, ...rest } = perCriterionRecord('relevance');

    expect((toOTelRecord(rest) as { timestamp: string }).timestamp).toBe(TURN.timestamp);
  });

  it('gives both copies the whole explanation\'s hash when the post cuts it', () => {
    const explanation = 'x'.repeat(WEBHOOK_MAX_EXPLANATION_LENGTH + 1);

    const { payload, event } = bothCopies(perCriterionRecord('relevance', explanation));

    expect(payload.explanation).toHaveLength(WEBHOOK_MAX_EXPLANATION_LENGTH);
    expect(event.attributes[JUDGE_RECORD_ATTRS.EXPLANATION]).toBe(explanation);
    const hash = evaluationContentHash({ score: 0.75, label: 'partial', explanation });
    expect([payload[JUDGE_RECORD_ATTRS.CONTENT_HASH], event.attributes[JUDGE_RECORD_ATTRS.CONTENT_HASH]]).toEqual([hash, hash]);
  });

  it.each(CASES)('is the record the package builds from the same score: %s', (_case, record) => {
    const { event } = bothCopies(record);
    const judge = record.judgeMethod === JUDGE_METHODS.PER_CRITERION ? PER_CRITERION_SPEC : DEFAULT_JUDGE_SPEC;
    const original = record.judgeMethod === JUDGE_METHODS.PER_CRITERION ? perCriterionRecord('relevance') : defined(consolidated);

    const expected: EvaluationAttributes = judgeEvaluationAttributes({
      evaluationName: record.evaluationName,
      sessionId: TURN.sessionId,
      producer: record.evaluator,
      cohort: record.cohort,
      score: record.scoreValue,
      label: defined(record.scoreLabel),
      explanation: record.explanation,
      judge,
      turn: { timestamp: TURN.timestamp, responseId: defined(TURN.responseId) },
      judgedAtMs: JUDGED_AT_MS,
      ...(record.metaOriginalEvaluation !== undefined && { explains: { name: record.metaOriginalEvaluation, id: recordEvaluationId(original) } }),
    });

    expect(event.attributes).toEqual(expected);
    expect(expected[JUDGE_RECORD_ATTRS.ID]).toBe(evaluationIdOf(defined(record.stableEvaluationKey)));
  });
});
