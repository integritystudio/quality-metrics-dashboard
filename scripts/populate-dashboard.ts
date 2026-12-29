#!/usr/bin/env tsx
/**
 * Single-command pipeline: derive evaluations and ship turn text for the judge. The dashboard's KV
 * keys are written by the parent's kv-sync Workflow, hourly, from the cloud.
 *
 * Steps:
 *   0. hook-gap-check      → flags background sessions whose turns ran without hooks
 *                            (local transcripts, read-only; skipped by `--skip-judge`,
 *                            `--skip-hook-gap-check` skips it)
 *   1. derive-evaluations  → the five agent heuristics from local transcripts
 *                            over the cloud's last 7 days of spans, the last 2 days
 *                            POSTed to ingest (`--days=7 --post-days=2`); with
 *                            `--derive-rules` also the rule metrics (tool_correctness,
 *                            evaluation_latency, task_completion, handoff_correctness) and
 *                            calibration, which the parent's derive Workflow owns
 *   2. ship-turn-content   → redacted turn text from this machine's transcripts,
 *                            POSTed to ingest per account over the judge's scope
 *                            (`--skip-judge` and `--skip-ship-turns` skip it)
 * No stage judges: the parent's judge Workflow scores the shipped turns. Step 1 posts its own
 * records, and the hooks' records reach the cloud as log events through the span shipper.
 *
 * Usage:
 *   npm run populate                          # hook gaps, agent heuristics, turn shipping; spends nothing
 *   npm run populate -- --derive-rules        # and derive's rule metrics, which the Workflow also posts
 *   npm run populate -- --dry-run             # preview only, no writes
 *   npm run populate -- --skip-judge          # derive only
 *   npm run populate -- --judge-days=30       # ship turns from the last 30 days instead of 7
 *   npm run populate -- --derive-days=14      # derive over the last 14 days instead of 7
 *
 * `--skip-judge-scoring` and `--skip-derive-rules` name what is now the default and are still accepted.
 *
 * Exit codes (read by the launchd wrapper, which logs FAILED for anything non-zero):
 *   0     every stage succeeded
 *   3-15  a stage's soft failure, forwarded after the remaining stages still
 *         ran; each code is documented on its constant in pipeline-stages.ts
 *   1     any other stage failure, and the pipeline stops there
 *
 * derive-evaluations and ship-turn-content are retried on transient
 * network failures with the bounded schedule in pipeline-stages.ts.
 */

import { sum } from 'd3-array';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  DERIVE_RULES_FLAG,
  DERIVE_SKIP_RULES_FLAG,
  DRY_RUN_FLAG,
  SKIP_JUDGE_FLAG,
  SKIP_JUDGE_SCORING_FLAG,
  rejectRemovedFlags,
  NETWORK_RETRY_DELAYS_MS,
  deriveScopeArgs,
  isTransientNetworkFailure,
  judgeScopeArgs,
  nextStepAfter,
  runWithRetry,
  stagesToRun,
  wantsDeriveRules,
  type PipelineStage,
} from './pipeline-stages.js';
import { exitOnCliArgError, parseCli, type CliSpec } from './cli-args.js';
import { BYTES, TIME_MS } from '../../src/lib/core/units.js';

const SCRIPTS_DIR = import.meta.dirname;
/** Captured stderr ceiling per stage; a stack trace plus warnings is kilobytes, not megabytes. */
// eslint-disable-next-line local/no-magic-numbers-ignore-bitwise -- the multiplier is the named constant's value
const STDERR_CAPTURE_MAX_BYTES = 16 * BYTES.MB;

const SKIP_DERIVE_FLAG = '--skip-derive';
const SKIP_SHIP_TURNS_FLAG = '--skip-ship-turns';
const SKIP_HOOK_GAP_CHECK_FLAG = '--skip-hook-gap-check';
const POPULATE_CLI: CliSpec = {
  switches: [
    SKIP_DERIVE_FLAG, DERIVE_RULES_FLAG, DERIVE_SKIP_RULES_FLAG, SKIP_JUDGE_FLAG, SKIP_JUDGE_SCORING_FLAG, SKIP_SHIP_TURNS_FLAG, SKIP_HOOK_GAP_CHECK_FLAG, DRY_RUN_FLAG,
  ],
};

/**
 * The run's switches and each stage's scope. Both stages read the cloud over
 * the last week unless --derive-days= / --judge-days= say otherwise. Read before any stage runs, so a bad flag stops
 * the run before derive.
 */
type PopulateArgs = {
  skipDerive: boolean;
  deriveRules: boolean;
  skipJudge: boolean;
  skipShipTurns: boolean;
  skipHookGapCheck: boolean;
  dryRun: boolean;
  deriveScope: string[];
  judgeScope: string[];
};

function readArgs(argv: readonly string[]): PopulateArgs {
  rejectRemovedFlags(argv);
  const cli = parseCli(argv, POPULATE_CLI);
  return {
    skipDerive: cli.has(SKIP_DERIVE_FLAG),
    deriveRules: wantsDeriveRules(cli),
    skipJudge: cli.has(SKIP_JUDGE_FLAG),
    skipShipTurns: cli.has(SKIP_SHIP_TURNS_FLAG),
    skipHookGapCheck: cli.has(SKIP_HOOK_GAP_CHECK_FLAG),
    dryRun: cli.has(DRY_RUN_FLAG),
    deriveScope: deriveScopeArgs(argv),
    judgeScope: judgeScopeArgs(argv),
  };
}

