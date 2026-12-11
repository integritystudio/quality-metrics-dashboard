/**
 * Cloud discovery for `judge-evaluations` (cloud-read migration
 * Phase 4); `judge-agreement` samples from the same sessions
 * (`discoverCloudSessions`). Which sessions to judge, which account each turn ran under,
 * which turns are already scored and the turn text itself all come from obtool-api.
 *
 * - **Sessions and anchoring**: `/v1/traces` over the scope, one query per
 *   account key (`loadCloudSpans`, derive's cloud reader). Every span is
 *   stamped with the account whose key read it, and the spans are indexed
 *   exactly as local trace files are, so `anchorTurns` runs unchanged. The
 *   session list is the set of sessions those spans name; `/v1/sessions` is
 *   built from the same spans, so a second read would add nothing.
 * - **Turn text**: the redacted turns `ship-turn-content` posted, read back
 *   from `/v1/turns` (`turnsFromCloud`). The judge opens no transcript.
 * - **Transcripts**: only for `ship-turn-content`, `judge-agreement` and
 *   `judge-quality-eval`, found by session id under `TRANSCRIPT_DIRS`
 *   (`discoverCloudSessions`, `transcriptsForSessions`).
 * - **Already judged**: `/v1/evaluations` rows from the judge's two producers,
 *   one query per account and producer, keyed like `judgedByKey`. This
 *   is the cloud's record of what reached the dashboard, so a turn judged
 *   locally but never delivered is judged again, and this time posted.
 */

import type { EvaluationResult } from '../../src/backends/index.js';
import type { CloudTurn } from '../../src/backends/cloud.js';
import type { TurnContentRecord } from '../../src/lib/validation/api-schemas.js';
import { IDENTITY_KEY_REF_FIELD, indexSpanRecords, type AccountIndex } from './account-index.js';
import { dateScopeBounds, loadCloudSpans, queryEachAccount, type LoadedSpans } from './cloud-trace-source.js';
import { msToNs, nsToMs } from './hrt.js';
import { toDateOnly } from '../src/api/api-constants.js';
import { CONSOLIDATED_PRODUCER } from './judge-consolidated.js';
import { PRODUCER } from './eval-record.js';
import { turnKeyOf, addJudgedKey } from './judge-dedup.js';
import { type Turn } from './judge-turns.js';
import { TRANSCRIPT_DIRS, scanTranscriptDirs, type TranscriptInfo } from './transcript-turns.js';

/**
 * The hook-side T2 judge in `~/.claude` (`hooks/lib/quality/quality-evaluator.ts`). Its records are
 * timestamped at the judged turn's prompt and carry the judge model, so they key like this judge's.
 */
const HOOK_JUDGE_PRODUCER = 'hook:stop-quality-evaluation';

/** Every producer whose judge rows count as already judged: this judge per-criterion and consolidated, and the hook judge. */
const JUDGE_PRODUCERS = [PRODUCER, CONSOLIDATED_PRODUCER, HOOK_JUDGE_PRODUCER] as const;

/** Upper bound on shipped turns read per account; a week holds ~2,000. */
const CLOUD_TURN_LIMIT = 50_000;

/** Upper bound on evaluation rows held per account and producer; a run writes ~500. */
const CLOUD_EVALUATION_LIMIT = 200_000;

const CLI_PREFIX = '[judge:cloud]';
/** Pre-EVAL-WEBHOOK-EVENT-TIME rows kept the client's event time here; their timestamp is receipt time. */
const LEGACY_EVENT_TIME_ATTR = 'evaluatedAtMs';

export type CloudJudgeDiscovery = {
  /** Built from the cloud spans; anchors turns and routes their posts. */
  accounts: AccountIndex;
  /** The dedup key (`addJudgedKey`) for every turn and criterion the cloud holds a judge row for. */
  existingKeys: Set<string>;
}

/**
 * The span dates to read for turns on `dates`: those dates plus the day after
 * the last, when it has started. A turn's spans follow it, so a turn late on
 * the last day can be anchored only by spans past midnight.
 */
export function spanScopeDates(dates: ReadonlySet<string>, nowMs: number): Set<string> {
  const { toMs } = dateScopeBounds(dates);
  const nextDayMs = toMs + 1;
  const spanDates = new Set(dates);
  if (nextDayMs <= nowMs) spanDates.add(toDateOnly(new Date(nextDayMs)));
  return spanDates;
}

/** Index cloud spans as local trace files are indexed, each stamped with the account that read it. */
export function indexCloudSpans(loaded: LoadedSpans): AccountIndex {
  return indexSpanRecords(loaded.spans.map((span) => {
    const ref = loaded.accounts.get(span.spanId);
    return ref === undefined ? span : { ...span, [IDENTITY_KEY_REF_FIELD]: ref };
  }));
}

/** When the scored turn happened: the row's event time, or the legacy attribute on a receipt-time row. */
function evaluationEventMs(row: EvaluationResult): number {
  const legacy = row.attributes?.[LEGACY_EVENT_TIME_ATTR];
  return typeof legacy === 'number' ? legacy : nsToMs(row.timestamp);
}

/** Dedup keys in `judgedByKey`'s shape; a row without a session scores no transcript turn. */
export function judgedKeys(rows: Iterable<EvaluationResult>): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    if (!row.sessionId) continue;
    const turnKey = turnKeyOf(evaluationEventMs(row));
    addJudgedKey(keys, { sessionId: row.sessionId, evaluationName: row.evaluationName, turnKey, judgeModel: row.judgeModel, cohort: row.cohort });
  }
  return keys;
}

