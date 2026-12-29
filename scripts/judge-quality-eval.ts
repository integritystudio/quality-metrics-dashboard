#!/usr/bin/env tsx
/**
 * Judge quality eval (JCP4): which Haiku configuration is closer to a reference?
 *
 * judge-agreement.ts measured that the per-criterion and consolidated judges
 * disagree; it cannot say which one is right. This script scores the SAME
 * turns with a stronger reference judge and measures each configuration's
 * distance from it.
 *
 * - Inputs: the Haiku scores already paid for in docs/judge-agreement-*.json.
 *   Nothing is re-scored with Haiku.
 * - Turns: re-located by (sessionId, timestamp) in their sessions' transcripts
 *   (`transcriptsForSessions`) and frozen to local/ (gitignored — raw transcript
 *   content never enters the repo). A re-run reads the frozen file.
 * - Reference: REFERENCE_MODEL, one call PER CRITERION (no halo effect across
 *   criteria), on the same fixed evaluation steps as every judge.
 *   faithfulness is G-Eval on FAITHFULNESS_CRITERIA (the per-criterion path
 *   uses QAG) and hallucination is 1 - faithfulness, as both Haiku paths derived it
 *   when this eval ran (the per-criterion path now scores it by QAG fabrication).
 *
 * Safety rules, all mandatory:
 * - `--yes` is required.
 * - A marker (docs/.judge-quality.started) is written before the first API
 *   call; the script refuses while the marker or any results file exists.
 * - Refuses up front when the estimate exceeds MAX_ESTIMATED_SPEND_USD, and
 *   sends no call whose worst case would take spend past MAX_MEASURED_SPEND_USD:
 *   each call reserves it first and is trued up from its usage (judge-spend-budget.ts).
 *
 * Usage:
 *   doppler run -p integrity-studio -c prd -- npx tsx scripts/judge-quality-eval.ts --yes
 *   … --reference-model <id>   # score against another reference (default REFERENCE_MODEL)
 */

import { JUDGE_METRIC_NAMES, type GenerateOptions, type GenerateResult } from 'observability-toolkit-judge-provider';
import type Anthropic from '@anthropic-ai/sdk';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GEvalConfig } from '../../src/lib/judge/llm-as-judge.js';
import type { PricingEntry } from '../../src/lib/cost/pricing-cache.js';
import { turnKey, type Turn } from './judge-turns.js';
import { extractTurns } from './transcript-turns.js';
import { transcriptsForSessions } from './judge-cloud-source.js';

export { turnKey };
import { createLLMJudge, processBatch } from './judge-evaluations.js';
import { JUDGE_SDK_MAX_RETRIES, judgeCallSlot, SLOTTED_JUDGE_TIMEOUT_MS } from './judge-call-slot.js';
import { createRunSpendBudget, reserveCall, usageCents, type RunSpendBudget } from './judge-spend-budget.js';
import {
  scoreCriterion,
  selectCriteria,
  toFivePointScale,
} from './judge-consolidated.js';
import type { LLMJudge } from '../../src/lib/judge/llm-judge-config.js';
import { DURATION_MS } from '../../src/lib/core/units.js';
import {
  computeAgreement,
  listResultsFiles as listAgreementFiles,
  type CriterionAgreement,
} from './judge-agreement.js';
import { MAX_TOKENS_STOP_REASON, createJudgeAnthropicClient, jsonSchemaFormat, responseText } from './judge-anthropic-client.js';
import { runIfMain } from './cli-main.js';
import { getOrThrow, incrementIn } from './collections.js';
import {
  DOCS_DIR,
  EXIT_REFUSED,
  JSON_INDENT,
  NO_BATCH_DELAY_MS,
  admitOneShot,
  createRunGuard,
  formatDiff,
  formatUsd,
  formatRate,
  padCell,
  parseOneShotArgs,
  tableRow,
  spendCapReason,
  turnProgress,
  writeResults,
  type OneShotArgs,
  type TurnErrors,
} from './one-shot-eval.js';
import {
  addCallUsage,
  charsToTokens,
  createCallUsageTotals,
  judgePricing,
  listCostUsd,
  tokenUsageCostUsd,
  toJudgeTokenUsage,
  totalChars,
  type CallUsageReport,
  type CallUsageTotals,
  type JudgeTokenUsage,
} from './judge-usage.js';
import { describeUnknown } from '../../src/lib/core/describe-unknown.js';
import { CliArgError } from './cli-args.js';
import { fitContextForJudge } from 'observability-toolkit-turn-content';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const REFERENCE_MODEL = 'claude-opus-5';
/** Intelligence-sensitive grading: do not trade reference quality for cost. */
export const REFERENCE_EFFORT = 'high';
/** Thinking counts against max_tokens; non-streaming stays under the SDK timeout at this size. */
const REFERENCE_MAX_TOKENS = 16_000;
/** Each SDK attempt's timeout for a reference call: the SDK's own default, which a 16k-token Opus reply fits. */
const REFERENCE_ATTEMPT_TIMEOUT_MS = DURATION_MS.TEN_MINUTES;
export const REFERENCE_CONCURRENCY = 4;
/**
 * Spend approved for this run on 2026-09-22 was $10. The measured cap is
 * checked before every call, so the overrun is bounded by the calls already
 * in flight (REFERENCE_CONCURRENCY) and the total stays under the approval.
 */
