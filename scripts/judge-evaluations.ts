#!/usr/bin/env tsx
/**
 * LLM-as-Judge Evaluation Generator
 *
 * Reads the redacted turns ship-turn-content posted and evaluates them using the LLM-as-Judge library (relevance, coherence, faithfulness, hallucination and the tool-correctness family)
 * and meta-evaluates a sample of the scores' explanations (judge-meta-eval.ts)
 * via the Anthropic API (Claude Haiku).
 *
 * Discovery takes the sessions, each turn's account and the already-judged set
 * from obtool-api (judge-cloud-source.ts) over the last `JUDGE_DEFAULT_DAYS`
 * unless `--date=`/`--days=` says otherwise, the same window populate passes.
 * Turn text is read from the cloud (`GET /v1/turns`); a turn no stamped span
 * anchors was never shipped, so it is not judged. Judged, withheld and
 * held-for-key turns are dropped before `--limit` (judge-selection.ts).
 *
 * Results are posted straight to ingest (post-evaluations.ts). Each record
 * routed to a mapped account is first appended to `logs-<today>.jsonl` as a log
 * event (evaluation-events.ts), which the span shipper carries at the next
 * session Stop if the post fails.
 *
 * Usage:
 *   npx tsx dashboard/scripts/judge-evaluations.ts --dry-run
 *   ANTHROPIC_API_KEY=sk-... npx tsx dashboard/scripts/judge-evaluations.ts --limit 5
 *   ANTHROPIC_API_KEY=sk-... npx tsx dashboard/scripts/judge-evaluations.ts
 *   ANTHROPIC_API_KEY=sk-... npx tsx dashboard/scripts/judge-evaluations.ts --batch   # Message Batches API: half price, unattended
 *   ANTHROPIC_API_KEY=sk-... npx tsx dashboard/scripts/judge-evaluations.ts --per-criterion   # one call per criterion (~10x cost)
 *
 * Scoring is consolidated by default, one call per turn carrying every
 * criterion (judge-consolidated.ts); `--batch` applies to either mode.
 *
 * LLM_JUDGE_ANTHROPIC_KEY, when set, is used instead of ANTHROPIC_API_KEY so
 * judge spend is attributable to its own key (see judge-credentials.ts).
 */

