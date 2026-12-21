/**
 * The models an org may pick as its judge, with the catalog's price for each. The catalog
 * (`observability-toolkit-model-catalog`) is the one price source: the rates, the per-request
 * estimate and the staleness of a price all come from it. Whether a model's batches run on an
 * org's stored key comes from the judge-provider package's vendor registry. This list keeps only
 * the vendors an org can store a key for and the rows their provider still serves. The receiver
 * stays the authority: it answers `JUDGE_MODEL_UNSUPPORTED` for a model it cannot route.
 */
import { format, parseISO } from 'date-fns';
import {
  MODEL_PRICING,
  batchMultiplierFor,
  checkPricingStaleness,
  requestCostUsd,
  resolveModelPricing,
  type ModelProvider,
  type RequestTokenCounts,
} from 'observability-toolkit-model-catalog';
// The `vendors` subpath is runtime-neutral (no `process`, no `node:*`), so the browser bundle can load it.
import { batchesOnStoredKey } from 'observability-toolkit-judge-provider/vendors';
import { JUDGE_PROVIDERS, JUDGE_MODEL_ID_PATTERN, type JudgeProvider } from './validation/judge-config-schemas.js';

/**
 * Whether a batch on `model` runs on an org's stored key, by the vendor registry
 * (`VENDOR_REGISTRY[vendor].storedKeyBatches`). The pipeline's judge Workflow always batches, so
 * an org whose stored model answers false is skipped on every run: its judge is saved and never runs.
 */
export { batchesOnStoredKey };

/** The catalog's provider names mapped to AI Gateway's slugs; only these can hold an org's key. */
const JUDGE_PROVIDER_OF_CATALOG_PROVIDER: Partial<Record<ModelProvider, JudgeProvider>> = {
  anthropic: 'anthropic',
  openai: 'openai',
  xai: 'grok',
};

/**
 * Criteria the pipeline scores in one request on a turn with tool results: `turnCriteria(true)`
 * in `observability-toolkit-judge-provider`, whose root is kept out of this bundle for a count.
 * `judge-model-options.test.ts` pins the two.
 */
export const JUDGE_ESTIMATE_CRITERIA = 8;
/**
 * Output tokens per criterion scored, thinking included. Mirrors `EST_OUTPUT_TOKENS_PER_EVAL` in
 * `scripts/judge-usage.ts` (measured on consolidated calls, 2026-11-22), a Node-only module the
 * bundle cannot import. `judge-model-options.test.ts` pins the two.
 */
export const JUDGE_ESTIMATE_OUTPUT_TOKENS_PER_CRITERION = 240;
/**
 * Input tokens of the estimated request, measured: the Anthropic API billed 9,083 to 9,184 input tokens per
 * consolidated verdict call on Haiku 5.5 with all 8 criteria (dashboard/docs/archive/judge-hallucination-2026-11-22.json,
 * `usage.consolidatedDirect`, 30 turns), plus at most about 305 for the prompt's part fencing, rounded up.
 * Method and limits: observability-toolkit docs/performance/judge-request-tokens.md. Other vendors tokenize
 * differently, so their estimate is approximate. The page states the figure beside the estimate.
 */
export const JUDGE_ESTIMATE_INPUT_TOKENS = 9_500;

/** One representative judge request: a consolidated call on a turn with tool results. */
export const JUDGE_ESTIMATE_REQUEST = {
  input: JUDGE_ESTIMATE_INPUT_TOKENS,
  output: JUDGE_ESTIMATE_CRITERIA * JUDGE_ESTIMATE_OUTPUT_TOKENS_PER_CRITERION,
} as const satisfies RequestTokenCounts;

export type JudgeModelOption = {
  id: string;
  provider: JudgeProvider;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** The catalog's list price of one `JUDGE_ESTIMATE_REQUEST` on this model, with no batch discount. */
  estimatedRequestUsd: number;
  /** The share of the list price a batch saves on this model, `1 - batchMultiplierFor(row)`; 0 when its vendor gives none. */
  batchDiscount: number;
  /** The catalog's batch price of one `JUDGE_ESTIMATE_REQUEST` on this model. */
  estimatedBatchRequestUsd: number;
  /** {@link batchesOnStoredKey} for this model; false means a judge on it never runs in the scheduled pipeline. */
  batchesOnStoredKey: boolean;
  /** ISO date the catalog's price for this model was last checked at its source. */
  priceVerifiedAt: string;
  /** The catalog's staleness rule (`checkPricingStaleness`) says the price is older than its threshold. */
  priceIsStale: boolean;
};

export type JudgeModelGroup = { provider: JudgeProvider; options: readonly JudgeModelOption[] };

/** A multiplier of 1: the list price, which a batch discount is taken off. */
const FULL_PRICE = 1;

function isServed(retiredAt: string | undefined, now: Date): boolean {
  return retiredAt === undefined || new Date(retiredAt) > now;
}

