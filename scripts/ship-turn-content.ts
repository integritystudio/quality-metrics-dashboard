#!/usr/bin/env tsx
/**
 * Ship redacted judge turns to the cloud (Phase 5 option B,
 * docs/archive/judge-turn-content-cloud.md in the parent repo).
 *
 * Runs where the transcripts are, between derive and the judge in `populate`:
 *   1. discover the sessions the cloud's spans name over the judge's scope,
 *      extract their turns from the transcripts here and anchor each to its
 *      account and span, exactly as the judge does;
 *   2. skip turns the cloud already holds (`GET /v1/turns`, per account);
 *   3. redact every text field with the R10 rules, withhold any turn whose
 *      redaction is incomplete, and POST the rest, per account, to
 *      `POST /v1/turns` on ingest.
 *
 * Only the turn's account key posts it, so a turn lands in its own org. A turn
 * with no account (unmapped or unanchored) is never sent. Re-sending is safe:
 * ingest keeps the first copy of each turn key.
 *
 * Usage: tsx ship-turn-content.ts [--days=N | --date=YYYY-MM-DD] [--dry-run] [--preview=N]
 * `--preview=N` prints, for up to N turns to send, each field redaction changed
 * (redacted text only), and asks obtool-api (`GET /v1/privacy`) for each
 * account's content level, so a user sees what would leave before it does.
 * Needs OBTOOL_INGEST_URL, OBTOOL_API_URL and the OBTOOL_API_KEY* account keys.
 * OBTOOL_CONTENT_LEVEL=metadata (environment, then settings.json `env`) sends
 * no turns at all: at that level no prompt or model text leaves the machine.
 * OBTOOL_REDACTION_CONFIG may name a JSON file of extra redaction
 * (`customRules`, `pathDenylist`; src/lib/privacy/client-config.ts). A file
 * that cannot be read or fails a check stops the run before anything is sent.
 */

import pLimit from 'p-limit';
import {
  TURNS_PATH,
  TURN_CONTENT_MAX_BATCH_SIZE,
  TURN_CONTENT_MAX_FIELD_LENGTH,
  TURN_CONTENT_OPTED_OUT_CODE,
  TOOL_CALL_PART_TYPE,
} from '../../src/lib/core/obtool-contract.js';
import { redactText, REDACTION_TRUNCATION_SENTINEL } from '../../src/lib/privacy/content-redaction.js';
import { REDACTION_RULESET_VERSION, unredactedCategories, type RedactionCategory } from '../../src/lib/privacy/redaction-patterns.js';
import { CONTENT_LEVEL_ENV, CONTENT_LEVEL_POLICIES, isDisableableCategory, type DisableableRedactionCategory } from '../../src/lib/privacy/content-level.js';
import {
  DENIED_PATH_PLACEHOLDER,
  EMPTY_REDACTION_CLIENT_CONFIG,
  REDACTION_CONFIG_ENV,
  withholdDeniedPathResults,
  type RedactionClientConfig,
} from '../../src/lib/privacy/client-config.js';
import { realPathOnThisMachine } from '../../src/lib/privacy/path-resolution.js';
import { fetchPrivacyStatus, readClientContentLevel, readRedactionClientConfigFile } from '../../src/lib/privacy/privacy-status.js';
import type { PrivacyStatus, TurnContentRecord, TurnToolPart } from '../../src/lib/validation/api-schemas.js';
import { getAccountKey, getApiUrl } from '../../src/lib/core/constants.js';
import { describeUnknown } from '../../src/lib/core/describe-unknown.js';
import { toDateOnly } from '../src/api/api-constants.js';
import { CONTENT_TYPE_HEADER, ContentType } from '../src/lib/http-constants.js';
import { asString } from './account-index.js';
import { dateScopeBounds, queryEachAccount } from './cloud-trace-source.js';
import { readScope, resolveDateScope } from './derive-evaluations.js';
import { formatCounts, INGEST_URL_ENV, INGEST_URL_NOT_SET_MESSAGE, INTER_BATCH_DELAY_MS, postBatch } from './evaluation-delivery.js';
import { discoverCloudSessions } from './judge-cloud-source.js';
import { anchorTurns, turnKey, type Turn } from './judge-turns.js';
import { extractTurns } from './transcript-turns.js';
import { msToNs } from './hrt.js';
import { DRY_RUN_FLAG, JUDGE_DEFAULT_DAYS, SHIP_TURNS_EXIT_DISCOVERY_FAILED, SHIP_TURNS_EXIT_POST_FAILED, rejectRemovedFlags } from './pipeline-stages.js';
import { exitOnCliArgError, parseCli, positiveIntArg } from './cli-args.js';
import { runIfMain } from './cli-main.js';
import { increment } from './collections.js';
import { sleep } from './sleep.js';
import { fitContextForJudge, fitToolPartsForJudge, turnContentKey } from 'observability-toolkit-turn-content';

