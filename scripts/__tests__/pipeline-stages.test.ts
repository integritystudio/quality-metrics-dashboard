import { describe, it, expect } from 'vitest';
import {
  DERIVE_EXIT_INPUT_DRIFT,
  DERIVE_EXIT_POST_FAILED,
  DERIVE_EXIT_READ_FAILED,
  HOOK_GAP_EXIT_FOUND,
  JUDGE_EXIT_BATCH_WALL_CLOCK,
  JUDGE_EXIT_BILLING,
  JUDGE_EXIT_DISCOVERY_FAILED,
  JUDGE_EXIT_HIGH_FAILURE_RATE,
  JUDGE_EXIT_NO_SCORES,
  JUDGE_EXIT_POST_FAILED,
  NETWORK_RETRY_DELAYS_MS,
  SHIP_TURNS_EXIT_DISCOVERY_FAILED,
  SHIP_TURNS_EXIT_POST_FAILED,
  SOFT_FAILURE_EXITS,
  deriveScopeArgs,
  isTransientNetworkFailure,
  judgeScopeArgs,
  nextStepAfter,
  rejectRemovedFlags,
  runWithRetry,
  stagesToRun,
  wantsDeriveRules,
  wantsJudge,
  type StageSwitches,
} from '../pipeline-stages.js';
import { parseCli } from '../cli-args.js';
import { defined } from '../../src/__tests__/support/defined.js';

const MS_PER_MINUTE = 60_000;
const RETRY_DELAYS_MS = [10, 20, 40];
const SYNC_RETRY_WINDOW_MINUTES = { min: 15, max: 30 };

describe('isTransientNetworkFailure', () => {
  it.each([
    ['the DNS failure seen 2026-09-17 and 09-19', "Error: getaddrinfo ENOTFOUND api.integritystudio.ai\n    code: 'ENOTFOUND'"],
    ['the connection reset seen 2026-09-18', '[cause]: Error: read ECONNRESET'],
    ['the undici wrapper around both', 'TypeError: fetch failed'],
    ['a hung socket', 'Error: socket hang up'],
    ['a refused connection', 'connect ECONNREFUSED 127.0.0.1:443'],
  ])('is true for %s', (_label, stderr) => {
    expect(isTransientNetworkFailure(stderr)).toBe(true);
  });

  it.each([
    ['a type error in the script', "TypeError: Cannot read properties of undefined (reading 'length')"],
    ['an auth rejection', 'Cloud API error: 401 Invalid token'],
    ['an org-scope refusal', 'Cloud API error: 403 orgId is not permitted for this credential'],
    ['empty stderr', ''],
  ])('is false for %s', (_label, stderr) => {
    expect(isTransientNetworkFailure(stderr)).toBe(false);
  });
});

describe('runWithRetry', () => {
  const noSleep = async (): Promise<void> => {};

  it('returns the first outcome without sleeping when it needs no retry', async () => {
    const sleeps: number[] = [];

    const outcome = await runWithRetry({
      attempt: () => 'ok',
      shouldRetry: () => false,
      delaysMs: RETRY_DELAYS_MS,
      sleep: ms => { sleeps.push(ms); return Promise.resolve(); },
    });

    expect(outcome).toBe('ok');
    expect(sleeps).toEqual([]);
  });

  it('waits the configured delays in order and stops at the first success', async () => {
    const sleeps: number[] = [];
    const attempts: number[] = [];
    const outcomes = ['fail', 'fail', 'ok'];

    const outcome = await runWithRetry({
      attempt: n => { attempts.push(n); return defined(outcomes[n - 1]); },
      shouldRetry: o => o === 'fail',
      delaysMs: RETRY_DELAYS_MS,
      sleep: ms => { sleeps.push(ms); return Promise.resolve(); },
    });

    expect(outcome).toBe('ok');
    expect(attempts).toEqual(outcomes.map((_, i) => i + 1));
    expect(sleeps).toEqual(RETRY_DELAYS_MS.slice(0, outcomes.length - 1));
  });

  it('gives up after the delays are exhausted and returns the last failure', async () => {
    let calls = 0;
    const delaysMs = [1, 1];

    const outcome = await runWithRetry({
      attempt: () => { calls += 1; return 'fail'; },
      shouldRetry: () => true,
      delaysMs,
      sleep: noSleep,
    });

    expect(outcome).toBe('fail');
    expect(calls).toBe(delaysMs.length + 1);
  });

  it('announces each retry with the wait, the attempt numbers and the failed outcome', async () => {
    const announced: Array<[number, number, number, string]> = [];
    const delaysMs = [5, 6];
    const expectedAnnouncements = [[5, 1, 3, 'fail-1'], [6, 2, 3, 'fail-2']];

    await runWithRetry({
      attempt: (n) => `fail-${n}`,
      shouldRetry: () => true,
      delaysMs,
      sleep: noSleep,
      onRetry: (waitMs, failedAttempt, total, outcome) => { announced.push([waitMs, failedAttempt, total, outcome]); },
    });

    expect(announced).toEqual(expectedAnnouncements);
  });
});

