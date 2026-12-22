#!/usr/bin/env tsx
/**
 * Ship redacted judge turns to the cloud (Phase 5 option B,
 * docs/archive/judge-turn-content-cloud.md in the parent repo).
 *
 * Runs where the transcripts are, between derive and the judge in `populate`:
 *   1. discover the sessions the cloud's spans name over the judge's scope,
 *      extract their turns from the transcripts here and anchor each to its
 *      account and span, by the account stamps the hooks wrote here where there
 *      are any (`local-stamps.ts`), else the key that read the span back;
 *   2. skip turns the cloud already holds (`GET /v1/turns`, per account);
 *   3. redact every text field with the R10 rules, withhold any turn whose
 *      redaction is incomplete, and POST the rest, per account, to
 *      `POST /v1/turns` on ingest.
 *
 * Only the turn's account key posts it, so a turn lands in its own org. A turn
 * with no account (unmapped or unanchored) is never sent. Re-sending is safe:
 * ingest keeps the first copy of each turn key.
 *
 * Usage: tsx ship-turn-content.ts [--days=N | --date=YYYY-MM-DD] [--dry-run] [--preview=N] [--plan-out=<file>]
 * `--preview=N` prints, for up to N turns to send, each field redaction changed
 * (redacted text only), and asks obtool-api (`GET /v1/privacy`) for each
 * account's content level, so a user sees what would leave before it does.
 * `--plan-out=<file>` writes one line per turn extracted, those the cloud holds
 * included: its key, account, span, outcome and the digest of the record it
 * would send, never its text. The hooks' plan-only turn stage writes the same
 * lines from the same package, and the two are compared on turn key.
 * Needs OBTOOL_INGEST_URL, OBTOOL_API_URL and the OBTOOL_API_KEY* account keys.
 * OBTOOL_CONTENT_LEVEL=metadata (environment, then settings.json `env`) sends
 * no turns at all: at that level no prompt or model text leaves the machine.
 * OBTOOL_REDACTION_CONFIG may name a JSON file of extra redaction
 * (`customRules`, `pathDenylist`; observability-toolkit-turn-content/record). A file
 * that cannot be read or fails a check stops the run before anything is sent.
 */

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pLimit from 'p-limit';
import { TURNS_PATH, TURN_CONTENT_MAX_BATCH_SIZE, TURN_CONTENT_OPTED_OUT_CODE } from '../../src/lib/core/obtool-contract.js';
import { CONTENT_LEVEL_ENV, CONTENT_LEVEL_POLICIES } from '../../src/lib/privacy/content-level.js';
import { isDisableableCategory, turnAccount, type DisableableRedactionCategory } from 'observability-toolkit-turn-content';
import { fetchPrivacyStatus, readClientContentLevel, readRedactionClientConfigFile } from '../../src/lib/privacy/privacy-status.js';
import type { PrivacyStatus } from '../../src/lib/validation/api-schemas.js';
import { getAccountKey, getApiUrl } from '../../src/lib/core/constants.js';
import { describeUnknown } from '../../src/lib/core/describe-unknown.js';
import { toDateOnly } from '../src/api/api-constants.js';
import { CONTENT_TYPE_HEADER, ContentType } from '../src/lib/http-constants.js';
import { asString } from './account-index.js';
import { dateScopeBounds, queryEachAccount } from './cloud-trace-source.js';
import { readScope, resolveDateScope } from './derive-evaluations.js';
import { formatCounts, INGEST_URL_ENV, INGEST_URL_NOT_SET_MESSAGE, INTER_BATCH_DELAY_MS, postBatch } from './evaluation-delivery.js';
import { discoverCloudSessions, spanScopeDates } from './judge-cloud-source.js';
import { anchorTurns, turnKey, type Turn } from './judge-turns.js';
import { withLocalStamps } from './local-stamps.js';
import { datedJsonlName, traceFileRecords, TRACES_FILE_PREFIX } from './telemetry-files.js';
import { extractTurns } from './transcript-turns.js';
import { msToNs } from './hrt.js';
import { getTelemetryDir } from './evaluation-constants.js';
import { DRY_RUN_FLAG, JUDGE_DEFAULT_DAYS, SHIP_TURNS_EXIT_DISCOVERY_FAILED, SHIP_TURNS_EXIT_POST_FAILED, rejectRemovedFlags } from './pipeline-stages.js';
import { exitOnCliArgError, parseCli, positiveIntArg } from './cli-args.js';
import { runIfMain } from './cli-main.js';
import { increment } from './collections.js';
import { sleep } from './sleep.js';
import { existsOnThisMachine, realPathOnThisMachine } from 'observability-toolkit-turn-content/path-resolution';
import {
  EMPTY_REDACTION_CLIENT_CONFIG,
  REDACTION_CONFIG_ENV,
  toTurnContentRecord,
  type FieldChange,
  type RecordResult,
  type RedactionClientConfig,
  type TurnContentRecord,
  turnRecordDigest,
  type TurnHoldReason,
  type TurnPlanLine,
  type WithholdReason,
} from 'observability-toolkit-turn-content/record';

