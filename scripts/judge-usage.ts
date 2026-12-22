/** Token accounting, list pricing and pre-run cost estimates for the judge. */

import { quantileSorted, sum } from 'd3-array';
import { rowRequestCostUsd, TOKENS_PER_CHAR, type RequestMode } from '../../src/lib/core/constants-models.js';
import { MAX_STATEMENTS } from '../../src/lib/judge/llm-judge-constants.js';
import { getEffectivePricing, type PricingEntry } from '../../src/lib/cost/pricing-cache.js';
import { JUDGE_METRIC_NAMES, META_EVAL_SAMPLE_RATE, turnCriteria } from 'observability-toolkit-judge-provider';
import { HAIKU_MODEL, META_EVAL_ENABLED } from './judge-criteria.js';
import { type Turn } from './judge-turns.js';
import { fitContextForJudge } from 'observability-toolkit-turn-content';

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
  perCallInputTokens: number[];
} & JudgeTokenUsage

/** {@link CallUsageTotals} priced at list rates. */
export type CallUsageReport = {
  usd: number;
} & CallUsageTotals

export function createCallUsageTotals(): CallUsageTotals {
  return { calls: 0, perCallInputTokens: [], ...createUsageTotals() };
}

export function addCallUsage(totals: CallUsageTotals, usage: JudgeTokenUsage): void {
  totals.calls += 1;
  totals.perCallInputTokens.push(usage.inputTokens);
  addUsage(totals, usage);
}

const MEDIAN_QUANTILE = 0.5;
const P90_QUANTILE = 0.9;

/**
 * Median and p90 of the per-call input token counts in a {@link CallUsageTotals}.
 * Returns `undefined` when no calls were recorded. Rounds to the nearest integer.
 */
export function inputTokenPercentiles(totals: CallUsageTotals): { median: number; p90: number } | undefined {
  const tokens = totals.perCallInputTokens;
  if (tokens.length === 0) return undefined;
  const sorted = tokens.toSorted((a, b) => a - b);
  return {
    median: Math.round(quantileSorted(sorted, MEDIAN_QUANTILE) ?? 0),
    p90: Math.round(quantileSorted(sorted, P90_QUANTILE) ?? 0),
  };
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

/**
 * USD a usage implies at list rates, priced by the catalog (`rowRequestCostUsd`): cache reads at the row's
 * cache-read price (the catalog's default where the row sets none), writes at its provider's 5-minute write premium (the judge sets no cache lifetime, so every
 * write is the API's 5-minute default), and the batch rate when `mode` is `'batch'`. Always at the base rate
 * tier: a usage here is usually a sum over many calls, whose total would cross a long-context threshold no
 * single judge prompt does. The one place judge spend is priced.
 */
export function tokenUsageCostUsd(usage: JudgeTokenUsage, pricing: PricingEntry, mode: RequestMode = 'call'): number {
  const { longContext: _summedUsageHasNoTier, ...baseTier } = pricing;
  return rowRequestCostUsd(baseTier, {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadInputTokens,
    cacheWrite5m: usage.cacheCreationInputTokens,
  }, mode);
}

/** List cost of token counts with no cache traffic — how every pre-run estimate is priced. */
export function listCostUsd(inputTokens: number, outputTokens: number, pricing: PricingEntry, mode: RequestMode = 'call'): number {
  return tokenUsageCostUsd({ inputTokens, outputTokens, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }, pricing, mode);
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
  return listCostUsd(inputTokens, outputTokens, judgePricing(model), batch ? 'batch' : 'call');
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

/** A G-Eval criterion's calls: its evaluation-steps prompt, then its verdict. */
const GEVAL_CALLS_PER_CRITERION = 2;
/** Estimate only: statements a QAG sweep extracts from a reply, half its cap. */
const QAG_STATEMENTS_ESTIMATE = MAX_STATEMENTS / 2;
/** Scored by one QAG sweep on the per-criterion path, not by G-Eval. */
const QAG_SWEEP_METRICS: ReadonlySet<string> = new Set([JUDGE_METRIC_NAMES.FAITHFULNESS, JUDGE_METRIC_NAMES.HALLUCINATION]);

/** The per-criterion path's calls and input tokens for one turn. */
export type PerCriterionTurnEstimate = { calls: number; inputTokens: number };

/**
 * What the per-criterion path (`evaluateTurn`) sends for one turn. Each G-Eval criterion (relevance and coherence,
 * plus tool_correctness and its three sub-criteria with tool results) is two calls, and only its verdict carries
 * the turn's content. With tool results, one QAG sweep scores faithfulness and hallucination together: an
 * extraction call that sends the reply, then a question and an answer per statement, each answer with the context.
 */
export function estimatePerCriterionTurn(turn: Turn): PerCriterionTurnEstimate {
  const contentTokens = estimateTurnTokens(turn);
  const criteria = turnCriteria(turn.toolResults.length > 0);
  const gevalCriteria = criteria.filter(c => !QAG_SWEEP_METRICS.has(c.name)).length;
  const qag = criteria.length > gevalCriteria;
  return {
    calls: gevalCriteria * GEVAL_CALLS_PER_CRITERION + (qag ? 1 + QAG_STATEMENTS_ESTIMATE * GEVAL_CALLS_PER_CRITERION : 0),
    inputTokens: (gevalCriteria + (qag ? 1 + QAG_STATEMENTS_ESTIMATE : 0)) * contentTokens,
  };
}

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
 * catalog batch multiplier. Pass `consolidated: true` for the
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
    const turnEstimate = estimatePerCriterionTurn(t);
    evals += turnEstimate.calls;
    inputTokens += turnEstimate.inputTokens;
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
