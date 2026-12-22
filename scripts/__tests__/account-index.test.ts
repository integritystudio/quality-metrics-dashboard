import { describe, it, expect, afterEach } from 'vitest';

import { indexSpanRecords, turnAccount, turnSpan, turnStamps, type AccountIndex } from '../account-index.js';
import { anchorTurns, turnSourceFields, type Turn } from '../judge-turns.js';
import { EVALUATION_RESULT_EVENT } from 'observability-toolkit-judge-provider/evaluation-record';
import { toOTelRecord, type EvalRecord } from '../eval-record.js';
import type { TraceSpan } from '../derive-evaluations.js';
import { deriveEvaluationLatency, setSpanAccounts } from '../derive-rule-metrics.js';
import { mapRecord, routeRecord } from '../evaluation-delivery.js';
import { GENAI_EVALUATION_ATTRIBUTES, GENAI_RESPONSE_ATTRIBUTES } from '../../../src/lib/otel/genai-attributes.js';
import { SESSION_ATTRIBUTES } from '../../../src/lib/otel/constants-otel.js';
import { NANOSECONDS_PER_MILLISECOND, TIME_MS } from '../../../src/lib/core/units.js';
import { defined } from '../../src/__tests__/support/defined.js';

// TKR8 Phase 1: evaluations carry the account of what they score, and delivery
// routes on that stamp instead of joining by trace and time. Phase 2: they also
// name the span they score, and delivery can route by that span's stamp.

const HOME_REF = 'OBTOOL_API_KEY';
const GMAIL_REF = 'OBTOOL_API_KEY_ALYSHIA_LEDLIE';
const SESSION = 's1';

/** Epoch ms for a time on the fixture day. */
const at = (hhmm: string): number => Date.parse(`2026-09-23T${hhmm}:00.000Z`);
const hrTime = (ms: number): [number, number] => [Math.floor(ms / TIME_MS.SECOND), (ms % TIME_MS.SECOND) * NANOSECONDS_PER_MILLISECOND];

type SpanFixture = { spanId: string; traceId: string; atMs: number; ref?: string | null; sessionId?: string }

const spanLine = ({ spanId, traceId, atMs, ref, sessionId = SESSION }: SpanFixture): string => JSON.stringify({
  traceId,
  spanId,
  startTime: hrTime(atMs),
  attributes: { [SESSION_ATTRIBUTES.ID]: sessionId },
  ...(ref === undefined ? {} : { identityKeyRef: ref }),
});

