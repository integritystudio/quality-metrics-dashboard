/**
 * Consolidated LLM-as-Judge: one call per turn carrying every applicable criterion.
 *
 * The per-criterion path (`evaluateTurn` in judge-evaluations.ts) sends a
 * turn's user text, assistant text and tool results once per criterion. This
 * module sends the turn content ONCE, together with every applicable
 * criterion — the same criteria text and the same model-generated evaluation
 * steps the per-criterion path uses — and asks for one JSON object keyed by
 * criterion through `output_config` (structured outputs). It then produces
 * the same records the per-criterion path produces: same evaluation names,
 * 1–5 → 0–1 normalization, dedup keys, cohort and judge model — but its OWN
 * producer, see JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED.
 *
 * Where it differs from the per-criterion path:
 * - `faithfulness` and `hallucination` are G-Eval verdicts on FAITHFULNESS_CRITERIA
 *   and HALLUCINATION_CRITERIA; the per-criterion path's QAG sweep scores both.
 * - Evaluation steps are generated once per criterion per run
 *   (`EvaluationStepsCache`), since they depend only on the criteria text.
 * - The mode is recorded in `evaluator` (JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED); `EvalRecord`
 *   has no slot for a `judge.method` attribute.
 *
 * The criteria, the prompt, the reply schema and its parser are
 * `observability-toolkit-judge-provider`'s; this module chooses what a turn is
 * asked and turns verdicts into records. Every call goes through an `LLMJudge`,
 * so its timeout and retries are the per-criterion path's, over whichever
 * `LLMProvider` the caller hands it: Anthropic's (`createAnthropicConsolidatedProvider`),
 * the Message Batches provider, or the Workflow's batch replies.
 *
 * The default path (docs/judge-quality-2026-09-22.json);
 * `--per-criterion` opts back out and `--batch` routes it through the Message
 * Batches provider. judge-agreement.ts measures agreement
 * with the per-criterion path, judge-quality-eval.ts distance from a reference.
 */

import { buildConsolidatedSchema, buildMultiCriterionPrompt, buildStepsPrompt, EVERY_TURN_CRITERIA, JUDGE_METRIC_NAMES, JUDGE_PRODUCERS, parseConsolidatedResponse, requireEvaluationSteps, TOOL_CORRECTNESS_CRITERIA, TOOL_SUB_CRITERIA, TOOL_TURN_CRITERIA, toNormalizedScore, toStoredScore, VERDICT_PARSE_FAILURE, VerdictParseError, type GenerateOptions, type GenerateResult, type JudgeCriterion, type LLMProvider, type ParsedConsolidatedResponse, type PreparedCriterion, type ResponseJsonSchema } from 'observability-toolkit-judge-provider';
import { turnJudgedKey } from 'observability-toolkit-judge-provider/evaluation-record';
import { settleBatchedTurns, type BatchLLMProvider } from './judge-batch-provider.js';
import type { LLMJudge } from '../../src/lib/judge/llm-judge-config.js';
import { sanitizeForPrompt, sanitizeContextArray } from '../../src/lib/judge/llm-as-judge.js';
import { PROMPT_SANITIZER } from '../../src/lib/judge/llm-judge-security.js';
import { type Turn, judgeRecord } from './judge-turns.js';
import type { TurnToolPart } from '../../src/lib/validation/api-schemas.js';
import { TOOL_CALL_PART_TYPE } from '../../src/lib/core/obtool-contract.js';
import {
  type EvalRecord,
  SESSION_ID_PREVIEW_LEN,
  SCORE_PREVIEW_DECIMALS,
} from './eval-record.js';
import { JUDGE_MAX_TOKENS, JUDGE_TIMEOUT_MS } from './judge-criteria.js';
import { DEFAULT_JUDGE_SPEC, type JudgeSpec } from './judge-spec.js';
import { trackFailure } from './judge-failures.js';
import {
  MAX_TOKENS_STOP_REASON, createJudgeAnthropicClient, judgeRequestSettings, responseText, type JudgeReasoningSettings,
} from './judge-anthropic-client.js';
import { toJudgeTokenUsage, type JudgeTokenUsage } from './judge-usage.js';
import { JUDGE_SDK_MAX_RETRIES, judgeCallSlot, type JudgeCallSlot } from './judge-call-slot.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Output budget for one consolidated verdict: up to seven criteria, each with reasoning. */
export const CONSOLIDATED_MAX_TOKENS = 8192;
/** A synchronous consolidated call's SDK attempt timeout: the per-criterion one, scaled by the larger output budget. */
export const CONSOLIDATED_TIMEOUT_MS = JUDGE_TIMEOUT_MS * (CONSOLIDATED_MAX_TOKENS / JUDGE_MAX_TOKENS);