describe('pipeline exit-code contract', () => {
  it('treats a failed derive post as soft, so a network blip no longer stops judge, upload and sync', () => {
    expect(SOFT_FAILURE_EXITS.derive.has(DERIVE_EXIT_POST_FAILED)).toBe(true);
    expect(SOFT_FAILURE_EXITS.derive.has(1)).toBe(false);
  });

  it('treats a failed derive cloud read as soft, so reading /v1/traces first does not reopen that failure', () => {
    expect(SOFT_FAILURE_EXITS.derive.has(DERIVE_EXIT_READ_FAILED)).toBe(true);
  });

  it('treats input drift as soft, so the run completes but still exits non-zero', () => {
    expect(SOFT_FAILURE_EXITS.derive.has(DERIVE_EXIT_INPUT_DRIFT)).toBe(true);
  });

  it('gives every soft code its own number, none of them 0 or the generic 1', () => {
    const codes = [
      JUDGE_EXIT_NO_SCORES,
      JUDGE_EXIT_BILLING,
      JUDGE_EXIT_HIGH_FAILURE_RATE,
      JUDGE_EXIT_POST_FAILED,
      JUDGE_EXIT_DISCOVERY_FAILED,
      JUDGE_EXIT_BATCH_WALL_CLOCK,
      DERIVE_EXIT_POST_FAILED,
      DERIVE_EXIT_READ_FAILED,
      DERIVE_EXIT_INPUT_DRIFT,
    ];

    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).not.toContain(0);
    expect(codes).not.toContain(1);
  });

  it('treats the judge\'s own codes as soft failures and nothing else', () => {
    expect(SOFT_FAILURE_EXITS.judge.has(JUDGE_EXIT_BILLING)).toBe(true);
    expect(SOFT_FAILURE_EXITS.judge.has(JUDGE_EXIT_NO_SCORES)).toBe(true);
    expect(SOFT_FAILURE_EXITS.judge.has(JUDGE_EXIT_POST_FAILED)).toBe(true);
    expect(SOFT_FAILURE_EXITS.judge.has(JUDGE_EXIT_DISCOVERY_FAILED)).toBe(true);
    expect(SOFT_FAILURE_EXITS.judge.has(1)).toBe(false);
    expect(SOFT_FAILURE_EXITS.judge.has(0)).toBe(false);
  });

  // Regression: the 06:00 runs on 2026-09-29 and 09-30 hit the judge's batch
  // wall clock, exited 1, and lost their sync
  // (JUDGE-BATCH-WALLCLOCK-ABORTS-RUN).
  it('treats the judge\'s batch wall clock as soft, so sync still runs', () => {
    expect(SOFT_FAILURE_EXITS.judge.has(JUDGE_EXIT_BATCH_WALL_CLOCK)).toBe(true);
  });

  it('bounds the network retry window to between fifteen and thirty minutes', () => {
    const total = NETWORK_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);

    expect(total).toBeGreaterThanOrEqual(SYNC_RETRY_WINDOW_MINUTES.min * MS_PER_MINUTE);
    expect(total).toBeLessThanOrEqual(SYNC_RETRY_WINDOW_MINUTES.max * MS_PER_MINUTE);
  });
});

