/**
 * Shared contract between populate-dashboard.ts (the stage orchestrator) and
 * the stages it runs.
 *
 * Kept apart from both so the orchestrator can read the judge's exit codes
 * without importing the judge (which pulls in p-limit and the judge library),
 * and so the retry policy is a pure function a test can drive with a fake
 * clock instead of a real thirty-minute wait.
 */

import { CliArgError, parseCli, positiveIntArg, type CliArgs } from './cli-args.js';
import { sleep } from './sleep.js';
import { DURATION_MS, TIME_MS } from '../../src/lib/core/units.js';

/** judge-evaluations exit: calls were refused for billing (credit balance). Nothing to retry; the fix is external. */
export const JUDGE_EXIT_BILLING = 4;
/** judge-evaluations exit: evaluations were attempted and none produced a score. */
export const JUDGE_EXIT_NO_SCORES = 3;
/**
 * judge-evaluations exit: more than half the attempts failed, or the success
 * count dropped significantly from the previous run. Indicates a request-shape
 * or model-output regression that a 0-score check would not catch.
 */
export const JUDGE_EXIT_HIGH_FAILURE_RATE = 5;
/**
 * judge-evaluations exit: turns were scored, but ingest refused the post. The
 * records are kept in `.judge-pending.jsonl` and sent first on the next run, so
 * nothing is lost; re-sending is safe, because ingest drops an evaluationId it
 * already holds.
 */
export const JUDGE_EXIT_POST_FAILED = 6;
/**
 * judge-evaluations exit: discovery failed before any turn was judged, so
 * nothing was spent. The cause is usually the network,
 * and the next run picks the same turns up.
 */
export const JUDGE_EXIT_DISCOVERY_FAILED = 7;
/**
 * judge-evaluations exit: `--batch` ran out of wall clock with a batch still
 * processing (JUDGE-BATCH-WALLCLOCK-ABORTS-RUN). The batch was cancelled, the
 * scores it had already produced were kept and posted, and the rest of the
 * run's requests were abandoned; the next run picks those turns up again.
 * Numbered 12: 8 to 10 are taken, and 11 was the removed upload stage's.
 */
export const JUDGE_EXIT_BATCH_WALL_CLOCK = 12;
/**
 * derive-evaluations exit: its post to ingest failed (DERIVE-POST-FAILURE-ABORTS-PIPELINE).
 * Nothing is lost: the next unscoped run re-posts the last two days, and ingest
 * drops ids it already holds. Derive is the first stage that needs the
 * network, so populate waits out a transient failure and then
 * carries on rather than losing the whole run.
 */
export const DERIVE_EXIT_POST_FAILED = 8;
/**
 * derive-evaluations exit: reading `/v1/traces` failed, so nothing was
 * derived, written or posted. The next run reads the same window again.
 */
export const DERIVE_EXIT_READ_FAILED = 9;
/**
 * derive-evaluations exit: records were delivered, but some day's input no
 * longer matches what the derivations read, most likely a hooks-side rename
 * (HOOK-RENAME-SILENT). Soft, so the run still completes, but non-zero, so
 * the launchd wrapper logs FAILED.
 */
export const DERIVE_EXIT_INPUT_DRIFT = 10;

/**
 * ship-turn-content exit: discovering turns or reading what the cloud holds
 * failed, so nothing was sent. The next run covers the same window.
 */
export const SHIP_TURNS_EXIT_DISCOVERY_FAILED = 13;
/**
 * ship-turn-content exit: a POST /v1/turns batch failed (or no ingest URL is
 * set). Re-running is safe: ingest keeps the first copy of each turn key.
 */
export const SHIP_TURNS_EXIT_POST_FAILED = 14;

/**
 * hook-gap-check exit: a background session closed turns without running its
 * hooks, so their telemetry was never written (seen on CLI 2.1.330 for
 * background sessions launched from `~`). Soft: nothing in this run is wrong,
 * but the launchd wrapper should log it.
 */
export const HOOK_GAP_EXIT_FOUND = 15;

/** The stages populate-dashboard.ts runs, in run order. */
export const PIPELINE_STAGES = ['hook-gap-check', 'derive', 'ship-turns', 'judge'] as const;
export type PipelineStage = typeof PIPELINE_STAGES[number];

/** The switches of a populate run that decide which stages it runs. */
export type StageSwitches = {
  dryRun: boolean;
  skipDerive: boolean;
  /** Leaves out the judge and the two stages that only feed it. */
  skipJudge: boolean;
  /** Runs the local judge. Off unless asked for: the parent's judge Workflow scores the same turns, so both is paying twice. */
  judge: boolean;
  skipShipTurns: boolean;
  skipHookGapCheck: boolean;
}

