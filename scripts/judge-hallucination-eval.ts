#!/usr/bin/env tsx
/**
 * Hallucination re-reference eval (JUDGE-HALLUCINATION-INVERTED-ON-DEFAULT).
 *
 * judge-quality-eval.ts (JCP4) cannot judge whether the consolidated default
 * should stop inverting faithfulness into `hallucination`, for two reasons its
 * backlog entry records: its Haiku scores come from a judge-agreement file
 * written before the per-criterion path stopped inverting, and its reference
 * derives hallucination as 1 - faithfulness too. This script fixes both:
 *
 * - The judge (JUDGE_MODEL, else Haiku) is scored LIVE, three ways, on the same turns: the per-criterion path
 *   (QAG faithfulness + fabrication), and the consolidated call twice, each
 *   judging hallucination as its own criterion (`consolidated`, `consolidatedDirect`).
 * - The reference judges hallucination DIRECTLY: one REFERENCE_MODEL call per
 *   tool turn on HALLUCINATION_CRITERIA. Every other reference score is reused
 *   from the JCP4 results file: same model, same turns, same method, so paying
 *   for it again would buy nothing.
 * - Turns come from the frozen file JCP4 wrote (local/, gitignored).
 *
 * Acceptance (c) is reported as `complement`: per configuration, how many
 * turns have faithfulness + hallucination = 1. The candidate should not.
 *
 * Safety rules, as in judge-quality-eval.ts: `--yes` is required; a marker is
 * written before the first call and the script refuses while it or a results
 * file exists; refuses when the estimate exceeds MAX_ESTIMATED_SPEND_USD and
 * stops issuing calls once measured spend reaches MAX_MEASURED_SPEND_USD.
 *
 * Usage:
 *   doppler run -p integrity-studio -c prd -- npx tsx scripts/judge-hallucination-eval.ts --yes
 *   JUDGE_MODEL=<id> … # judge with <id> instead of Haiku (judge-spec.ts)
 */

import { JUDGE_METRIC_NAMES } from 'observability-toolkit-judge-provider';
import { sum } from 'd3-array';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HALLUCINATION_CRITERIA, type LLMJudge } from '../../src/lib/judge/llm-judge-config.js';
import type { PricingEntry } from '../../src/lib/cost/pricing-cache.js';
import { createAnthropicConsolidatedJudge, createLLMJudge, evaluateTurn, processBatch } from './judge-evaluations.js';
import type { Turn } from './judge-turns.js';
import { resetFailureTracking } from './judge-failures.js';
import { resolveJudgeSpec, type JudgeSpec } from './judge-spec.js';
import {
  evaluateTurnConsolidated,
  scoreCriterion,
  type EvaluationStepsCache,
} from './judge-consolidated.js';
import { estimateSpend } from './judge-agreement.js';
import {
  closestConfiguration as closestAmong,
  compareToReference,
  createReferenceJudge,
  estimateCallInputTokens,
  turnKey,
  FROZEN_TURNS_PATH,
  OUTPUT_TOKENS_PER_CALL_ESTIMATE as REFERENCE_OUTPUT_TOKENS_PER_CALL,
  REFERENCE_CONCURRENCY,
  REFERENCE_EFFORT,
  REFERENCE_MODEL,
  type QualityTurn,
  type ReferenceSummary,
} from './judge-quality-eval.js';
import { runIfMain } from './cli-main.js';
import { getOrThrow } from './collections.js';
import {
  DOCS_DIR,
  EXIT_REFUSED,
  NO_BATCH_DELAY_MS,
  TABLE_NAME_WIDTH,
  admitOneShot,
  createRunGuard,
  formatDiff,
  formatUsd,
  createPerCriterionProvider,
  parseOneShotArgs,
  tableRow,
  scoresByName,
  perCriterionScoresByCriterion,
  spendCapReason,
  turnProgress,
  writeResults,
  type OneShotArgs,
  type TurnErrors,
} from './one-shot-eval.js';
import {
  addCallUsage,
  createCallUsageTotals,
  inputTokenPercentiles,
  judgePricing,
  listCostUsd,
  tokenUsageCostUsd,
  type CallUsageReport,
  type CallUsageTotals,
} from './judge-usage.js';
import { describeUnknown } from '../../src/lib/core/describe-unknown.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The JCP4 results file whose non-hallucination reference scores are reused. */
export const PRIOR_REFERENCE_PATH = join(DOCS_DIR, 'judge-quality-2026-09-22.json');
/**
 * Not yet approved. Sized from JCP4's actuals on the same 30 turns: per-criterion
 * Haiku $2.99, consolidated $0.30 (twice here), and ~1 reference call per tool
 * turn at the ~$0.07 per call JCP4 measured.
 */
