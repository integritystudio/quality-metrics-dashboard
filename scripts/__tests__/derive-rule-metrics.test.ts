import { describe, expect, it } from 'vitest';
import { deriveAll, deriveSessionRecords, deriveSpanRecords, recordsToPost, sessionEvidence, TOOL_CORRECTNESS_CUTOFF_MS } from '../derive-rule-metrics.js';
import type { LoadedSpans } from '../cloud-trace-source.js';
import { makeSpan, taskSpan } from './support/spans.js';
import { HOOK_NAME, HOOK_SPAN_PREFIX } from '../../src/api/api-constants.js';
import { AGENT_ATTRIBUTES, SCORED_ROUTER_CATEGORIES, TOOL_ATTRIBUTES } from '../../src/lib/hook-attributes.js';
import { GENAI_AGENT_ATTRIBUTES, GENAI_TOOL_ATTRIBUTES } from '../../../src/lib/otel/genai-attributes.js';
import { TIME_MS } from '../../../src/lib/core/units.js';

const SECONDS_PER_DAY = TIME_MS.DAY / TIME_MS.SECOND;
/** After `DERIVE_NO_REPOST_BEFORE_MS` and after `TOOL_CORRECTNESS_CUTOFF_MS`, so records are scored and not held back. */
const DAY_ONE = '2026-12-14';
const DAY_TWO = '2026-12-15';
const DAY_ONE_START_SEC = Date.parse(`${DAY_ONE}T12:00:00.000Z`) / TIME_MS.SECOND;
const ACCOUNT = 'OBTOOL_API_KEY';
const UNREAD_ATTRIBUTE = 'integritystudio.tool.input_bytes';

type Span = ReturnType<typeof makeSpan>;

/** Seconds between one fixture span and the next of its day. */
const SPACING_SEC = 10;
/** The floor of the `recordsToPost` case falls on day two's third span. */
const DAY_TWO_SPANS_BEFORE_FLOOR = 2;

/** `spans` in order from `startSec`, one every `SPACING_SEC`, with ids `<prefix>1`, `<prefix>2`, and so on. */
function spaced(prefix: string, startSec: number, spans: Span[]): Span[] {
  return spans.map((span, index) => {
    const start = startSec + index * SPACING_SEC;
    return { ...span, spanId: `${prefix}${index + 1}`, startTime: [start, 0], endTime: [start + 1, 0] };
  });
}

function agentSpan(hook: typeof HOOK_NAME.AGENT_PREPARE | typeof HOOK_NAME.AGENT_FINALIZE, agentName: string, hasError = false): Span {
  return makeSpan({
    name: `${HOOK_SPAN_PREFIX}${hook}`,
    attributes: { [GENAI_AGENT_ATTRIBUTES.AGENT_NAME]: agentName, [AGENT_ATTRIBUTES.HAS_ERROR]: hasError, [UNREAD_ATTRIBUTE]: 4096 },
  });
}

/** One session over two UTC days: tool calls, tasks and a two-agent handoff, the second day finishing what the first began. */
function twoDaySession(): { dayOne: Span[]; dayTwo: Span[] } {
  return {
    dayOne: spaced('a', DAY_ONE_START_SEC, [
      makeSpan({ attributes: { [GENAI_TOOL_ATTRIBUTES.TOOL_NAME]: 'Read', [TOOL_ATTRIBUTES.SUCCESS]: true } }),
      taskSpan('TaskCreate', { id: 't1', status: 'pending' }),
      agentSpan(HOOK_NAME.AGENT_PREPARE, 'explorer'),
      agentSpan(HOOK_NAME.AGENT_FINALIZE, 'explorer'),
    ]),
    dayTwo: spaced('b', DAY_ONE_START_SEC + SECONDS_PER_DAY, [
      agentSpan(HOOK_NAME.AGENT_PREPARE, 'reviewer'),
      agentSpan(HOOK_NAME.AGENT_FINALIZE, 'reviewer', true),
      taskSpan('TaskUpdate', { id: 't1', status: 'completed' }),
      makeSpan({ attributes: { [GENAI_TOOL_ATTRIBUTES.TOOL_NAME]: 'Bash', [TOOL_ATTRIBUTES.SUCCESS]: false } }),
    ]),
  };
}

