/**
 * The account stamps the hooks wrote on this machine, laid over the cloud's.
 *
 * The cloud index names an account by the key that read a span back, so an
 * account with no key here leaves no trace in it, and a span shipped under a
 * fallback key reads as that key's. The hooks' own `identityKeyRef` has neither
 * gap. `ship-turn-content` needs it before it picks the org a turn's text goes to.
 */

import {
  byStartThenSpanId,
  IDENTITY_KEY_REF_FIELD,
  IDENTITY_KEY_REF_PATTERN,
  readSpanRecord,
  type AccountIndex,
  type AccountRef,
  type SessionSpan,
} from './account-index.js';
import { hrtToMs } from './hrt.js';
import { pushTo } from './collections.js';

/** A stamp as the hooks write it now; older ones are a key name, `unbound` or null. */
type AccountStamp = { account?: unknown; org?: unknown };

type LocalSpan = SessionSpan & { spanId: string; sessionId: string; stamp: unknown };

/** What a stamp names, most specific first: its org, then its account. Empty for one that names none. */
function namesOf(stamp: unknown): string[] {
  if (typeof stamp !== 'object' || stamp === null) return [];
  const { org, account } = stamp as AccountStamp;
  return [org, account].filter((name): name is string => typeof name === 'string' && name !== '');
}

function localSpans(records: Iterable<unknown>, sessions: ReadonlySet<string>): LocalSpan[] {
  const spans: LocalSpan[] = [];
  for (const record of records) {
    const span = readSpanRecord(record);
    if (!span?.sessionId || !span.spanId || !span.startTime || span.stamp === undefined || !sessions.has(span.sessionId)) continue;
    const { spanId, traceId, sessionId } = span;
    spans.push({ spanId, traceId, sessionId, atMs: hrtToMs(span.startTime), ref: undefined, stamp: (record as Record<string, unknown>)[IDENTITY_KEY_REF_FIELD] });
  }
  return spans;
}

/** The key each org and account name was read back under; null for one read back under several, which names none. */
function learnRefs(spans: readonly LocalSpan[], cloud: AccountIndex): Map<string, AccountRef> {
  const refs = new Map<string, AccountRef>();
  for (const { spanId, stamp } of spans) {
    const ref = cloud.bySpan.get(spanId);
    if (ref === undefined) continue;
    for (const name of namesOf(stamp)) refs.set(name, refs.has(name) && refs.get(name) !== ref ? null : ref);
  }
  return refs;
}

function refOf(stamp: unknown, refs: ReadonlyMap<string, AccountRef>): AccountRef {
  if (typeof stamp === 'string') return IDENTITY_KEY_REF_PATTERN.test(stamp) ? stamp : null;
  const [name] = namesOf(stamp);
  return (name === undefined ? undefined : refs.get(name)) ?? null;
}

/**
 * `cloud` with every span the hooks stamped here under that stamp, those the
 * cloud does not show included. A stamp whose account the cloud never showed is
 * `null`, an unmapped account: it counts as an account of its own, so a turn it
 * shares with another is withheld.
 */
export function withLocalStamps(cloud: AccountIndex, records: Iterable<unknown>): AccountIndex {
  const spans = localSpans(records, new Set(cloud.sessionSpans.keys()));
  const refs = learnRefs(spans, cloud);
  const local = new Map(spans.map((span) => [span.spanId, { ...span, ref: refOf(span.stamp, refs) }]));
  const sessionSpans = new Map<string, SessionSpan[]>();
  for (const [sessionId, known] of cloud.sessionSpans) {
    sessionSpans.set(sessionId, known.filter(({ spanId }) => spanId === undefined || !local.has(spanId)));
  }
  const bySpan = new Map(cloud.bySpan);
  for (const { spanId, traceId, atMs, ref, sessionId } of local.values()) {
    pushTo(sessionSpans, sessionId, { spanId, traceId, atMs, ref });
    bySpan.set(spanId, ref);
  }
  for (const timeline of sessionSpans.values()) timeline.sort(byStartThenSpanId);
  return { ...cloud, sessionSpans, bySpan };
}
