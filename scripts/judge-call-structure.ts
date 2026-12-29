#!/usr/bin/env tsx
/**
 * Call structure check (T2J2): do one call per criterion and one call for all criteria score turns differently,
 * and does thinking? Scores the same turns in three arms, each RUNS times, through the Message Batches API, and
 * writes docs/judge-call-structure-<YYYY-MM-DD>.json.
 *
 * Every arm sends the consolidated prompt layout and output budget, with one criterion or all of them, so the two
 * thinking arms differ only in call structure and the two per-criterion arms only in thinking. It is not the
 * hooks' own prompt, which lays the turn out differently. A reply is read once and never asked for again.
 *
 * The gap between two arms means something only beyond an arm's gap with its own second run (`retest`). Neither
 * says which arm is more accurate: that needs a reference.
 *
 * Without `--yes` it stops after the estimate and calls no model. The first start freezes the sampled turns to
 * local/ (gitignored), so the run scores the turns the estimate priced; delete that file to sample again.
 *
 * Safety rules, as judge-agreement.ts: `--yes`, one run ever (marker and results file), and a spend cap. The cap
 * is checked against the estimate, then before each batch against what was spent plus that batch's estimate, raised
 * by how far the finished ones ran over theirs. A batch already sent is not stopped, so its own overrun can pass it.
 *
 * Usage:
 *   doppler run -p integrity-studio -c prd -- npx tsx scripts/judge-call-structure.ts [--limit 100] [--yes]
 */

import { join } from 'node:path';
import { fitContextForJudge } from 'observability-toolkit-turn-content';
import type { PricingEntry } from '../../src/lib/cost/pricing-cache.js';
import { EST_OUTPUT_TOKENS_PER_EVAL } from '../src/lib/judge-estimate-constants.js';
import { describeUnknown } from '../../src/lib/core/describe-unknown.js';
import { computeAgreement, sampleTurns, type CriterionAgreement } from './judge-agreement.js';
import type { JudgeReasoningSettings } from './judge-anthropic-client.js';
import { createBatchProvider, settleBatchedTurns, type BatchLLMProvider } from './judge-batch-provider.js';
import { discoverCloudSessions } from './judge-cloud-source.js';
import {
  buildConsolidatedPrompt, buildConsolidatedSchema, CONSOLIDATED_MAX_TOKENS, parseConsolidatedResponse, selectCriteria,
  structuredReply, toFivePointScale, verdictRecords,
} from './judge-consolidated.js';
import { CliArgError, positiveIntArg } from './cli-args.js';
import { runIfMain } from './cli-main.js';
import { readScope } from './derive-evaluations.js';
import { DEFAULT_JUDGE_SPEC } from './judge-spec.js';
import type { Turn } from './judge-turns.js';
import {
  addCallUsage, charsToTokens, createCallUsageTotals, judgePricing, listCostUsd, tokenUsageCostUsd, type CallUsageReport,
} from './judge-usage.js';
import {
  createRunGuard, DOCS_DIR, EXIT_REFUSED, formatDiff, formatRate, formatUsd, loadOrFreezeTurns, LOCAL_DIR, parseOneShotArgs,
  scoresByName, spendCapReason, tableRow, writeResults, YES_REQUIRED_ERROR, type OneShotArgs,
} from './one-shot-eval.js';
import { JUDGE_DEFAULT_DAYS } from './pipeline-stages.js';

export const DEFAULT_LIMIT = 100;
export const LIMIT_FLAG = '--limit';
export const MAX_SPEND_USD = 8;
const RUNS = 2;
const FROZEN_TURNS_PATH = join(LOCAL_DIR, 'judge-call-structure-turns.json');
const LOG_PREFIX = '[call-structure]';
const TABLE_CELL_WIDTH = 12;

type Arm = { consolidated: boolean; thinking: NonNullable<JudgeReasoningSettings['thinking']> };

export const ARMS = {
  'per-criterion': { consolidated: false, thinking: 'disabled' },
  'per-criterion+think': { consolidated: false, thinking: 'adaptive' },
  'consolidated+think': { consolidated: true, thinking: 'adaptive' },
} as const satisfies Record<string, Arm>;
export type ArmName = keyof typeof ARMS;
const ARM_NAMES = Object.keys(ARMS) as ArmName[];