export const MAX_ESTIMATED_SPEND_USD = 8;
export const MAX_MEASURED_SPEND_USD = 8;
export const REFERENCE_FLAG = '--reference';
export const MARKER_FILENAME = '.judge-hallucination.started';
export const RESULTS_PREFIX = 'judge-hallucination-';
const LOG_PREFIX = '[hallucination]';
/** A turn whose faithfulness and hallucination sum to 1 within this is inferring, not measuring. */
const COMPLEMENT_EPSILON = 1e-9;

export const CONFIGURATIONS = ['perCriterion', 'consolidated', 'consolidatedDirect'] as const;
export type Configuration = typeof CONFIGURATIONS[number];

const TABLE_CELL_WIDTH = 12;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ParsedArgs = OneShotArgs & { referencePath: string; judge?: JudgeSpec };

export type HallucinationTurn = Pick<QualityTurn, 'sessionId' | 'timestamp' | 'hasTools' | 'expected' | 'reference'>
  & Record<Configuration, Record<string, number>>;

export type ComplementCount = {
  /** Turns with both faithfulness and hallucination. */
  paired: number;
  /** Of those, how many sum to 1. */
  sumToOne: number;
}

// ---------------------------------------------------------------------------
// Arguments and files
// ---------------------------------------------------------------------------

/** The judge is JUDGE_MODEL / JUDGE_PROVIDER from `env`, else Haiku; a bad one is an argument error. */
export function parseArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ParsedArgs {
  return parseOneShotArgs<{ referencePath: string; judge?: JudgeSpec }>(argv, { values: [REFERENCE_FLAG] }, { referencePath: PRIOR_REFERENCE_PATH }, cli => ({
    referencePath: cli.value(REFERENCE_FLAG) ?? PRIOR_REFERENCE_PATH,
    judge: resolveJudgeSpec({ cli: {}, env, batch: false }),
  }));
}

const runGuard = createRunGuard({ markerFilename: MARKER_FILENAME, resultsPrefix: RESULTS_PREFIX, logPrefix: LOG_PREFIX, noun: 'eval' });
export const { listResultsFiles, resultsFilePath, refusalReason } = runGuard;
const { refuse, begin } = runGuard;

export function readPriorReference(path: string): QualityTurn[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { turns?: Array<{ reference?: unknown }> };
  if (!Array.isArray(parsed.turns) || parsed.turns.some(t => typeof t.reference !== 'object' || t.reference === null)) {
    throw new Error(`${path} has no turns with reference scores — not a judge-quality results file`);
  }
  return parsed.turns as QualityTurn[];
}

// ---------------------------------------------------------------------------
// Estimate
// ---------------------------------------------------------------------------

