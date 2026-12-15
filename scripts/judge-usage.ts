/** Token accounting, list pricing and pre-run cost estimates for the judge. */

import { sum } from 'd3-array';
import { batchMultiplierFor, DEFAULT_CACHE_READ_MULTIPLIER, TOKENS_PER_CHAR, TOKENS_PER_MILLION, type RequestPricing } from '../../src/lib/core/constants-models.js';
import { getEffectivePricing, type PricingEntry } from '../../src/lib/cost/pricing-cache.js';
import { META_EVAL_SAMPLE_RATE, turnCriteria } from 'observability-toolkit-judge-provider';
import { HAIKU_MODEL, META_EVAL_ENABLED } from './judge-criteria.js';
import { fitContextForJudge, type Turn } from './judge-turns.js';

/** Cache writes bill at 1.25x the input rate. */
export const CACHE_CREATION_INPUT_PRICE_RATIO = 1.25;

/** What `batch` multiplies a run's list price by on `pricing`: the catalog's batch multiplier, or 1 for synchronous calls. */
export function runPriceMultiplier(pricing: PricingEntry, batch: boolean): number {
  return batchMultiplierFor(pricing, batch ? 'batch' : 'call');
}

/** The `usage` of one Messages API response; cache counts are null on models without caching. */
export type ProviderUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** The one accounting shape; `ProviderUsage` is converted to it at the SDK boundary and nowhere else. */
export type JudgeTokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

export function toJudgeTokenUsage(usage: ProviderUsage): JudgeTokenUsage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
    cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
  };
}

export function createUsageTotals(): JudgeTokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
}

export function addUsage(totals: JudgeTokenUsage, usage: JudgeTokenUsage): void {
  totals.inputTokens += usage.inputTokens;
  totals.outputTokens += usage.outputTokens;
  totals.cacheCreationInputTokens += usage.cacheCreationInputTokens;
  totals.cacheReadInputTokens += usage.cacheReadInputTokens;
}

export type CallUsageTotals = {
  calls: number;
} & JudgeTokenUsage

/** {@link CallUsageTotals} priced at list rates. */
export type CallUsageReport = {
  usd: number;
} & CallUsageTotals

export function createCallUsageTotals(): CallUsageTotals {
  return { calls: 0, ...createUsageTotals() };
}

export function addCallUsage(totals: CallUsageTotals, usage: JudgeTokenUsage): void {
  totals.calls += 1;
  addUsage(totals, usage);
}

/**
 * List pricing for `model` (the judge's by default), from the pricing cache when it
 * holds the model, else the static table by family; throws rather than pricing a run at $0.
 */
export function judgePricing(model: string = HAIKU_MODEL): PricingEntry {
  const pricing = getEffectivePricing(model);
  if (!pricing) throw new Error(`No pricing data for model ${model}`);
  return pricing;
}

/** Price rows (provider, input and output rates) already reported as having no cache-read price: each once per process. */
const rowsWithoutCacheReadPrice = new Set<string>();

/**
 * The row's cache-read price as a multiple of its input rate. A row with none is an error in the catalog: it is
 * logged once, and its reads are priced at the catalog default so the run's spend is still counted.
 */
function cacheReadMultiplier(pricing: RequestPricing): number {
  if (pricing.cacheReadMultiplier !== undefined) return pricing.cacheReadMultiplier;
  // A free row (a local runtime) costs nothing to read from cache, whatever the multiple.
  if (pricing.input === 0) return DEFAULT_CACHE_READ_MULTIPLIER;
  const provider = 'provider' in pricing && typeof pricing.provider === 'string' ? pricing.provider : '';
  // Keyed by what the row says, not its identity: the catalog builds a fresh row on some lookups.
  const row = `${provider}:${pricing.input}:${pricing.output}`;
  if (!rowsWithoutCacheReadPrice.has(row)) {
    rowsWithoutCacheReadPrice.add(row);
    console.error(`[judge-usage] the ${provider ? `${provider} ` : ''}price row (input ${pricing.input} USD/M) has no cache-read price; cache reads are priced at the default ${DEFAULT_CACHE_READ_MULTIPLIER} of input`);
  }
  return DEFAULT_CACHE_READ_MULTIPLIER;
}

/**
 * USD a usage implies at list rates: input and output as billed, cache reads at the row's cache-read price, and
 * writes at their ratio. The one place judge spend is priced.
 */
export function tokenUsageCostUsd(usage: JudgeTokenUsage, pricing: RequestPricing): number {
  const perToken = (tokens: number, rate: number): number => (tokens / TOKENS_PER_MILLION) * rate;
  const cacheReads = usage.cacheReadInputTokens > 0 ? perToken(usage.cacheReadInputTokens, pricing.input * cacheReadMultiplier(pricing)) : 0;
  return perToken(usage.inputTokens, pricing.input)
    + perToken(usage.outputTokens, pricing.output)
    + cacheReads
    + perToken(usage.cacheCreationInputTokens, pricing.input * CACHE_CREATION_INPUT_PRICE_RATIO);
}