const CLI_PREFIX = '[ship-turns]';
/** Upper bound on turn rows read back per account; a week holds ~2,000. */
const CLOUD_TURN_LIMIT = 50_000;
/** Transcripts read at once. */
const EXTRACT_CONCURRENCY = 8;

/** The client's own redaction, and the categories each account's org turned off. */
export type ShipmentOptions = {
  config?: RedactionClientConfig;
  disabledByAccount?: ReadonlyMap<string, readonly DisableableRedactionCategory[]>;
};

export type ShipmentPlan = {
  /** Records to POST, by account env var. */
  byAccount: Map<string, TurnContentRecord[]>;
  discovered: number;
  inCloud: number;
  withheld: Record<string, number>;
  /** Turns whose account key is not in this environment, by account. */
  heldForKey: Record<string, number>;
  /** Tool results withheld from records to send because they were read from a denylisted path. */
  deniedPathResults: number;
  /** What redaction changed in each record to send, by turn key; turns it left untouched are absent. */
  changes: Map<string, FieldChange[]>;
};


/** What a run does with a turn, whether or not the cloud holds it already. */
export type TurnDecision =
  | { outcome: WithholdReason | TurnHoldReason }
  | { outcome: 'send'; ref: string; built: Extract<RecordResult, { record: unknown }> };

/**
 * Withhold `turn`, hold it for its account's key, or build the record to send:
 * the account rules first, then the key, then redaction under the account's own
 * disabled categories.
 */
export function decideTurn(
  turn: Turn,
  env: NodeJS.ProcessEnv,
  { config = EMPTY_REDACTION_CLIENT_CONFIG, disabledByAccount = new Map() }: ShipmentOptions = {},
): TurnDecision {
  const shipUnder = turnAccount(turn.accountStamps ?? []);
  if ('withheld' in shipUnder) return { outcome: shipUnder.withheld };
  const ref = shipUnder.account;
  if (getAccountKey(ref, env) === undefined) return { outcome: 'no-key' };
  const disabled = disabledByAccount.get(ref);
  // The transcripts are this machine's, so a call's symlinks are followed here, and a call path that is gone is withheld.
  const built = toTurnContentRecord(turn, { config, resolvePath: realPathOnThisMachine, pathExists: existsOnThisMachine, ...(disabled && { disabled }) });
  return 'withheld' in built ? { outcome: built.withheld } : { outcome: 'send', ref, built };
}

/**
 * Sort turns into what to send and why the rest stay. A turn whose key the
 * cloud already holds for its account is skipped before it is redacted.
 */