/** One group per judge provider, in `JUDGE_PROVIDERS` order, each model cheapest input first. */
export function listJudgeModelGroups(now: Date = new Date()): JudgeModelGroup[] {
  const byProvider = new Map<JudgeProvider, JudgeModelOption[]>(JUDGE_PROVIDERS.map((provider) => [provider, []]));
  for (const [id, entry] of Object.entries(MODEL_PRICING)) {
    const provider = JUDGE_PROVIDER_OF_CATALOG_PROVIDER[entry.provider];
    if (provider === undefined || !JUDGE_MODEL_ID_PATTERN.test(id) || !isServed(entry.retiredAt, now)) continue;
    const price = resolveModelPricing(id, now);
    const estimatedRequestUsd = requestCostUsd(id, JUDGE_ESTIMATE_REQUEST, now);
    const estimatedBatchRequestUsd = requestCostUsd(id, JUDGE_ESTIMATE_REQUEST, now, 'batch');
    if (price === undefined || estimatedRequestUsd === undefined || estimatedBatchRequestUsd === undefined) continue;
    // Scoped to this one model, the catalog's check dates the row from its own `verifiedAt`.
    const staleness = checkPricingStaleness(now, [id]);
    byProvider.get(provider)?.push({
      id,
      provider,
      inputUsdPerMillion: price.input,
      outputUsdPerMillion: price.output,
      estimatedRequestUsd,
      batchDiscount: FULL_PRICE - batchMultiplierFor(price),
      estimatedBatchRequestUsd,
      batchesOnStoredKey: batchesOnStoredKey(id),
      priceVerifiedAt: staleness.pricedAt,
      priceIsStale: staleness.isStale,
    });
  }
  return JUDGE_PROVIDERS.map((provider) => ({
    provider,
    options: (byProvider.get(provider) ?? []).toSorted((a, b) => a.inputUsdPerMillion - b.inputUsdPerMillion || a.id.localeCompare(b.id)),
  }));
}

export function formatJudgeModelPrice({ inputUsdPerMillion, outputUsdPerMillion }: JudgeModelOption): string {
  return `$${inputUsdPerMillion} in / $${outputUsdPerMillion} out per 1M tokens`;
}

const USD_LOCALE = 'en-US';
const USD_FORMAT = { style: 'currency', currency: 'USD' } as const;
const WHOLE_DOLLAR = 1;
/** A request costs a fraction of a cent on a small model, so two decimals would print `$0.00`. */
const SUB_DOLLAR_SIGNIFICANT_DIGITS = 2;

const dollarFormat = new Intl.NumberFormat(USD_LOCALE, USD_FORMAT);
const subDollarFormat = new Intl.NumberFormat(USD_LOCALE, {
  ...USD_FORMAT,
  minimumSignificantDigits: SUB_DOLLAR_SIGNIFICANT_DIGITS,
  maximumSignificantDigits: SUB_DOLLAR_SIGNIFICANT_DIGITS,
});

/** A dollar or more to the cent (`$1.25`); less than a dollar to two significant digits (`$0.0014`, `$0.47`). */
export function formatEstimateUsd(usd: number): string {
  const rounded = Number(usd.toPrecision(SUB_DOLLAR_SIGNIFICANT_DIGITS));
  return (usd === 0 || rounded >= WHOLE_DOLLAR ? dollarFormat : subDollarFormat).format(usd);
}

export function formatJudgeRequestEstimate({ estimatedRequestUsd }: JudgeModelOption): string {
  return `about ${formatEstimateUsd(estimatedRequestUsd)} per request`;
}

const WHOLE_PERCENT_DIGITS = 0;
const percentFormat = new Intl.NumberFormat(USD_LOCALE, { style: 'percent', maximumFractionDigits: WHOLE_PERCENT_DIGITS });
const NO_BATCH_DISCOUNT = 0;

/**
 * What a batch costs on this model, from the catalog's batch multiplier: `batch: 50% off, about $0.00068 per request`,
 * or `batch: no discount` when its vendor bills a batch at the list price. Says nothing of whether the batch can run.
 */
export function formatJudgeBatchPrice({ batchDiscount, estimatedBatchRequestUsd }: JudgeModelOption): string {
  if (batchDiscount <= NO_BATCH_DISCOUNT) return 'batch: no discount';
  return `batch: ${percentFormat.format(batchDiscount)} off, about ${formatEstimateUsd(estimatedBatchRequestUsd)} per request`;
}

const tokenCountFormat = new Intl.NumberFormat(USD_LOCALE);

/** The estimated request's size in words, for the page: the estimate never appears without its assumption. */
export function describeJudgeEstimateRequest(): string {
  return `about ${tokenCountFormat.format(JUDGE_ESTIMATE_REQUEST.input)} input and ${tokenCountFormat.format(JUDGE_ESTIMATE_REQUEST.output)} output tokens`;
}

/** A catalog date (`2026-08-13`) as `Aug 13, 2026`, the same calendar day in every time zone. */
export function formatJudgePriceDate(isoDate: string): string {
  return format(parseISO(isoDate), 'PP');
}
