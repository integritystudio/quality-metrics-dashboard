/**
 * The per-criterion judge (`evaluateTurn`: G-Eval calls and a QAG sweep) and the judges
 * the research scripts score with (judge-agreement.ts, judge-hallucination-eval.ts,
 * judge-hallucination-probe.ts, judge-quality-eval.ts, one-shot-eval.ts). It stores nothing:
 * the scheduled judge is the parent's `JudgeWorkflow` (services/dashboard-pipeline-workflow).
 */

import {
  JUDGE_METRIC_NAMES,
  JUDGE_PRODUCERS,
  TOOL_ARGUMENTS_CRITERIA,
  TOOL_CORRECTNESS_CRITERIA,
  TOOL_INTEGRATION_CRITERIA,
  TOOL_SELECTION_CRITERIA,
  type GenerateOptions,
  type GenerateResult,
  type LLMProvider,
} from 'observability-toolkit-judge-provider';
import { JUDGE_METHODS, turnJudgedKey } from 'observability-toolkit-judge-provider/evaluation-record';
import type AnthropicSdk from '@anthropic-ai/sdk';
import pLimit from 'p-limit';
import type { QagVerificationMode } from '../../src/lib/judge/llm-as-judge.js';
import { LLMJudge, COHERENCE_CRITERIA } from '../../src/lib/judge/llm-judge-config.js';
import { LLM_EVALUATOR_TYPE } from '../../src/lib/validation/dashboard-schemas.js';
import { createJudgeAnthropicClient, judgeRequestSettings, responseText } from './judge-anthropic-client.js';
import { sleep } from './sleep.js';
import { SLOTTED_JUDGE_TIMEOUT_MS } from './judge-call-slot.js';
import { consolidatedCallSlot, createAnthropicConsolidatedProvider, type AnthropicConsolidatedProviderOptions } from './judge-consolidated.js';
import {
  SCORE_PREVIEW_DECIMALS,
  SESSION_ID_PREVIEW_LEN,
  type EvalRecord,
} from './eval-record.js';
import { JUDGE_MAX_TOKENS, JUDGE_TIMEOUT_MS, QAG_MODE_RECORDS } from './judge-criteria.js';
import { DEFAULT_JUDGE_SPEC, withMethod, type JudgeSpec } from './judge-spec.js';
import { judgeRecord, type Turn } from './judge-turns.js';
import {
  addUsage,
  createUsageTotals,
  toJudgeTokenUsage,
  type JudgeTokenUsage,
  type ProviderUsage,
} from './judge-usage.js';
import { trackFailure } from './judge-failures.js';
import { fitContextForJudge } from 'observability-toolkit-turn-content';

/** Retries per judge call before the item counts as failed; over a provider that retries on its own (`retriesInternally`), only timeouts. */
const SYNC_MODE_MAX_RETRIES = 2;
/** The slice of the SDK client the judge provider calls; a test passes a fake. */
export type JudgeMessagesClient = {
  messages: {
    create: (params: AnthropicSdk.MessageCreateParamsNonStreaming) => Promise<Pick<AnthropicSdk.Message, 'content'> & { usage?: ProviderUsage }>;
  };
};

/**
 * The judge's synchronous provider; `onUsage` also sees each response's usage, which the one-shot evals total.
 * The SDK client retries with its default count, so the provider says so and `LLMJudge` retries only its own timeout.
 */
export async function createAnthropicProvider(
  apiKey: string,
  usage: JudgeTokenUsage = createUsageTotals(),
  onUsage?: (usage: JudgeTokenUsage) => void,
  model: string = DEFAULT_JUDGE_SPEC.model,
): Promise<LLMProvider> {
  return { ...anthropicProviderFor(await createJudgeAnthropicClient({ apiKey }), usage, onUsage, model), retriesInternally: true };
}

/** The judge's provider over an SDK client, or a fake one in tests. */
export function anthropicProviderFor(
  client: JudgeMessagesClient,
  usage: JudgeTokenUsage = createUsageTotals(),
  onUsage?: (usage: JudgeTokenUsage) => void,
  model: string = DEFAULT_JUDGE_SPEC.model,
): LLMProvider {
  return {
    async generate(prompt: string, options?: GenerateOptions): Promise<GenerateResult> {
      const response = await client.messages.create({
        model,
        // The backstop for a schema-constrained reply (reasoning plus score); never below 512.
        max_tokens: JUDGE_MAX_TOKENS,
        messages: [{ role: 'user', content: prompt }],
        ...judgeRequestSettings(options?.jsonSchema),
      });
      if (response.usage) {
        const seen = toJudgeTokenUsage(response.usage);
        addUsage(usage, seen);
        onUsage?.(seen);
      }

      const text = responseText(response.content);

      // Anthropic Messages API doesn't support logprobs, so G-Eval
      // falls back to text-parsed scores. This may cause score clustering
      // around round numbers (0.7, 0.8) due to lack of logprob calibration.
      return { text };
    },
  };
}

/**
 * The consolidated path's synchronous LLMJudge over Anthropic. Its calls queue in the model's slot,
 * which with the SDK's attempt timeouts bounds them, so the judge retries nothing and its timeout
 * is only a backstop: a call is never abandoned and asked again while the slot still holds it.
 */
export async function createAnthropicConsolidatedJudge(options: AnthropicConsolidatedProviderOptions): Promise<LLMJudge> {
  const slot = options.slot ?? consolidatedCallSlot(options.model);
  return createLLMJudge(await createAnthropicConsolidatedProvider({ ...options, slot }), { timeoutMs: SLOTTED_JUDGE_TIMEOUT_MS, maxRetries: 0 });
}