export function planShipment(
  turns: readonly Turn[],
  inCloud: ReadonlyMap<string, ReadonlySet<string>>,
  env: NodeJS.ProcessEnv,
  options: ShipmentOptions = {},
): ShipmentPlan {
  const plan: ShipmentPlan = { byAccount: new Map(), discovered: turns.length, inCloud: 0, withheld: {}, heldForKey: {}, deniedPathResults: 0, changes: new Map() };
  for (const turn of turns) {
    const shipUnder = turnAccount(turn.accountStamps ?? []);
    if ('withheld' in shipUnder) { increment(plan.withheld, shipUnder.withheld); continue; }
    const ref = shipUnder.account;
    if (inCloud.get(ref)?.has(turnKey(turn))) { plan.inCloud++; continue; }
    const decision = decideTurn(turn, env, options);
    if (decision.outcome === 'send') addToShipment(plan, ref, decision.built);
    else if (decision.outcome === 'no-key') increment(plan.heldForKey, ref);
    else increment(plan.withheld, decision.outcome);
  }
  return plan;
}

/** A plan line as the CLI writes it: `inCloud` marks a turn the cloud already holds, which the hooks cannot know. */
export type CliPlanLine = TurnPlanLine & { inCloud?: true };

/**
 * One line per turn, in turn key order: what a run would do with it whether or
 * not the cloud holds it, and the digest of the record it would send.
 */
export function planLines(
  turns: readonly Turn[],
  inCloud: ReadonlyMap<string, ReadonlySet<string>>,
  env: NodeJS.ProcessEnv,
  options: ShipmentOptions = {},
): CliPlanLine[] {
  const lines = turns.map((turn): CliPlanLine => {
    const key = turnKey(turn);
    const ref = turn.identityKeyRef;
    const decision = decideTurn(turn, env, options);
    return {
      turnKey: key,
      ...(ref !== undefined && { account: ref }),
      ...(turn.spanId && { spanId: turn.spanId }),
      outcome: decision.outcome,
      ...(decision.outcome === 'send' && { recordDigest: turnRecordDigest(decision.built.record) }),
      ...(typeof ref === 'string' && inCloud.get(ref)?.has(key) && { inCloud: true as const }),
    };
  });
  return lines.toSorted((a, b) => (a.turnKey < b.turnKey ? -1 : Number(a.turnKey > b.turnKey)));
}

/** Writes the plan's lines to a file (`planLines`), for comparison with the hooks' plan-only stage. */
export const PLAN_OUT_FLAG = '--plan-out';

/** The plan's lines as JSONL at `path`. */
function writePlanLines(path: string, lines: readonly CliPlanLine[]): void {
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  console.log(`${CLI_PREFIX} plan-out=${path} lines=${lines.length}`);
}

/** Queue a redacted record under its account, tallying its denied-path results and redaction changes. */
function addToShipment(plan: ShipmentPlan, ref: string, result: Extract<RecordResult, { record: unknown }>): void {
  plan.deniedPathResults += result.deniedPathResults;
  if (result.changes.length > 0) plan.changes.set(result.record.turnKey, result.changes);
  const records = plan.byAccount.get(ref) ?? [];
  records.push(result.record);
  plan.byAccount.set(ref, records);
}

export type SendSummary = {
  sent: number;
  /** Accounts whose org refused content shipping (403 opt-out); their turns are not retried. */
  optedOut: string[];
  failure?: string;
};

/** POST each account's records in batches, with that account's key. Stops at the first failed batch. */
export async function sendPlan(plan: ShipmentPlan, baseUrl: string, env: NodeJS.ProcessEnv): Promise<SendSummary> {
  const summary: SendSummary = { sent: 0, optedOut: [] };
  for (const [ref, records] of plan.byAccount) {
    const apiKey = getAccountKey(ref, env);
    if (apiKey === undefined) continue;
    for (let i = 0; i < records.length; i += TURN_CONTENT_MAX_BATCH_SIZE) {
      const chunk = records.slice(i, i + TURN_CONTENT_MAX_BATCH_SIZE);
      // eslint-disable-next-line no-await-in-loop -- batches are paced and stop at the first failure
      const result = await postBatch({
        url: `${baseUrl}${TURNS_PATH}`,
        headers: { [CONTENT_TYPE_HEADER]: ContentType.Ndjson, Authorization: `Bearer ${apiKey}` },
        body: `${chunk.map((record) => JSON.stringify(record)).join('\n')}\n`,
      });
      if (!result.ok && result.detail.includes(TURN_CONTENT_OPTED_OUT_CODE)) {
        summary.optedOut.push(ref);
        break;
      }
      if (!result.ok) {
        summary.failure = `POST ${TURNS_PATH} for ${ref} failed: ${result.detail}`;
        return summary;
      }
      summary.sent += chunk.length;
      // eslint-disable-next-line no-await-in-loop -- the pacing delay between batches is the point
      await sleep(INTER_BATCH_DELAY_MS);
    }
  }
  return summary;
}

