/**
 * The consolidated judge's settings for any shared judge vendor other than Anthropic (xAI, OpenAI,
 * and the loopback Ollama and MLX runtimes). Wire formats, transport, retries and key lookup are
 * `observability-toolkit-judge-provider/vendors`; this module gives them the CLI's output cap,
 * slot, retry count and usage totals. Anthropic keeps its SDK provider
 * (`createAnthropicConsolidatedProvider`), which also enforces the verdict schema; these vendors get
 * the schema in the prompt only, and `parseConsolidatedResponse` validates the reply either way.
 */

import type { LLMProvider } from 'observability-toolkit-judge-provider';
import {
  createVendorProvider, createVendorSpecs, MissingVendorKeyError, resolveLocalJudgeBaseUrl, vendorApiKey,
  type JudgeVendor, type REMOTE_JUDGE_VENDORS, type VendorApiKey,
} from 'observability-toolkit-judge-provider/vendors';
import { CliArgError } from './cli-args.js';
import { JUDGE_SDK_MAX_RETRIES, type JudgeCallSlot } from './judge-call-slot.js';
import { CONSOLIDATED_MAX_TOKENS, consolidatedCallSlot } from './judge-consolidated.js';
import type { JudgeTokenUsage } from './judge-usage.js';

/** The CLI's verdicts are long JSON with reasoning per criterion, so every vendor gets the consolidated cap. */
const VENDOR_SPECS = createVendorSpecs({
  maxTokens: CONSOLIDATED_MAX_TOKENS,
  anthropicThinking: 'disabled',
  localBaseUrl: (runtime) => resolveLocalJudgeBaseUrl(runtime, process.env),
});

/** A spec vendor: every shared vendor but Anthropic, which keeps its SDK provider. */
export type SpecJudgeVendor = Exclude<JudgeVendor, typeof REMOTE_JUDGE_VENDORS.ANTHROPIC>;

/** The run's key and the NAME of the variable it came from (safe to log): Anthropic's, or a spec vendor's. */
export type JudgeKey = VendorApiKey;

export type VendorConsolidatedOptions = {
  vendor: SpecJudgeVendor;
  model: string;
  onUsage?: (usage: JudgeTokenUsage) => void;
  /** The slot every call runs in; the model's own under the telemetry dir by default. */
  slot?: JudgeCallSlot;
  /** Test seam for the HTTP call. */
  fetchImpl?: typeof fetch;
};

/** The vendor's key from the environment, refused as a CLI error before anything is spent. */
export function cliVendorApiKey(vendor: SpecJudgeVendor): JudgeKey {
  try {
    return vendorApiKey(vendor, VENDOR_SPECS[vendor], process.env);
  } catch (error) {
    if (error instanceof MissingVendorKeyError) throw new CliArgError(error.message);
    throw error;
  }
}

/** Each call in the model's slot, one at a time machine-wide, with the SDK's retry count inside it. */
export function createVendorConsolidatedProvider(options: VendorConsolidatedOptions): LLMProvider {
  const { slot, attemptTimeoutMs } = options.slot ?? consolidatedCallSlot(options.model);
  const { onUsage } = options;
  return createVendorProvider({
    vendor: options.vendor,
    spec: VENDOR_SPECS[options.vendor],
    model: options.model,
    apiKey: cliVendorApiKey(options.vendor).apiKey,
    attemptTimeoutMs,
    maxRetries: JUDGE_SDK_MAX_RETRIES,
    queue: slot,
    ...(onUsage && { onUsage: (usage) => onUsage({ ...usage, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }) }),
    ...(options.fetchImpl && { fetchImpl: options.fetchImpl }),
  });
}