import {
  JUDGE_METRIC_NAMES,
  JUDGE_PRODUCERS,
  TOOL_ARGUMENTS_CRITERIA,
  TOOL_CORRECTNESS_CRITERIA,
  TOOL_INTEGRATION_CRITERIA,
  TOOL_SELECTION_CRITERIA,
  type GenerateOptions,
  type GenerateResult,
  type LLMProvider,
} from 'observability-toolkit-judge-provider';
import { JUDGE_METHODS, turnJudgedKey } from 'observability-toolkit-judge-provider/evaluation-record';
import { readFileSync, writeFileSync, unlinkSync, linkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type AnthropicSdk from '@anthropic-ai/sdk';
import pLimit from 'p-limit';
import type { QagVerificationMode } from '../../src/lib/judge/llm-as-judge.js';
import { LLMJudge, COHERENCE_CRITERIA } from '../../src/lib/judge/llm-judge-config.js';
import { LLM_EVALUATOR_TYPE } from '../../src/lib/validation/dashboard-schemas.js';
import { getTelemetryDir } from './evaluation-constants.js';
import {
  JUDGE_EXIT_POST_FAILED, JUDGE_EXIT_DISCOVERY_FAILED, JUDGE_BATCH_FLAG, JUDGE_DEFAULT_DAYS, JUDGE_LIMIT_FLAG,
  JUDGE_PER_CRITERION_FLAG, JUDGE_PROVIDER_FLAG, JUDGE_MODEL_FLAG, DRY_RUN_FLAG, rejectRemovedFlags,
} from './pipeline-stages.js';
import { CliArgError, exitOnCliArgError, parseCli, positiveIntArg, type CliSpec } from './cli-args.js';
import { runIfMain } from './cli-main.js';
import {
  batchVendorOptions,
  createBatchProvider,
  BATCH_CANCEL_GRACE_MS,
  BATCH_POLL_INTERVAL_MS,
  BATCH_WALL_CLOCK_MS,
  settleBatchedTurns,
  type BatchLLMProvider,
} from './judge-batch-provider.js';
import { toDateOnly } from '../src/api/api-constants.js';
import { resolveWorkingJudgeApiKey, JUDGE_API_KEY_ENV, DEFAULT_API_KEY_ENV } from './judge-credentials.js';
import type { AccountIndex } from './account-index.js';
import { createJudgeAnthropicClient, judgeRequestSettings, responseText } from './judge-anthropic-client.js';
import { sleep } from './sleep.js';
import { incrementIn } from './collections.js';
import { discoverFromCloud, missingMetaEvals, turnsFromCloud, type MetaEvalCandidate } from './judge-cloud-source.js';
import { SLOTTED_JUDGE_TIMEOUT_MS } from './judge-call-slot.js';
import { consolidatedCallSlot, createAnthropicConsolidatedProvider, createConsolidatedTurnEvaluator, evaluateTurnsConsolidatedBatched, type AnthropicConsolidatedProviderOptions, type ConsolidatedCriteriaOptions } from './judge-consolidated.js';
import { metaEvalBacklog, metaEvalOriginal, metaEvaluateRecords, metaEvaluateRecordsBatched, type MetaEvalOriginal } from './judge-meta-eval.js';
import { readScope, resolveDateScope } from './derive-evaluations.js';
import { selectTurns, formatTurnSelection, type TurnSelection } from './judge-selection.js';
import { reportHallucinationGaps } from './judge-hallucination-gaps.js';
import { formatPostSummary, postRoutedRecords, routeEvaluationRecords, undeliveredCount, type RoutedRecord } from './post-evaluations.js';
import { addPendingKeys, judgePendingFile, readPendingEvaluations, writePendingEvaluations } from './judge-pending.js';
import {
  SCORE_PREVIEW_DECIMALS,
  SESSION_ID_PREVIEW_LEN,
  EVAL_SCORE_PRECISION,
  toOTelRecord,
  type EvalRecord,
} from './eval-record.js';
import { JUDGE_MAX_TOKENS, JUDGE_TIMEOUT_MS, QAG_MODE_RECORDS, perCriterionRecordName } from './judge-criteria.js';
import { DEFAULT_JUDGE_SPEC, isSpecJudgeProvider, resolveJudgeSpec, withMethod, type JudgeSpec } from './judge-spec.js';
import { cliVendorApiKey, createVendorConsolidatedProvider, type JudgeKey, type VendorConsolidatedOptions } from './judge-vendor-provider.js';
import { anchorTurns, judgeRecord, type Turn } from './judge-turns.js';
import {
  addUsage,
  createUsageTotals,
  estimateJudgeRunWithMetaEval,
  toJudgeTokenUsage,
  type JudgeTokenUsage,
  type ProviderUsage,
} from './judge-usage.js';
import { evalFailures, failureClasses, readRunState, resetFailureTracking, summarizeJudgeRun, trackFailure, writeRunState } from './judge-failures.js';
import { appendEvaluationEvents, type EventBackup } from './evaluation-events.js';
import { describeUnknown } from '../../src/lib/core/describe-unknown.js';
import { fitContextForJudge } from 'observability-toolkit-turn-content';

const CONCURRENCY = 3;
const BATCH_DELAY_MS = 500;
/**
 * --batch: the judge's per-call budget must outlast the provider's wall clock,
 * the grace it gives the batch it cancels there to hand back what it had
 * already answered, and the poll that notices. Then an overrun surfaces as
 * the provider's typed error rather than as a per-call timeout, and a result
 * settled inside the grace still reaches its call.
 */
export const BATCH_MODE_JUDGE_TIMEOUT_MS = BATCH_WALL_CLOCK_MS + BATCH_CANCEL_GRACE_MS + BATCH_POLL_INTERVAL_MS;
/** --batch: a retry would land in a later batch and double the wait; a failed item is counted, not retried. */
export const BATCH_MODE_MAX_RETRIES = 0;
/** Synchronous path: retries per judge call before the item counts as failed; over a provider that retries on its own (`retriesInternally`), only timeouts. */
const SYNC_MODE_MAX_RETRIES = 2;
/** Sessions listed in a --dry-run's turn-count breakdown. */
const DRY_RUN_TOP_SESSIONS = 10;

const MAX_TURN_LIMIT = 10_000;

// ---------------------------------------------------------------------------
// Usage accounting
// ---------------------------------------------------------------------------
// The dry-run's TOKENS_PER_CHAR estimate is not what a run costs. Every
// response carries `usage`; the provider folds each one into the totals the
// summary line prints beside the estimate.


/** The slice of the SDK client the judge provider calls; a test passes a fake. */
export type JudgeMessagesClient = {
  messages: {
    create: (params: AnthropicSdk.MessageCreateParamsNonStreaming) => Promise<Pick<AnthropicSdk.Message, 'content'> & { usage?: ProviderUsage }>;
  };
};


/**
 * The judge's synchronous provider; `onUsage` also sees each response's usage, which the one-shot evals total.
 * The SDK client retries with its default count, so the provider says so and `LLMJudge` retries only its own timeout.
 */
export async function createAnthropicProvider(
  apiKey: string,
  usage: JudgeTokenUsage = createUsageTotals(),
  onUsage?: (usage: JudgeTokenUsage) => void,
  model: string = DEFAULT_JUDGE_SPEC.model,
): Promise<LLMProvider> {
  return { ...anthropicProviderFor(await createJudgeAnthropicClient({ apiKey }), usage, onUsage, model), retriesInternally: true };
}

/** The judge's provider over an SDK client, or a fake one in tests. */
export function anthropicProviderFor(
  client: JudgeMessagesClient,
  usage: JudgeTokenUsage = createUsageTotals(),
  onUsage?: (usage: JudgeTokenUsage) => void,
  model: string = DEFAULT_JUDGE_SPEC.model,
): LLMProvider {
  return {
    async generate(prompt: string, options?: GenerateOptions): Promise<GenerateResult> {
      const response = await client.messages.create({
        model,
        // The backstop for a schema-constrained reply (reasoning plus score); never below 512.
        max_tokens: JUDGE_MAX_TOKENS,
        messages: [{ role: 'user', content: prompt }],
        ...judgeRequestSettings(options?.jsonSchema),
      });
      if (response.usage) {
        const seen = toJudgeTokenUsage(response.usage);
        addUsage(usage, seen);
        onUsage?.(seen);
      }

      const text = responseText(response.content);

      // Anthropic Messages API doesn't support logprobs, so G-Eval
      // falls back to text-parsed scores. This may cause score clustering
      // around round numbers (0.7, 0.8) due to lack of logprob calibration.
      return { text };
    },
  };
}

/**
 * The consolidated path's synchronous LLMJudge over Anthropic. Its calls queue in the model's slot,
 * which with the SDK's attempt timeouts bounds them, so the judge retries nothing and its timeout
 * is only a backstop: a call is never abandoned and asked again while the slot still holds it.
 */
export async function createAnthropicConsolidatedJudge(options: AnthropicConsolidatedProviderOptions): Promise<LLMJudge> {
  const slot = options.slot ?? consolidatedCallSlot(options.model);
  return createLLMJudge(await createAnthropicConsolidatedProvider({ ...options, slot }), false, { timeoutMs: SLOTTED_JUDGE_TIMEOUT_MS, maxRetries: 0 });
}

/** The consolidated path's synchronous LLMJudge over a spec vendor, under the same slot policy as Anthropic's. */
export function createVendorConsolidatedJudge(options: VendorConsolidatedOptions): LLMJudge {
  return createLLMJudge(createVendorConsolidatedProvider(options), false, { timeoutMs: SLOTTED_JUDGE_TIMEOUT_MS, maxRetries: 0 });
}

/** A synchronous judge's timeout per attempt and its retries; the per-criterion settings by default. */
export type SyncJudgeSettings = { timeoutMs?: number; maxRetries?: number };

/**
 * The pipeline's LLMJudge, for either path. The one-shot evals build theirs here too, so their
 * config cannot drift from it.
 */
export function createLLMJudge(llm: LLMProvider, batch = false, sync: SyncJudgeSettings = {}): LLMJudge {
  return new LLMJudge(llm, {
    timeoutMs: batch ? BATCH_MODE_JUDGE_TIMEOUT_MS : sync.timeoutMs ?? JUDGE_TIMEOUT_MS,
    maxRetries: batch ? BATCH_MODE_MAX_RETRIES : sync.maxRetries ?? SYNC_MODE_MAX_RETRIES,
    evaluator: JUDGE_PRODUCERS.DASHBOARD,
    evaluatorType: LLM_EVALUATOR_TYPE,
    logger: {
      warn: (msg) => console.warn(`  [warn] ${msg}`),
      error: (msg) => console.error(`  [error] ${msg}`),
    },
  });
}

export type EvaluateTurnOptions = {
  /**
   * Issue every criterion at once instead of one after another. Required by
   * the batch provider, whose calls resolve only when the batch does: awaiting
   * the first criterion before issuing the second would wait on a batch that
   * cannot ship until the second is queued.
   */
  concurrent?: boolean;
  /** The judge the dedup keys and records name, its method aside: this path is per-criterion. Defaults to DEFAULT_JUDGE_SPEC. */
  judge?: JudgeSpec;
}

export async function evaluateTurn(
  judge: LLMJudge,
  turn: Turn,
  existingKeys: Set<string>,
  options: EvaluateTurnOptions = {},
): Promise<EvalRecord[]> {
  const evals: EvalRecord[] = [];
  const sessionPreview = turn.sessionId.slice(0, SESSION_ID_PREVIEW_LEN);
  const toolContext = fitContextForJudge(turn.toolResults);
  // Every criterion catches its own failure, so a collected promise can only
  // fulfil; the allSettled at the end is the guard, not the error path.
  const inFlight: Array<Promise<void>> = [];
  const score = async (criterion: () => Promise<void>): Promise<void> => {
    if (!options.concurrent) return criterion();
    inFlight.push(criterion());
    return Promise.resolve();
  };

  const judgeSpec = withMethod(options.judge ?? DEFAULT_JUDGE_SPEC, JUDGE_METHODS.PER_CRITERION);
  const isJudged = (evalName: string): boolean => existingKeys.has(turnJudgedKey(turn, evalName, judgeSpec.model));
  const record = (evalName: string, value: number, reason: string): void => {
    evals.push(judgeRecord(turn, JUDGE_PRODUCERS.DASHBOARD, judgeSpec, { evaluationName: evalName, scoreValue: value, explanation: reason, judgedAtMs: Date.now() }));
  };
  const fail = (evalName: string, err: unknown): void => trackFailure(evalName, err, sessionPreview);
  const fallbackReason = (label: string, value: number): string =>
    `${label}: ${value.toFixed(SCORE_PREVIEW_DECIMALS)} for session ${sessionPreview}`;
  /** One criterion, unless already judged; a failure is tracked and logged, never thrown. */
  const scoreCriterion = async (
    evalName: string,
    label: string,
    run: () => Promise<{ score: number; reason?: string | undefined }>,
  ): Promise<void> => {
    if (isJudged(evalName)) return Promise.resolve();
    return score(async () => {
      try {
        const result = await run();
        record(evalName, result.score, result.reason ?? fallbackReason(label, result.score));
      } catch (err) {
        fail(evalName, err);
      }
    });
  };

  await scoreCriterion(JUDGE_METRIC_NAMES.RELEVANCE, 'Relevance',
    async () => judge.evaluateRelevance(turn.userText, turn.assistantText, toolContext));
  await scoreCriterion(JUDGE_METRIC_NAMES.COHERENCE, 'Coherence',
    async () => judge.gEval(COHERENCE_CRITERIA, { input: turn.userText, output: turn.assistantText }));

  if (turn.toolResults.length > 0) {
    // One QAG sweep answers both. 'faithfulness' counts the statements the tool
    // results support; 'fabrication' counts the ones they contradict — and the two
    // do not sum to 1, because a statement the context cannot settle belongs to
    // neither, so hallucination is not `1 - faithfulness`.
    const qagModes: QagVerificationMode[] = [
      ...(isJudged(QAG_MODE_RECORDS.faithfulness.evalName) ? [] : (['faithfulness'] as const)),
      ...(isJudged(QAG_MODE_RECORDS.fabrication.evalName) ? [] : (['fabrication'] as const)),
    ];
    if (qagModes.length > 0) await score(async () => {
      try {
        const { scores } = await judge.qagEvaluateModes(turn.userText, turn.assistantText, toolContext, qagModes);
        for (const mode of qagModes) {
          const { evalName, label } = QAG_MODE_RECORDS[mode];
          record(evalName, scores[mode], fallbackReason(label, scores[mode]));
        }
      } catch (err) {
        // The sweep is shared, so its failure is every requested mode's failure —
        // counting it once would under-report the metric that asked for it too.
        for (const mode of qagModes) fail(QAG_MODE_RECORDS[mode].evalName, err);
      }
    });

    if (!isJudged(TOOL_CORRECTNESS_CRITERIA.name)) {
      const tcTestCase = { input: turn.userText, output: turn.assistantText, context: toolContext };
      await scoreCriterion(TOOL_CORRECTNESS_CRITERIA.name, 'Tool correctness',
        async () => judge.gEval(TOOL_CORRECTNESS_CRITERIA, tcTestCase));
      for (const config of [TOOL_SELECTION_CRITERIA, TOOL_ARGUMENTS_CRITERIA, TOOL_INTEGRATION_CRITERIA]) {
        // eslint-disable-next-line no-await-in-loop -- score() collects when concurrent; a sequential run is one call at a time
        await scoreCriterion(config.name, config.name, async () => judge.gEval(config, tcTestCase));
      }
    }
  }

  await Promise.allSettled(inFlight);
  return evals;
}

export type EvaluateTurnsBatchedOptions = Pick<EvaluateTurnOptions, 'judge'> & {
  /** The already-judged set; turns' criteria found in it are skipped. */
  existingKeys: Set<string>;
}

/**
 * The --batch path. Every turn's criteria are issued at once — nothing awaits a
 * result before the batch ships — then one flush() submits them and settles
 * every promise; the calls a criterion issues after that (G-Eval's scoring
 * step, QAG's questions and answers) ride the provider's later rounds and its
 * idle auto-flush. Running out of wall clock is not thrown: the provider
 * settles what the batch it cancels had already answered and rejects the
 * rest, so each turn comes back with the records that were scored and its
 * other criteria counted as `wall-clock` failures. Only a provider `failure`
 * throws.
 */
export async function evaluateTurnsBatched(
  provider: BatchLLMProvider,
  judge: LLMJudge,
  turns: Turn[],
  options: EvaluateTurnsBatchedOptions,
): Promise<EvalRecord[][]> {
  const { existingKeys, ...turnOptions } = options;
  return settleBatchedTurns(provider, turns.map(async turn => evaluateTurn(judge, turn, existingKeys, { ...turnOptions, concurrent: true })));
}

export type TurnDiscovery = {
  /** Anchored, then restricted to the date scope. */
  turns: Turn[];
  /** The index the turns were anchored with; it also routes their posts. */
  accounts: AccountIndex;
  /** The already-judged set: the cloud's rows. */
  existingKeys: Set<string>;
  /** Stored scores in the meta-evaluation sample, explained or not. */
  metaEvalCandidates: MetaEvalCandidate[];
}

/**
 * Find the turns a run may judge: the sessions, each turn's account and the
 * already-judged set come from obtool-api (judge-cloud-source.ts) over
 * `dateScope`. Turn text is the redacted turns ship-turn-content posted.
 */
export async function discoverTurns(dateScope: ReadonlySet<string>): Promise<TurnDiscovery> {
  const cloud = await discoverFromCloud(dateScope);
  const extracted = await turnsFromCloud(dateScope);
  // Anchored before the scope and the limit cut, so each turn's window is
  // bounded by the real next turn rather than by whichever turns survived.
  anchorTurns(extracted, cloud.accounts);
  return {
    turns: extracted.filter(t => dateScope.has(toDateOnly(t.timestamp))),
    accounts: cloud.accounts,
    existingKeys: cloud.existingKeys,
    metaEvalCandidates: cloud.metaEvalCandidates,
  };
}

function judgeLockFile(): string {
  return join(getTelemetryDir(), '.judge-evaluations.lock');
}

/** Lock file mode: owner read/write only. */
const LOCK_FILE_MODE = 0o600;
/** Per-process names beside the lock: the pid file before it is linked in, and a lock moved aside to be reclaimed. */
const LOCK_STAGED_SUFFIX = '.staged';
const LOCK_STALE_SUFFIX = '.stale';

/**
 * Create the lock file holding this pid; false when it already exists. The pid is written
 * to a private file first and linked into place (link fails on an existing name), so the
 * lock never exists empty and a concurrent reader cannot mistake it for a dead owner's.
 */
function tryCreateLock(lockFile: string): boolean {
  const staged = `${lockFile}.${process.pid}${LOCK_STAGED_SUFFIX}`;
  try {
    writeFileSync(staged, String(process.pid), { mode: LOCK_FILE_MODE });
    linkSync(staged, lockFile);
    return true;
  } catch {
    return false;
  } finally {
    try { unlinkSync(staged); } catch { /* never written */ }
  }
}

/** Whether `owner` (a lock file's contents) is the pid of a live process (EPERM: alive, not ours to signal). */
function lockOwnerAlive(owner: string): boolean {
  const lockPid = parseInt(owner.trim(), 10);
  if (Number.isNaN(lockPid) || lockPid <= 0) return false;
  try {
    process.kill(lockPid, 0);
    return true;
  } catch (killErr) {
    return (killErr as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Remove a lock whose contents were `staleOwner`, then take it. The file is renamed aside
 * before it is deleted, so of two reclaimers only one gets it; if what was moved is no
 * longer the stale lock (another process reclaimed it first), it is put back untouched.
 */
function reclaimLock(lockFile: string, staleOwner: string): boolean {
  const aside = `${lockFile}.${process.pid}${LOCK_STALE_SUFFIX}`;
  try {
    renameSync(lockFile, aside);
  } catch {
    return false;
  }
  try {
    if (readFileSync(aside, 'utf-8') !== staleOwner) {
      try { linkSync(aside, lockFile); } catch { /* a third process has taken the name */ }
      return false;
    }
  } finally {
    unlinkSync(aside);
  }
  console.warn(`[judge] Lock file ${lockFile} had no live owner (${staleOwner.trim() || 'empty'}), reclaimed it`);
  return tryCreateLock(lockFile);
}

/**
 * Take the lock, reclaiming one whose owner is dead or whose pid is malformed. A live
 * owner keeps it however old it is: a --batch run legitimately holds it for hours.
 */
export function acquireLock(lockFile: string = judgeLockFile()): boolean {
  if (tryCreateLock(lockFile)) return true;
  let owner: string;
  try {
    owner = readFileSync(lockFile, 'utf-8');
  } catch {
    return false;
  }
  return lockOwnerAlive(owner) ? false : reclaimLock(lockFile, owner);
}

/** Take the lock or exit 1: two runs at once would judge the same turns twice. Returns its path, for releaseLock. */
function acquireLockOrExit(): string {
  const lockFile = judgeLockFile();
  if (acquireLock(lockFile)) return lockFile;
  console.error('Error: Another judge-evaluations process is running (lockfile exists)');
  process.exit(1);
}

function releaseLock(lockFile: string): void {
  try { unlinkSync(lockFile); } catch { /* ignore */ }
}


/** The backup is a fallback: failing to write it is logged and never stops the post. */
function writeEventBackup(routed: readonly RoutedRecord[]): EventBackup | undefined {
  try {
    const backup = appendEvaluationEvents(routed);
    console.log(`[judge] backup: ${backup.written}/${routed.length} records as log events in ${backup.file}`);
    return backup;
  } catch (err) {
    console.error(`[judge] backup not written (${describeUnknown(err)}); the post is the only delivery`);
    return undefined;
  }
}

/** Best effort: a record the file cannot keep is judged again by the next run, which the log says. */
function savePending(records: readonly EvalRecord[]): void {
  try {
    writePendingEvaluations(records);
  } catch (err) {
    console.error(`[judge] ${judgePendingFile()} not updated (${describeUnknown(err)})`
      + `${records.length > 0 ? `; the next run re-judges the turns of these ${records.length} records` : ''}`);
  }
}

/**
 * Back this run's records up as log events, then post them after the ones a
 * failed post left. A failed post keeps every record for the next run and sets
 * the soft exit code; a successful one clears the pending file.
 */
async function deliverEvaluations(fresh: EvalRecord[], pending: EvalRecord[], accounts: AccountIndex): Promise<void> {
  const route = (evals: EvalRecord[]): RoutedRecord[] => routeEvaluationRecords(evals.map(ev => toOTelRecord(ev)), accounts);
  const freshRouted = route(fresh);
  // Written before the post, so a run killed mid-post still ships them; the
  // pending records were backed up by the run that judged them.
  if (freshRouted.length > 0) writeEventBackup(freshRouted);
  const all = [...pending, ...fresh];
  const posted = await postRoutedRecords([...route(pending), ...freshRouted], false);
  console.log(`[judge] posted ${formatPostSummary(posted)}`);
  if (!posted.failure) {
    if (pending.length > 0) savePending([]);
    return;
  }
  savePending(all);
  console.error(`[judge] ${undeliveredCount(all.length, posted)} of ${all.length} records were not delivered; `
    + `${judgePendingFile()} keeps them for the next run to post without judging their turns again`);
  // Soft, so populate still runs its later stages; this outranks a summary code.
  process.exitCode = JUDGE_EXIT_POST_FAILED;
}

export async function processBatch<T, R>(
  items: T[],
  concurrency: number,
  delayMs: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const limit = pLimit(concurrency);
  const settled = await Promise.allSettled(
    items.map(async item => limit(async () => {
      const result = await fn(item);
      if (delayMs > 0) await sleep(delayMs);
      return result;
    })),
  );
  return settled.filter(r => r.status === 'fulfilled').map(r => r.value);
}

/** --dry-run: what a run over `allTurns` would cost, and where its turns come from. */
function printDryRun(allTurns: Turn[], judgeSpec: JudgeSpec): void {
  const batch = judgeSpec.mode === 'batch';
  const consolidated = judgeSpec.method === JUDGE_METHODS.CONSOLIDATED;
  const est = estimateJudgeRunWithMetaEval(allTurns, batch, consolidated, judgeSpec.model);

  console.log(`[dry-run] ${allTurns.length} turns → ${est.evals} ${consolidated ? 'consolidated calls' : 'evals'}, meta-evaluation included`);
  console.log(`[dry-run] ~${est.inputTokens.toLocaleString()} input tokens, ~${est.outputTokens.toLocaleString()} output tokens`);
  console.log(`[dry-run] estimated cost: $${est.costUsd.toFixed(EVAL_SCORE_PRECISION)}${batch ? ' (batch rate, 50% off list)' : ''}`);

  const bySession = new Map<string, number>();
  for (const t of allTurns) {
    const sid = t.sessionId.slice(0, SESSION_ID_PREVIEW_LEN);
    incrementIn(bySession, sid);
  }
  const sorted = [...bySession.entries()].toSorted((a, b) => b[1] - a[1]).slice(0, DRY_RUN_TOP_SESSIONS);
  console.log('[dry-run] top sessions by turn count:');
  for (const [sid, count] of sorted) {
    console.log(`  ${sid}: ${count} turns`);
  }
}

/** Stored scores a run meta-evaluates beside its own records, and the turns they scored. */
type MetaEvalBacklog = { originals: MetaEvalOriginal[]; turns: readonly Turn[] };

/**
 * Score `allTurns` with the LLM judge — consolidated unless --per-criterion,
 * through the Message Batches API under --batch — then meta-evaluate the
 * sample of its records and of `metaBacklog`, and report the run's summary,
 * setting a failing exit code when it flags one.
 */
async function judgeTurns(
  allTurns: Turn[],
  existingKeys: Set<string>,
  judgeKey: JudgeKey,
  { judgeSpec, metaBacklog }: { judgeSpec: JudgeSpec; metaBacklog: MetaEvalBacklog },
): Promise<EvalRecord[]> {
  const batch = judgeSpec.mode === 'batch';
  const consolidated = judgeSpec.method === JUDGE_METHODS.CONSOLIDATED;
  const estimatedUsd = estimateJudgeRunWithMetaEval(allTurns, batch, consolidated, judgeSpec.model).costUsd;
  const usage = createUsageTotals();
  const hallucinationGaps: Turn[] = [];
  const judged: ConsolidatedCriteriaOptions = { judge: judgeSpec, onHallucinationGap: (turn) => { hallucinationGaps.push(turn); } };
  const batchProvider = batch
    ? await createBatchProvider({
      model: judgeSpec.model,
      maxTokens: JUDGE_MAX_TOKENS,
      onUsage: (u) => addUsage(usage, u),
      ...batchVendorOptions(judgeSpec.provider, judgeKey.apiKey),
    })
    : undefined;
  // Consolidated (the default): one call per turn, judge-consolidated.ts, also
  // through an LLMJudge. Its synchronous provider gets the judge key and the
  // run's usage totals, so it bills and reports exactly as the per-criterion
  // path does; under --batch it rides the same batch provider (JCP3), whichever
  // vendor batches it. The meta-eval asks through it too. A spec vendor runs
  // only the consolidated path.
  let judge: LLMJudge;
  let consolidatedJudge: LLMJudge;
  if (batchProvider) {
    judge = createLLMJudge(batchProvider, true);
    consolidatedJudge = judge;
  } else if (isSpecJudgeProvider(judgeSpec.provider)) {
    consolidatedJudge = createVendorConsolidatedJudge({ vendor: judgeSpec.provider, model: judgeSpec.model, onUsage: (u) => addUsage(usage, u) });
    judge = consolidatedJudge;
  } else {
    judge = createLLMJudge(await createAnthropicProvider(judgeKey.apiKey, usage, undefined, judgeSpec.model));
    consolidatedJudge = await createAnthropicConsolidatedJudge({ apiKey: judgeKey.apiKey, model: judgeSpec.model, onUsage: (u) => addUsage(usage, u) });
  }
  let allEvals: EvalRecord[][];
  if (batchProvider) {
    allEvals = consolidated
      ? await evaluateTurnsConsolidatedBatched({ batch: batchProvider, judge: consolidatedJudge }, allTurns, existingKeys, judged)
      : await evaluateTurnsBatched(batchProvider, judge, allTurns, { existingKeys, judge: judgeSpec });
  } else {
    const evaluate = consolidated
      ? createConsolidatedTurnEvaluator(consolidatedJudge, existingKeys, judged)
      : async (turn: Turn): Promise<EvalRecord[]> => evaluateTurn(judge, turn, existingKeys, { judge: judgeSpec });
    allEvals = await processBatch(allTurns, CONCURRENCY, BATCH_DELAY_MS, evaluate);
  }

  const verdicts = allEvals.flat();
  reportHallucinationGaps(hallucinationGaps, judgeSpec.model);
  // After every verdict is in, so the sample is drawn from the run's whole set of scores.
  const originals = [...verdicts.map(record => metaEvalOriginal(record)), ...metaBacklog.originals];
  const metaTurns = [...allTurns, ...metaBacklog.turns];
  const metaEvals = batchProvider
    ? await metaEvaluateRecordsBatched({ batch: batchProvider, judge: consolidatedJudge }, originals, metaTurns, { judge: judgeSpec })
    : await metaEvaluateRecords(
      consolidatedJudge,
      originals,
      metaTurns,
      { judge: judgeSpec, concurrency: CONCURRENCY },
    );
  const flatEvals = [...verdicts, ...metaEvals];

  const prevState = readRunState();
  const summary = summarizeJudgeRun(
    flatEvals.length,
    { byMetric: evalFailures, byClass: failureClasses },
    { usage, estimatedUsd, keySource: judgeKey.source, model: judgeSpec.model, batch },
    prevState,
  );
  (summary.exitCode === 0 ? console.log : console.error)(summary.line);
  // Every run that attempted something becomes the baseline, flagged or not:
  // keeping only clean runs let one flagged run hold the alarm on for good.
  if (summary.attempted > 0) writeRunState(summary.succeeded, summary.attempted);
  if (summary.exitCode !== 0) {
    // Set rather than exit: main's finally must still release the lock,
    // and populate-dashboard.ts reads this code to keep sync running.
    process.exitCode = summary.exitCode;
  }
  return flatEvals;
}

/** Flags judge-evaluations reads itself; --days=/--date= are read by derive's resolvers. */
const JUDGE_CLI: CliSpec = {
  values: [JUDGE_LIMIT_FLAG, JUDGE_PROVIDER_FLAG, JUDGE_MODEL_FLAG],
  switches: [DRY_RUN_FLAG, JUDGE_BATCH_FLAG, JUDGE_PER_CRITERION_FLAG],
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const { cli, requestedLimit, judgeSpec } = exitOnCliArgError('Error:', () => {
    rejectRemovedFlags(args);
    const parsed = parseCli(args, JUDGE_CLI);
    return {
      cli: parsed,
      requestedLimit: positiveIntArg(JUDGE_LIMIT_FLAG, parsed.value(JUDGE_LIMIT_FLAG)),
      judgeSpec: resolveJudgeSpec({
        cli: { provider: parsed.value(JUDGE_PROVIDER_FLAG), model: parsed.value(JUDGE_MODEL_FLAG) },
        batch: parsed.has(JUDGE_BATCH_FLAG),
        // Consolidated is the default (JCP4); --per-criterion opts out.
        method: parsed.has(JUDGE_PER_CRITERION_FLAG) ? JUDGE_METHODS.PER_CRITERION : JUDGE_METHODS.CONSOLIDATED,
      }),
    };
  });
  console.log(`[judge] judge: ${judgeSpec.provider}/${judgeSpec.model} tier=${judgeSpec.tier} method=${judgeSpec.method} prompt=${judgeSpec.promptVersion} mode=${judgeSpec.mode}`);
  const dryRun = cli.has(DRY_RUN_FLAG);
  const consolidated = judgeSpec.method === JUDGE_METHODS.CONSOLIDATED;
  exitOnCliArgError('Error:', () => {
    if (!consolidated && isSpecJudgeProvider(judgeSpec.provider)) {
      throw new CliArgError(`${JUDGE_PER_CRITERION_FLAG} runs on anthropic only; ${judgeSpec.provider} judges the consolidated path`);
    }
  });
  const limit = requestedLimit === undefined ? Infinity : Math.min(requestedLimit, MAX_TURN_LIMIT);

  const dateScope = readScope(resolveDateScope(args), JUDGE_DEFAULT_DAYS);
  let discovery: TurnDiscovery;
  try {
    discovery = await discoverTurns(dateScope);
  } catch (err) {
    // Nothing is spent before this point, so populate carries on without the judge.
    console.error(`[judge] discovery failed: ${describeUnknown(err)}`);
    process.exitCode = JUDGE_EXIT_DISCOVERY_FAILED;
    return;
  }
  const { turns, accounts, existingKeys } = discovery;
  const { records: pending, dropped } = readPendingEvaluations();
  if (dropped > 0) console.warn(`[judge] ${dropped} unreadable lines in ${judgePendingFile()} ignored`);
  if (pending.length > 0) console.log(`[judge] ${pending.length} records from a failed post are posted before this run's`);
  addPendingKeys(existingKeys, pending);
  const select = (keys: Set<string>): TurnSelection => selectTurns(turns, keys, {
    limit,
    judge: judgeSpec,
    ...(!consolidated && { recordNameOf: perCriterionRecordName }),
  });
  // A sampled score whose explanation_quality a failed round never recorded: explained again, within the run's limit.
  const metaBacklog: MetaEvalBacklog = { originals: metaEvalBacklog(missingMetaEvals(discovery.metaEvalCandidates, existingKeys, judgeSpec.model), turns, limit), turns };
  console.log(`[judge] meta-evaluation backlog: ${metaBacklog.originals.length} stored scores without explanation_quality`);

  if (dryRun) {
    const selection = select(existingKeys);
    console.log(`[dry-run] turns: ${formatTurnSelection(selection)}`);
    printDryRun(selection.selected, judgeSpec);
    return;
  }

  // Validate the API key before anything is spent.
  const { provider } = judgeSpec;
  const judgeKey = isSpecJudgeProvider(provider)
    ? exitOnCliArgError('Error:', () => cliVendorApiKey(provider))
    : await resolveWorkingJudgeApiKey();
  if (!judgeKey) {
    console.error(`Error: no working ${JUDGE_API_KEY_ENV} or ${DEFAULT_API_KEY_ENV}: unset, or rejected by Anthropic (use --dry-run to price a run without one)`);
    process.exit(1);
  }

  // Acquire lock to prevent concurrent writes
  const lockFile = acquireLockOrExit();

  try {
    const selection = select(existingKeys);
    console.log(`[judge] turns: ${formatTurnSelection(selection)}`);
    const allTurns = selection.selected;

    resetFailureTracking();

    const flatEvals = await judgeTurns(allTurns, existingKeys, judgeKey, { judgeSpec, metaBacklog });
    if (flatEvals.length > 0 || pending.length > 0) await deliverEvaluations(flatEvals, pending, accounts);
  } finally {
    releaseLock(lockFile);
  }
}

runIfMain(import.meta.url, main, '[judge]');