/** What each pair of arms isolates. */
const COMPARISONS = {
  callStructure: ['per-criterion+think', 'consolidated+think'],
  thinking: ['per-criterion', 'per-criterion+think'],
  both: ['per-criterion', 'consolidated+think'],
} as const satisfies Record<string, readonly [ArmName, ArmName]>;

const runGuard = createRunGuard({
  markerFilename: '.judge-call-structure.started', resultsPrefix: 'judge-call-structure-', logPrefix: LOG_PREFIX, noun: 'check',
});

export function parseArgs(argv: readonly string[]): OneShotArgs & { limit: number } {
  return parseOneShotArgs(argv, { values: [LIMIT_FLAG] }, { limit: DEFAULT_LIMIT }, cli => {
    const limit = positiveIntArg(LIMIT_FLAG, cli.value(LIMIT_FLAG)) ?? DEFAULT_LIMIT;
    if (limit > DEFAULT_LIMIT) throw new CliArgError(`${LIMIT_FLAG} ${limit} exceeds the hard maximum of ${DEFAULT_LIMIT}`);
    return { limit };
  });
}

type JudgeCall = { names: string[]; prompt: string };

/** The calls that score `turn` in `arm`: one with every criterion, or one each. */
export function callsFor(turn: Turn, arm: Arm): JudgeCall[] {
  const { criteria } = selectCriteria(turn, new Set());
  const toolContext = fitContextForJudge(turn.toolResults);
  return (arm.consolidated ? [criteria] : criteria.map(config => [config]))
    .map(asked => ({ names: asked.map(config => config.name), prompt: buildConsolidatedPrompt(turn, toolContext, asked) }));
}

export type ArmEstimate = { calls: number; inputTokens: number; usd: number; worstCaseUsd: number };

/** One run of `arm` at batch rates: its real prompts, and EST_OUTPUT_TOKENS_PER_EVAL a verdict; at worst every reply fills its budget. */
export function estimateArm(turns: readonly Turn[], arm: Arm, pricing: PricingEntry): ArmEstimate {
  const calls = turns.flatMap(turn => callsFor(turn, arm));
  const inputTokens = calls.reduce((total, { prompt }) => total + charsToTokens(prompt.length), 0);
  const verdicts = calls.reduce((total, { names }) => total + names.length, 0);
  return {
    calls: calls.length,
    inputTokens,
    usd: listCostUsd(inputTokens, verdicts * EST_OUTPUT_TOKENS_PER_EVAL, pricing, 'batch'),
    worstCaseUsd: listCostUsd(inputTokens, calls.length * CONSOLIDATED_MAX_TOKENS, pricing, 'batch'),
  };
}

/** Normalized scores by criterion, and why each criterion without one has none. */
export type TurnResult = { scores: Record<string, number>; failures: Record<string, string> };

async function scoreCall(provider: BatchLLMProvider, turn: Turn, { names, prompt }: JudgeCall): Promise<TurnResult> {
  try {
    const { text } = await provider.generate(prompt, structuredReply(buildConsolidatedSchema(names)));
    const { records, missing } = verdictRecords(turn, names, parseConsolidatedResponse(text, names), { judge: DEFAULT_JUDGE_SPEC, judgedAtMs: Date.now() });
    return { scores: scoresByName(records), failures: Object.fromEntries([...missing].map(([name, err]) => [name, err.message])) };
  } catch (err) {
    return { scores: {}, failures: Object.fromEntries(names.map(name => [name, describeUnknown(err)])) };
  }
}

/** One run of `arm` over `turns`, in their order. Throws only when the provider itself failed. */
export async function runArm(provider: BatchLLMProvider, turns: readonly Turn[], arm: Arm): Promise<TurnResult[]> {
  return settleBatchedTurns(provider, turns.map(async (turn) => {
    const results = await Promise.all(callsFor(turn, arm).map(async call => scoreCall(provider, turn, call)));
    return {
      scores: Object.assign({}, ...results.map(({ scores }) => scores)) as Record<string, number>,
      failures: Object.assign({}, ...results.map(({ failures }) => failures)) as Record<string, string>,
    };
  }));
}

export type ArmRun = { arm: ArmName; run: number; usage: CallUsageReport; turns: TurnResult[] };

type Agreement = Pick<CriterionAgreement, 'paired' | 'exactMatchRate' | 'meanAbsDiff'>;
type Agreements = { byCriterion: Record<string, Agreement>; overall: Agreement };