/** The turn keys each account's org already holds for `dates`. */
async function loadCloudTurnKeys(dates: ReadonlySet<string>, env: NodeJS.ProcessEnv): Promise<Map<string, Set<string>>> {
  const { fromMs, toMs } = dateScopeBounds(dates);
  const perAccount = await queryEachAccount(
    env,
    { limit: CLOUD_TURN_LIMIT, rows: 'shipped turns', truncates: 'the already-shipped set', logPrefix: CLI_PREFIX },
    async (backend) => backend.queryTurns({ startDate: msToNs(fromMs), endDate: msToNs(toMs), limit: CLOUD_TURN_LIMIT }),
  );
  return new Map(perAccount.map(({ ref, rows }) => [ref, new Set(rows.map((row) => row.turnKey))]));
}

/**
 * The hooks' span records on this machine for turns on `dates`. A day with no file is named, since its
 * accounts are then the cloud's word alone; one that is there but cannot be read stops the run.
 */
export function* localSpanRecords(dir: string, dates: ReadonlySet<string>, nowMs: number): Generator {
  const files = [...spanScopeDates(dates, nowMs)].toSorted().map((date) => datedJsonlName(TRACES_FILE_PREFIX, date));
  const present = files.filter((file) => existsSync(join(dir, file)));
  const absent = files.filter((file) => !present.includes(file));
  if (absent.length > 0) console.warn(`${CLI_PREFIX} no local account stamps for: ${absent.join(' ')}`);
  yield* traceFileRecords(dir, present, (file, error) => {
    throw new Error(`cannot read local account stamps from ${file}: ${describeUnknown(error)}`);
  });
}

/** The turns on `dates` from the transcripts on this machine, anchored to the accounts the hooks stamped here. */
async function discoverLocalTurns(dates: ReadonlySet<string>, env: NodeJS.ProcessEnv): Promise<Turn[]> {
  const { accounts, transcripts, missing } = await discoverCloudSessions(dates, env);
  console.log(`${CLI_PREFIX} sessions=${accounts.sessionSpans.size} withTranscript=${transcripts.length} withoutTranscript=${missing}`);
  const turns = (await pLimit(EXTRACT_CONCURRENCY).map(transcripts, async (info) => extractTurns(info))).flat();
  anchorTurns(turns, withLocalStamps(accounts, localSpanRecords(getTelemetryDir(), dates, Date.now())));
  return turns.filter((turn) => dates.has(toDateOnly(turn.timestamp)));
}

function formatPlan(plan: ShipmentPlan): string {
  const toSend = [...plan.byAccount].map(([ref, records]) => `${ref}=${records.length}`).join(' ') || 'none';
  const held = Object.keys(plan.heldForKey).length > 0 ? ` heldForKey[${formatCounts(plan.heldForKey)}]` : '';
  const denied = plan.deniedPathResults > 0 ? ` deniedPathResults=${plan.deniedPathResults}` : '';
  return `discovered=${plan.discovered} inCloud=${plan.inCloud} toSend[${toSend}] withheld[${formatCounts(plan.withheld)}]${held}${denied}`;
}

/** Shows what redaction changed in up to N turns, and each account's content level. */
export const PREVIEW_FLAG = '--preview';