describe('nextStepAfter', () => {
  it.each([
    ['hook-gap-check', HOOK_GAP_EXIT_FOUND],
    ['ship-turns', SHIP_TURNS_EXIT_DISCOVERY_FAILED],
    ['ship-turns', SHIP_TURNS_EXIT_POST_FAILED],
    ['derive', DERIVE_EXIT_POST_FAILED],
    ['derive', DERIVE_EXIT_READ_FAILED],
    ['derive', DERIVE_EXIT_INPUT_DRIFT],
    ['judge', JUDGE_EXIT_BILLING],
    ['judge', JUDGE_EXIT_NO_SCORES],
    ['judge', JUDGE_EXIT_HIGH_FAILURE_RATE],
    ['judge', JUDGE_EXIT_POST_FAILED],
    ['judge', JUDGE_EXIT_DISCOVERY_FAILED],
    ['judge', JUDGE_EXIT_BATCH_WALL_CLOCK],
  ] as const)('returns true for soft %s exit %i', (stage, code) => {
    expect(nextStepAfter(stage, code)).toBe(true);
  });

  it.each([
    ['hook-gap-check', 1],
    ['ship-turns', 1],
    ['ship-turns', DERIVE_EXIT_POST_FAILED],
    ['derive', 1],
    ['derive', JUDGE_EXIT_POST_FAILED],
    ['judge', 1],
    ['judge', 0],
  ] as const)('returns false for hard %s exit %i', (stage, code) => {
    expect(nextStepAfter(stage, code)).toBe(false);
  });
});

describe('stagesToRun', () => {
  const NONE: StageSwitches = { dryRun: false, skipDerive: false, skipJudge: false, judge: true, skipShipTurns: false, skipHookGapCheck: false };

  it('runs every stage in order when the judge is asked for and nothing is skipped', () => {
    expect(stagesToRun(NONE)).toEqual(['hook-gap-check', 'derive', 'ship-turns', 'judge']);
  });

  it('leaves out only the judge when it is not asked for, so turns are still shipped for the judge Workflow', () => {
    expect(stagesToRun({ ...NONE, judge: false })).toEqual(['hook-gap-check', 'derive', 'ship-turns']);
  });

  it('leaves out the judge and the two stages that feed it under skipJudge', () => {
    expect(stagesToRun({ ...NONE, skipJudge: true })).toEqual(['derive']);
  });

  it('never runs derive on a dry run, which has no dry mode of its own here', () => {
    expect(stagesToRun({ ...NONE, dryRun: true })).toEqual(['hook-gap-check', 'ship-turns', 'judge']);
  });

  it.each([
    [{ skipDerive: true }, 'derive'],
    [{ skipShipTurns: true }, 'ship-turns'],
    [{ skipHookGapCheck: true }, 'hook-gap-check'],
  ] as const)('leaves out one stage for %o', (switches, stage) => {
    expect(stagesToRun({ ...NONE, ...switches })).toEqual(stagesToRun(NONE).filter(name => name !== stage));
  });
});

const parseOptIns = (argv: readonly string[]) => parseCli(argv, {
  values: ['--limit', '--judge-provider', '--judge-model'],
  switches: ['--derive-rules', '--skip-derive-rules', '--judge', '--skip-judge', '--skip-judge-scoring', '--batch', '--per-criterion'],
});

describe('wantsDeriveRules', () => {
  it.each([
    [[], false],
    [['--skip-derive-rules'], false],
    [['--derive-rules'], true],
  ])('reads %j as %s', (argv, wanted) => {
    expect(wantsDeriveRules(parseOptIns(argv))).toBe(wanted);
  });

  it('refuses both flags at once', () => {
    expect(() => wantsDeriveRules(parseOptIns(['--derive-rules', '--skip-derive-rules']))).toThrow(/contradict/);
  });
});