/** The stages a populate run with these switches runs, in run order. */
export function stagesToRun(switches: StageSwitches): PipelineStage[] {
  const { dryRun, skipDerive, skipJudge, judge, skipShipTurns, skipHookGapCheck } = switches;
  const runs: Record<PipelineStage, boolean> = {
    'hook-gap-check': !skipJudge && !skipHookGapCheck,
    derive: !dryRun && !skipDerive,
    'ship-turns': !skipJudge && !skipShipTurns,
    judge: judge && !skipJudge,
  };
  return PIPELINE_STAGES.filter(stage => runs[stage]);
}

/**
 * Each stage's exits populate-dashboard.ts forwards to its own exit instead of
 * aborting: the stage already said why on its stderr, and the stages after it
 * still deserve to run (the judge on the turns already in the cloud, derive's
 * rule-based records still reaching it).
 */
export const SOFT_FAILURE_EXITS: Readonly<Record<PipelineStage, ReadonlySet<number>>> = {
  'hook-gap-check': new Set([HOOK_GAP_EXIT_FOUND]),
  derive: new Set([DERIVE_EXIT_POST_FAILED, DERIVE_EXIT_READ_FAILED, DERIVE_EXIT_INPUT_DRIFT]),
  'ship-turns': new Set([SHIP_TURNS_EXIT_DISCOVERY_FAILED, SHIP_TURNS_EXIT_POST_FAILED]),
  judge: new Set([
    JUDGE_EXIT_BILLING,
    JUDGE_EXIT_NO_SCORES,
    JUDGE_EXIT_HIGH_FAILURE_RATE,
    JUDGE_EXIT_POST_FAILED,
    JUDGE_EXIT_DISCOVERY_FAILED,
    JUDGE_EXIT_BATCH_WALL_CLOCK,
  ]),
};

/** True when the pipeline should go on to the next stage after `stage` exits with `exitCode`. */
export function nextStepAfter(stage: PipelineStage, exitCode: number): boolean {
  return SOFT_FAILURE_EXITS[stage].has(exitCode);
}

/** The `--source=` family chose between local telemetry files and the cloud; only the cloud remains. */
const CLOUD_ONLY_REASON = 'derive and the judge read the cloud only';

/**
 * Flags a stage no longer reads, each with why. Unknown flags are otherwise
 * ignored, so a stale one would run the stage as if it were absent, which for
 * the judge is a paid run.
 */
const KV_SYNC_MOVED_REASON = 'populate has no KV sync stage: the kv-sync Workflow writes the dashboard keys hourly';
const REMOVED_FLAGS: ReadonlyMap<string, string> = new Map([
  ['--backfill', 'the judge writes no placeholder scores'],
  ['--seed', 'the judge has no offline mode (use --dry-run to price a run)'],
  ['--source', CLOUD_ONLY_REASON],
  ['--judge-source', CLOUD_ONLY_REASON],
  ['--derive-source', CLOUD_ONLY_REASON],
  ['--skip-upload', 'populate has no upload stage: derive and the judge post their own records'],
  ['--content', 'the judge reads turn text from the cloud only (ship-turn-content posts it)'],
  ['--skip-sync', KV_SYNC_MOVED_REASON],
  ['--sync-budget', KV_SYNC_MOVED_REASON],
  ['--direct-hallucination', 'the judge scores hallucination on every turn with tool results'],
]);

/** Throw on the first removed flag in `args`, given bare or as `--flag=value`. */
export function rejectRemovedFlags(args: readonly string[]): void {
  for (const arg of args) {
    const [name = arg] = arg.split('=');
    const reason = REMOVED_FLAGS.get(name);
    if (reason !== undefined) throw new CliArgError(`${name} was removed: ${reason}`, 'unknown');
  }
}

/** Stage flag: `--days=N` for the last N UTC days. */
export const DAYS_FLAG = '--days=';
/** derive flag: post only records from the last N days, whatever `--days=` read. */
export const POST_DAYS_FLAG = '--post-days=';

/**
 * How far back derive posts when nothing narrower is asked for: an unscoped
 * run, and every populate run through `--post-days=`. Matches the span
 * shipper's two-day window; ingest drops a re-sent id, so a record posted
 * twice is harmless, but a wider window re-sends every run.
 */
export const DERIVE_POST_WINDOW_DAYS = 2;

/**
 * How far back the judge looks unless told otherwise: the last seven UTC
 * days. Seven is the dashboard's default period (`DEFAULT_PERIOD` in
 * src/lib/constants.ts), so every run keeps that window judged; a turn older
 * than the scope is never picked. Run on its own, judge-evaluations uses the
 * same window.
 */