/** The preview's lines for up to `limit` changed turns, and a count of the rest. */
export function formatPreview(plan: ShipmentPlan, limit: number): string[] {
  const records = [...plan.byAccount.values()].flat();
  const changed = records.filter((record) => plan.changes.has(record.turnKey));
  const lines = [`preview: ${changed.length} of ${records.length} turns to send were changed by redaction; showing ${Math.min(limit, changed.length)}`];
  for (const record of changed.slice(0, limit)) {
    lines.push(`  turn ${record.turnKey}`);
    for (const change of plan.changes.get(record.turnKey) ?? []) lines.push(`    ${change.field}: ${change.excerpt}`);
  }
  return lines;
}

/** One line per account: what its org's level does with the turns planned for it. */
export function formatPrivacyStatus(ref: string, turns: number, status: PrivacyStatus | { error: string }): string {
  if ('error' in status) return `  ${ref}: content level unknown (${status.error}); ingest decides when the turns arrive`;
  const refused = !status.storesTurnText || status.turnContentOptedOut;
  const fate = refused ? `its ${turns} turns would be refused` : `${turns} turns would be stored`;
  const off = status.disabledCategories.length > 0 ? `, ${status.disabledCategories.join(', ')} not redacted` : '';
  return `  ${ref}: org ${status.orgId} content level '${status.contentLevel}' (ruleset ${status.rulesetVersion}${off}${status.turnContentOptedOut ? ', opted out' : ''}): ${fate}. ${status.description}`;
}

function printPreview(plan: ShipmentPlan, limit: number, statuses: ReadonlyMap<string, AccountPrivacy>): void {
  for (const line of formatPreview(plan, limit)) console.log(`${CLI_PREFIX} ${line}`);
  console.log(`${CLI_PREFIX} content levels:`);
  for (const [ref, records] of plan.byAccount) {
    const status = statuses.get(ref);
    if (status !== undefined) console.log(`${CLI_PREFIX} ${formatPrivacyStatus(ref, records.length, status)}`);
  }
}

type AccountPrivacy = PrivacyStatus | { error: string };

/** Each account's privacy status, read once with its own key, for the accounts `turns` would ship under. */
async function loadAccountPrivacy(turns: readonly Turn[], env: NodeJS.ProcessEnv): Promise<Map<string, AccountPrivacy>> {
  const refs = [...new Set(turns.map((turn) => turn.identityKeyRef).filter((ref): ref is string => typeof ref === 'string'))];
  const apiUrl = getApiUrl();
  const entries = await Promise.all(refs.map(async (ref): Promise<[string, AccountPrivacy] | undefined> => {
    const apiKey = getAccountKey(ref, env);
    return apiKey === undefined ? undefined : [ref, await fetchPrivacyStatus(apiUrl, apiKey)];
  }));
  return new Map(entries.filter((entry) => entry !== undefined));
}

/**
 * The categories each account's org turned off. An account whose status could
 * not be read turns nothing off: every category is redacted, never fewer.
 */
export function disabledCategoriesByAccount(statuses: ReadonlyMap<string, AccountPrivacy>): Map<string, DisableableRedactionCategory[]> {
  const result = new Map<string, DisableableRedactionCategory[]>();
  for (const [ref, status] of statuses) {
    if ('error' in status) continue;
    const off = status.disabledCategories.filter((category) => isDisableableCategory(category));
    if (off.length > 0) result.set(ref, off);
  }
  return result;
}

/**
 * Why this machine sends no turns, or undefined when it may: the client's own
 * content level (`OBTOOL_CONTENT_LEVEL`, environment then settings.json `env`,
 * as the hooks read it) keeps turn text on the machine at `metadata`. A value
 * naming no level counts as `metadata`.
 */
export function clientLevelRefusal(env: NodeJS.ProcessEnv): string | undefined {
  const client = readClientContentLevel(env);
  if (CONTENT_LEVEL_POLICIES[client.level].storesTurnText) return undefined;
  const unrecognized = client.unrecognized === undefined ? '' : `; '${client.unrecognized}' names no level`;
  return `${CONTENT_LEVEL_ENV} is '${client.level}' (from ${client.source}${unrecognized}): no turn text leaves this machine, nothing sent`;
}

/**
 * The turns on `dates`, their accounts' privacy status and the plan for them;
 * with `planOut`, the plan's lines written there too.
 */
