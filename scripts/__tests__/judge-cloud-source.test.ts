import { JUDGE_METRIC_NAMES } from 'observability-toolkit-judge-provider';
import { JUDGE_RECORD_ATTRS } from 'observability-toolkit-judge-provider/evaluation-record';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EvaluationResult } from '../../../src/backends/index.js';
import type { LocalTraceSpan } from '../../../src/lib/validation/dashboard-schemas.js';
import {
  indexCloudSpans,
  judgedKeys,
  scopedAccountIndex,
  spanScopeDates,
  transcriptsForSessions,
} from '../judge-cloud-source.js';
import { anchorTurns, type Turn } from '../judge-turns.js';
import { HAIKU_MODEL, LEGACY_HAIKU_MODEL } from '../judge-criteria.js';
import { selectCriteria } from '../judge-consolidated.js';
import { SESSION_ATTRIBUTES } from '../../../src/lib/otel/constants-otel.js';
import { TIME_MS } from '../../../src/lib/core/units.js';

const TRACE_ID = '0123456789abcdef0123456789abcdef';
const SESSION = '1a2b3c4d-0000-4000-8000-000000000001';
const TURN_AT = '2026-09-27T10:00:00.500Z';
const TURN_MS = Date.parse(TURN_AT);
const NS_PER_MS = 1_000_000n;
const MS_PER_S = 1000;
const NS_PER_MS_NUM = 1_000_000;
/** A span shortly after the turn's timestamp, inside the anchoring tolerance. */
const SPAN_AFTER_TURN_MS = 10;
const RECEIPT_LAG_HOURS = 36;

function span(spanId: string, atMs: number, sessionId = SESSION): LocalTraceSpan {
  const hrt: [number, number] = [Math.floor(atMs / MS_PER_S), (atMs % MS_PER_S) * NS_PER_MS_NUM];
  return {
    traceId: TRACE_ID,
    spanId,
    name: 'hook:builtin-post-tool',
    startTime: hrt,
    endTime: hrt,
    duration: [0, 0],
    attributes: { [SESSION_ATTRIBUTES.ID]: sessionId },
  };
}

function turn(extra: Partial<Turn> = {}): Turn {
  return { sessionId: SESSION, traceId: '', timestamp: TURN_AT, userText: 'q', assistantText: 'a', toolResults: [], ...extra };
}

function row(name: string, extra: Partial<EvaluationResult> = {}): EvaluationResult {
  return {
    timestamp: BigInt(TURN_MS) * NS_PER_MS,
    evaluationName: name,
    sessionId: SESSION,
    ...extra,
  };
}

describe('spanScopeDates', () => {
  it('adds the day after the last date once it has started, for spans past midnight', () => {
    const now = Date.parse('2026-09-28T06:00:00.000Z');

    expect([...spanScopeDates(new Set(['2026-09-26', '2026-09-27']), now)].toSorted())
      .toEqual(['2026-09-26', '2026-09-27', '2026-09-28']);
  });

  it('adds nothing when the next day is still in the future', () => {
    const now = Date.parse('2026-09-28T06:00:00.000Z');

    expect([...spanScopeDates(new Set(['2026-09-28']), now)]).toEqual(['2026-09-28']);
  });
});

describe('scopedAccountIndex', () => {
  it('says the index sees nothing before the first date read', () => {
    expect(scopedAccountIndex({ spans: [], accounts: new Map() }, new Set(['2026-09-27', '2026-09-26'])).coversFromMs)
      .toBe(Date.parse('2026-09-26T00:00:00.000Z'));
  });
});

describe('indexCloudSpans', () => {
  it('stamps each span with the account that read it, so a turn anchors to that account and span', () => {
    const accounts = indexCloudSpans({
      spans: [span('00000000000000b1', TURN_MS + SPAN_AFTER_TURN_MS)],
      accounts: new Map([['00000000000000b1', 'OBTOOL_API_KEY_B']]),
    });
    const t = turn();

    anchorTurns([t], accounts);

    expect(t).toMatchObject({ identityKeyRef: 'OBTOOL_API_KEY_B', spanId: '00000000000000b1', traceId: TRACE_ID });
  });

  it('leaves a span no account claimed unstamped, never withheld', () => {
    const accounts = indexCloudSpans({ spans: [span('00000000000000b1', TURN_MS + SPAN_AFTER_TURN_MS)], accounts: new Map() });
    const t = turn();

    anchorTurns([t], accounts);

    expect(t.identityKeyRef).toBeUndefined();
    expect(t.spanId).toBe('00000000000000b1');
  });
});