export {
  buildConsolidatedSchema,
  buildStepsPrompt,
  parseConsolidatedResponse,
  REASONING_KEY,
  SCORE_KEY,
  toFivePointScale,
  toNormalizedScore,
  validateVerdict,
  VerdictParseError,
} from 'observability-toolkit-judge-provider';
import { fitContextForJudge, fitToolPartsForJudge } from 'observability-toolkit-turn-content';
export type { CriterionVerdict, ParsedConsolidatedResponse, PreparedCriterion } from 'observability-toolkit-judge-provider';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The options of a call whose reply is one JSON document matching `schema`, with a verdict's output budget. */
export function structuredReply(schema: ResponseJsonSchema): GenerateOptions {
  return { jsonSchema: schema, maxTokens: CONSOLIDATED_MAX_TOKENS };
}

/** Evaluation steps per criterion name, shared across a run. Promises dedupe concurrent misses. */
export type EvaluationStepsCache = Map<string, Promise<string>>;

export type ConsolidatedSelection = {
  /** Criteria the prompt and schema carry, in prompt order. */
  criteria: JudgeCriterion[];
  /** Evaluation names to emit records for, in the per-criterion path's order. */
  recordNames: string[];
}

export type ConsolidatedCriteriaOptions = {
  /**
   * The judge this run scores with. The dedup check skips only the criteria its
   * model already scored (`turnJudgedKey`), so a second model re-scores what Haiku
   * judged, and every record is stamped with it. Defaults to DEFAULT_JUDGE_SPEC.
   */
  judge?: JudgeSpec;
  /**
   * Told of a turn whose hallucination verdict went missing while every other
   * wanted criterion was recorded. Turn selection then counts the turn as judged,
   * so no later run fills the score in.
   */
  onHallucinationGap?: (turn: Turn) => void;
  /**
   * The name a criterion's stored row carries, when not the criterion's own: the
   * per-criterion path's QAG rows. Only the dedup check uses it.
   */
  recordNameOf?: (criterionName: string) => string;
}

// ---------------------------------------------------------------------------
// Selection — mirrors evaluateTurn's dedup keys and gating exactly
// ---------------------------------------------------------------------------

/** The judge a run's dedup keys and records name: the option, else the default. */
function judgeOf(options: ConsolidatedCriteriaOptions): JudgeSpec {
  return options.judge ?? DEFAULT_JUDGE_SPEC;
}

/**
 * The criteria a turn is still to be scored on by the run's model, in prompt
 * order: the package's every-turn criteria, and on a turn with tool results its
 * tool-turn criteria. A tool sub-criterion is asked only alongside
 * tool_correctness, as `evaluateTurn` asks it.
 */