export const MAX_ESTIMATED_SPEND_USD = 9.5;
export const MAX_MEASURED_SPEND_USD = 9.5;
/** Estimate only: adaptive thinking plus the reasoning field, per reference call. */
export const OUTPUT_TOKENS_PER_CALL_ESTIMATE = 1_500;
/** Estimate only: criterion text, steps and anchoring added to the turn content. */
export const PROMPT_OVERHEAD_TOKENS_ESTIMATE = 600;
export const AGREEMENT_FLAG = '--agreement';
export const REFERENCE_MODEL_FLAG = '--reference-model';
export const MARKER_FILENAME = '.judge-quality.started';
export const RESULTS_PREFIX = 'judge-quality-';
export const FROZEN_TURNS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'local', 'judge-quality-turns.json');

const REFUSAL_STOP_REASON = 'refusal';
const TABLE_CELL_WIDTH = 11;
/** The verdict column is wider than the rest. */
const CLOSER_CELL_WIDTH = TABLE_CELL_WIDTH + 2;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ParsedArgs = OneShotArgs & { agreementPath?: string; referenceModel?: string };

/** One turn of a judge-agreement results file. */
export type AgreementTurn = {
  sessionId: string;
  timestamp: string;
  hasTools: boolean;
  expected: string[];
  perCriterion: Record<string, number>;
  consolidated: Record<string, number>;
}

export type QualityTurn = {
  reference: Record<string, number>;
} & AgreementTurn

export type Side = 'perCriterion' | 'consolidated';

/** A configuration's distance from the reference, per criterion, on the 1–5 scale. */
export type ReferenceDistance = {
  paired: number;
  exactMatchRate: number | null;
  meanAbsDiff: number | null;
  /** Mean of (configuration - reference): positive = more lenient than the reference. */
  meanSignedDiff: number | null;
  /** Scored by the configuration, not by the reference. */
  configOnly: number;
  /** Scored by the reference, missing from the configuration. */
  referenceOnly: number;
}

export type ReferenceSummary = {
  byCriterion: Record<string, ReferenceDistance>;
  overall: ReferenceDistance;
}

// ---------------------------------------------------------------------------
// Arguments and files
// ---------------------------------------------------------------------------

export function parseArgs(argv: readonly string[]): ParsedArgs {
  return parseOneShotArgs<{ agreementPath?: string; referenceModel?: string }>(argv, { values: [AGREEMENT_FLAG, REFERENCE_MODEL_FLAG] }, {}, cli => {
    const agreementPath = cli.value(AGREEMENT_FLAG);
    const referenceModel = cli.value(REFERENCE_MODEL_FLAG);
    if (referenceModel !== undefined) {
      try {
        judgePricing(referenceModel);
      } catch (err) {
        throw new CliArgError(`${REFERENCE_MODEL_FLAG} ${referenceModel} cannot be priced: ${describeUnknown(err)}`);
      }
    }
    return {
      ...(agreementPath !== undefined && { agreementPath }),
      ...(referenceModel !== undefined && { referenceModel }),
    };
  });
}

const runGuard = createRunGuard({ markerFilename: MARKER_FILENAME, resultsPrefix: RESULTS_PREFIX, logPrefix: '[quality]', noun: 'eval' });
export const { listResultsFiles, resultsFilePath, refusalReason } = runGuard;
const { refuse, begin } = runGuard;