function loaded(spans: Span[]): LoadedSpans {
  return { spans, accounts: new Map(spans.map(span => [span.spanId, ACCOUNT])) };
}

describe('scoring a read split by day', () => {
  it('yields the whole read\'s records from each day\'s spans and the carried session evidence', () => {
    const { dayOne, dayTwo } = twoDaySession();
    const whole = deriveAll(loaded([...dayOne, ...dayTwo]));

    const perDay = [dayOne, dayTwo].flatMap(day => deriveSpanRecords(loaded(day)));
    const carried = [...sessionEvidence(dayOne), ...sessionEvidence(dayTwo)];
    const split = [...perDay, ...deriveSessionRecords(loaded(carried))];

    expect(split).toEqual(whole);
    expect(whole.map(record => record.evaluationName).toSorted()).toEqual([
      'evaluation_latency', 'evaluation_latency', 'evaluation_latency', 'evaluation_latency', 'evaluation_latency', 'evaluation_latency',
      'handoff_correctness', 'task_completion', 'task_completion',
      'tool_correctness', 'tool_correctness', 'tool_correctness', 'tool_correctness',
    ]);
  });

  it('scores a session differently from one day alone, which is why the evidence is carried', () => {
    const { dayOne, dayTwo } = twoDaySession();
    const scores = (spans: Span[]): Array<[string, number | undefined]> =>
      deriveSessionRecords(loaded(spans)).map(record => [record.evaluationName, record.scoreValue]);

    expect(scores(dayTwo)).not.toEqual(scores([...dayOne, ...dayTwo]));
  });

  it('carries only session evidence, without the attributes no session scorer reads', () => {
    const { dayOne } = twoDaySession();

    const evidence = sessionEvidence(dayOne);

    expect(evidence.map(span => span.spanId)).toEqual(['a2', 'a3', 'a4']);
    expect(evidence.filter(span => UNREAD_ATTRIBUTE in span.attributes || 'events' in span || 'endTime' in span)).toEqual([]);
  });
});