const CLI_PREFIX = '[ship-turns]';
/** Upper bound on turn rows read back per account; a week holds ~2,000. */
const CLOUD_TURN_LIMIT = 50_000;
/** Transcripts read at once. */
const EXTRACT_CONCURRENCY = 8;

/** Why a turn is not sent. */
export type WithholdReason =
  | 'no-account'
  | 'unmapped-account'
  | 'incomplete-redaction'
  | 'unredacted'
  | 'too-large';

/** One field redaction or the denylist changed, for `--preview`: where, and the redacted text around the first change. */
export type FieldChange = { field: string; excerpt: string };

export type RecordResult =
  | { record: TurnContentRecord; deniedPathResults: number; changes: FieldChange[] }
  | { withheld: WithholdReason };

/** Characters of redacted text `--preview` shows before and after a field's first change. */
const PREVIEW_CONTEXT_BEFORE = 60;
const PREVIEW_CONTEXT_AFTER = 180;

/**
 * The redacted text around the first character where it differs from the
 * original. Only redacted text is shown: the original may hold what redaction
 * removed.
 */
function changeExcerpt(original: string, redacted: string): string {
  let at = 0;
  while (at < original.length && at < redacted.length && original[at] === redacted[at]) at++;
  const start = Math.max(0, at - PREVIEW_CONTEXT_BEFORE);
  const end = Math.min(redacted.length, at + PREVIEW_CONTEXT_AFTER);
  return `${start > 0 ? '…' : ''}${redacted.slice(start, end)}${end < redacted.length ? '…' : ''}`.replaceAll(/\s+/gu, ' ');
}

/** The record field each entry of a turn's text list fills, in the order `toTurnContentRecord` lists them. */
function fieldLabels(contextCount: number, parts: readonly TurnToolPart[]): string[] {
  return [
    'userText',
    'assistantText',
    ...Array.from({ length: contextCount }, (_, i) => `toolContext[${i}]`),
    ...parts.flatMap((part, i) => (part.type === TOOL_CALL_PART_TYPE ? [`toolParts[${i}].name`, `toolParts[${i}].arguments`] : [`toolParts[${i}].response`])),
  ];
}

/**
 * The record shipped for `turn`: every text field through `redactText`, the
 * tool context and tool parts fitted as the judge fits them first. A tool part's
 * texts (a call's name and arguments, a result's response) are redacted and
 * checked like the rest. Withheld when redaction reports truncation (the
 * sentinel), when a field still matches a rule (a redactor fault ingest would
 * refuse anyway), or when a field outgrows the cap.
 *
 * `config` adds the client's own redaction: a tool result read from a
 * denylisted path (or through a symlink to one) is withheld before anything else, and the custom rules run
 * after the built-in ones. `disabled` are the categories the turn's org turned
 * off (`GET /v1/privacy`, migration 0038): their matches are left in place,
 * and the record says so, which ingest checks against the org's setting.
 */
export function toTurnContentRecord(
  turn: Turn,
  config: RedactionClientConfig = EMPTY_REDACTION_CLIENT_CONFIG,
  disabled: readonly DisableableRedactionCategory[] = [],
): RecordResult {
  // The transcripts are this machine's, so a call's symlinks are followed here.
  const denied = withholdDeniedPathResults(turn, config.pathDenylist, { resolvePath: realPathOnThisMachine });
  const context = fitContextForJudge(denied.toolResults);
  const parts = fitToolPartsForJudge(denied.toolParts ?? []);
  const partTexts = parts.flatMap((part) => (part.type === TOOL_CALL_PART_TYPE ? [part.name, part.arguments] : [part.response]));
  const original = [turn.userText, turn.assistantText, ...context, ...partTexts];
  const redacted = original.map((text) => redactText(text, { customRules: config.customRules, disabledCategories: [...disabled] }));
  const withheld = withholdReason(redacted, new Set(disabled));
  if (withheld !== undefined) return { withheld };
  const [userText = '', assistantText = ''] = redacted;
  const toolContext = redacted.slice(2, 2 + context.length);
  const toolParts = redactedParts(parts, redacted.slice(2 + context.length));
  const labels = fieldLabels(context.length, parts);
  const changes = redacted.flatMap((text, i): FieldChange[] => {
    const before = original[i] ?? '';
    return text !== before || text === DENIED_PATH_PLACEHOLDER ? [{ field: labels[i] ?? `field[${i}]`, excerpt: changeExcerpt(before, text) }] : [];
  });
  return {
    record: {
      turnKey: turnContentKey(turn.sessionId, turn.timestamp),
      sessionId: turn.sessionId,
      timestamp: turn.timestamp,
      ...(turn.traceId && { traceId: turn.traceId }),
      ...(turn.spanId && { spanId: turn.spanId }),
      ...(turn.responseId && { responseId: turn.responseId }),
      userText,
      assistantText,
      toolContext,
      ...(toolParts.length > 0 && { toolParts }),
      redaction: redactionInfo(changes.length > 0, config, disabled),
    },
    deniedPathResults: denied.withheld,
    changes,
  };
}