describe('judgedKeys', () => {
  /** No criterion left to score for the turn, the rule `turnSkip` reports as judged. */
  const isJudged = (keys: Set<string>): boolean => selectCriteria(turn(), keys).recordNames.length === 0;
  /** A row the current judge wrote. */
  const judged = (name: string, extra: Partial<EvaluationResult> = {}): EvaluationResult =>
    row(name, { evaluatorKind: 'llm', judgeModel: HAIKU_MODEL, ...extra });

  it('marks a turn judged when the cloud holds a row per criterion at its event time', () => {
    const keys = judgedKeys([judged(JUDGE_METRIC_NAMES.RELEVANCE), judged(JUDGE_METRIC_NAMES.COHERENCE)]);

    expect(isJudged(keys)).toBe(true);
  });

  it('counts a row with no judge model as the legacy Haiku\'s, so the current judge scores the turn again', () => {
    const keys = judgedKeys([row(JUDGE_METRIC_NAMES.RELEVANCE), row(JUDGE_METRIC_NAMES.COHERENCE)]);

    expect(isJudged(keys)).toBe(false);
    expect(keys.size).toBe(2);
    expect([...keys].every(key => key.endsWith(`@${LEGACY_HAIKU_MODEL}`))).toBe(true);
  });

  it('dates a pre-event-time row by its evaluatedAtMs attribute, not its receipt time', () => {
    const receivedNs = BigInt(TURN_MS + RECEIPT_LAG_HOURS * TIME_MS.HOUR) * NS_PER_MS;
    const legacy = (name: string) => judged(name, { timestamp: receivedNs, attributes: { evaluatedAtMs: TURN_MS } });

    expect(isJudged(judgedKeys([legacy(JUDGE_METRIC_NAMES.RELEVANCE), legacy(JUDGE_METRIC_NAMES.COHERENCE)]))).toBe(true);
  });

  it('dates a row by its turn timestamp attribute when no evaluatedAtMs is set', () => {
    const receivedNs = BigInt(TURN_MS + RECEIPT_LAG_HOURS * TIME_MS.HOUR) * NS_PER_MS;
    const withTurnTs = (name: string) => judged(name, { timestamp: receivedNs, attributes: { [JUDGE_RECORD_ATTRS.TURN_TIMESTAMP]: TURN_MS } });

    expect(isJudged(judgedKeys([withTurnTs(JUDGE_METRIC_NAMES.RELEVANCE), withTurnTs(JUDGE_METRIC_NAMES.COHERENCE)]))).toBe(true);
  });

  it('dates a row by its turn timestamp attribute as the writers store it, an ISO string, not by the row\'s time', () => {
    const judgedNs = BigInt(TURN_MS + RECEIPT_LAG_HOURS * TIME_MS.HOUR) * NS_PER_MS;
    const withIsoTurn = (name: string) => judged(name, { timestamp: judgedNs, attributes: { [JUDGE_RECORD_ATTRS.TURN_TIMESTAMP]: new Date(TURN_MS).toISOString() } });

    expect(isJudged(judgedKeys([withIsoTurn(JUDGE_METRIC_NAMES.RELEVANCE), withIsoTurn(JUDGE_METRIC_NAMES.COHERENCE)]))).toBe(true);
  });

  it('falls back to the row\'s time when the turn attribute is no date', () => {
    const atTurn = BigInt(TURN_MS) * NS_PER_MS;
    const withBadTurn = (name: string) => judged(name, { timestamp: atTurn, attributes: { [JUDGE_RECORD_ATTRS.TURN_TIMESTAMP]: 'yesterday' } });

    expect(isJudged(judgedKeys([withBadTurn(JUDGE_METRIC_NAMES.RELEVANCE), withBadTurn(JUDGE_METRIC_NAMES.COHERENCE)]))).toBe(true);
  });

  it('skips a row with no session, which scores no transcript turn', () => {
    expect(judgedKeys([row(JUDGE_METRIC_NAMES.RELEVANCE, { sessionId: undefined })]).size).toBe(0);
  });

  it('does not mark a turn judged for Haiku when only another model judged it', () => {
    const opus = (name: string) => row(name, { evaluatorKind: 'llm', judgeModel: 'claude-opus-5' });

    expect(isJudged(judgedKeys([opus(JUDGE_METRIC_NAMES.RELEVANCE), opus(JUDGE_METRIC_NAMES.COHERENCE)]))).toBe(false);
  });

  it('does not mark a turn judged on seeded rows, which name no judge', () => {
    const seeded = (name: string) => row(name, { evaluatorKind: 'rule', cohort: 'seed' });

    expect(isJudged(judgedKeys([seeded(JUDGE_METRIC_NAMES.RELEVANCE), seeded(JUDGE_METRIC_NAMES.COHERENCE)]))).toBe(false);
  });
});

describe('transcriptsForSessions', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'judge-cloud-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function transcript(dir: string, slug: string, sessionId: string): string {
    mkdirSync(join(root, dir, slug), { recursive: true });
    const path = join(root, dir, slug, `${sessionId}.jsonl`);
    writeFileSync(path, '');
    return path;
  }

  it('finds a named session under any slug and counts the sessions it cannot find', () => {
    const path = transcript('projects', '-Users-x-repo', SESSION);

    const found = transcriptsForSessions([SESSION, '9f9f9f9f-0000-4000-8000-000000000009'], [join(root, 'projects')]);

    expect(found.transcripts).toEqual([{ path, sessionId: SESSION }]);
    expect(found.missing).toBe(1);
  });

  it('takes the first directory that holds the transcript', () => {
    const first = transcript('a', 'slug', SESSION);
    transcript('b', 'slug', SESSION);

    expect(transcriptsForSessions([SESSION], [join(root, 'a'), join(root, 'b')]).transcripts[0]?.path).toBe(first);
  });
});