const { skipDerive, deriveRules, skipJudge, skipShipTurns, skipHookGapCheck, dryRun, deriveScope, judgeScope } =
  exitOnCliArgError('[populate] Error:', () => readArgs(process.argv.slice(2)));
const stagesRun: ReadonlySet<PipelineStage> = new Set(stagesToRun({ dryRun, skipDerive, skipJudge, skipShipTurns, skipHookGapCheck }));

type StepResult = { name: string; ms: number }
const results: StepResult[] = [];

type StepOutcome =
  | { ok: true; ms: number }
  | { ok: false; ms: number; status: number | null; stderr: string };

/**
 * Run one stage as a child process. With `captureStderr` the child's stderr is
 * buffered and replayed after it exits — the log keeps every line, and the
 * caller can classify the failure.
 */
function runStep(name: string, script: string, extraArgs: readonly string[] = [], captureStderr = false): StepOutcome {
  const start = performance.now();
  const child = spawnSync('npx', ['tsx', join(SCRIPTS_DIR, script), ...extraArgs], {
    stdio: ['inherit', 'inherit', captureStderr ? 'pipe' : 'inherit'],
    cwd: join(SCRIPTS_DIR, '..'),
    encoding: 'utf8',
    maxBuffer: STDERR_CAPTURE_MAX_BYTES,
  });
  const ms = Math.round(performance.now() - start);
  // Typed as string for encoding 'utf8', but null when stderr was inherited.
  const stderr = typeof child.stderr === 'string' ? child.stderr : '';
  if (stderr) process.stderr.write(stderr);
  if (child.error) {
    return { ok: false, ms, status: child.status, stderr: `${stderr}\n${child.error.message}` };
  }
  if (child.status !== 0) {
    return { ok: false, ms, status: child.status, stderr };
  }
  results.push({ name, ms });
  return { ok: true, ms };
}

/**
 * Run a stage that needs the network, waiting out transient failures (DNS,
 * reset connections) on the schedule sized for the evening outages.
 */
async function runWithNetworkRetry(name: string, script: string, extraArgs: readonly string[] = []): Promise<StepOutcome> {
  return runWithRetry<StepOutcome>({
    attempt: () => runStep(name, script, extraArgs, true),
    shouldRetry: outcome => !outcome.ok && isTransientNetworkFailure(outcome.stderr),
    delaysMs: NETWORK_RETRY_DELAYS_MS,
    onRetry: (waitMs, failedAttempt, totalAttempts) => {
      console.error(`[populate] ${name} attempt ${failedAttempt}/${totalAttempts} failed on a transient network error; retrying in ${Math.round(waitMs / TIME_MS.SECOND)} s`);
    },
  });
}

function abort(name: string, outcome: Extract<StepOutcome, { ok: false }>): never {
  console.error(`[populate] ${name} failed with exit ${outcome.status ?? 'signal'} after ${outcome.ms} ms; stopping here`);
  process.exit(1);
}

let pipelineExitCode = 0;

type StageSpec = {
  stage: PipelineStage;
  /** Script basename under scripts/, without `.ts`; also the stage's name in the log. */
  script: string;
  args: readonly string[];
  networkRetry: boolean;
  /** Log wording after a soft failure, before `exiting <code>`. */
  continuation: string;
};

const dryRunArgs = dryRun ? [DRY_RUN_FLAG] : [];

/** The stages in run order. A soft failure carries its code to the exit, so the launchd wrapper logs FAILED. */
const STAGES: readonly StageSpec[] = [
  // Read-only, local and quick, so it runs first.
  {
    stage: 'hook-gap-check',
    script: 'hook-gap-check',
    args: judgeScope,
    networkRetry: false,
    continuation: 'continuing, then ',
  },
  // The first stage that needs the network. A failed read or post loses nothing:
  // the next run covers the same window (DERIVE-POST-FAILURE-ABORTS-PIPELINE).
  {
    stage: 'derive',
    script: 'derive-evaluations',
    args: [...deriveScope, ...(deriveRules ? [DERIVE_RULES_FLAG] : [])],
    networkRetry: true,
    continuation: 'continuing, then ',
  },
  // Over the judge's scope: the turns the judge Workflow may still pick.
  {
    stage: 'ship-turns',
    script: 'ship-turn-content',
    args: [...judgeScope, ...dryRunArgs],
    networkRetry: true,
    continuation: '',
  },
];

/** Run one stage; a soft-failure exit goes to the pipeline's code, anything else stops the run here. */
async function runStage({ stage, script, args, networkRetry, continuation }: StageSpec): Promise<void> {
  const file = `${script}.ts`;
  const outcome = networkRetry
    ? await runWithNetworkRetry(script, file, args)
    : runStep(script, file, args);
  if (outcome.ok) return;
  if (outcome.status !== null && nextStepAfter(stage, outcome.status)) {
    console.error(`[populate] ${script} exited ${outcome.status}; ${continuation}exiting ${outcome.status}`);
    pipelineExitCode = outcome.status;
    return;
  }
  abort(script, outcome);
}

async function main(): Promise<void> {
  for (const spec of STAGES.filter(s => stagesRun.has(s.stage))) {
    // Stages run in order: each reads what the one before it wrote.
    // eslint-disable-next-line no-await-in-loop -- see above
    await runStage(spec);
  }

  const total = sum(results, r => r.ms);
  console.log(`[populate] steps: ${results.map(r => `${r.name}=${r.ms}ms`).join(' ')} total=${total}ms exit=${pipelineExitCode}`);
  if (pipelineExitCode !== 0) process.exit(pipelineExitCode);
}

main().catch((err: unknown) => {
  console.error('[populate] fatal:', err);
  process.exit(1);
});