/** The newest judge-agreement results file, unless one was named. */
export function resolveAgreementPath(docsDir: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const files = listAgreementFiles(docsDir);
  const latest = files[files.length - 1];
  return latest ? join(docsDir, latest) : undefined;
}

export function readAgreementTurns(path: string): AgreementTurn[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { turns?: AgreementTurn[] };
  if (!Array.isArray(parsed.turns)) throw new Error(`${path} has no turns array — not a judge-agreement results file`);
  return parsed.turns;
}

// ---------------------------------------------------------------------------
// Freezing the turns
// ---------------------------------------------------------------------------

/** Re-locate the scored turns in their sessions' transcripts. Unmatched turns are simply absent. */
async function locateTurns(wanted: readonly AgreementTurn[]): Promise<Turn[]> {
  const keys = new Set(wanted.map(t => turnKey(t)));
  const found: Turn[] = [];
  for (const info of transcriptsForSessions(new Set(wanted.map(t => t.sessionId))).transcripts) {
    // eslint-disable-next-line no-await-in-loop -- transcripts are parsed one at a time; a session's turns can be large
    for (const turn of await extractTurns(info)) {
      if (keys.has(turnKey(turn))) found.push(turn);
    }
  }
  return found;
}

async function loadOrFreezeTurns(wanted: readonly AgreementTurn[]): Promise<Turn[]> {
  if (existsSync(FROZEN_TURNS_PATH)) {
    console.log(`[quality] frozen turns read from ${FROZEN_TURNS_PATH}`);
    return JSON.parse(readFileSync(FROZEN_TURNS_PATH, 'utf8')) as Turn[];
  }
  console.log('[quality] locating the agreement run\'s turns through the pipeline…');
  const turns = await locateTurns(wanted);
  mkdirSync(dirname(FROZEN_TURNS_PATH), { recursive: true });
  writeFileSync(FROZEN_TURNS_PATH, `${JSON.stringify(turns, null, JSON_INDENT)}\n`);
  console.log(`[quality] ${turns.length} turns frozen to ${FROZEN_TURNS_PATH}`);
  return turns;
}

// ---------------------------------------------------------------------------
// Estimate
// ---------------------------------------------------------------------------

/** Tokens one reference call sends for this criterion — only the parts the criterion reads. */
export function estimateCallInputTokens(turn: Turn, config: GEvalConfig): number {
  const params = new Set(config.evaluationParams);
  const chars = (params.has('input') ? turn.userText.length : 0)
    + (params.has('output') ? turn.assistantText.length : 0)
    + (params.has('context') ? totalChars(fitContextForJudge(turn.toolResults)) : 0);
  return charsToTokens(chars) + PROMPT_OVERHEAD_TOKENS_ESTIMATE;
}

export function estimateReferenceSpend(
  turns: readonly Turn[],
  pricing: PricingEntry,
): { calls: number; inputTokens: number; outputTokens: number; usd: number } {
  let calls = 0;
  let inputTokens = 0;
  for (const turn of turns) {
    for (const config of selectCriteria(turn, new Set()).criteria) {
      calls++;
      inputTokens += estimateCallInputTokens(turn, config);
    }
  }
  const outputTokens = calls * OUTPUT_TOKENS_PER_CALL_ESTIMATE;
  const usd = listCostUsd(inputTokens, outputTokens, pricing);
  return { calls, inputTokens, outputTokens, usd };
}

// ---------------------------------------------------------------------------
// Distance from the reference
// ---------------------------------------------------------------------------

/**
 * Each configuration against the reference. Exact match and MAE come from
 * computeAgreement (configuration in the first slot, reference in the second);
 * the signed mean is added here because agreement has no direction.
 */