async function discoverAndPlan(
  dates: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
  config: RedactionClientConfig,
  planOut: string | undefined,
): Promise<{ plan: ShipmentPlan; statuses: Map<string, AccountPrivacy> }> {
  const turns = await discoverLocalTurns(dates, env);
  const statuses = await loadAccountPrivacy(turns, env);
  for (const [ref, status] of statuses) {
    if ('error' in status) console.warn(`${CLI_PREFIX} ${ref}: privacy status unread (${status.error}); every category is redacted`);
    else if (status.disabledCategories.length > 0) console.log(`${CLI_PREFIX} ${ref}: org turned off ${status.disabledCategories.join(', ')}`);
  }
  const inCloud = await loadCloudTurnKeys(dates, env);
  const options = { config, disabledByAccount: disabledCategoriesByAccount(statuses) };
  if (planOut !== undefined) writePlanLines(planOut, planLines(turns, inCloud, env, options));
  return { plan: planShipment(turns, inCloud, env, options), statuses };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const { dryRun, previewLimit, planOut } = exitOnCliArgError(`${CLI_PREFIX} Error:`, () => {
    rejectRemovedFlags(args);
    const cli = parseCli(args, { switches: [DRY_RUN_FLAG], values: [PREVIEW_FLAG, PLAN_OUT_FLAG] });
    return { dryRun: cli.has(DRY_RUN_FLAG), previewLimit: positiveIntArg(PREVIEW_FLAG, cli.value(PREVIEW_FLAG)), planOut: cli.value(PLAN_OUT_FLAG) };
  });
  const dates = readScope(resolveDateScope(args), JUDGE_DEFAULT_DAYS);
  const env = process.env;

  let config: RedactionClientConfig;
  try {
    const loaded = readRedactionClientConfigFile(env);
    config = loaded.config;
    console.log(`${CLI_PREFIX} redaction config=${loaded.source} customRules=${config.customRules.length} pathDenylist=${config.pathDenylist.length}`);
  } catch (err) {
    // Not a soft exit: the run would ship without rules the user asked for, and only they can fix the file.
    console.error(`${CLI_PREFIX} ${REDACTION_CONFIG_ENV} refused, nothing sent: ${describeUnknown(err)}`);
    process.exitCode = 1;
    return;
  }

  const clientLevel = clientLevelRefusal(env);
  if (clientLevel !== undefined) {
    console.log(`${CLI_PREFIX} ${clientLevel}`);
    return;
  }

  let plan: ShipmentPlan;
  let statuses: Map<string, AccountPrivacy>;
  try {
    ({ plan, statuses } = await discoverAndPlan(dates, env, config, planOut));
  } catch (err) {
    // Nothing was sent; the next run covers the same window.
    console.error(`${CLI_PREFIX} discovery failed: ${describeUnknown(err)}`);
    process.exitCode = SHIP_TURNS_EXIT_DISCOVERY_FAILED;
    return;
  }
  console.log(`${CLI_PREFIX} ${formatPlan(plan)}`);
  if (previewLimit !== undefined) printPreview(plan, previewLimit, statuses);
  if (dryRun) return;

  const baseUrl = asString(env[INGEST_URL_ENV]);
  if (baseUrl === undefined) {
    console.error(`${CLI_PREFIX} ${INGEST_URL_NOT_SET_MESSAGE}`);
    process.exitCode = SHIP_TURNS_EXIT_POST_FAILED;
    return;
  }
  const summary = await sendPlan(plan, baseUrl, env);
  const optedOut = summary.optedOut.length > 0 ? ` optedOut[${summary.optedOut.join(' ')}]` : '';
  console.log(`${CLI_PREFIX} sent=${summary.sent}${optedOut}`);
  if (summary.failure !== undefined) {
    console.error(`${CLI_PREFIX} ${summary.failure}`);
    process.exitCode = SHIP_TURNS_EXIT_POST_FAILED;
  }
}

runIfMain(import.meta.url, main, CLI_PREFIX);