/** A synchronous judge's timeout per attempt and its retries; the per-criterion settings by default. */
export type SyncJudgeSettings = { timeoutMs?: number; maxRetries?: number };

/**
 * The LLMJudge every research script scores with, so their configs cannot drift apart.
 */
export function createLLMJudge(llm: LLMProvider, settings: SyncJudgeSettings = {}): LLMJudge {
  return new LLMJudge(llm, {
    timeoutMs: settings.timeoutMs ?? JUDGE_TIMEOUT_MS,
    maxRetries: settings.maxRetries ?? SYNC_MODE_MAX_RETRIES,
    evaluator: JUDGE_PRODUCERS.DASHBOARD,
    evaluatorType: LLM_EVALUATOR_TYPE,
    logger: {
      warn: (msg) => console.warn(`  [warn] ${msg}`),
      error: (msg) => console.error(`  [error] ${msg}`),
    },
  });
}

export type EvaluateTurnOptions = {
  /** The judge the dedup keys and records name, its method aside: this path is per-criterion. Defaults to DEFAULT_JUDGE_SPEC. */
  judge?: JudgeSpec;
}

export async function evaluateTurn(
  judge: LLMJudge,
  turn: Turn,
  existingKeys: Set<string>,
  options: EvaluateTurnOptions = {},
): Promise<EvalRecord[]> {
  const evals: EvalRecord[] = [];
  const sessionPreview = turn.sessionId.slice(0, SESSION_ID_PREVIEW_LEN);
  const toolContext = fitContextForJudge(turn.toolResults);
  const judgeSpec = withMethod(options.judge ?? DEFAULT_JUDGE_SPEC, JUDGE_METHODS.PER_CRITERION);
  const isJudged = (evalName: string): boolean => existingKeys.has(turnJudgedKey(turn, evalName, judgeSpec.model));
  const record = (evalName: string, value: number, reason: string): void => {
    evals.push(judgeRecord(turn, JUDGE_PRODUCERS.DASHBOARD, judgeSpec, { evaluationName: evalName, scoreValue: value, explanation: reason, judgedAtMs: Date.now() }));
  };
  const fail = (evalName: string, err: unknown): void => trackFailure(evalName, err, sessionPreview);
  const fallbackReason = (label: string, value: number): string =>
    `${label}: ${value.toFixed(SCORE_PREVIEW_DECIMALS)} for session ${sessionPreview}`;
  /** One criterion, unless already judged; a failure is tracked and logged, never thrown. */
  const scoreCriterion = async (
    evalName: string,
    label: string,
    run: () => Promise<{ score: number; reason?: string | undefined }>,
  ): Promise<void> => {
    if (isJudged(evalName)) return;
    try {
      const result = await run();
      record(evalName, result.score, result.reason ?? fallbackReason(label, result.score));
    } catch (err) {
      fail(evalName, err);
    }
  };

  await scoreCriterion(JUDGE_METRIC_NAMES.RELEVANCE, 'Relevance',
    async () => judge.evaluateRelevance(turn.userText, turn.assistantText, toolContext));
  await scoreCriterion(JUDGE_METRIC_NAMES.COHERENCE, 'Coherence',
    async () => judge.gEval(COHERENCE_CRITERIA, { input: turn.userText, output: turn.assistantText }));

  if (turn.toolResults.length > 0) {
    // One QAG sweep answers both. 'faithfulness' counts the statements the tool
    // results support; 'fabrication' counts the ones they contradict — and the two
    // do not sum to 1, because a statement the context cannot settle belongs to
    // neither, so hallucination is not `1 - faithfulness`.
    const qagModes: QagVerificationMode[] = [
      ...(isJudged(QAG_MODE_RECORDS.faithfulness.evalName) ? [] : (['faithfulness'] as const)),
      ...(isJudged(QAG_MODE_RECORDS.fabrication.evalName) ? [] : (['fabrication'] as const)),
    ];
    if (qagModes.length > 0) {
      try {
        const { scores } = await judge.qagEvaluateModes(turn.userText, turn.assistantText, toolContext, qagModes);
        for (const mode of qagModes) {
          const { evalName, label } = QAG_MODE_RECORDS[mode];
          record(evalName, scores[mode], fallbackReason(label, scores[mode]));
        }
      } catch (err) {
        // The sweep is shared, so its failure is every requested mode's failure —
        // counting it once would under-report the metric that asked for it too.
        for (const mode of qagModes) fail(QAG_MODE_RECORDS[mode].evalName, err);
      }
    }

    if (!isJudged(TOOL_CORRECTNESS_CRITERIA.name)) {
      const tcTestCase = { input: turn.userText, output: turn.assistantText, context: toolContext };
      await scoreCriterion(TOOL_CORRECTNESS_CRITERIA.name, 'Tool correctness',
        async () => judge.gEval(TOOL_CORRECTNESS_CRITERIA, tcTestCase));
      for (const config of [TOOL_SELECTION_CRITERIA, TOOL_ARGUMENTS_CRITERIA, TOOL_INTEGRATION_CRITERIA]) {
        // eslint-disable-next-line no-await-in-loop -- one call at a time
        await scoreCriterion(config.name, config.name, async () => judge.gEval(config, tcTestCase));
      }
    }
  }

  return evals;
}

export async function processBatch<T, R>(
  items: T[],
  concurrency: number,
  delayMs: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const limit = pLimit(concurrency);
  const settled = await Promise.allSettled(
    items.map(async item => limit(async () => {
      const result = await fn(item);
      if (delayMs > 0) await sleep(delayMs);
      return result;
    })),
  );
  return settled.filter(r => r.status === 'fulfilled').map(r => r.value);
}
