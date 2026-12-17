/**
 * The models an org may pick as its judge, with the catalog's price for each. The catalog
 * (`observability-toolkit-model-catalog`) is the one price source; this list keeps only the
 * vendors an org can store a key for and the rows their provider still serves. The receiver
 * stays the authority: it answers `JUDGE_MODEL_UNSUPPORTED` for a model it cannot route.
 */
import { MODEL_PRICING, resolveModelPricing, type ModelProvider } from 'observability-toolkit-model-catalog';
import { JUDGE_PROVIDERS, JUDGE_MODEL_ID_PATTERN, type JudgeProvider } from './validation/judge-config-schemas.js';

/** The catalog's provider names mapped to AI Gateway's slugs; only these can hold an org's key. */
const JUDGE_PROVIDER_OF_CATALOG_PROVIDER: Partial<Record<ModelProvider, JudgeProvider>> = {
  anthropic: 'anthropic',
  openai: 'openai',
  xai: 'grok',
};

export type JudgeModelOption = {
  id: string;
  provider: JudgeProvider;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
};

export type JudgeModelGroup = { provider: JudgeProvider; options: readonly JudgeModelOption[] };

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
    if (price === undefined) continue;
    byProvider.get(provider)?.push({ id, provider, inputUsdPerMillion: price.input, outputUsdPerMillion: price.output });
  }
  return JUDGE_PROVIDERS.map((provider) => ({
    provider,
    options: (byProvider.get(provider) ?? []).toSorted((a, b) => a.inputUsdPerMillion - b.inputUsdPerMillion || a.id.localeCompare(b.id)),
  }));
}

export function formatJudgeModelPrice({ inputUsdPerMillion, outputUsdPerMillion }: JudgeModelOption): string {
  return `$${inputUsdPerMillion} in / $${outputUsdPerMillion} out per 1M tokens`;
}
