/** `traceEntries` splices its JSON together as text; the bytes must be those of serialising each value whole. */
import { describe, it, expect } from 'vitest';
import { traceEntries } from '../api/aggregates/trace-entries.js';
import { toKVValue } from '../api/aggregates/kv-entry.js';
import type { EvaluationResult, TraceSpan } from '../types.js';

const TRACE_ID = 'trace-"quoted"';
const evaluations = [
  { evaluationName: 'relevance', timestamp: 1_790_000_000_000_000_001n, scoreValue: 0.5, explanation: 'a "quote"\n', label: undefined },
] as unknown as EvaluationResult[];
const spans = [
  { traceId: TRACE_ID, name: 'hook:x', startTimeUnixNano: 1_790_000_000_000_000_002n, attributes: { nested: [1, undefined] } },
] as unknown as TraceSpan[];

describe('traceEntries', () => {
  it.each([
    ['with rows', evaluations, spans],
    ['without rows', [], []],
  ])('writes the same bytes as serialising each value whole, %s', (_, evals, traceSpans) => {
    expect(traceEntries(TRACE_ID, evals, traceSpans).map((entry) => entry.value)).toEqual([
      toKVValue({ evaluations: evals }),
      toKVValue({ traceId: TRACE_ID, spans: traceSpans, evaluations: evals }),
    ]);
  });
});
