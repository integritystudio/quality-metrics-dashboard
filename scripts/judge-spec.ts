/**
 * Which judge scores a run, end to end: the value every provider, dedup key and
 * record reads in place of a hard-coded model (docs/roadmap/judge-model-tiers.md
 * § Judge spec and resolution, Phase 0).
 */

import { isJudgeVendor, vendorOfModel, WORKERS_AI_MODEL_PREFIX, LOCAL_JUDGE_VENDORS, REMOTE_JUDGE_VENDORS, VENDOR_REGISTRY, type JudgeVendor, type VendorCapabilities } from 'observability-toolkit-judge-provider/vendors';
import { JUDGE_METHODS, JUDGE_PROMPT_VERSIONS, type JudgeMethod } from 'observability-toolkit-judge-provider/evaluation-record';
import { localProviderOf, normalizeModelId, providerTypeOf } from '../../src/lib/core/constants-models.js';
import { listEffectiveModels } from '../../src/lib/cost/pricing-cache.js';
import { CliArgError } from './cli-args.js';
import { HAIKU_MODEL } from './judge-criteria.js';

const WORKERS_AI_PROVIDER = 'workers-ai';

/** Providers a record may name: every shared judge vendor, and Workers AI. */
export const JUDGE_PROVIDERS = [
  ...Object.values(REMOTE_JUDGE_VENDORS),
  ...Object.values(LOCAL_JUDGE_VENDORS),
  WORKERS_AI_PROVIDER,
] as const;
export type JudgeProvider = JudgeVendor | typeof WORKERS_AI_PROVIDER;

/**
 * Providers this CLI has an adapter for: Anthropic through its SDK, the other shared
 * vendors through their wire specs (`judge-vendor-provider.ts`). `workers-ai` runs only
 * behind the judge route (the parent's `services/obtool-judge`).
 */
const CLI_JUDGE_PROVIDERS: readonly JudgeProvider[] = JUDGE_PROVIDERS.filter((provider) => provider !== WORKERS_AI_PROVIDER);

/** Workers AI, which only the judge route runs: it batches there, and follows a schema only as best it can. */
const WORKERS_AI_CAPABILITIES: VendorCapabilities = { enforcesReplySchema: false, batches: true };

/** What `provider` can do: the shared vendor registry's entry (`VENDOR_REGISTRY`), or Workers AI's. */
export function providerCapabilities(provider: JudgeProvider): VendorCapabilities {
  return isJudgeVendor(provider) ? VENDOR_REGISTRY[provider] : WORKERS_AI_CAPABILITIES;
}

/** A provider the CLI reaches through the shared vendor specs rather than the Anthropic SDK. */
export function isSpecJudgeProvider(provider: JudgeProvider): provider is Exclude<JudgeVendor, typeof REMOTE_JUDGE_VENDORS.ANTHROPIC> {
  return provider !== REMOTE_JUDGE_VENDORS.ANTHROPIC && provider !== WORKERS_AI_PROVIDER;
}

/**
 * Who chose the model, not whose key pays. `hosted`: the toolkit's open-weight model on
 * Workers AI. `specified`: a model the org named, run locally on its key or through the
 * judge route on the route's own key.
 */
export const JUDGE_TIERS = ['hosted', 'specified'] as const;
export type JudgeTier = typeof JUDGE_TIERS[number];

export const JUDGE_MODES = ['sync', 'batch'] as const;
export type JudgeMode = typeof JUDGE_MODES[number];

export const JUDGE_PROVIDER_ENV = 'JUDGE_PROVIDER';
export const JUDGE_MODEL_ENV = 'JUDGE_MODEL';

export type JudgeSpec = {
  tier: JudgeTier;
  provider: JudgeProvider;
  /** Exact pinned id, as the provider names it. */
  model: string;
  method: JudgeMethod;
  /** The method's own version (`JUDGE_PROMPT_VERSIONS`). */
  promptVersion: number;
  mode: JudgeMode;
}

/** `judge` asking by `method`, at that method's prompt version. */
export function withMethod(judge: JudgeSpec, method: JudgeMethod): JudgeSpec {
  return { ...judge, method, promptVersion: JUDGE_PROMPT_VERSIONS[method] };
}

/** The judge a run uses when nothing names one: Haiku, run here with the org's own key, on the consolidated path. */
export const DEFAULT_JUDGE_SPEC: JudgeSpec = {
  tier: 'specified',
  provider: 'anthropic',
  model: HAIKU_MODEL,
  method: JUDGE_METHODS.CONSOLIDATED,
  promptVersion: JUDGE_PROMPT_VERSIONS[JUDGE_METHODS.CONSOLIDATED],
  mode: 'sync',
};