export function estimateRunSpend(
  turns: readonly Turn[],
  judgeModelPricing: PricingEntry,
  referencePricing: PricingEntry,
): { judgeUsd: number; referenceCalls: number; referenceUsd: number; totalUsd: number } {
  const judged = estimateSpend(turns, judgeModelPricing);
  // The candidate is the consolidated call plus one criterion, so price it as a second consolidated run.
  const judgeUsd = judged.perCriterionUsd + 2 * judged.consolidatedUsd;
  const toolTurns = turns.filter(t => t.toolResults.length > 0);
  const inputTokens = sum(toolTurns, t => estimateCallInputTokens(t, HALLUCINATION_CRITERIA));
  const referenceUsd = listCostUsd(inputTokens, toolTurns.length * REFERENCE_OUTPUT_TOKENS_PER_CALL, referencePricing);
  return { judgeUsd, referenceCalls: toolTurns.length, referenceUsd, totalUsd: judgeUsd + referenceUsd };
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

/** The prior reference with its inverted hallucination replaced by a direct verdict, or dropped when there is none. */
export function mergeReference(prior: Record<string, number>, hallucination: number | undefined): Record<string, number> {
  const { [JUDGE_METRIC_NAMES.HALLUCINATION]: _inverted, ...rest } = prior;
  return hallucination === undefined ? rest : { ...rest, [JUDGE_METRIC_NAMES.HALLUCINATION]: hallucination };
}

/** Acceptance (c): a configuration that measures hallucination does not produce faithfulness + hallucination = 1. */
export function countComplements(scores: ReadonlyArray<Record<string, number>>): ComplementCount {
  let paired = 0;
  let sumToOne = 0;
  for (const s of scores) {
    const faith = s[JUDGE_METRIC_NAMES.FAITHFULNESS];
    const hal = s[JUDGE_METRIC_NAMES.HALLUCINATION];
    if (faith === undefined || hal === undefined) continue;
    paired++;
    if (Math.abs(faith + hal - 1) < COMPLEMENT_EPSILON) sumToOne++;
  }
  return { paired, sumToOne };
}

/** Per criterion, the configuration with the lowest MAE against the reference; 'tie' when tied or unpaired. */
export function closestConfiguration(
  summaries: Record<Configuration, ReferenceSummary>,
): Record<string, Configuration | 'tie'> {
  return closestAmong(summaries, CONFIGURATIONS);
}

// ---------------------------------------------------------------------------
// Reference
// ---------------------------------------------------------------------------

/** One REFERENCE_MODEL call on HALLUCINATION_CRITERIA, stored higher-is-worse like the pipeline's records. */
async function scoreReferenceHallucination(
  reference: LLMJudge,
  turn: Turn,
  stepsCache: EvaluationStepsCache,
): Promise<number> {
  return 1 - await scoreCriterion(reference, turn, HALLUCINATION_CRITERIA, stepsCache);
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------


function printTable(
  summaries: Record<Configuration, ReferenceSummary>,
  closest: Record<string, Configuration | 'tie'>,
  complements: Record<Configuration | 'reference', ComplementCount>,
): void {
  console.log(`\n[hallucination] MAE from ${REFERENCE_MODEL} (1–5 scale)`);
  console.log(tableRow(TABLE_CELL_WIDTH, 'criterion', ...CONFIGURATIONS.map(c => c.slice(0, TABLE_CELL_WIDTH - 1)), 'closest'));
  for (const [name, closestVerdict] of Object.entries(closest)) {
    const maes = CONFIGURATIONS.map(c => formatDiff(summaries[c].byCriterion[name]?.meanAbsDiff));
    console.log(tableRow(TABLE_CELL_WIDTH, name, ...maes, closestVerdict));
  }
  console.log(tableRow(TABLE_CELL_WIDTH, 'overall', ...CONFIGURATIONS.map(c => formatDiff(summaries[c].overall.meanAbsDiff))));
  console.log('\n[hallucination] faithfulness + hallucination = 1 (acceptance c: the candidate should read 0)');
  for (const [name, count] of Object.entries(complements)) {
    console.log(`  ${name.padEnd(TABLE_NAME_WIDTH)} ${count.sumToOne}/${count.paired}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const credential = admitOneShot(runGuard, args);
  if (!credential) return;

  const judgeSpec = args.judge ?? resolveJudgeSpec({ cli: {}, batch: false });
  const judgeModelPricing = judgePricing(judgeSpec.model);
  const referencePricing = judgePricing(REFERENCE_MODEL);

  if (!existsSync(FROZEN_TURNS_PATH)) return refuse(`no frozen turns at ${FROZEN_TURNS_PATH}; judge-quality-eval.ts writes them`);
  const frozen = JSON.parse(readFileSync(FROZEN_TURNS_PATH, 'utf8')) as Turn[];
  const byKey = new Map(frozen.map(t => [turnKey(t), t]));
  const prior = readPriorReference(args.referencePath).filter(t => byKey.has(turnKey(t)));
  console.log(`[hallucination] ${prior.length} turns from ${args.referencePath} matched the frozen turns`);
  if (prior.length === 0) return refuse('no prior reference turn matches a frozen turn');

  const estimate = estimateRunSpend(prior.map(t => getOrThrow(byKey, turnKey(t))), judgeModelPricing, referencePricing);
  console.log(
    `[hallucination] estimate: ${judgeSpec.model} ~${formatUsd(estimate.judgeUsd)}, `
    + `${estimate.referenceCalls} reference calls ~${formatUsd(estimate.referenceUsd)}`,
  );
  const overCap = spendCapReason(estimate.totalUsd, MAX_ESTIMATED_SPEND_USD);
  if (overCap) return refuse(overCap);

  const startedAt = begin(DOCS_DIR, { referencePath: args.referencePath, turns: prior.length });
  if (!startedAt) return;

  const totals: Record<Configuration | 'reference', CallUsageTotals> = {
    perCriterion: createCallUsageTotals(),
    consolidated: createCallUsageTotals(),
    consolidatedDirect: createCallUsageTotals(),
    reference: createCallUsageTotals(),
  };
  const model = judgeSpec.model;
  const judge = createLLMJudge(await createPerCriterionProvider(credential.apiKey, usage => addCallUsage(totals.perCriterion, usage), model));
  const consolidated = await createAnthropicConsolidatedJudge({ apiKey: credential.apiKey, model, onUsage: u => addCallUsage(totals.consolidated, u) });
  const direct = await createAnthropicConsolidatedJudge({ apiKey: credential.apiKey, model, onUsage: u => addCallUsage(totals.consolidatedDirect, u) });
  const reference = await createReferenceJudge(credential.apiKey, u => addCallUsage(totals.reference, u));
  const caches: Record<'consolidated' | 'consolidatedDirect' | 'reference', EvaluationStepsCache> = {
    consolidated: new Map(),
    consolidatedDirect: new Map(),
    reference: new Map(),
  };

  const spentUsd = (): number => sum(CONFIGURATIONS, c => tokenUsageCostUsd(totals[c], judgeModelPricing))
    + tokenUsageCostUsd(totals.reference, referencePricing);
  const canSpend = (): boolean => spentUsd() < MAX_MEASURED_SPEND_USD;
  const turnErrors: TurnErrors[] = [];
  resetFailureTracking();

  const progress = turnProgress(LOG_PREFIX, prior.length);
  const scored = await processBatch(prior, REFERENCE_CONCURRENCY, NO_BATCH_DELAY_MS, async (priorTurn): Promise<HallucinationTurn> => {
    const turn = getOrThrow(byKey, turnKey(priorTurn));
    const errors: string[] = [];
    const outcome: HallucinationTurn = {
      sessionId: priorTurn.sessionId,
      timestamp: priorTurn.timestamp,
      hasTools: priorTurn.hasTools,
      expected: priorTurn.expected,
      reference: mergeReference(priorTurn.reference, undefined),
      perCriterion: {},
      consolidated: {},
      consolidatedDirect: {},
    };
    if (!canSpend()) {
      errors.push(`skipped, measured spend reached $${MAX_MEASURED_SPEND_USD}`);
    } else {
      try {
        outcome.perCriterion = perCriterionScoresByCriterion(await evaluateTurn(judge, turn, new Set(), { judge: judgeSpec }));
        outcome.consolidated = scoresByName(
          await evaluateTurnConsolidated(consolidated, turn, new Set(), { stepsCache: caches.consolidated, criteria: { judge: judgeSpec } }),
        );
        outcome.consolidatedDirect = scoresByName(
          await evaluateTurnConsolidated(direct, turn, new Set(), { stepsCache: caches.consolidatedDirect, criteria: { judge: judgeSpec } }),
        );
        if (turn.toolResults.length > 0 && canSpend()) {
          const hallucination = await scoreReferenceHallucination(reference, turn, caches.reference);
          outcome.reference = mergeReference(priorTurn.reference, hallucination);
        }
      } catch (err) {
        errors.push(describeUnknown(err));
      }
    }
    if (errors.length > 0) turnErrors.push({ sessionId: turn.sessionId, timestamp: turn.timestamp, errors });
    progress(` (${formatUsd(spentUsd())} so far)`);
    return outcome;
  });

  const summaries = Object.fromEntries(
    CONFIGURATIONS.map(c => [c, compareToReference(scored, c)]),
  ) as Record<Configuration, ReferenceSummary>;
  const closest = closestConfiguration(summaries);
  const complements = Object.fromEntries(
    [...CONFIGURATIONS, 'reference' as const].map(c => [c, countComplements(scored.map(t => t[c]))]),
  ) as Record<Configuration | 'reference', ComplementCount>;
  const usage = Object.fromEntries(Object.entries(totals).map(([name, t]) => [
    name,
    { ...t, usd: tokenUsageCostUsd(t, name === 'reference' ? referencePricing : judgeModelPricing) } satisfies CallUsageReport,
  ]));

  const results = {
    generatedAt: new Date().toISOString(),
    startedAt: startedAt.toISOString(),
    priorReference: args.referencePath,
    reference: {
      model: REFERENCE_MODEL,
      effort: REFERENCE_EFFORT,
      method: 'hallucination: G-Eval on HALLUCINATION_CRITERIA, judged directly, one call per tool turn; '
        + 'every other criterion reused from the prior reference',
    },
    judgeModel: judgeSpec.model,
    turnsEvaluated: scored.length,
    estimate,
    usage,
    distance: summaries,
    closest,
    complement: complements,
    failures: turnErrors,
    turns: scored,
  };

  const outPath = writeResults(runGuard, startedAt, results);
  printTable(summaries, closest, complements);
  for (const [name, t] of Object.entries(totals)) {
    const pct = inputTokenPercentiles(t);
    if (pct) console.log(`[hallucination] ${name}: input tokens/call median ${pct.median.toLocaleString()}, p90 ${pct.p90.toLocaleString()}`);
  }
  console.log(`\n[hallucination] spent ${formatUsd(spentUsd())}; results written: ${outPath}`);
}

runIfMain(import.meta.url, main, LOG_PREFIX, { fatalExitCode: EXIT_REFUSED });