describe('wantsJudge', () => {
  it.each([
    [[], false],
    [['--skip-judge'], false],
    [['--skip-judge-scoring'], false],
    [['--judge'], true],
    [['--judge', '--batch', '--limit', '5'], true],
  ])('reads %j as %s', (argv, wanted) => {
    expect(wantsJudge(parseOptIns(argv))).toBe(wanted);
  });

  it.each(['--skip-judge', '--skip-judge-scoring'])('refuses --judge with %s', flag => {
    expect(() => wantsJudge(parseOptIns(['--judge', flag]))).toThrow(/contradict/);
  });

  it.each([
    ['--batch'], ['--per-criterion'], ['--limit', '5'], ['--judge-provider', 'openai'], ['--judge-model', 'm'],
  ])('refuses %s without --judge instead of skipping the judge silently', (...argv) => {
    expect(() => wantsJudge(parseOptIns(argv))).toThrow(`${argv[0]} needs --judge`);
  });
});

describe('judgeScopeArgs', () => {
  it('reads the last seven days when populate is given nothing', () => {
    expect(judgeScopeArgs(['--limit', '100', '--batch'])).toEqual(['--days=7']);
  });

  it('takes the day count from its override', () => {
    expect(judgeScopeArgs(['--judge-days=30'])).toEqual(['--days=30']);
  });

  it('reads an override given as the next argument', () => {
    expect(judgeScopeArgs(['--judge-days', '30'])).toEqual(['--days=30']);
  });

  it.each([
    ['a zero day count', ['--judge-days=0'], /--judge-days must be a positive integer/],
    ['a fractional day count', ['--judge-days=1.5'], /--judge-days must be a positive integer/],
    ['a day count with trailing text', ['--judge-days=7d'], /--judge-days must be a positive integer/],
  ])('rejects %s', (_label, args, message) => {
    expect(() => judgeScopeArgs(args)).toThrow(message);
  });
});

describe('deriveScopeArgs', () => {
  it('reads seven days and posts only the last two when populate is given nothing', () => {
    expect(deriveScopeArgs(['--limit', '100', '--batch'])).toEqual(['--days=7', '--post-days=2']);
  });

  it("takes the day count from its own override, not the judge's", () => {
    const args = ['--derive-days=14', '--judge-days=30'];

    expect(deriveScopeArgs(args)).toEqual(['--days=14', '--post-days=2']);
    expect(judgeScopeArgs(args)).toEqual(['--days=30']);
  });

  it.each([
    ['a zero day count', ['--derive-days=0'], /--derive-days must be a positive integer/],
  ])('rejects %s', (_label, args, message) => {
    expect(() => deriveScopeArgs(args)).toThrow(message);
  });
});

describe('rejectRemovedFlags', () => {
  it.each([
    ['--backfill', /--backfill was removed: the judge writes no placeholder scores/],
    ['--seed', /--seed was removed: the judge has no offline mode/],
    ['--source', /--source was removed: derive and the judge read the cloud only/],
    ['--source=cloud', /--source was removed/],
    ['--derive-source=local', /--derive-source was removed/],
    ['--judge-source=local', /--judge-source was removed/],
    ['--skip-upload', /--skip-upload was removed: populate has no upload stage/],
    ['--content=local', /--content was removed: the judge reads turn text from the cloud only/],
    ['--content=cloud', /--content was removed/],
  ])('refuses %s instead of running the stage without it', (flag, message) => {
    expect(() => rejectRemovedFlags(['--limit', '5', flag])).toThrow(message);
  });

  it('accepts the flags the stages still read', () => {
    expect(() => rejectRemovedFlags(['--dry-run', '--batch', '--per-criterion', '--limit', '5', '--days=7', '--sources'])).not.toThrow();
  });
});
