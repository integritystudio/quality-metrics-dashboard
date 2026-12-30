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
  type RequestTokenCounts,
} from 'observability-toolkit-model-catalog';
// The `vendors` subpath is runtime-neutral (no `process`, no `node:*`), so the browser bundle can load it.
import { batchesOnStoredKey } from 'observability-toolkit-judge-provider/vendors';
import { EST_OUTPUT_TOKENS_PER_EVAL } from './judge-estimate-constants.js';
import { providerOfCatalogProvider } from './judge-vendors.js';
import { JUDGE_PROVIDERS, JUDGE_MODEL_ID_PATTERN, type JudgeProvider } from './validation/judge-config-schemas.js';

/**
 * Whether a batch on `model` runs on an org's stored key, by the vendor registry
 * (`VENDOR_REGISTRY[vendor].storedKeyBatches`). The pipeline's judge Workflow always batches, so
 * an org whose stored model answers false is skipped on every run: its judge is saved and never runs.
 */
export { batchesOnStoredKey };

/**
 * Criteria the pipeline scores in one request on a turn with tool results: `turnCriteria(true)`
 * in `observability-toolkit-judge-provider`, whose root is kept out of this bundle for a count.
 * `judge-model-options.test.ts` pins the two.
 */
export const JUDGE_ESTIMATE_CRITERIA = 8;
/**
 * Input tokens of the estimated request, by provider, since each vendor tokenizes differently. Method and
 * limits: observability-toolkit docs/performance/judge-request-tokens.md. The page states the figure beside
 * the estimate.
 */
export const JUDGE_ESTIMATE_INPUT_TOKENS = {
  /** Haiku 5.5: at most 9,184 billed per verdict call plus about 305 for the prompt's part fencing; the production mean is 9,368. */
  anthropic: 9_500,
  /** `gpt-5.4-nano`: the production mean is 5,915 over 1,868 verdict calls, rounded up. */
  openai: 6_000,
  /** Not measured on an xAI model: the Anthropic figure, the higher of the two measured. */
  grok: 9_500,
} as const satisfies Record<JudgeProvider, number>;

/** One representative judge request to `provider`: a consolidated call on a turn with tool results. */
export function judgeEstimateRequest(provider: JudgeProvider): RequestTokenCounts {
  return { input: JUDGE_ESTIMATE_INPUT_TOKENS[provider], output: JUDGE_ESTIMATE_CRITERIA * EST_OUTPUT_TOKENS_PER_EVAL };
}

export type JudgeModelOption = {
  id: string;
  provider: JudgeProvider;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** The catalog's list price of one {@link judgeEstimateRequest} on this model, with no batch discount. */
  estimatedRequestUsd: number;
  /** The share of the list price a batch saves on this model, `1 - batchMultiplierFor(row)`; 0 when its vendor gives none. */
  batchDiscount: number;
  /** The catalog's batch price of one {@link judgeEstimateRequest} on this model. */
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
    const provider = providerOfCatalogProvider(entry.provider);
    if (provider === undefined || !JUDGE_MODEL_ID_PATTERN.test(id) || !isServed(entry.retiredAt, now)) continue;
    const price = resolveModelPricing(id, now);
    const estimateRequest = judgeEstimateRequest(provider);
    const estimatedRequestUsd = requestCostUsd(id, estimateRequest, now);
    const estimatedBatchRequestUsd = requestCostUsd(id, estimateRequest, now, 'batch');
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

/** The size of `provider`'s estimated request in words, for the page: the estimate never appears without its assumption. */
export function describeJudgeEstimateRequest(provider: JudgeProvider): string {
  const { input, output } = judgeEstimateRequest(provider);
  return `about ${tokenCountFormat.format(input)} input and ${tokenCountFormat.format(output)} output tokens`;
}

/** A catalog date (`2026-08-13`) as `Aug 13, 2026`, the same calendar day in every time zone. */
export function formatJudgePriceDate(isoDate: string): string {
  return format(parseISO(isoDate), 'PP');
}