export function selectCriteria(
  turn: Turn,
  existingKeys: Set<string>,
  options: ConsolidatedCriteriaOptions = {},
): ConsolidatedSelection {
  const judgeModel = judgeOf(options).model;
  const recordNameOf = options.recordNameOf ?? ((name: string): string => name);
  const missing = (name: string): boolean => !existingKeys.has(turnJudgedKey(turn, recordNameOf(name), judgeModel));
  const toolCorrectnessMissing = missing(TOOL_CORRECTNESS_CRITERIA.name);
  const asked = (config: JudgeCriterion): boolean => missing(config.name)
    && (!TOOL_SUB_CRITERIA.includes(config) || toolCorrectnessMissing);
  const applicable = turn.toolResults.length > 0 ? [...EVERY_TURN_CRITERIA, ...TOOL_TURN_CRITERIA] : EVERY_TURN_CRITERIA;
  const criteria = applicable.filter(config => asked(config));
  return { criteria, recordNames: criteria.map(config => config.name) };
}

// ---------------------------------------------------------------------------
// Schema and prompt
// ---------------------------------------------------------------------------

/**
 * A turn's tool parts as numbered lines: each call with its tool's name and
 * arguments, then its result under it (marked when the tool reported an error).
 * A result whose call fell outside the kept parts is shown as such, not dropped.
 */
export function toolCallLines(toolParts: readonly TurnToolPart[]): string[] {
  const numberOf = new Map<string, number>();
  const lines: string[] = [];
  for (const part of toolParts) {
    if (part.type === TOOL_CALL_PART_TYPE) {
      numberOf.set(part.id, numberOf.size + 1);
      lines.push(`${numberOf.size}. ${sanitizeForPrompt(part.name)} ${sanitizeForPrompt(part.arguments)}`);
      continue;
    }
    const number = numberOf.get(part.id);
    const label = `${number === undefined ? 'result of an earlier call' : `result of call ${number}`}${part.isError === true ? ' (the tool reported an error)' : ''}`;
    lines.push(`   ${label}: ${sanitizeForPrompt(part.response)}`);
  }
  return lines;
}

/** The turn's context section: its tool calls with their results when it has them, else its tool context. */
function contextSection(turn: Turn, toolContext: readonly string[]): string | undefined {
  const toolParts = fitToolPartsForJudge(turn.toolParts ?? []);
  if (toolParts.length > 0) return `Context (the turn's tool calls, in order, each with its result):\n${toolCallLines(toolParts).join('\n')}`;
  if (toolContext.length > 0) return `Context: ${sanitizeContextArray([...toolContext]).join('\n')}`;
  return undefined;
}

/** One prompt: the turn content once, then every criterion with its criteria text and evaluation steps. */
export function buildConsolidatedPrompt(
  turn: Turn,
  toolContext: readonly string[],
  prepared: readonly PreparedCriterion[],
): string {
  return buildMultiCriterionPrompt(
    { input: turn.userText, output: turn.assistantText, contextSection: () => contextSection(turn, toolContext) },
    prepared,
    PROMPT_SANITIZER,
  );
}

// ---------------------------------------------------------------------------
// Evaluation steps
// ---------------------------------------------------------------------------

async function generateEvaluationSteps(judge: LLMJudge, config: JudgeCriterion): Promise<string> {
  const response = await judge.generate(buildStepsPrompt(sanitizeForPrompt(config.criteria)));
  return requireEvaluationSteps(response.text);
}