/** A variable's value, with '' read as unset: Doppler passes an emptied secret through as ''. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value === '' ? undefined : value;
}

function isCliJudgeProvider(value: string): value is JudgeProvider {
  return (CLI_JUDGE_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Refuse a model the judge could not run or price exactly (a local runtime's model is free, and
 * needs only its runtime's prefix): one with no pricing row
 * of its own (the family-prefix fallback would price a typo at its family's rate),
 * or one whose row names another provider, which that provider's API would refuse
 * on every call. A dated snapshot counts as its row's own id: the model catalog folded
 * those rows into their family (claude-haiku-4-5-20251001 is priced by claude-haiku-4-5).
 * Only a `-` suffix is admitted that way: normalizeModelId also trims spaces and strips
 * a `[…]` tag, and an id carrying either is sent to the API as given, which refuses it.
 */
function assertPricedForProvider(model: string, provider: JudgeProvider): void {
  // A local runtime's model is free by rule (the catalog's `local` type), so it needs only its runtime's prefix.
  const local = localProviderOf(model);
  if (local) {
    if (local !== provider) throw new CliArgError(`judge model "${model}" is not a ${provider} model (expected "${provider}/…")`);
    return;
  }
  const catalogProvider = isJudgeVendor(provider) ? VENDOR_REGISTRY[provider].catalogProvider : provider;
  const normalized = normalizeModelId(model);
  const ownRowId = model === normalized || model.startsWith(`${normalized}-`) ? normalized : model;
  const row = listEffectiveModels().find(entry => entry.model === model || entry.model === ownRowId);
  if (!row) throw new CliArgError(`judge model "${model}" has no pricing row of its own`);
  if (row.provider !== catalogProvider) {
    throw new CliArgError(`judge model "${model}" is priced for ${row.provider}, not ${provider}`);
  }
}

export type JudgeSpecInputs = {
  /** `--judge-provider` / `--judge-model`, which win over the environment. */
  cli: { provider?: string | undefined; model?: string | undefined };
  env?: NodeJS.ProcessEnv;
  batch: boolean;
  /** How the run asks; consolidated by default. */
  method?: JudgeMethod;
}

/**
 * The run's judge, most explicit source first: flag, then environment, then
 * the default. A provider without an adapter, or a model without an exact pricing
 * row for that provider, is refused here, before anything is spent.
 */
export function resolveJudgeSpec({ cli, env = process.env, batch, method = DEFAULT_JUDGE_SPEC.method }: JudgeSpecInputs): JudgeSpec {
  const provider = cli.provider ?? envValue(env, JUDGE_PROVIDER_ENV) ?? DEFAULT_JUDGE_SPEC.provider;
  if (!isCliJudgeProvider(provider)) {
    throw new CliArgError(`judge provider "${provider}" is not supported (supported: ${CLI_JUDGE_PROVIDERS.join(', ')})`);
  }
  if (batch && !providerCapabilities(provider).batches) {
    throw new CliArgError(`judge provider "${provider}" has no batch API here; drop --batch`);
  }
  const model = cli.model ?? envValue(env, JUDGE_MODEL_ENV) ?? DEFAULT_JUDGE_SPEC.model;
  assertPricedForProvider(model, provider);
  return withMethod({ ...DEFAULT_JUDGE_SPEC, provider, model, mode: batch ? 'batch' : 'sync' }, method);
}

/**
 * The judge a batch through the judge route is: the hosted open-weight model on
 * Workers AI, or the org's named Claude or OpenAI model on the key the route holds
 * for it. A model without an exact pricing row for its provider is refused, as in
 * `resolveJudgeSpec`.
 */
export function routedJudgeSpec(model: string): JudgeSpec {
  const hosted = model.startsWith(WORKERS_AI_MODEL_PREFIX);
  // The shared prefix table (`vendorOfModel`); an id it does not know is taken for Claude, as before any table.
  const provider: JudgeProvider = hosted ? WORKERS_AI_PROVIDER : vendorOfModel(model) ?? DEFAULT_JUDGE_SPEC.provider;
  assertPricedForProvider(model, provider);
  return {
    ...DEFAULT_JUDGE_SPEC,
    tier: providerTypeOf(model) === 'host' ? 'hosted' : DEFAULT_JUDGE_SPEC.tier,
    provider,
    model,
    mode: 'batch',
  };
}