/** List cost of token counts with no cache traffic — how every pre-run estimate is priced. */
export function listCostUsd(inputTokens: number, outputTokens: number, pricing: RequestPricing): number {
  return tokenUsageCostUsd({ inputTokens, outputTokens, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, pricing);
}

/** Estimated tokens for `chars` characters of prompt text (TOKENS_PER_CHAR, rounded up). */
export function charsToTokens(chars: number): number {
  return Math.ceil(chars * TOKENS_PER_CHAR);
}

/** Combined length of `texts`. */
export function totalChars(texts: readonly string[]): number {
  return sum(texts, text => text.length);
}

/** Tokens the judge sees for one turn (tool context fitted as the judge fits it), by chars-per-token. */
export function estimateTurnTokens(turn: Turn): number {
  return charsToTokens(turn.userText.length + turn.assistantText.length + totalChars(fitContextForJudge(turn.toolResults)));
}

/** List cost of an estimate's tokens at `model`'s rates, at the batch rate when `batch`. */
function estimateCostUsd(inputTokens: number, outputTokens: number, batch: boolean, model: string): number {
  const pricing = judgePricing(model);
  return listCostUsd(inputTokens, outputTokens, pricing) * runPriceMultiplier(pricing, batch);
}

/**
 * Estimated output tokens per criterion scored, thinking included: the judge
 * thinks (JUDGE_THINKING at JUDGE_EFFORT) and answers with a short JSON verdict.
 * Consolidated calls on 20 tool turns averaged about 237 per criterion, steps
 * calls amortized (docs/hallucination-probes/, 2026-11-22); with thinking off
 * the same calls used about 110.
 */
export const EST_OUTPUT_TOKENS_PER_EVAL = 240;

/** Criteria a turn is scored on, and so records it gets: the package's every-turn criteria, plus its tool-turn ones with tool results. */
function criteriaPerTurn(turn: Turn): number {
  return turnCriteria(turn.toolResults.length > 0).length;
}

/** Per-criterion calls every turn costs: relevance and coherence. */
const PER_CRITERION_BASE_CALLS = 2;
/**
 * Added with tool results: tool_correctness, and one QAG sweep that scores
 * faithfulness and hallucination together.
 */
const PER_CRITERION_TOOL_CALLS = 2;

export type JudgeRunEstimate = {
  evals: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/**
 * What the run's verdicts should cost before it spends anything, priced from
 * content length (TOKENS_PER_CHAR). The dry-run prints it; a real run prints it
 * beside the usage the API reported, which can run well above it. Pass
 * `batch: true` when `--batch` is set — a batch bills at the model's
 * catalog batch multiplier (`runPriceMultiplier`). Pass `consolidated: true` for the
 * default mode, which sends each turn's content once and answers every
 * criterion in that one call. {@link estimateJudgeRunWithMetaEval} adds the
 * meta-evaluation round.
 */
export function estimateJudgeRun(
  turns: readonly Turn[],
  batch = false,
  consolidated = false,
  model: string = HAIKU_MODEL,
): JudgeRunEstimate {
  if (consolidated) return estimateConsolidatedRun(turns, batch, model);
  let evals = 0;
  let inputTokens = 0;
  for (const t of turns) {
    const turnEvals = PER_CRITERION_BASE_CALLS + (t.toolResults.length > 0 ? PER_CRITERION_TOOL_CALLS : 0);
    const contentChars = t.userText.length + t.assistantText.length + totalChars(t.toolResults);
    evals += turnEvals;
    // Every per-criterion call resends the turn's content.
    inputTokens += charsToTokens(contentChars) * turnEvals;
  }
  const outputTokens = evals * EST_OUTPUT_TOKENS_PER_EVAL;
  const costUsd = estimateCostUsd(inputTokens, outputTokens, batch, model);
  return { evals, inputTokens, outputTokens, costUsd };
}

/**
 * One call per turn: content once, every criterion's reasoning in the reply.
 * The per-criterion steps calls (one per criterion per run) are left out —
 * at most seven short calls, noise beside the verdicts.
 */
export function estimateConsolidatedRun(
  turns: readonly Turn[],
  batch: boolean,
  model: string = HAIKU_MODEL,
): JudgeRunEstimate {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const t of turns) {
    inputTokens += estimateTurnTokens(t);
    outputTokens += criteriaPerTurn(t) * EST_OUTPUT_TOKENS_PER_EVAL;
  }
  const costUsd = estimateCostUsd(inputTokens, outputTokens, batch, model);
  return { evals: turns.length, inputTokens, outputTokens, costUsd };
}

/**
 * The meta-evaluation round: `rate` of the run's records, rounded up, each a
 * call that sends the turn's input and one explanation (priced at one verdict's
 * tokens) and answers with one verdict. Nothing while META_EVAL_ENABLED is off.
 */
export function estimateMetaEvalRun(
  turns: readonly Turn[],
  batch: boolean,
  model: string = HAIKU_MODEL,
  rate: number = META_EVAL_SAMPLE_RATE,
): JudgeRunEstimate {
  if (!META_EVAL_ENABLED) return { evals: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const evals = Math.ceil(sum(turns, criteriaPerTurn) * rate);
  const inputTokens = Math.ceil(sum(turns, t => criteriaPerTurn(t) * (charsToTokens(t.userText.length) + EST_OUTPUT_TOKENS_PER_EVAL)) * rate);
  const outputTokens = evals * EST_OUTPUT_TOKENS_PER_EVAL;
  return { evals, inputTokens, outputTokens, costUsd: estimateCostUsd(inputTokens, outputTokens, batch, model) };
}

/** {@link estimateJudgeRun} and {@link estimateMetaEvalRun} together: what the whole run should cost. */
export function estimateJudgeRunWithMetaEval(
  turns: readonly Turn[],
  batch: boolean,
  consolidated: boolean,
  model: string = HAIKU_MODEL,
): JudgeRunEstimate {
  const verdicts = estimateJudgeRun(turns, batch, consolidated, model);
  const meta = estimateMetaEvalRun(turns, batch, model);
  return {
    evals: verdicts.evals + meta.evals,
    inputTokens: verdicts.inputTokens + meta.inputTokens,
    outputTokens: verdicts.outputTokens + meta.outputTokens,
    costUsd: verdicts.costUsd + meta.costUsd,
  };
}