/** The record's `redaction` field: the ruleset, whether anything changed, and what the client and the org added or turned off. */
function redactionInfo(changed: boolean, config: RedactionClientConfig, disabled: readonly DisableableRedactionCategory[]): TurnContentRecord['redaction'] {
  return {
    version: REDACTION_RULESET_VERSION,
    changed,
    ...(config.fingerprint !== undefined && { clientConfig: config.fingerprint }),
    ...(disabled.length > 0 && { disabledCategories: [...disabled] }),
  };
}

/** Why a turn's redacted texts may not be sent, or undefined when they may. */
function withholdReason(redacted: readonly string[], skipped: ReadonlySet<RedactionCategory>): WithholdReason | undefined {
  if (redacted.some((text) => text.includes(REDACTION_TRUNCATION_SENTINEL))) return 'incomplete-redaction';
  if (redacted.some((text) => unredactedCategories(text, skipped).length > 0)) return 'unredacted';
  if (redacted.some((text) => text.length > TURN_CONTENT_MAX_FIELD_LENGTH)) return 'too-large';
  return undefined;
}

/** `parts` with their texts replaced, in order, by `texts`: the redacted name and arguments of a call, the redacted response of a result. */
function redactedParts(parts: readonly TurnToolPart[], texts: readonly string[]): TurnToolPart[] {
  let at = 0;
  const next = (): string => texts[at++] ?? '';
  return parts.map((part): TurnToolPart => (part.type === TOOL_CALL_PART_TYPE
    ? { ...part, name: next(), arguments: next() }
    : { ...part, response: next() }));
}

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

/**
 * Sort turns into what to send and why the rest stay. A turn whose key the
 * cloud already holds for its account is skipped before it is redacted.
 */
export function planShipment(
  turns: readonly Turn[],
  inCloud: ReadonlyMap<string, ReadonlySet<string>>,
  env: NodeJS.ProcessEnv,
  { config = EMPTY_REDACTION_CLIENT_CONFIG, disabledByAccount = new Map() }: ShipmentOptions = {},
): ShipmentPlan {
  const plan: ShipmentPlan = { byAccount: new Map(), discovered: turns.length, inCloud: 0, withheld: {}, heldForKey: {}, deniedPathResults: 0, changes: new Map() };
  for (const turn of turns) {
    const ref = turn.identityKeyRef;
    if (ref === undefined) { increment(plan.withheld, 'no-account'); continue; }
    if (ref === null) { increment(plan.withheld, 'unmapped-account'); continue; }
    if (inCloud.get(ref)?.has(turnKey(turn))) { plan.inCloud++; continue; }
    if (getAccountKey(ref, env) === undefined) { increment(plan.heldForKey, ref); continue; }
    const result = toTurnContentRecord(turn, config, disabledByAccount.get(ref));
    if ('withheld' in result) { increment(plan.withheld, result.withheld); continue; }
    addToShipment(plan, ref, result);
  }
  return plan;
}

/** Queue a redacted record under its account, tallying its denied-path results and redaction changes. */
function addToShipment(plan: ShipmentPlan, ref: string, result: Exclude<RecordResult, { withheld: unknown }>): void {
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

/** The anchored turns on `dates` from the transcripts on this machine, as the judge finds them. */
async function discoverLocalTurns(dates: ReadonlySet<string>, env: NodeJS.ProcessEnv): Promise<Turn[]> {
  const { accounts, transcripts, missing } = await discoverCloudSessions(dates, env);
  console.log(`${CLI_PREFIX} sessions=${accounts.sessionSpans.size} withTranscript=${transcripts.length} withoutTranscript=${missing}`);
  const turns = (await pLimit(EXTRACT_CONCURRENCY).map(transcripts, async (info) => extractTurns(info))).flat();
  anchorTurns(turns, accounts);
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const { dryRun, previewLimit } = exitOnCliArgError(`${CLI_PREFIX} Error:`, () => {
    rejectRemovedFlags(args);
    const cli = parseCli(args, { switches: [DRY_RUN_FLAG], values: [PREVIEW_FLAG] });
    return { dryRun: cli.has(DRY_RUN_FLAG), previewLimit: positiveIntArg(PREVIEW_FLAG, cli.value(PREVIEW_FLAG)) };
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
    const turns = await discoverLocalTurns(dates, env);
    statuses = await loadAccountPrivacy(turns, env);
    for (const [ref, status] of statuses) {
      if ('error' in status) console.warn(`${CLI_PREFIX} ${ref}: privacy status unread (${status.error}); every category is redacted`);
      else if (status.disabledCategories.length > 0) console.log(`${CLI_PREFIX} ${ref}: org turned off ${status.disabledCategories.join(', ')}`);
    }
    plan = planShipment(turns, await loadCloudTurnKeys(dates, env), env, { config, disabledByAccount: disabledCategoriesByAccount(statuses) });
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