/** Agreement over every pair of runs given, turn by turn, on the 1–5 scale. */
function agreementOf(pairs: ReadonlyArray<readonly [ArmRun, ArmRun]>): Agreements {
  const { byCriterion, overall } = computeAgreement(pairs.flatMap(([a, b]) =>
    a.turns.map((turn, i) => ({ perCriterion: turn.scores, consolidated: b.turns[i]?.scores ?? {} }))));
  const trim = ({ paired, exactMatchRate, meanAbsDiff }: CriterionAgreement): Agreement => ({ paired, exactMatchRate, meanAbsDiff });
  return { byCriterion: Object.fromEntries(Object.entries(byCriterion).map(([name, entry]) => [name, trim(entry)])), overall: trim(overall) };
}

/** Each criterion's mean on the 1–5 scale over every score the runs gave. */
function meanScores(runs: readonly ArmRun[]): Record<string, number> {
  const scores = new Map<string, number[]>();
  for (const [name, score] of runs.flatMap(({ turns }) => turns.flatMap(turn => Object.entries(turn.scores)))) {
    scores.set(name, [...(scores.get(name) ?? []), toFivePointScale(score)]);
  }
  return Object.fromEntries([...scores].map(([name, values]) => [name, values.reduce((total, value) => total + value, 0) / values.length]));
}

export type ArmSummary = { meanScores: Record<string, number>; failures: number; calls: number; usd: number; retest: Agreements };

export function summarize(runs: readonly ArmRun[]): { arms: Record<ArmName, ArmSummary>; comparisons: Record<keyof typeof COMPARISONS, Agreements> } {
  const of = (arm: ArmName): ArmRun[] => runs.filter(run => run.arm === arm);
  const pairsOf = (arm: ArmName): Array<readonly [ArmRun, ArmRun]> => {
    const own = of(arm);
    return own.flatMap((a, i) => own.slice(i + 1).map(b => [a, b] as const));
  };
  const arms = Object.fromEntries(ARM_NAMES.map((arm): [ArmName, ArmSummary] => [arm, {
    meanScores: meanScores(of(arm)),
    failures: of(arm).reduce((total, { turns }) => total + turns.reduce((n, { failures }) => n + Object.keys(failures).length, 0), 0),
    calls: of(arm).reduce((total, { usage }) => total + usage.calls, 0),
    usd: of(arm).reduce((total, { usage }) => total + usage.usd, 0),
    retest: agreementOf(pairsOf(arm)),
  }])) as Record<ArmName, ArmSummary>;
  const comparisons = Object.fromEntries(Object.entries(COMPARISONS).map(([name, [a, b]]) =>
    [name, agreementOf(of(a).flatMap(left => of(b).map(right => [left, right] as const)))])) as Record<keyof typeof COMPARISONS, Agreements>;
  return { arms, comparisons };
}

/** What the next batch is likely to bring the run to, its estimate raised by how far the finished ones ran over theirs. */
export function projectedSpendUsd(spentUsd: number, finishedEstimateUsd: number, nextEstimateUsd: number): number {
  const overrun = finishedEstimateUsd > 0 ? Math.max(1, spentUsd / finishedEstimateUsd) : 1;
  return spentUsd + nextEstimateUsd * overrun;
}

/** Every arm once, then every arm again, one batch at a time; `stopped` says why some did not run. */
async function runAll(
  turns: readonly Turn[],
  estimates: Record<ArmName, ArmEstimate>,
  pricing: PricingEntry,
  apiKey: string,
): Promise<{ runs: ArmRun[]; stopped?: string }> {
  const runs: ArmRun[] = [];
  let spentUsd = 0;
  let finishedEstimateUsd = 0;
  for (let run = 1; run <= RUNS; run++) {
    for (const arm of ARM_NAMES) {
      const stopped = spendCapReason(projectedSpendUsd(spentUsd, finishedEstimateUsd, estimates[arm].usd), MAX_SPEND_USD);
      if (stopped) return { runs, stopped };
      const totals = createCallUsageTotals();
      try {
        // eslint-disable-next-line no-await-in-loop -- one batch at a time, so the cap is checked against what the last one cost
        const provider = await createBatchProvider({
          model: DEFAULT_JUDGE_SPEC.model, maxTokens: CONSOLIDATED_MAX_TOKENS, reasoning: { thinking: ARMS[arm].thinking },
          vendorClient: { apiKey }, onUsage: usage => addCallUsage(totals, usage),
        });
        // eslint-disable-next-line no-await-in-loop -- see above
        const results = await runArm(provider, turns, ARMS[arm]);
        const usd = tokenUsageCostUsd(totals, pricing, 'batch');
        runs.push({ arm, run, usage: { ...totals, usd }, turns: results });
        spentUsd += usd;
        finishedEstimateUsd += estimates[arm].usd;
        console.log(`${LOG_PREFIX} ${arm} run ${run}: ${totals.calls} calls, ${formatUsd(usd)}; ${formatUsd(spentUsd)} so far`);
      } catch (err) {
        return { runs, stopped: `${arm} run ${run} failed: ${describeUnknown(err)}` };
      }
    }
  }
  return { runs };
}