export const JUDGE_DEFAULT_DAYS = 7;
/** populate flag that overrides the judge's scope for one run. */
const JUDGE_DAYS_FLAG = '--judge-days=';

/**
 * How far back derive reads unless told otherwise: the last
 * seven UTC days, posting only the last
 * `DERIVE_POST_WINDOW_DAYS` of it. The read is wider than the post so a
 * session-level record (task_completion, handoff_correctness) is built from
 * the whole session: a session that began before the read window would score
 * on part of its spans, and each run's slide would post it again under a new
 * id. Seven also sets the calibration corpus, since `.calibration-state.json`
 * is computed over every record derived. Run on its own, derive uses the same
 * window and posts the same two days.
 */
export const DERIVE_DEFAULT_DAYS = 7;
/** populate flag that overrides derive's scope for one run. */
const DERIVE_DAYS_FLAG = '--derive-days=';

type StageScope = {
  daysFlag: string;
  defaultDays: number;
}

/** A stage's `--days=` from its populate override, else its default. Removed flags are populate's `readArgs` check. */
function stageScopeArgs(args: readonly string[], scope: StageScope): string[] {
  const cli = parseCli(args, { values: [scope.daysFlag] });
  const days = positiveIntArg(scope.daysFlag, cli.value(scope.daysFlag)) ?? scope.defaultDays;
  return [`${DAYS_FLAG}${days}`];
}

/**
 * The judge's `--days=` for a populate run given `args`.
 * Throws on a bad override, so populate can stop before any stage runs.
 */
export function judgeScopeArgs(args: readonly string[]): string[] {
  return stageScopeArgs(args, {
    daysFlag: JUDGE_DAYS_FLAG,
    defaultDays: JUDGE_DEFAULT_DAYS,
  });
}

/**
 * derive's `--days=` and `--post-days=` for a populate run given
 * `args`. Throws on a bad override, like `judgeScopeArgs`.
 */
export function deriveScopeArgs(args: readonly string[]): string[] {
  const scope = stageScopeArgs(args, {
    daysFlag: DERIVE_DAYS_FLAG,
    defaultDays: DERIVE_DEFAULT_DAYS,
  });
  return [...scope, `${POST_DAYS_FLAG}${DERIVE_POST_WINDOW_DAYS}`];
}

/**
 * judge-evaluations flag: run through the Message Batches API — half price,
 * results within minutes, nobody waiting. Passed by the scheduled pipeline
 * and forwarded by populate-dashboard.ts.
 */
export const JUDGE_BATCH_FLAG = '--batch';

/**
 * judge-evaluations flag: score every criterion in its own call instead of the
 * default consolidated one call per turn (JCP4, 2026-09-22). ~10x the cost;
 * kept for comparison runs and as the way back if the default regresses.
 */
export const JUDGE_PER_CRITERION_FLAG = '--per-criterion';
/** judge-evaluations flag populate forwards: a cap on turns judged. */
export const JUDGE_LIMIT_FLAG = '--limit';
/** judge-evaluations flags populate forwards: the judge's provider and model, over JUDGE_PROVIDER / JUDGE_MODEL (judge-spec.ts). */
export const JUDGE_PROVIDER_FLAG = '--judge-provider';
export const JUDGE_MODEL_FLAG = '--judge-model';
/** Every stage's preview switch: compute and report, write nothing. */
export const DRY_RUN_FLAG = '--dry-run';
/**
 * derive-evaluations flag, forwarded by populate-dashboard.ts: also derive the
 * four rule metrics, calibration and the input-drift check. Off by default:
 * they are the parent's derive Workflow's (`services/dashboard-pipeline-workflow`),
 * and a run here overwrites its `meta:calibration` from this machine's state.
 */
export const DERIVE_RULES_FLAG = '--derive-rules';
/** The default since 2026-12-22; still accepted, since the parent's wrapper passes it. */
export const DERIVE_SKIP_RULES_FLAG = '--skip-derive-rules';
/** populate flag: run the local judge, which spends on turns the judge Workflow also covers. */
export const JUDGE_FLAG = '--judge';
/** populate flag: leave out the judge and the two stages that feed it. */
export const SKIP_JUDGE_FLAG = '--skip-judge';
/** populate flag: the default since 2026-12-22; still accepted, since the parent's wrapper passes it. */
export const SKIP_JUDGE_SCORING_FLAG = '--skip-judge-scoring';

const JUDGE_VALUE_FLAGS = [JUDGE_LIMIT_FLAG, JUDGE_PROVIDER_FLAG, JUDGE_MODEL_FLAG];
const JUDGE_SWITCH_FLAGS = [JUDGE_BATCH_FLAG, JUDGE_PER_CRITERION_FLAG];