export function compareToReference<K extends string>(
  turns: ReadonlyArray<Record<K, Record<string, number>> & { reference: Record<string, number> }>,
  side: K,
): ReferenceSummary {
  const agreement = computeAgreement(turns.map(t => ({ perCriterion: t[side], consolidated: t.reference })));

  const signedSums = new Map<string, number>();
  let overallSigned = 0;
  for (const turn of turns) {
    for (const [name, value] of Object.entries(turn[side])) {
      const reference = turn.reference[name];
      if (reference === undefined) continue;
      const diff = toFivePointScale(value) - toFivePointScale(reference);
      incrementIn(signedSums, name, diff);
      overallSigned += diff;
    }
  }

  const toDistance = (entry: CriterionAgreement, signedSum: number): ReferenceDistance => ({
    paired: entry.paired,
    exactMatchRate: entry.exactMatchRate,
    meanAbsDiff: entry.meanAbsDiff,
    meanSignedDiff: entry.paired > 0 ? signedSum / entry.paired : null,
    configOnly: entry.perCriterionOnly,
    referenceOnly: entry.consolidatedOnly,
  });

  const byCriterion: Record<string, ReferenceDistance> = {};
  for (const [name, entry] of Object.entries(agreement.byCriterion)) {
    byCriterion[name] = toDistance(entry, signedSums.get(name) ?? 0);
  }
  return { byCriterion, overall: toDistance(agreement.overall, overallSigned) };
}

/** `'tie'` when the lowest MAE is shared or fewer than two configurations scored the criterion. */
export function closestConfiguration<K extends string>(
  summaries: Record<K, ReferenceSummary>,
  configurations: readonly K[],
): Record<string, K | 'tie'> {
  const names = new Set(configurations.flatMap(c => Object.keys(summaries[c].byCriterion)));
  const verdict: Record<string, K | 'tie'> = {};
  for (const name of [...names].toSorted()) {
    const scored = configurations
      .map(c => ({ c, mae: summaries[c].byCriterion[name]?.meanAbsDiff ?? null }))
      .filter((e): e is { c: K; mae: number } => e.mae !== null)
      .toSorted((a, b) => a.mae - b.mae);
    const [best, next] = scored;
    verdict[name] = !best || !next || best.mae === next.mae ? 'tie' : best.c;
  }
  return verdict;
}

export function closerConfiguration(
  perCriterion: ReferenceSummary,
  consolidated: ReferenceSummary,
): Record<string, Side | 'tie'> {
  return closestConfiguration<Side>({ perCriterion, consolidated }, ['perCriterion', 'consolidated']);
}

// ---------------------------------------------------------------------------
// Reference provider
// ---------------------------------------------------------------------------

/**
 * REFERENCE_MODEL as an LLMJudge. Sampling parameters are rejected on this
 * model, so options.temperature is dropped; every call gets REFERENCE_MAX_TOKENS
 * whatever `maxTokens` asks; thinking is adaptive and effort is pinned so the
 * reference is reproducible in configuration, if not in output. Calls queue in the model's slot,
 * so the judge retries nothing and its timeout is only a backstop. With `spend`, each call reserves
 * its worst case before it is sent and is trued up from its usage; a call the slot never sent hands
 * its reservation back, and any other failure keeps it, since the call may have been billed.
 */
export async function createReferenceJudge(
  apiKey: string,
  onUsage: (usage: JudgeTokenUsage) => void,
  model: string = REFERENCE_MODEL,
  spend?: RunSpendBudget,
): Promise<LLMJudge> {
  const { slot, attemptTimeoutMs } = judgeCallSlot(model, REFERENCE_ATTEMPT_TIMEOUT_MS);
  const client = await createJudgeAnthropicClient({ apiKey, maxRetries: JUDGE_SDK_MAX_RETRIES, timeout: attemptTimeoutMs });
  return createLLMJudge({
    retriesInternally: true,
    async generate(prompt: string, { jsonSchema, signal }: GenerateOptions = {}): Promise<GenerateResult> {
      const reservedCents = spend ? reserveCall(spend, prompt.length, REFERENCE_MAX_TOKENS) : 0;
      const send = async (): Promise<Anthropic.Messages.Message> => slot.run(async () => client.messages.create({
        model,
        max_tokens: REFERENCE_MAX_TOKENS,
        thinking: { type: 'adaptive' },
        output_config: {
          effort: REFERENCE_EFFORT,
          ...(jsonSchema && { format: jsonSchemaFormat(jsonSchema) }),
        },
        messages: [{ role: 'user', content: prompt }],
      }, { ...(signal && { signal }) }), signal);
      const response = await send().catch((error: unknown) => {
        // By name: the slot throws the parent's copy of the class, which `instanceof` the npm copy never matches.
        if (spend && error instanceof Error && error.name === 'JudgeBusyError') spend.budget.release(reservedCents);
        throw error;
      });
      const usage = toJudgeTokenUsage(response.usage);
      onUsage(usage);
      if (spend) spend.budget.trueUp(usageCents(usage, spend.pricing), reservedCents);
      if (response.stop_reason === REFUSAL_STOP_REASON) {
        throw new Error(`Reference declined (${response.stop_details?.category ?? 'no category'})`);
      }
      if (response.stop_reason === MAX_TOKENS_STOP_REASON) {
        throw new Error(`Reference truncated at ${MAX_TOKENS_STOP_REASON}`);
      }
      const text = responseText(response.content);
      return { text, usage };
    },
  }, false, { timeoutMs: SLOTTED_JUDGE_TIMEOUT_MS, maxRetries: 0 });
}

