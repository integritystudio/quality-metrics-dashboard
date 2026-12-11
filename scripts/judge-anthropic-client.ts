/**
 * The one place judge scripts construct an Anthropic client. Every client gets
 * `scriptFetch()`, HTTP/1.1 under a CLI (NODE-FETCH-HTTP2-DEAD-SESSION), unless
 * the caller passes its own `fetch`. The SDK
 * import is dynamic so that a `--dry-run` never loads it.
 *
 * A client is built only with a credential the caller named or with `ANTHROPIC_API_KEY`.
 * Since 1.x the SDK, given neither, goes on to `ANTHROPIC_AUTH_TOKEN`, workload identity
 * and the `ant auth login` profile on disk (`ClientOptions.credentials` in
 * `@anthropic-ai/sdk` 1.20.0), which would bill a judge run to whichever account this
 * machine last signed in to. 0.133.0 threw instead; this keeps that.
 */

import type Anthropic from '@anthropic-ai/sdk';
import type { ClientOptions } from '@anthropic-ai/sdk';
import { JUDGE_EFFORT, JUDGE_THINKING } from './judge-criteria.js';
import { scriptFetch } from './script-fetch.js';

const DEFAULT_API_KEY_ENV = 'ANTHROPIC_API_KEY';
const CREDENTIAL_OPTIONS = ['apiKey', 'authToken', 'credentials', 'config', 'profile'] as const satisfies ReadonlyArray<keyof ClientOptions>;

export class JudgeCredentialMissingError extends Error {
  constructor() {
    super(`no Anthropic credential for the judge: pass a key or set ${DEFAULT_API_KEY_ENV}; a signed-in profile is not used`);
    this.name = 'JudgeCredentialMissingError';
  }
}

export async function createJudgeAnthropicClient(options: ClientOptions = {}, env: NodeJS.ProcessEnv = process.env): Promise<Anthropic> {
  // An empty string counts as unset, as it does in judge-credentials.ts.
  const named = CREDENTIAL_OPTIONS.some(option => Boolean(options[option]));
  const envKey = env[DEFAULT_API_KEY_ENV];
  if (!named && !envKey) throw new JudgeCredentialMissingError();
  const { default: AnthropicClient } = await import('@anthropic-ai/sdk');
  return new AnthropicClient({ ...options, ...(!named && { apiKey: envKey }), fetch: options.fetch ?? scriptFetch() });
}

export const MAX_TOKENS_STOP_REASON = 'max_tokens';

type JsonOutputSchema = Anthropic.Messages.JSONOutputFormat['schema'];

export function jsonSchemaFormat(schema: JsonOutputSchema): Anthropic.Messages.JSONOutputFormat {
  return { type: 'json_schema', schema };
}

export const JUDGE_THINKING_MODES = ['disabled', 'adaptive'] as const;
export type JudgeThinkingMode = typeof JUDGE_THINKING_MODES[number];
export const JUDGE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type JudgeEffortLevel = typeof JUDGE_EFFORT_LEVELS[number];

/** What a probe may vary; production passes none and gets JUDGE_THINKING at JUDGE_EFFORT. */
export type JudgeReasoningSettings = { thinking?: JudgeThinkingMode; effort?: JudgeEffortLevel };

/** Every judge request's thinking and output settings, with the JSON schema as `output_config.format` when given. */
export function judgeRequestSettings(
  schema: JsonOutputSchema | undefined,
  reasoning: JudgeReasoningSettings = {},
): Pick<Anthropic.Messages.MessageCreateParamsNonStreaming, 'thinking' | 'output_config'> {
  return {
    thinking: { type: reasoning.thinking ?? JUDGE_THINKING },
    output_config: { effort: reasoning.effort ?? JUDGE_EFFORT, ...(schema && { format: jsonSchemaFormat(schema) }) },
  };
}

/** A Messages API response's text blocks, joined; thinking and tool blocks are dropped. */
export function responseText(content: readonly Anthropic.Messages.ContentBlock[]): string {
  return content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('');
}