/** The transcripts of `sessionIds` found under `dirs`, and how many sessions had none. */
export function transcriptsForSessions(
  sessionIds: Iterable<string>,
  dirs: readonly string[] = TRANSCRIPT_DIRS,
): { transcripts: TranscriptInfo[]; missing: number } {
  const byId = new Map(scanTranscriptDirs(dirs).map((t) => [t.sessionId, t]));
  const transcripts: TranscriptInfo[] = [];
  let missing = 0;
  for (const id of sessionIds) {
    const transcript = byId.get(id);
    if (transcript) transcripts.push(transcript);
    else missing++;
  }
  return { transcripts, missing };
}

/** Judge rows from every account in `env` whose event time can fall on or after `fromMs`. */
async function loadJudgedRows(fromMs: number, env: NodeJS.ProcessEnv): Promise<EvaluationResult[]> {
  const rows: EvaluationResult[] = [];
  for (const evaluator of JUDGE_PRODUCERS) {
    // eslint-disable-next-line no-await-in-loop -- each producer is itself a multi-account sweep; they run one at a time
    const perAccount = await queryEachAccount(
      env,
      { limit: CLOUD_EVALUATION_LIMIT, rows: `${evaluator} rows`, truncates: 'the dedup set', logPrefix: CLI_PREFIX },
      // No end bound: a receipt-time row is dated after its turn, never before.
      async (backend) => backend.queryEvaluations({ source: 'table', evaluator, startDate: msToNs(fromMs), limit: CLOUD_EVALUATION_LIMIT }),
    );
    // Element by element: spreading a 200k-row page into push() overflows the call stack.
    for (const { rows: found } of perAccount) for (const row of found) rows.push(row);
  }
  return rows;
}

export type CloudSessions = {
  /** Built from the cloud spans; anchors turns and routes their posts. */
  accounts: AccountIndex;
  transcripts: TranscriptInfo[];
  /** Sessions the cloud names that have no transcript here. */
  missing: number;
}

/** The account index built from the cloud's spans for turns on `dates`. */
async function loadCloudAccounts(dates: ReadonlySet<string>, env: NodeJS.ProcessEnv, nowMs: number): Promise<AccountIndex> {
  return indexCloudSpans(await loadCloudSpans(spanScopeDates(dates, nowMs), env, CLI_PREFIX));
}

/** The sessions the cloud's spans name for turns on `dates`, and their transcripts on this machine. */
export async function discoverCloudSessions(
  dates: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): Promise<CloudSessions> {
  const accounts = await loadCloudAccounts(dates, env, nowMs);
  return { accounts, ...transcriptsForSessions(accounts.sessionSpans.keys()) };
}

/** Discover the sessions, accounts and judged turns for turns on `dates`. */
export async function discoverFromCloud(
  dates: ReadonlySet<string>,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): Promise<CloudJudgeDiscovery> {
  const accounts = await loadCloudAccounts(dates, env, nowMs);
  const existingKeys = judgedKeys(await loadJudgedRows(dateScopeBounds(dates).fromMs, env));
  console.log(`${CLI_PREFIX} sessions=${accounts.sessionSpans.size} judgedKeys=${existingKeys.size}`);
  return { accounts, existingKeys };
}

/**
 * A shipped turn as the judge reads it. Account and span are left for
 * `anchorTurns`, exactly as for a turn read from a transcript.
 */
export function turnFromRecord(record: TurnContentRecord): Turn {
  return {
    sessionId: record.sessionId,
    traceId: record.traceId ?? '',
    timestamp: record.timestamp,
    userText: record.userText,
    assistantText: record.assistantText,
    toolResults: record.toolContext,
    ...(record.toolParts && record.toolParts.length > 0 && { toolParts: record.toolParts }),
    ...(record.responseId && { responseId: record.responseId }),
  };
}

/** Turns from shipped rows, one per turn key, and how many rows had lost their text. */
export function turnsFromCloudRows(rows: Iterable<CloudTurn>): { turns: Turn[]; withoutContent: number } {
  const byKey = new Map<string, Turn>();
  let withoutContent = 0;
  for (const row of rows) {
    if (row.content === null) { withoutContent++; continue; }
    if (!byKey.has(row.turnKey)) byKey.set(row.turnKey, turnFromRecord(row.content));
  }
  return { turns: [...byKey.values()], withoutContent };
}

/**
 * The redacted turns every account's org holds for `dates` (`GET /v1/turns`),
 * shipped by `ship-turn-content`: the judge's only source of turn text.
 */
export async function turnsFromCloud(dates: ReadonlySet<string>, env: NodeJS.ProcessEnv = process.env): Promise<Turn[]> {
  const { fromMs, toMs } = dateScopeBounds(dates);
  const perAccount = await queryEachAccount(
    env,
    { limit: CLOUD_TURN_LIMIT, rows: 'shipped turns', truncates: 'the turn set', logPrefix: CLI_PREFIX },
    async (backend) => backend.queryTurns({ startDate: msToNs(fromMs), endDate: msToNs(toMs), limit: CLOUD_TURN_LIMIT }),
  );
  const { turns, withoutContent } = turnsFromCloudRows(perAccount.flatMap(({ rows }) => rows));
  console.log(`${CLI_PREFIX} shippedTurns=${turns.length} withoutContent=${withoutContent}`);
  return turns;
}