describe('TKR8 Phase 1 — account stamps on evaluations', () => {
  afterEach(() => {
    setSpanAccounts(new Map());
  });

  const index = (spans: SpanFixture[]): AccountIndex => indexSpanRecords(spans.map(span => JSON.parse(spanLine(span)) as unknown));

  /** A session that ran `/login` between two turns, both on one trace id. */
  const switchedSession = (): AccountIndex => index([
    { spanId: 'a1', traceId: 't1', atMs: at('10:00'), ref: HOME_REF },
    { spanId: 'a2', traceId: 't1', atMs: at('10:01'), ref: HOME_REF },
    { spanId: 'b1', traceId: 't1', atMs: at('11:00'), ref: GMAIL_REF },
  ]);

  describe('turnAccount', () => {
    it("takes the first stamped span inside the turn's window", () => {
      const idx = switchedSession();
      expect(turnAccount(idx, SESSION, at('09:59'), at('10:59'))).toBe(HOME_REF);
      expect(turnAccount(idx, SESSION, at('10:59'))).toBe(GMAIL_REF);
    });

    it('is undefined when no stamped span falls in the window', () => {
      const idx = switchedSession();
      expect(turnAccount(idx, SESSION, at('10:30'), at('10:45'))).toBeUndefined();
      expect(turnAccount(idx, 'other-session', at('09:00'))).toBeUndefined();
      expect(turnAccount(idx, SESSION, Number.NaN)).toBeUndefined();
    });

    it('keeps a null stamp, which means an unmapped account', () => {
      const idx = index([{ spanId: 'n1', traceId: 't1', atMs: at('10:00'), ref: null }]);
      expect(turnAccount(idx, SESSION, at('09:59'))).toBeNull();
    });

    it('ignores unstamped spans', () => {
      const idx = index([
        { spanId: 'u1', traceId: 't1', atMs: at('10:00') },
        { spanId: 'a1', traceId: 't1', atMs: at('10:05'), ref: HOME_REF },
      ]);
      expect(turnAccount(idx, SESSION, at('09:59'))).toBe(HOME_REF);
      expect(idx.bySpan.has('u1')).toBe(false);
    });
  });

  describe('turnSpan', () => {
    it('orders spans that started in the same millisecond by span id, whatever order they were read in', () => {
      const tied = [
        { spanId: 'b-span', traceId: 't-b', atMs: at('10:00'), ref: GMAIL_REF },
        { spanId: 'a-span', traceId: 't-a', atMs: at('10:00'), ref: HOME_REF },
      ];
      for (const spans of [tied, tied.toReversed()]) {
        expect(turnSpan(index(spans), SESSION, at('09:59'))).toEqual({ spanId: 'a-span', traceId: 't-a' });
        expect(turnAccount(index(spans), SESSION, at('09:59'))).toBe(HOME_REF);
      }
    });

    it("returns the first span in the turn's window, stamped or not", () => {
      const idx = index([
        { spanId: 'u1', traceId: 't-turn1', atMs: at('10:00') },
        { spanId: 'a1', traceId: 't-turn1', atMs: at('10:05'), ref: HOME_REF },
        { spanId: 'b1', traceId: 't-turn2', atMs: at('11:00'), ref: GMAIL_REF },
      ]);
      expect(turnSpan(idx, SESSION, at('09:59'), at('10:59'))).toEqual({ spanId: 'u1', traceId: 't-turn1' });
      expect(turnSpan(idx, SESSION, at('10:59'))).toEqual({ spanId: 'b1', traceId: 't-turn2' });
      expect(turnSpan(idx, SESSION, at('11:30'))).toBeUndefined();
    });
  });

  describe('judge: anchorTurns', () => {
    const turn = (timestamp: string, extra: Partial<Turn> = {}): Turn => ({
      sessionId: SESSION, traceId: '', timestamp, userText: 'q', assistantText: 'a', toolResults: [], ...extra,
    });

    it('stamps each turn with its own account across a /login', () => {
      const turns = [turn('2026-09-23T11:00:00.000Z'), turn('2026-09-23T09:59:59.000Z')];
      anchorTurns(turns, switchedSession());
      expect(turns.map((t) => t.identityKeyRef)).toEqual([GMAIL_REF, HOME_REF]);
    });

    it("gives each turn its own trace and span rather than the transcript's shared trace", () => {
      const idx = index([
        { spanId: 's-a', traceId: 't-prompt1', atMs: at('10:00'), ref: HOME_REF },
        { spanId: 's-b', traceId: 't-prompt2', atMs: at('11:00'), ref: HOME_REF },
      ]);
      const turns = [turn('2026-09-23T09:59:59.000Z'), turn('2026-09-23T10:59:59.000Z')];
      anchorTurns(turns, idx);
      expect(turns.map((t) => [t.traceId, t.spanId])).toEqual([['t-prompt1', 's-a'], ['t-prompt2', 's-b']]);
    });

    it('marks a turn whose window holds two accounts as ambiguous, keeping the first for its evaluations', () => {
      const turns = [turn('2026-09-23T09:59:59.000Z')];
      anchorTurns(turns, switchedSession());
      expect(turnStamps(switchedSession(), SESSION, at('09:59'))).toEqual([HOME_REF, GMAIL_REF]);
      expect(turns[0]).toMatchObject({ identityKeyRef: HOME_REF, accountStamps: [HOME_REF, GMAIL_REF] });
    });

    it('leaves out an account signed in after the turn went idle, before any next turn', () => {
      const turns = [turn('2026-09-23T09:59:59.000Z', { accountWindowEnd: '2026-09-23T10:30:00.000Z' })];
      anchorTurns(turns, switchedSession());
      expect(turns[0]).toMatchObject({ identityKeyRef: HOME_REF, accountStamps: [HOME_REF] });
    });

    it('still marks a turn ambiguous when the account changed while it was running', () => {
      const turns = [turn('2026-09-23T09:59:59.000Z', { accountWindowEnd: '2026-09-23T12:00:00.000Z' })];
      anchorTurns(turns, switchedSession());
      expect(turns[0]?.accountStamps).toEqual([HOME_REF, GMAIL_REF]);
    });

    it("ends a turn at the next one's start when its own end is later", () => {
      const turns = [
        turn('2026-09-23T09:59:59.000Z', { accountWindowEnd: '2026-09-23T12:00:00.000Z' }),
        turn('2026-09-23T10:59:59.000Z'),
      ];
      anchorTurns(turns, switchedSession());
      expect(turns.map((t) => t.accountStamps)).toEqual([[HOME_REF], [GMAIL_REF]]);
    });

    it('sees an account signed in before the reply, though a queued prompt is dated before it', () => {
      const queued = turn('2026-09-23T10:30:00.000Z');
      const running = turn('2026-09-23T09:59:59.000Z', { accountWindowEnd: '2026-09-23T11:05:00.000Z', accountWindowFloor: '2026-09-23T11:05:00.000Z' });
      anchorTurns([running, queued], switchedSession());
      expect(running.accountStamps).toEqual([HOME_REF, GMAIL_REF]);
    });

    describe('tool results carried from before the prompt', () => {
      const CARRIED = 'from the previous turn';
      const OWN = 'its own';
      const PROMPT_AFTER_LOGIN = '2026-09-23T10:59:59.000Z';
      const anchored = (timestamp: string, window?: { from: string; until: string }): Turn => {
        const t = turn(timestamp, { toolResults: [CARRIED, OWN], carriedTools: { ...(window && { window }), own: { toolResults: [OWN], toolParts: [] } } });
        anchorTurns([t], switchedSession());
        return t;
      };
      const underHome = { from: '2026-09-23T10:00:00.000Z', until: '2026-09-23T10:02:00.000Z' };

      it('are dropped when they ran under another account than the turn', () => {
        expect(anchored(PROMPT_AFTER_LOGIN, underHome)).toMatchObject({ identityKeyRef: GMAIL_REF, toolResults: [OWN], toolParts: [] });
      });

      it('are kept when they ran under the turn\'s account', () => {
        expect(anchored(PROMPT_AFTER_LOGIN, { from: '2026-09-23T11:00:00.000Z', until: '2026-09-23T11:01:00.000Z' }).toolResults).toEqual([CARRIED, OWN]);
      });

      it('are dropped when they began before the first span the index covers', () => {
        const t = turn(PROMPT_AFTER_LOGIN, {
          toolResults: [CARRIED, OWN],
          carriedTools: { window: { from: '2026-09-22T23:58:00.000Z', until: '2026-09-23T11:01:00.000Z' }, own: { toolResults: [OWN], toolParts: [] } },
        });
        const onlyLater = index([{ spanId: 'b1', traceId: 't1', atMs: at('11:00'), ref: GMAIL_REF }]);
        anchorTurns([t], { ...onlyLater, coversFromMs: at('00:00') });
        expect(t.toolResults).toEqual([OWN]);
      });

      it.each([
        ['the account changed while they ran', { from: underHome.from, until: '2026-09-23T11:01:00.000Z' }],
        ['no stamped span covers them', { from: '2026-09-23T08:00:00.000Z', until: '2026-09-23T08:01:00.000Z' }],
        ['it is not known when they ran', undefined],
      ])('are dropped when %s', (_kind, window) => {
        expect(anchored(PROMPT_AFTER_LOGIN, window).toolResults).toEqual([OWN]);
      });
    });

    it('counts an unmapped stamp as an account of its own, and ignores unstamped spans', () => {
      const idx = index([
        { spanId: 'u1', traceId: 't1', atMs: at('10:00') },
        { spanId: 'a1', traceId: 't1', atMs: at('10:01'), ref: HOME_REF },
        { spanId: 'n1', traceId: 't1', atMs: at('10:02'), ref: null },
      ]);
      expect(turnStamps(idx, SESSION, at('09:59'))).toEqual([HOME_REF, null]);
      const single = [turn('2026-09-23T09:59:59.000Z')];
      anchorTurns(single, index([{ spanId: 'u1', traceId: 't1', atMs: at('10:00') }, { spanId: 'a1', traceId: 't1', atMs: at('10:01'), ref: HOME_REF }]));
      expect(single[0]?.accountStamps).toEqual([HOME_REF]);
    });

    it('leaves a turn with no covering span unanchored', () => {
      const t = turn('2026-09-23T12:30:00.000Z');
      anchorTurns([t], switchedSession());
      expect(t).not.toHaveProperty('identityKeyRef');
      expect(t).not.toHaveProperty('spanId');
      expect(t.traceId).toBe('');
    });

    it('links a record by span and by response id, each when known', () => {
      expect(turnSourceFields(turn('x', { spanId: 's-a', responseId: 'msg_1', identityKeyRef: HOME_REF })))
        .toEqual({ spanId: 's-a', responseId: 'msg_1', identityKeyRef: HOME_REF });
      expect(turnSourceFields(turn('x', { responseId: 'msg_1' }))).toEqual({ responseId: 'msg_1' });
    });
  });

  describe('toOTelRecord', () => {
    const record = (extra: Partial<EvalRecord>): EvalRecord => ({
      timestamp: '2026-09-23T10:00:00.000Z', evaluationName: 'relevance', scoreValue: 0.8, explanation: 'x',
      evaluator: 'dashboard:judge-evaluations', evaluatorKind: 'llm', cohort: 'normal', traceId: 't1', sessionId: SESSION,
      ...extra,
    });

    it('writes span id then stamp as the last record fields, neither as an attribute', () => {
      const LAST_FIELDS = ['spanId', 'identityKeyRef'];
      const out = toOTelRecord(record({ spanId: 's-a', identityKeyRef: GMAIL_REF })) as Record<string, unknown>;
      expect(Object.keys(out).slice(-LAST_FIELDS.length)).toEqual(LAST_FIELDS);
      expect(out.identityKeyRef).toBe(GMAIL_REF);
      expect(out.attributes).not.toHaveProperty('identityKeyRef');
      expect(out.attributes).not.toHaveProperty('spanId');
    });

    it('writes the response id as the semconv attribute', () => {
      const out = toOTelRecord(record({ responseId: 'msg_1' })) as { attributes: Record<string, unknown> };
      expect(out.attributes[GENAI_RESPONSE_ATTRIBUTES.ID]).toBe('msg_1');
    });

    it('writes a null stamp and omits an absent one', () => {
      expect(toOTelRecord(record({ identityKeyRef: null }))).toHaveProperty('identityKeyRef', null);
      expect(toOTelRecord(record({}))).not.toHaveProperty('identityKeyRef');
    });
  });

  describe('derive: span stamps', () => {
    const SPAN_START_SEC = 1707400000;
    const measurable = (spanId: string): TraceSpan => ({
      traceId: 't1', spanId, name: 'hook:session-start', startTime: [SPAN_START_SEC, 0], duration: [1, 0],
      attributes: { [SESSION_ATTRIBUTES.ID]: SESSION },
    });

    it("copies the scored span's stamp and leaves an unstamped span's record unstamped", () => {
      setSpanAccounts(new Map([['stamped', GMAIL_REF]]));
      expect(defined(deriveEvaluationLatency(measurable('stamped'))).identityKeyRef).toBe(GMAIL_REF);
      expect(deriveEvaluationLatency(measurable('bare'))).not.toHaveProperty('identityKeyRef');
    });

    it('names the span it scores', () => {
      expect(defined(deriveEvaluationLatency(measurable('scored'))).spanId).toBe('scored');
    });
  });

  describe('indexSpanRecords', () => {
    it('skips a record that is not an object, rather than failing the whole index', () => {
      const idx = indexSpanRecords(['identityKeyRef', JSON.parse(spanLine({ spanId: 'a1', traceId: 't1', atMs: at('10:00'), ref: GMAIL_REF })) as unknown]);
      expect(idx.bySpan.get('a1')).toBe(GMAIL_REF);
    });
  });

  describe('delivery', () => {
    const evalLine = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      timestamp: '2026-09-23T11:30:00.000Z',
      name: EVALUATION_RESULT_EVENT,
      attributes: { [GENAI_EVALUATION_ATTRIBUTES.NAME]: 'relevance', [GENAI_EVALUATION_ATTRIBUTES.SCORE_VALUE]: 0.8 },
      traceId: 't1',
      ...extra,
    });
    it("reads the record's stamp for routing but never puts it in the shipped payload", () => {
      const mapped = mapRecord(evalLine({ identityKeyRef: GMAIL_REF }));
      expect(mapped.accountRef).toBe(GMAIL_REF);
      expect(JSON.stringify(mapped.payload)).not.toContain(GMAIL_REF);
    });

    it('routes on the stamp regardless of what any join index would say (TKR9: join removed)', () => {
      // A stamped record routes to its own stamp. An unstamped record with no
      // spanId falls through to the webhook — the time-based join was removed
      // once join=0 held across all pipeline runs (TKR9, 2026-10-01).
      const idx = switchedSession();
      const stamped = mapRecord(evalLine({ identityKeyRef: HOME_REF }));
      expect(routeRecord(stamped, idx)).toEqual({ route: { kind: 'keyed', ref: HOME_REF }, basis: 'stamp' });
      const unstamped = mapRecord(evalLine());
      expect(routeRecord(unstamped, idx)).toEqual({ route: { kind: 'webhook' }, basis: 'join' });
    });

    it("routes an unstamped record by its span's stamp before any join", () => {
      // Span a1 is home's; the time join would say gmail (evaluated 11:30).
      const idx = switchedSession();
      const bySpan = mapRecord(evalLine({ spanId: 'a1' }));
      expect(routeRecord(bySpan, idx)).toEqual({ route: { kind: 'keyed', ref: HOME_REF }, basis: 'span' });
      const unknownSpan = mapRecord(evalLine({ spanId: 'not-indexed' }));
      expect(routeRecord(unknownSpan, idx).basis).toBe('join');
    });

    it('forwards the response id as the payload field, not in metadata', () => {
      const mapped = mapRecord(evalLine({
        attributes: { [GENAI_EVALUATION_ATTRIBUTES.NAME]: 'relevance', [GENAI_EVALUATION_ATTRIBUTES.SCORE_VALUE]: 0.8, [GENAI_RESPONSE_ATTRIBUTES.ID]: 'msg_1' },
      }));
      expect(defined(mapped.payload).responseId).toBe('msg_1');
      expect(defined(mapped.payload).metadata).not.toHaveProperty('responseId');
    });

    it('withholds a record stamped with an unmapped account', () => {
      const mapped = mapRecord(evalLine({ identityKeyRef: null }));
      expect(routeRecord(mapped, switchedSession())).toEqual({ route: { kind: 'withheld' }, basis: 'stamp' });
    });
  });
});
