/**
 * M34: the record contract between derive, the judge and sync. Both producers
 * post OTel `gen_ai.evaluation.result` events that sync later reads back from
 * the cloud; these tests pin, across a JSON round trip, the fields it reads.
 * Judge criteria and dedup are judge-evaluations.test.ts's.
 */

import { describe, it, expect } from 'vitest';
import { deriveAll } from '../derive-rule-metrics.js';
import { evaluateTurn } from '../judge-evaluations.js';
import { JUDGE_RECORD_ATTRS, turnKeyOf } from 'observability-toolkit-judge-provider/evaluation-record';
import { toOTelRecord, type EvalRecord } from '../eval-record.js';
import { evaluatorKindSchema, evaluationCohortSchema } from '../../../src/lib/core/shared-schemas.js';
import { GENAI_EVALUATION_ATTRIBUTES } from '../../../src/lib/otel/genai-attributes.js';
import { SESSION_ATTRIBUTES } from '../../../src/lib/otel/constants-otel.js';
import { makeToolTurn, PER_CRITERION_TOOL_TURN_RECORDS } from './support/fixtures.js';
import { createMockLLM, judgeOver } from './support/mock-judge.js';
import { SPAN_SESSION, SPAN_START_SEC, taskSpan } from './support/spans.js';
import { TIME_MS } from '../../../src/lib/core/units.js';
import { defined } from '../../src/__tests__/support/defined.js';

type WireRecord = { timestamp: string; attributes: Record<string, unknown> };

/** A record as the backend reads it back: the OTel event after a JSON round trip. */
function overTheWire(record: EvalRecord): WireRecord {
  return JSON.parse(JSON.stringify(toOTelRecord(record))) as WireRecord;
}

function derivedTaskCompletion(): EvalRecord {
  const spans = [
    taskSpan('TaskCreate', { status: 'pending', id: 'task-1' }),
    taskSpan('TaskUpdate', { status: 'completed', id: 'task-1' }),
  ];
  return defined(deriveAll({ spans, accounts: new Map() }).find(r => r.evaluationName === 'task_completion'));
}

function isUnitScore(value: unknown): boolean {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

describe('pipeline contract: derive → OTel', () => {
  it('sends a completed task as a rule-scored evaluation whose timestamp keys judge dedup', () => {
    const derived = derivedTaskCompletion();

    const wire = overTheWire(derived);

    expect(wire.timestamp).toBe(new Date(SPAN_START_SEC * TIME_MS.SECOND).toISOString());
    expect(turnKeyOf(wire.timestamp)).toBe('2024-02-08T13:46:40');
    expect(wire.attributes).toMatchObject({
      [GENAI_EVALUATION_ATTRIBUTES.NAME]: 'task_completion',
      [GENAI_EVALUATION_ATTRIBUTES.SCORE_VALUE]: 1,
      [JUDGE_RECORD_ATTRS.PRODUCER]: 'rule',
      [JUDGE_RECORD_ATTRS.EVALUATOR_KIND]: 'rule',
      [JUDGE_RECORD_ATTRS.COHORT]: 'normal',
      [SESSION_ATTRIBUTES.ID]: SPAN_SESSION,
    });
    expect(typeof wire.attributes[GENAI_EVALUATION_ATTRIBUTES.EXPLANATION]).toBe('string');
  });
});

describe('pipeline contract: derive + judge → sync', () => {
  it('sends every derived and judged record with a 0-1 score and a kind and cohort the backend accepts', async () => {
    const judged = await evaluateTurn(judgeOver(createMockLLM()), makeToolTurn(), new Set());
    const records = [derivedTaskCompletion(), ...judged];

    const attributes = records.map(r => overTheWire(r).attributes);

    expect(attributes.map(a => a[GENAI_EVALUATION_ATTRIBUTES.NAME]))
      .toEqual(['task_completion', ...PER_CRITERION_TOOL_TURN_RECORDS]);
    expect(attributes.filter(a => !isUnitScore(a[GENAI_EVALUATION_ATTRIBUTES.SCORE_VALUE]))).toEqual([]);
    expect(attributes.filter(a => !evaluatorKindSchema.safeParse(a[JUDGE_RECORD_ATTRS.EVALUATOR_KIND]).success)).toEqual([]);
    expect(attributes.filter(a => !evaluationCohortSchema.safeParse(a[JUDGE_RECORD_ATTRS.COHORT]).success)).toEqual([]);
  });
});
