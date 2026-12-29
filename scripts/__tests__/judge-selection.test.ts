import { JUDGE_METRIC_NAMES } from 'observability-toolkit-judge-provider';
import { describe, it, expect } from 'vitest';

import { selectTurns, turnSkip, WEBHOOK_SECRET_ENV } from '../judge-selection.js';
import { turnKeyOf } from 'observability-toolkit-judge-provider/evaluation-record';
import { type Turn } from '../judge-turns.js';
import { DEFAULT_JUDGE_SPEC } from '../judge-spec.js';
import { perCriterionRecordName } from '../judge-criteria.js';
import { judgedKeys, makeToolTurn, makeTurn, PER_CRITERION_TOOL_TURN_RECORDS } from './support/fixtures.js';

const KEY_REF = 'OBTOOL_API_KEY_TEST';
const ENV = { [KEY_REF]: 'k', [WEBHOOK_SECRET_ENV]: 's' };
/** What a turn without tool results needs judged. */
const PLAIN_CRITERIA = [JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE];

function turn(second: string, extra: Partial<Turn> = {}): Turn {
  return makeTurn({ sessionId: 'sess-1', timestamp: `2026-09-20T10:00:0${second}.000Z`, identityKeyRef: KEY_REF, ...extra });
}

function judged(...turns: Turn[]): Set<string> {
  return new Set(turns.flatMap(t => [...judgedKeys(t, PLAIN_CRITERIA)]));
}

const opts = { limit: Number.POSITIVE_INFINITY, env: ENV };

describe('turnKeyOf', () => {
  it('keys an ISO timestamp, or the same instant as epoch ms, to the second', () => {
    expect(turnKeyOf('2026-02-09T01:11:15.525Z')).toBe('2026-02-09T01:11:15');
    expect(turnKeyOf(Date.parse('2026-02-09T01:11:15.525Z'))).toBe('2026-02-09T01:11:15');
  });
});

describe('selectTurns', () => {
  it('applies the limit after skipping judged turns, so a run never re-takes them', () => {
    const [a, b, c, d] = ['1', '2', '3', '4'].map(id => turn(id)) as [Turn, Turn, Turn, Turn];

    const s = selectTurns([a, b, c, d], judged(a, b), { ...opts, limit: 1 });

    expect(s.selected).toEqual([c]);
    expect(s).toMatchObject({ discovered: 4, judged: 2, pending: 2 });
  });

  it('re-selects a turn another model judged when the run names a different judge', () => {
    const t = turn('1');
    const haikuJudged = judged(t);

    expect(selectTurns([t], haikuJudged, opts).selected).toEqual([]);
    expect(selectTurns([t], haikuJudged, { ...opts, judge: { ...DEFAULT_JUDGE_SPEC, model: 'claude-opus-5' } }).selected).toEqual([t]);
  });

  it('selects a turn with any criterion still missing', () => {
    const t = turn('1');

    expect(selectTurns([t], judgedKeys(t, [JUDGE_METRIC_NAMES.RELEVANCE]), opts).selected).toEqual([t]);
  });

  it('counts a turn the per-criterion path judged as judged for that path only', () => {
    const t = makeToolTurn({ identityKeyRef: KEY_REF });
    const perCriterionJudged = judgedKeys(t, PER_CRITERION_TOOL_TURN_RECORDS);

    expect(selectTurns([t], perCriterionJudged, { ...opts, recordNameOf: perCriterionRecordName }).selected).toEqual([]);
    expect(selectTurns([t], perCriterionJudged, opts).selected).toEqual([t]);
  });

  it('takes the oldest pending turns, whatever order they were discovered in', () => {
    const [t3, t1, t2] = ['3', '1', '2'].map(id => turn(id)) as [Turn, Turn, Turn];

    expect(selectTurns([t3, t1, t2], new Set(), { ...opts, limit: 2 }).selected).toEqual([t1, t2]);
  });

  it('breaks a timestamp tie by session id', () => {
    const b = turn('1', { sessionId: 'sess-b' });
    const a = turn('1', { sessionId: 'sess-a' });

    expect(selectTurns([b, a], new Set(), opts).selected).toEqual([a, b]);
  });
});

describe('turnSkip', () => {
  it('leaves out a turn no judge should score, unless it was judged already', () => {
    const t = turn('1', { skipReason: 'slash_command' });
    expect(turnSkip(t, new Set(), opts)).toBe('unjudgeable');
    expect(selectTurns([t], new Set(), opts)).toMatchObject({ selected: [], unjudgeable: 1, pending: 0 });
    expect(turnSkip(t, judged(t), opts)).toBe('judged');
  });

  it('withholds a turn stamped for an unmapped account', () => {
    expect(turnSkip(turn('1', { identityKeyRef: null }), new Set(), opts)).toBe('withheld');
  });

  it('holds a turn whose account key is not in the environment', () => {
    const t = turn('1', { identityKeyRef: 'OBTOOL_API_KEY_ABSENT' });

    expect(turnSkip(t, new Set(), opts)).toBe('held-for-key');
    expect(selectTurns([t], new Set(), opts).heldForKey).toEqual({ OBTOOL_API_KEY_ABSENT: 1 });
  });

  it('holds an unstamped turn when the webhook secret is missing, since the webhook is its route', () => {
    const { identityKeyRef: _unstamped, ...t } = turn('1');

    expect(selectTurns([t], new Set(), { ...opts, env: {} }).heldForKey).toEqual({ [WEBHOOK_SECRET_ENV]: 1 });
  });

  it('selects an unstamped turn when the webhook secret is present', () => {
    const { identityKeyRef: _unstamped, ...t } = turn('1');

    expect(turnSkip(t, new Set(), opts)).toBeUndefined();
  });

  it('reports a judged turn as judged even when it is also undeliverable', () => {
    const t = turn('1', { identityKeyRef: null });

    expect(turnSkip(t, judged(t), opts)).toBe('judged');
  });
});
