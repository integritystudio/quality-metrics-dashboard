/**
 * Which judge scores a run, end to end: the value every provider, dedup key and
 * record reads in place of a hard-coded model (docs/roadmap/judge-model-tiers.md
 * § Judge spec and resolution, Phase 0).
 */

import { isJudgeVendor, localVendorOf, LOCAL_JUDGE_VENDORS, REMOTE_JUDGE_VENDORS, VENDOR_CAPABILITIES, type JudgeVendor, type LocalJudgeVendor, type VendorCapabilities } from 'observability-toolkit-judge-provider/vendors';
import { normalizeModelId } from '../../src/lib/core/constants-models.js';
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

/** What `provider` can do: the shared vendor registry's entry (`VENDOR_CAPABILITIES`), or Workers AI's. */
export function providerCapabilities(provider: JudgeProvider): VendorCapabilities {
  return isJudgeVendor(provider) ? VENDOR_CAPABILITIES[provider] : WORKERS_AI_CAPABILITIES;
}

/** The model catalog's name for a vendor, where it differs from `gen_ai.provider.name`. */
const CATALOG_PROVIDER_NAMES: Readonly<Partial<Record<JudgeProvider, string>>> = { [REMOTE_JUDGE_VENDORS.XAI]: 'xai' };

/** A provider the CLI reaches through the shared vendor specs rather than the Anthropic SDK. */
export function isSpecJudgeProvider(provider: JudgeProvider): provider is Exclude<JudgeVendor, typeof REMOTE_JUDGE_VENDORS.ANTHROPIC> {
  return provider !== REMOTE_JUDGE_VENDORS.ANTHROPIC && provider !== WORKERS_AI_PROVIDER;
}

function isLocalJudgeProvider(provider: JudgeProvider): provider is LocalJudgeVendor {
  return (Object.values(LOCAL_JUDGE_VENDORS) as readonly string[]).includes(provider);
}

/** Workers AI names every model under this prefix. */
const WORKERS_AI_MODEL_PREFIX = '@cf/';

/**
 * Who chose the model, not whose key pays. `hosted`: the toolkit's open-weight model on
 * Workers AI. `specified`: a model the org named, run locally on its key or through the
 * judge route on the route's own key.
 */
export const JUDGE_TIERS = ['hosted', 'specified'] as const;
export type JudgeTier = typeof JUDGE_TIERS[number];

export const JUDGE_MODES = ['sync', 'batch'] as const;
export type JudgeMode = typeof JUDGE_MODES[number];

/**
 * Version of the rubric and output schema. Bump it on any change to a criterion's
 * text, the prompt templates or the verdict schema, so rows from either side of
 * the change can be segmented.
 *
 * 3 (2026-12-11): a turn with tool parts is shown its tool calls, each with its name,
 * arguments and result, in order (`Tool calls:`), in place of the bare results.
 * 2 (2026-12-11): the consolidated prompt states that each criterion's value is a
 * `{ reasoning, score }` object. 1: everything before.
 */
export const JUDGE_PROMPT_VERSION = '3';

export const JUDGE_PROVIDER_ENV = 'JUDGE_PROVIDER';
export const JUDGE_MODEL_ENV = 'JUDGE_MODEL';

export type JudgeSpec = {
  tier: JudgeTier;
  provider: JudgeProvider;
  /** Exact pinned id, as the provider names it. */
  model: string;
  promptVersion: string;
  mode: JudgeMode;
}

/** The judge every path used before the spec existed: Haiku, run here with the org's own key. */
export const DEFAULT_JUDGE_SPEC: JudgeSpec = {
  tier: 'specified',
  provider: 'anthropic',
  model: HAIKU_MODEL,
  promptVersion: JUDGE_PROMPT_VERSION,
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
  if (isLocalJudgeProvider(provider)) {
    if (localVendorOf(model) !== provider) throw new CliArgError(`judge model "${model}" is not a ${provider} model (expected "${provider}/…")`);
    return;
  }
  const catalogProvider = CATALOG_PROVIDER_NAMES[provider] ?? provider;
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
}

/**
 * The run's judge, most explicit source first: flag, then environment, then
 * the default. A provider without an adapter, or a model without an exact pricing
 * row for that provider, is refused here, before anything is spent.
 */
export function resolveJudgeSpec({ cli, env = process.env, batch }: JudgeSpecInputs): JudgeSpec {
  const provider = cli.provider ?? envValue(env, JUDGE_PROVIDER_ENV) ?? DEFAULT_JUDGE_SPEC.provider;
  if (!isCliJudgeProvider(provider)) {
    throw new CliArgError(`judge provider "${provider}" is not supported (supported: ${CLI_JUDGE_PROVIDERS.join(', ')})`);
  }
  if (batch && !providerCapabilities(provider).batches) {
    throw new CliArgError(`judge provider "${provider}" has no batch API here; drop --batch`);
  }
  const model = cli.model ?? envValue(env, JUDGE_MODEL_ENV) ?? DEFAULT_JUDGE_SPEC.model;
  assertPricedForProvider(model, provider);
  return { ...DEFAULT_JUDGE_SPEC, provider, model, mode: batch ? 'batch' : 'sync' };
}

/** The judge route's providers by model prefix (`services/obtool-judge` `providerFor`); Claude otherwise. */
const ROUTED_PROVIDER_PREFIXES: ReadonlyArray<readonly [prefix: string, provider: JudgeProvider]> = [
  [WORKERS_AI_MODEL_PREFIX, WORKERS_AI_PROVIDER],
  ['gpt-', REMOTE_JUDGE_VENDORS.OPENAI],
];

/**
 * The judge a batch through the judge route is: the hosted open-weight model on
 * Workers AI, or the org's named Claude or OpenAI model on the key the route holds
 * for it. A model without an exact pricing row for its provider is refused, as in
 * `resolveJudgeSpec`.
 */
export function routedJudgeSpec(model: string): JudgeSpec {
  const hosted = model.startsWith(WORKERS_AI_MODEL_PREFIX);
  const provider = ROUTED_PROVIDER_PREFIXES.find(([prefix]) => model.startsWith(prefix))?.[1] ?? DEFAULT_JUDGE_SPEC.provider;
  assertPricedForProvider(model, provider);
  return {
    tier: hosted ? 'hosted' : DEFAULT_JUDGE_SPEC.tier,
    provider,
    model,
    promptVersion: JUDGE_PROMPT_VERSION,
    mode: 'batch',
  };
}