function printSummary({ arms, comparisons }: ReturnType<typeof summarize>): void {
  const row = (name: string, ...cells: Array<string | number>): void => { console.log(tableRow(TABLE_CELL_WIDTH, `${name}  `, ...cells)); };
  const cellsOf = ({ paired, exactMatchRate, meanAbsDiff }: Agreement): Array<string | number> => [paired, formatRate(exactMatchRate), formatDiff(meanAbsDiff)];
  row('pair', 'paired', 'exact', 'mean|d|');
  for (const arm of ARM_NAMES) row(`${arm} x2`, ...cellsOf(arms[arm].retest.overall));
  for (const [name, agreement] of Object.entries(comparisons)) row(name, ...cellsOf(agreement.overall));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.error && args.error !== YES_REQUIRED_ERROR) { runGuard.refuse(args.error); return; }

  const turns = await loadOrFreezeTurns(FROZEN_TURNS_PATH, LOG_PREFIX, async () => {
    const { transcripts } = await discoverCloudSessions(readScope(null, JUDGE_DEFAULT_DAYS));
    return (await sampleTurns(transcripts, args.limit)).turns;
  });
  if (turns.length === 0) { runGuard.refuse('no turns to evaluate'); return; }

  const pricing = judgePricing(DEFAULT_JUDGE_SPEC.model);
  const estimates = Object.fromEntries(ARM_NAMES.map(arm => [arm, estimateArm(turns, ARMS[arm], pricing)])) as Record<ArmName, ArmEstimate>;
  const totalOf = (field: keyof ArmEstimate): number => RUNS * ARM_NAMES.reduce((total, arm) => total + estimates[arm][field], 0);
  console.log(`${LOG_PREFIX} ${turns.length} turns (${turns.filter(turn => turn.toolResults.length > 0).length} with tool results), ${RUNS} runs an arm, ${DEFAULT_JUDGE_SPEC.model} at batch rates`);
  for (const arm of ARM_NAMES) {
    const { calls, inputTokens, usd } = estimates[arm];
    console.log(`${LOG_PREFIX} ${arm}: ${calls} calls, ~${inputTokens.toLocaleString()} input tokens, ~${formatUsd(usd)} a run`);
  }
  console.log(`${LOG_PREFIX} total: ${totalOf('calls')} calls, ~${formatUsd(totalOf('usd'))}; at most ${formatUsd(totalOf('worstCaseUsd'))} if every reply filled its budget; cap $${MAX_SPEND_USD}`);
  const overCap = spendCapReason(totalOf('usd'), MAX_SPEND_USD, `freeze fewer turns with ${LIMIT_FLAG}`);
  if (overCap) { runGuard.refuse(overCap); return; }
  if (args.error) { console.log(`${LOG_PREFIX} no model called; ${args.error}`); return; }

  const credential = runGuard.resolveApiKey();
  if (!credential) return;
  const startedAt = runGuard.begin(DOCS_DIR, { turns: turns.length });
  if (!startedAt) return;

  const { runs, stopped } = await runAll(turns, estimates, pricing, credential.apiKey);
  const summary = summarize(runs);
  const outPath = writeResults(runGuard, startedAt, {
    generatedAt: new Date().toISOString(),
    startedAt: startedAt.toISOString(),
    model: DEFAULT_JUDGE_SPEC.model,
    ...(stopped && { stopped }),
    estimates,
    ...summary,
    turns: turns.map(({ sessionId, timestamp, toolResults }) => ({ sessionId, timestamp, hasTools: toolResults.length > 0 })),
    runs,
  });
  printSummary(summary);
  console.log(`${LOG_PREFIX} results written: ${outPath}`);
  if (stopped) runGuard.refuse(`stopped early: ${stopped}`);
}

runIfMain(import.meta.url, main, LOG_PREFIX, { fatalExitCode: EXIT_REFUSED });