/** Whether derive should run the rule metrics. Throws when the flags contradict each other. */
export function wantsDeriveRules(cli: CliArgs): boolean {
  const wanted = cli.has(DERIVE_RULES_FLAG);
  if (wanted && cli.has(DERIVE_SKIP_RULES_FLAG)) {
    throw new CliArgError(`${DERIVE_RULES_FLAG} and ${DERIVE_SKIP_RULES_FLAG} contradict each other`);
  }
  return wanted;
}

/**
 * Whether populate should run the local judge. Throws when the flags contradict
 * each other, and on a judge option without `--judge`: a command written when
 * the judge ran by default must not pass for one that judged.
 */
export function wantsJudge(cli: CliArgs): boolean {
  if (cli.has(JUDGE_FLAG)) {
    const contrary = [SKIP_JUDGE_FLAG, SKIP_JUDGE_SCORING_FLAG].find(flag => cli.has(flag));
    if (contrary) throw new CliArgError(`${JUDGE_FLAG} and ${contrary} contradict each other`);
    return true;
  }
  const option = JUDGE_VALUE_FLAGS.find(flag => cli.value(flag) !== undefined) ?? JUDGE_SWITCH_FLAGS.find(flag => cli.has(flag));
  if (option) {
    throw new CliArgError(`${option} needs ${JUDGE_FLAG}: populate no longer judges by default, since the judge Workflow scores the same turns`);
  }
  return false;
}

const NETWORK_RETRY_COUNT = 5;
/**
 * Waits between a network stage's attempts, in order — five retries, ~30 minutes in
 * total, sized to the 15–35 minute laptop network outages seen in practice
 * (docs/data-pipeline.md § Historical incidents). Bounded so a real code
 * failure cannot hold a run open. Doubling from a minute, capped at fifteen.
 */
export const NETWORK_RETRY_DELAYS_MS: readonly number[] = Array.from(
  { length: NETWORK_RETRY_COUNT },
  (_, retry) => Math.min(TIME_MS.MINUTE * 2 ** retry, DURATION_MS.FIFTEEN_MINUTES),
);

/**
 * Transport-level failure signatures worth waiting out. Deliberately only the
 * shapes that have actually appeared in the pipeline log plus their close
 * kin — an HTTP 4xx from the API is a configuration problem, not weather.
 */
const TRANSIENT_NETWORK_PATTERNS: readonly RegExp[] = [
  /\bENOTFOUND\b/,
  /\bECONNRESET\b/,
  /\bECONNREFUSED\b/,
  /\bETIMEDOUT\b/,
  /\bEAI_AGAIN\b/,
  /\bEHOSTUNREACH\b/,
  /\bENETUNREACH\b/,
  /fetch failed/i,
  /socket hang up/i,
  /UND_ERR_(?:CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT)/,
];

/** True when a failed stage's stderr names a transport failure that a later attempt may not see. */
export function isTransientNetworkFailure(stderr: string): boolean {
  return TRANSIENT_NETWORK_PATTERNS.some(pattern => pattern.test(stderr));
}

export type RetryOptions<T> = {
  /** Runs one attempt. Attempt numbers start at 1. */
  attempt: (attemptNumber: number) => Promise<T> | T;
  /** Whether this outcome is worth another attempt. */
  shouldRetry: (outcome: T) => boolean;
  /** Called before each wait with the wait length, the attempt that just failed, the total attempts, and that attempt's outcome. */
  onRetry?: (waitMs: number, failedAttempt: number, totalAttempts: number, outcome: T) => void;
  /** Waits before retry 1, retry 2, … Defaults to NETWORK_RETRY_DELAYS_MS. */
  delaysMs?: readonly number[];
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}


/**
 * Run `attempt` up to `delaysMs.length + 1` times, waiting `delaysMs[i]` before
 * retry `i`. Returns the first outcome `shouldRetry` declines to retry, or the
 * last attempt's outcome once the delays are exhausted — it never throws on
 * the caller's behalf, so the caller decides what a final failure means.
 */
export async function runWithRetry<T>(options: RetryOptions<T>): Promise<T> {
  const delays = options.delaysMs ?? NETWORK_RETRY_DELAYS_MS;
  const wait = options.sleep ?? sleep;
  const totalAttempts = delays.length + 1;
  let outcome = await options.attempt(1);
  for (const [retry, waitMs] of delays.entries()) {
    if (!options.shouldRetry(outcome)) break;
    options.onRetry?.(waitMs, retry + 1, totalAttempts, outcome);
    // A retry waits on the attempt before it by definition.
    // eslint-disable-next-line no-await-in-loop -- see above
    await wait(waitMs);
    // eslint-disable-next-line no-await-in-loop -- see above
    outcome = await options.attempt(retry + 2);
  }
  return outcome;
}
