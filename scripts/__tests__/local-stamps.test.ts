import { describe, expect, it } from 'vitest';
import { indexSpanRecords, turnStamps, type AccountIndex } from '../account-index.js';
import { withLocalStamps } from '../local-stamps.js';
import { TIME_MS } from '../../../src/lib/core/units.js';
import { SESSION_ATTRIBUTES } from '../../../src/lib/otel/constants-otel.js';

const SESSION = 's1';
const HOME_REF = 'OBTOOL_API_KEY_HOME';
const WORK_REF = 'OBTOOL_API_KEY_WORK';
const HOME = { account: 'claude-code:home', org: 'org-home' };
const WORK = { account: 'claude-code:work', org: 'org-work' };
const FROM_MS = Date.parse('2026-12-20T10:00:00.000Z');

const span = (spanId: string, seconds: number, identityKeyRef?: unknown, sessionId = SESSION): object => ({
  spanId,
  traceId: 't1',
  startTime: [FROM_MS / TIME_MS.SECOND + seconds, 0],
  attributes: { [SESSION_ATTRIBUTES.ID]: sessionId },
  ...(identityKeyRef !== undefined && { identityKeyRef }),
});
const stampsOf = (index: AccountIndex): unknown => turnStamps(index, SESSION, FROM_MS);

describe('withLocalStamps', () => {
  it('shows an account whose key is not here, so a turn that ran through a login holds two', () => {
    const cloud = indexSpanRecords([span('w1', 2, WORK_REF)]);

    expect(stampsOf(cloud)).toEqual([WORK_REF]);
    expect(stampsOf(withLocalStamps(cloud, [span('h1', 1, HOME), span('w1', 2, WORK)]))).toEqual([null, WORK_REF]);
  });

  it('reads an account with no binding as unmapped, whatever key its span was read back under', () => {
    const cloud = indexSpanRecords([span('u1', 1, WORK_REF)]);

    expect(stampsOf(withLocalStamps(cloud, [span('u1', 1, 'unbound')]))).toEqual([null]);
  });

  it('names a span the cloud does not hold yet by the key its org was read back under', () => {
    const cloud = indexSpanRecords([span('h1', 1, HOME_REF)]);

    expect(stampsOf(withLocalStamps(cloud, [span('h1', 1, HOME), span('h2', 2, HOME)]))).toEqual([HOME_REF]);
  });

  it('reads a stamp whose org could not be resolved by its account', () => {
    const cloud = indexSpanRecords([span('h1', 1, HOME_REF)]);

    expect(stampsOf(withLocalStamps(cloud, [span('h1', 1, HOME), span('h2', 2, { account: HOME.account, unresolved: true })]))).toEqual([HOME_REF]);
  });

  it('names no key for an org read back under two', () => {
    const cloud = indexSpanRecords([span('h1', 1, HOME_REF), span('h2', 2, WORK_REF)]);

    expect(stampsOf(withLocalStamps(cloud, [span('h1', 1, HOME), span('h2', 2, HOME)]))).toEqual([null]);
  });

  it('keeps a legacy key name, the cloud\'s word for spans not stamped here, and only the cloud\'s sessions', () => {
    const cloud = indexSpanRecords([span('w1', 1, WORK_REF), span('h1', 2, HOME_REF)]);
    const merged = withLocalStamps(cloud, [span('h1', 2, HOME_REF), span('w1', 1), span('x1', 1, HOME, 'other')]);

    expect(stampsOf(merged)).toEqual([WORK_REF, HOME_REF]);
    expect([...merged.sessionSpans.keys()]).toEqual([SESSION]);
  });
});