export async function cachedEvaluationSteps(
  judge: LLMJudge,
  config: JudgeCriterion,
  cache: EvaluationStepsCache,
): Promise<string> {
  const cached = cache.get(config.name);
  if (cached) return cached;
  const pending = generateEvaluationSteps(judge, config).catch((err: unknown) => {
    // A failed generation is not cached — the next turn retries it.
    cache.delete(config.name);
    throw err;
  });
  cache.set(config.name, pending);
  return pending;
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

/**
 * The reply stopped at max_tokens. `text` is what came back, for the verdicts
 * it completed. Not a VerdictParseError: asked again at the same budget, it
 * would most likely stop at the same place.
 */
export class TruncatedReplyError extends Error {
  override readonly name = 'TruncatedReplyError';
  constructor(message: string, readonly text: string) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Turn evaluation
// ---------------------------------------------------------------------------

export type ConsolidatedTurnOptions = {
  /** Shared across turns so each criterion's evaluation steps are generated once. */
  stepsCache?: EvaluationStepsCache;
  /** Which criteria this turn is scored on; forwarded to `selectCriteria`. */
  criteria?: ConsolidatedCriteriaOptions;
}

/**
 * Steps are per criterion; a criterion whose steps fail drops out of this turn
 * alone, as it would on the per-criterion path, and `onStepsFailure` is told.
 */
async function prepareCriteria(
  judge: LLMJudge,
  configs: readonly JudgeCriterion[],
  stepsCache: EvaluationStepsCache,
  onStepsFailure: (config: JudgeCriterion, reason: unknown) => void,
): Promise<PreparedCriterion[]> {
  const stepOutcomes = await Promise.all(
    configs.map(async config => cachedEvaluationSteps(judge, config, stepsCache).then(
      steps => ({ config, steps }),
      (reason: unknown) => ({ config, reason }),
    )),
  );
  const prepared: PreparedCriterion[] = [];
  for (const outcome of stepOutcomes) {
    if ('steps' in outcome) {
      prepared.push({ config: outcome.config, steps: outcome.steps });
      continue;
    }
    onStepsFailure(outcome.config, outcome.reason);
  }
  return prepared;
}

/** The judge of a reply, and when the reply was read. */
export type JudgedBy = { judge: JudgeSpec; judgedAtMs: number };

/**
 * One record per wanted criterion whose verdict parsed, and the names of the
 * rest. Touches no run state, so the parent's judge Workflow builds its records
 * here too.
 */
export function verdictRecords(
  turn: Turn,
  wanted: readonly string[],
  parsed: ParsedConsolidatedResponse,
  { judge, judgedAtMs }: JudgedBy,
): { records: EvalRecord[]; missing: string[] } {
  const sessionPreview = turn.sessionId.slice(0, SESSION_ID_PREVIEW_LEN);
  const records: EvalRecord[] = [];
  const missing: string[] = [];
  for (const name of wanted) {
    const verdict = parsed.verdicts.get(name);
    if (!verdict) {
      missing.push(name);
      continue;
    }
    const score = toStoredScore(name, toNormalizedScore(verdict.score));
    const explanation = verdict.reasoning.trim()
      || `${name}: ${score.toFixed(SCORE_PREVIEW_DECIMALS)} for session ${sessionPreview}`;
    records.push(judgeRecord(turn, JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED, judge, { evaluationName: name, scoreValue: score, explanation, judgedAtMs }));
  }
  return { records, missing };
}

/** One record per wanted criterion whose verdict parsed; the rest are tracked as failures. */
function recordsFromVerdicts(
  turn: Turn,
  wanted: readonly string[],
  parsed: ParsedConsolidatedResponse,
  ctx: JudgedBy & { sessionPreview: string },
): EvalRecord[] {
  const { records, missing } = verdictRecords(turn, wanted, parsed, ctx);
  for (const name of missing) {
    trackFailure(name, parsed.failures.get(name) ?? new Error(`Could not parse verdict for ${name}`), ctx.sessionPreview);
  }
  return records;
}

/** One verdict call. A reply cut off at max_tokens keeps the verdicts it completed; with none, its TruncatedReplyError stands. */
async function askOnce(judge: LLMJudge, prompt: string, names: readonly string[]): Promise<ParsedConsolidatedResponse> {
  let text: string;
  try {
    ({ text } = await judge.generate(prompt, structuredReply(buildConsolidatedSchema(names))));
  } catch (err) {
    if (!(err instanceof TruncatedReplyError)) throw err;
    try {
      return parseConsolidatedResponse(err.text, names);
    } catch {
      throw err;
    }
  }
  return parseConsolidatedResponse(text, names);
}

/**
 * One verdict call, asked once more when the reply yields no verdict at all
 * (VerdictParseError). Not asked again here: a reply cut off at max_tokens (the
 * same budget would cut it again) or a document that parsed with some criteria
 * invalid, which keeps its verdicts and tracks the rest. A provider error is
 * the judge's to retry. On the batch path the re-ask is one more batch round.
 */
async function askForVerdicts(
  judge: LLMJudge,
  prompt: string,
  names: readonly string[],
): Promise<ParsedConsolidatedResponse> {
  try {
    return await askOnce(judge, prompt, names);
  } catch (err) {
    if (!(err instanceof VerdictParseError)) throw err;
    return askOnce(judge, prompt, names);
  }
}

export async function evaluateTurnConsolidated(
  judge: LLMJudge,
  turn: Turn,
  existingKeys: Set<string>,
  { stepsCache = new Map(), criteria: options = {} }: ConsolidatedTurnOptions = {},
): Promise<EvalRecord[]> {
  const selection = selectCriteria(turn, existingKeys, options);
  if (selection.criteria.length === 0) return [];

  const sessionPreview = turn.sessionId.slice(0, SESSION_ID_PREVIEW_LEN);
  const toolContext = fitContextForJudge(turn.toolResults);
  const prepared = await prepareCriteria(judge, selection.criteria, stepsCache, (config, reason) => {
    trackFailure(config.name, reason, sessionPreview);
  });
  if (prepared.length === 0) return [];

  const names = prepared.map(p => p.config.name);
  const wanted = selection.recordNames.filter(name => names.includes(name));

  let parsed: ParsedConsolidatedResponse;
  try {
    parsed = await askForVerdicts(judge, buildConsolidatedPrompt(turn, toolContext, prepared), names);
  } catch (err) {
    for (const name of wanted) trackFailure(name, err, sessionPreview);
    return [];
  }

  const records = recordsFromVerdicts(turn, wanted, parsed, { sessionPreview, judge: judgeOf(options), judgedAtMs: Date.now() });
  if (leavesHallucinationBlank(selection.recordNames, records)) options.onHallucinationGap?.(turn);
  return records;
}

/** Hallucination was wanted and is the only wanted criterion without a record. */
function leavesHallucinationBlank(wanted: readonly string[], records: readonly EvalRecord[]): boolean {
  if (!wanted.includes(JUDGE_METRIC_NAMES.HALLUCINATION)) return false;
  const recorded = new Set(records.map(record => record.evaluationName));
  return wanted.every(name => recorded.has(name) !== (name === JUDGE_METRIC_NAMES.HALLUCINATION));
}

/** One criterion's normalized (0–1) score; throws the parse failure when the verdict is missing. */
export async function scoreCriterion(
  judge: LLMJudge,
  turn: Turn,
  config: JudgeCriterion,
  stepsCache: EvaluationStepsCache,
): Promise<number> {
  const steps = await cachedEvaluationSteps(judge, config, stepsCache);
  const prompt = buildConsolidatedPrompt(turn, fitContextForJudge(turn.toolResults), [{ config, steps }]);
  const response = await judge.generate(prompt, structuredReply(buildConsolidatedSchema([config.name])));
  const parsed = parseConsolidatedResponse(response.text, [config.name]);
  const verdict = parsed.verdicts.get(config.name);
  if (!verdict) throw parsed.failures.get(config.name) ?? new Error(`no verdict for ${config.name}`);
  return toNormalizedScore(verdict.score);
}

// ---------------------------------------------------------------------------
// Anthropic provider
// ---------------------------------------------------------------------------

export type AnthropicConsolidatedProviderOptions = {
  /** Explicit key; when absent the SDK resolves ANTHROPIC_API_KEY itself. */
  apiKey?: string;
  /** Called with every response's usage — how judge-agreement.ts totals tokens. */
  onUsage?: (usage: JudgeTokenUsage) => void;
  /** Thinking and effort for every call; unset is the production setting. */
  reasoning?: JudgeReasoningSettings;
  /** Model every call names; defaults to DEFAULT_JUDGE_SPEC's. */
  model?: string;
  /** The slot every call runs in; the model's own under the telemetry dir by default. */
  slot?: JudgeCallSlot;
}

/** The model's consolidated-call slot: each SDK attempt up to CONSOLIDATED_TIMEOUT_MS. */
export function consolidatedCallSlot(model: string = DEFAULT_JUDGE_SPEC.model): JudgeCallSlot {
  return judgeCallSlot(model, CONSOLIDATED_TIMEOUT_MS);
}

/**
 * One `LLMProvider` the consolidated judge can run over: Anthropic's Messages API. Each call runs
 * in the model's slot, one at a time machine-wide, with the SDK's retries and attempt timeout
 * inside it. A reply cut off at max_tokens throws TruncatedReplyError with the text it had.
 */
export async function createAnthropicConsolidatedProvider(options: AnthropicConsolidatedProviderOptions = {}): Promise<LLMProvider> {
  const model = options.model ?? DEFAULT_JUDGE_SPEC.model;
  const { slot, attemptTimeoutMs } = options.slot ?? consolidatedCallSlot(model);
  const client = await createJudgeAnthropicClient({
    ...(options.apiKey && { apiKey: options.apiKey }),
    maxRetries: JUDGE_SDK_MAX_RETRIES,
    timeout: attemptTimeoutMs,
  });

  return {
    retriesInternally: true,
    async generate(prompt: string, { jsonSchema, maxTokens, signal }: GenerateOptions = {}): Promise<GenerateResult> {
      const response = await slot.run(async () => client.messages.create({
        model,
        max_tokens: maxTokens ?? JUDGE_MAX_TOKENS,
        messages: [{ role: 'user', content: prompt }],
        ...judgeRequestSettings(jsonSchema, options.reasoning),
      }, { ...(signal && { signal }) }), signal);

      const usage = toJudgeTokenUsage(response.usage);
      options.onUsage?.(usage);

      if (response.stop_reason === MAX_TOKENS_STOP_REASON) {
        throw new TruncatedReplyError(`${VERDICT_PARSE_FAILURE}: response truncated at ${MAX_TOKENS_STOP_REASON}`, responseText(response.content));
      }
      return { text: responseText(response.content), usage };
    },
  };
}

/** What judge-evaluations.ts hands to processBatch in place of evaluateTurn on the synchronous path. */
export function createConsolidatedTurnEvaluator(
  judge: LLMJudge,
  existingKeys: Set<string>,
  criteria: ConsolidatedCriteriaOptions = {},
): (turn: Turn) => Promise<EvalRecord[]> {
  const stepsCache: EvaluationStepsCache = new Map();
  return async (turn: Turn) => evaluateTurnConsolidated(judge, turn, existingKeys, { stepsCache, criteria });
}

// ---------------------------------------------------------------------------
// Batch path
// ---------------------------------------------------------------------------

/** A judge over a batch provider, and that provider, whose flush settles what the judge queued. */
export type BatchedJudge = {
  batch: BatchLLMProvider;
  judge: LLMJudge;
};

/**
 * The --batch path. Every turn is issued at once; the
 * first round carries the evaluation-steps calls (one per criterion, shared
 * through the cache), the second the verdicts, both drained by one flush(). The
 * batch result carries no stop reason, so a verdict truncated at max_tokens
 * surfaces as the parse failure it produces rather than by name. Only a
 * provider `failure` throws, as in evaluateTurnsBatched.
 */
export async function evaluateTurnsConsolidatedBatched(
  { batch, judge }: BatchedJudge,
  turns: readonly Turn[],
  existingKeys: Set<string>,
  criteria: ConsolidatedCriteriaOptions = {},
): Promise<EvalRecord[][]> {
  const stepsCache: EvaluationStepsCache = new Map();
  return settleBatchedTurns(batch, turns.map(async turn => evaluateTurnConsolidated(judge, turn, existingKeys, { stepsCache, criteria })));
}