describe('deriveToolCorrectness cutoff and failure spans', () => {
  const AFTER_CUTOFF_SEC = (TOOL_CORRECTNESS_CUTOFF_MS + TIME_MS.MINUTE) / TIME_MS.SECOND;
  const BEFORE_CUTOFF_SEC = (TOOL_CORRECTNESS_CUTOFF_MS - TIME_MS.MINUTE) / TIME_MS.SECOND;

  function toolSpan(startSec: number, attrs: Record<string, unknown> = {}): ReturnType<typeof makeSpan> {
    return makeSpan({ startTime: [startSec, 0], endTime: [startSec + 1, 0], duration: [1, 0], attributes: attrs });
  }

  function failureSpan(startSec: number, attrs: Record<string, unknown> = {}): ReturnType<typeof makeSpan> {
    return makeSpan({
      name: `${HOOK_SPAN_PREFIX}${HOOK_NAME.POST_TOOL_FAILURE}`,
      startTime: [startSec, 0],
      endTime: [startSec + 1, 0],
      duration: [1, 0],
      attributes: attrs,
    });
  }

  it('scores a completed span after the cutoff', () => {
    const records = deriveSpanRecords(loaded([toolSpan(AFTER_CUTOFF_SEC, { [TOOL_ATTRIBUTES.SUCCESS]: true })]));
    expect(records.filter(r => r.evaluationName === 'tool_correctness')).toHaveLength(1);
    expect(records.find(r => r.evaluationName === 'tool_correctness')?.scoreValue).toBe(1.0);
  });

  it('scores a completed span with no success flag as 1 (scores by span type, not flag)', () => {
    const records = deriveSpanRecords(loaded([toolSpan(AFTER_CUTOFF_SEC, {})]));
    expect(records.filter(r => r.evaluationName === 'tool_correctness')).toHaveLength(1);
    expect(records.find(r => r.evaluationName === 'tool_correctness')?.scoreValue).toBe(1.0);
  });

  it('returns no tool_correctness record for a completed span before the cutoff', () => {
    const records = deriveSpanRecords(loaded([toolSpan(BEFORE_CUTOFF_SEC, { [TOOL_ATTRIBUTES.SUCCESS]: true })]));
    expect(records.filter(r => r.evaluationName === 'tool_correctness')).toHaveLength(0);
  });

  it('scores a builtin failure span after the cutoff as 0', () => {
    const records = deriveSpanRecords(loaded([failureSpan(AFTER_CUTOFF_SEC, {
      [TOOL_ATTRIBUTES.ROUTER_CATEGORY]: 'builtin',
      [TOOL_ATTRIBUTES.ERROR_TYPE]: 'connection',
    })]));
    expect(records.filter(r => r.evaluationName === 'tool_correctness')).toHaveLength(1);
    expect(records.find(r => r.evaluationName === 'tool_correctness')?.scoreValue).toBe(0.0);
  });

  it('skips an interrupt failure span', () => {
    const records = deriveSpanRecords(loaded([failureSpan(AFTER_CUTOFF_SEC, {
      [TOOL_ATTRIBUTES.ROUTER_CATEGORY]: 'builtin',
      [TOOL_ATTRIBUTES.IS_INTERRUPT]: true,
    })]));
    expect(records.filter(r => r.evaluationName === 'tool_correctness')).toHaveLength(0);
  });

  it('skips a no_match failure span (lone grep)', () => {
    const records = deriveSpanRecords(loaded([failureSpan(AFTER_CUTOFF_SEC, {
      [TOOL_ATTRIBUTES.ROUTER_CATEGORY]: 'builtin',
      [TOOL_ATTRIBUTES.NO_MATCH]: true,
    })]));
    expect(records.filter(r => r.evaluationName === 'tool_correctness')).toHaveLength(0);
  });

  it('returns no tool_correctness record for a failure span before the cutoff', () => {
    const records = deriveSpanRecords(loaded([failureSpan(BEFORE_CUTOFF_SEC, { [TOOL_ATTRIBUTES.ROUTER_CATEGORY]: 'builtin' })]));
    expect(records.filter(r => r.evaluationName === 'tool_correctness')).toHaveLength(0);
  });

  it.each(['agent', 'plugin', 'unknown', ''])('skips a failure span with router category %s', (category) => {
    // Only 'builtin' and 'mcp' (SCORED_ROUTER_CATEGORIES) are counted failures.
    const attrs: Record<string, unknown> = category ? { [TOOL_ATTRIBUTES.ROUTER_CATEGORY]: category } : {};
    const records = deriveSpanRecords(loaded([failureSpan(AFTER_CUTOFF_SEC, attrs)]));
    expect(records.filter(r => r.evaluationName === 'tool_correctness')).toHaveLength(0);
  });

  it.each([...SCORED_ROUTER_CATEGORIES])('scores a %s failure span as 0', (category) => {
    const records = deriveSpanRecords(loaded([failureSpan(AFTER_CUTOFF_SEC, { [TOOL_ATTRIBUTES.ROUTER_CATEGORY]: category })]));
    expect(records.filter(r => r.evaluationName === 'tool_correctness')).toHaveLength(1);
    expect(records.find(r => r.evaluationName === 'tool_correctness')?.scoreValue).toBe(0.0);
  });
});

describe('recordsToPost', () => {
  it('keeps records dated in scope at or after the floor, and reports the in-scope ones', () => {
    const { dayOne, dayTwo } = twoDaySession();
    const records = deriveSpanRecords(loaded([...dayOne, ...dayTwo]));
    const floorMs = (DAY_ONE_START_SEC + SECONDS_PER_DAY + DAY_TWO_SPANS_BEFORE_FLOOR * SPACING_SEC) * TIME_MS.SECOND;

    const { inScope, toPost, heldBack } = recordsToPost(records, new Set([DAY_TWO]), floorMs);

    expect(inScope.map(record => record.spanId)).toEqual(['b2', 'b3', 'b3', 'b4', 'b4']);
    expect(toPost.map(record => record.spanId)).toEqual(['b3', 'b3', 'b4', 'b4']);
    expect(heldBack).toEqual([]);
  });
});