/** The reference judge itself: built once, reused for every turn. */
type ReferenceJudge = {
  judge: LLMJudge;
  canSpend: () => boolean;
};

/**
 * One call per criterion. Returns normalized (0–1) scores keyed by record
 * name, with hallucination derived as 1 - faithfulness. A failed criterion is
 * absent and its error lands in `errors`.
 */
async function scoreTurnWithReference(
  { judge, canSpend }: ReferenceJudge,
  turn: Turn,
  errors: string[],
): Promise<Record<string, number>> {
  const selection = selectCriteria(turn, new Set());
  const scores: Record<string, number> = {};

  for (const config of selection.criteria) {
    if (!canSpend()) {
      errors.push(`${config.name}: skipped, measured spend reached $${MAX_MEASURED_SPEND_USD}`);
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- canSpend() above gates each call on what the calls before it booked
      const normalized = await scoreCriterion(judge, turn, config);
      scores[config.name] = normalized;
      if (config.name === JUDGE_METRIC_NAMES.FAITHFULNESS) scores[JUDGE_METRIC_NAMES.HALLUCINATION] = 1 - normalized;
    } catch (err) {
      errors.push(`${config.name}: ${describeUnknown(err)}`);
    }
  }

  // Keep only the records the Haiku paths were expected to produce for this turn.
  return Object.fromEntries(Object.entries(scores).filter(([name]) => selection.recordNames.includes(name)));
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------


/** The three cells one path contributes: exact-match rate, MAE and bias. */
function statCells(stats: ReferenceDistance | undefined): [string, string, string] {
  return [
    formatRate(stats?.exactMatchRate ?? null),
    formatDiff(stats?.meanAbsDiff ?? null),
    formatDiff(stats?.meanSignedDiff ?? null),
  ];
}

/** One criterion's row: the two paths side by side, and which came closer. */
function criterionRow(
  name: string,
  closer: Side | 'tie',
  perCriterion: ReferenceSummary,
  consolidated: ReferenceSummary,
): string {
  const a = name === 'overall' ? perCriterion.overall : perCriterion.byCriterion[name];
  const b = name === 'overall' ? consolidated.overall : consolidated.byCriterion[name];
  return tableRow(
    TABLE_CELL_WIDTH,
    name,
    Math.max(a?.paired ?? 0, b?.paired ?? 0),
    ...statCells(a),
    ...statCells(b),
  ) + padCell(closer, CLOSER_CELL_WIDTH);
}

type SummaryBySide = Record<Side, ReferenceSummary>;

function printTable(
  { perCriterion, consolidated }: SummaryBySide,
  verdict: Record<string, Side | 'tie'>,
  reference: CallUsageReport,
  referenceModel: string,
): void {
  console.log(`\n[quality] distance from ${referenceModel} (1–5 scale; bias > 0 = more lenient)`);
  console.log(
    tableRow(TABLE_CELL_WIDTH, 'criterion', 'n', 'pc exact', 'pc mae', 'pc bias', 'cons exact', 'cons mae', 'cons bias')
    + padCell('closer', CLOSER_CELL_WIDTH),
  );
  const overallCloser: Side = (perCriterion.overall.meanAbsDiff ?? Infinity) < (consolidated.overall.meanAbsDiff ?? Infinity)
    ? 'perCriterion'
    : 'consolidated';
  const rows: Array<[string, Side | 'tie']> = [...Object.entries(verdict), ['overall', overallCloser]];
  for (const [name, closer] of rows) {
    console.log(criterionRow(name, closer, perCriterion, consolidated));
  }
  console.log(
    `\n[quality] reference: ${reference.calls} calls, ${reference.inputTokens} input / ${reference.outputTokens} output tokens, `
    + `${formatUsd(reference.usd)}`,
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const credential = admitOneShot(runGuard, args);
  if (!credential) return;

  const referenceModel = args.referenceModel ?? REFERENCE_MODEL;
  const pricing = judgePricing(referenceModel);

  const agreementPath = resolveAgreementPath(DOCS_DIR, args.agreementPath);
  if (!agreementPath) return refuse('no judge-agreement results file to evaluate; run judge-agreement.ts first');
  const agreementTurns = readAgreementTurns(agreementPath);
  console.log(`[quality] ${agreementTurns.length} scored turns from ${agreementPath}`);

  const turns = await loadOrFreezeTurns(agreementTurns);
  const byKey = new Map(turns.map(t => [turnKey(t), t]));
  const matched = agreementTurns.filter(t => byKey.has(turnKey(t)));
  const unmatched = agreementTurns.length - matched.length;
  console.log(`[quality] ${matched.length} turns matched, ${unmatched} no longer locatable`);
  if (matched.length === 0) return refuse('none of the agreement run\'s turns could be located');

  const estimate = estimateReferenceSpend(matched.map(t => getOrThrow(byKey, turnKey(t))), pricing);
  console.log(
    `[quality] estimate: ~${estimate.calls} reference calls, ~${estimate.inputTokens.toLocaleString()} input / `
    + `~${estimate.outputTokens.toLocaleString()} output tokens, ~${formatUsd(estimate.usd)}`,
  );
  const overCap = spendCapReason(estimate.usd, MAX_ESTIMATED_SPEND_USD);
  if (overCap) return refuse(overCap);

  const startedAt = begin(DOCS_DIR, { agreementPath, turns: matched.length });
  if (!startedAt) return;

  const totals: CallUsageTotals = createCallUsageTotals();
  const spend = createRunSpendBudget(MAX_MEASURED_SPEND_USD, pricing);
  const judge = await createReferenceJudge(credential.apiKey, usage => addCallUsage(totals, usage), referenceModel, spend);
  const referenceJudge: ReferenceJudge = { judge, canSpend: () => spend.budget.hasBudget() };
  const turnErrors: TurnErrors[] = [];

  const progress = turnProgress('[quality]', matched.length);
  const scored = await processBatch(matched, REFERENCE_CONCURRENCY, NO_BATCH_DELAY_MS, async (turn): Promise<QualityTurn> => {
    const errors: string[] = [];
    const reference = await scoreTurnWithReference(referenceJudge, getOrThrow(byKey, turnKey(turn)), errors);
    if (errors.length > 0) turnErrors.push({ sessionId: turn.sessionId, timestamp: turn.timestamp, errors });
    progress(` (${formatUsd(tokenUsageCostUsd(totals, pricing))} so far)`);
    return { ...turn, reference };
  }).finally(spend.dispose);

  const perCriterion = compareToReference(scored, 'perCriterion');
  const consolidated = compareToReference(scored, 'consolidated');
  const distance: SummaryBySide = { perCriterion, consolidated };
  const verdict = closerConfiguration(perCriterion, consolidated);
  const referenceUsage: CallUsageReport = { ...totals, usd: tokenUsageCostUsd(totals, pricing) };

  const results = {
    generatedAt: new Date().toISOString(),
    startedAt: startedAt.toISOString(),
    agreementSource: agreementPath,
    reference: {
      model: referenceModel,
      effort: REFERENCE_EFFORT,
      method: 'G-Eval, one call per criterion, the shared fixed steps; hallucination = 1 - faithfulness',
      pricingUsdPerMillion: { input: pricing.input, output: pricing.output },
      usage: referenceUsage,
    },
    turnsRequested: agreementTurns.length,
    turnsEvaluated: scored.length,
    turnsUnlocatable: unmatched,
    estimate,
    distance,
    closer: verdict,
    failures: turnErrors,
    turns: scored,
  };

  const outPath = writeResults(runGuard, startedAt, results);
  printTable(distance, verdict, referenceUsage, referenceModel);
  console.log(`\n[quality] results written: ${outPath}`);
}

runIfMain(import.meta.url, main, '[quality]', { fatalExitCode: EXIT_REFUSED });
