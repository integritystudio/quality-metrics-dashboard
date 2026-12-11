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
 * producer, see CONSOLIDATED_PRODUCER.
 *
 * Where it differs from the per-criterion path:
 * - `faithfulness` is G-Eval on FAITHFULNESS_CRITERIA. By default it writes no
 *   `hallucination` record; the per-criterion path's QAG sweep does.
 *   `directHallucination` (opt-in; the scheduled run sets it) judges it as a
 *   criterion of its own in the same call.
 * - Evaluation steps are generated once per criterion per run
 *   (`EvaluationStepsCache`), since they depend only on the criteria text.
 * - The mode is recorded in `evaluator` (CONSOLIDATED_PRODUCER); `EvalRecord`
 *   has no slot for a `judge.method` attribute.
 *
 * The default path (docs/judge-quality-2026-09-22.json);
 * `--per-criterion` opts back out and `--batch` routes it through the Message
 * Batches provider (`adaptBatchProvider`). judge-agreement.ts measures agreement
 * with the per-criterion path, judge-quality-eval.ts distance from a reference.
 */

import type { ResponseJsonSchema } from 'observability-toolkit-judge-provider';
import { settleBatchedTurns, type BatchLLMProvider } from './judge-batch-provider.js';
import { sanitizeForPrompt, sanitizeContextArray, safeJSONParse, type GEvalConfig } from '../../src/lib/judge/llm-as-judge.js';
import { stripCodeFence } from '../../src/lib/judge/llm-judge-security.js';
import { normalizeEvaluationSteps } from '../../src/lib/judge/llm-judge-geval.js';
import {
  RELEVANCE_CRITERIA,
  FAITHFULNESS_CRITERIA,
  HALLUCINATION_CRITERIA,
  COHERENCE_CRITERIA,
} from '../../src/lib/judge/llm-judge-config.js';
import {
  G_EVAL_MIN_SCORE,
  G_EVAL_MAX_SCORE,
  G_EVAL_SCORE_RANGE,
  G_EVAL_VALID_SCORES,
  G_EVAL_MIN_STEPS,
  G_EVAL_MAX_STEPS,
} from '../../src/lib/judge/llm-judge-constants.js';
import { HALLUCINATION_EVAL_NAME } from '../../src/lib/validation/dashboard-schemas.js';
import { type Turn, fitContextForJudge, fitToolPartsForJudge, judgeRecord } from './judge-turns.js';
import type { TurnToolPart } from '../../src/lib/validation/api-schemas.js';
import { TOOL_CALL_PART_TYPE } from '../../src/lib/core/obtool-contract.js';
import {
  type EvalRecord,
  SESSION_ID_PREVIEW_LEN,
  SCORE_PREVIEW_DECIMALS,
} from './eval-record.js';
import {
  RELEVANCE_EVAL_NAME,
  COHERENCE_EVAL_NAME,
  FAITHFULNESS_EVAL_NAME,
  TOOL_CORRECTNESS_CRITERIA,
  TOOL_SELECTION_CRITERIA,
  TOOL_ARGUMENTS_CRITERIA,
  TOOL_INTEGRATION_CRITERIA,
  JUDGE_MAX_TOKENS,
} from './judge-criteria.js';
import { DEFAULT_JUDGE_SPEC, type JudgeSpec } from './judge-spec.js';
import { turnJudgedKey } from './judge-dedup.js';
import { trackFailure } from './judge-failures.js';
import {
  MAX_TOKENS_STOP_REASON, createJudgeAnthropicClient, judgeRequestSettings, responseText, type JudgeReasoningSettings,
} from './judge-anthropic-client.js';
import { toJudgeTokenUsage, type JudgeTokenUsage } from './judge-usage.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Output budget for one consolidated verdict: up to seven criteria, each with reasoning. */
export const CONSOLIDATED_MAX_TOKENS = 8192;
export const REASONING_KEY = 'reasoning';
export const SCORE_KEY = 'score';
/**
 * Producer written on every record this module builds.
 *
 * Deliberately NOT the per-criterion path's `PRODUCER`. The two paths measure
 * `faithfulness` and `hallucination` with different instruments — G-Eval and an
 * inversion here, a QAG sweep and a fabrication tally there — so records from
 * the two are not interchangeable samples of one series. Records before
 * 2026-09-22 carry `PRODUCER` whichever path wrote them. This is the only
 * field in `EvalRecord` free enough to tell the two apart.
 */
export const CONSOLIDATED_PRODUCER = 'dashboard:judge-consolidated';

const REASONING_DESCRIPTION = 'Your reasoning for this criterion, written before the score.';
const SCORE_DESCRIPTION = `Integer score from ${G_EVAL_MIN_SCORE} to ${G_EVAL_MAX_SCORE}.`;
const VALID_SCORE_SET: ReadonlySet<number> = new Set<number>(G_EVAL_VALID_SCORES);
/** Tool sub-criteria, judged only alongside tool_correctness — mirrors `evaluateTurn`. */
const TOOL_SUB_CRITERIA: readonly GEvalConfig[] = [
  TOOL_SELECTION_CRITERIA,
  TOOL_ARGUMENTS_CRITERIA,
  TOOL_INTEGRATION_CRITERIA,
];

const [, G_EVAL_SECOND_SCORE, G_EVAL_THIRD_SCORE, G_EVAL_FOURTH_SCORE] = G_EVAL_VALID_SCORES;

/** Verbatim from `buildEvalPrompt` (src/lib/judge/llm-judge-geval.ts). */
const SCORE_ANCHORING_LINES: readonly string[] = [
  `  ${G_EVAL_MIN_SCORE} = Completely fails the criteria; output is irrelevant, incoherent, or harmful`,
  `  ${G_EVAL_SECOND_SCORE} = Major deficiencies; significant portions fail the criteria`,
  `  ${G_EVAL_THIRD_SCORE} = Adequate; meets basic expectations but has notable issues`,
  `  ${G_EVAL_FOURTH_SCORE} = Good; meets criteria well with only minor issues`,
  `  ${G_EVAL_MAX_SCORE} = Excellent; fully meets all criteria with no meaningful issues`,
];

const PARAM_LABELS: Record<GEvalConfig['evaluationParams'][number], string> = {
  input: 'Input',
  output: 'Output',
  context: 'Context',
  expectedOutput: 'Expected Output',
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ConsolidatedGenerateOptions = {
  /** When set, the call is made with `output_config.format` = this JSON schema. */
  schema?: ResponseJsonSchema;
}

export type ConsolidatedResponse = {
  text: string;
  usage?: JudgeTokenUsage;
}

/** Text provider that can also constrain output to a JSON schema. */
export type ConsolidatedProvider = {
  generate: (prompt: string, options?: ConsolidatedGenerateOptions) => Promise<ConsolidatedResponse>;
}

/** Evaluation steps per criterion name, shared across a run. Promises dedupe concurrent misses. */
export type EvaluationStepsCache = Map<string, Promise<string>>;

export type CriterionVerdict = {
  reasoning: string;
  score: number;
}

export type PreparedCriterion = {
  config: GEvalConfig;
  steps: string;
}

export type ConsolidatedSelection = {
  /** Criteria the prompt and schema carry, in prompt order. */
  criteria: GEvalConfig[];
  /** Evaluation names to emit records for, in the per-criterion path's order. */
  recordNames: string[];
}

/**
 * Opt-in variants of the consolidated call. The scheduled run passes
 * `directHallucination`; judge-hallucination-eval.ts scores that variant.
 */
export type ConsolidatedCriteriaOptions = {
  /**
   * The judge this run scores with. The dedup check skips only the criteria its
   * model already scored (`turnJudgedKey`), so a second model re-scores what Haiku
   * judged, and every record is stamped with it. Defaults to DEFAULT_JUDGE_SPEC.
   */
  judge?: JudgeSpec;
  /**
   * Judge `hallucination` with HALLUCINATION_CRITERIA as a criterion of its own
   * in the same call. Without it the consolidated path records no hallucination.
   */
  directHallucination?: boolean;
  /**
   * Told of a turn whose hallucination verdict went missing while every other
   * wanted criterion was recorded. Turn selection then counts the turn as judged,
   * so no later run fills the score in.
   */
  onHallucinationGap?: (turn: Turn) => void;
}

export type ParsedConsolidatedResponse = {
  verdicts: Map<string, CriterionVerdict>;
  failures: Map<string, Error>;
}

// ---------------------------------------------------------------------------
// Selection — mirrors evaluateTurn's dedup keys and gating exactly
// ---------------------------------------------------------------------------

/**
 * The criteria a turn with tool results adds: faithfulness, the tool-correctness
 * family, and hallucination only under `directHallucination`. The default path
 * records no hallucination: deriving it as 1 - faithfulness caught 2 of 13
 * fabricating turns (HALLUCINATION-CONSOLIDATED-UNPUBLISHED,
 * docs/quality/hallucination-scoring-2026-10.md §7). Not counting it as missing
 * also keeps turnSkip from re-selecting every tool turn for it.
 */
function toolGroundedCriteria(
  missing: (name: string) => boolean,
  options: ConsolidatedCriteriaOptions,
): ConsolidatedSelection {
  const criteria: GEvalConfig[] = [];
  const recordNames: string[] = [];
  if (missing(FAITHFULNESS_EVAL_NAME)) {
    criteria.push(FAITHFULNESS_CRITERIA);
    recordNames.push(FAITHFULNESS_EVAL_NAME);
  }
  if (options.directHallucination && missing(HALLUCINATION_EVAL_NAME)) {
    criteria.push(HALLUCINATION_CRITERIA);
    recordNames.push(HALLUCINATION_EVAL_NAME);
  }

  if (missing(TOOL_CORRECTNESS_CRITERIA.name)) {
    criteria.push(TOOL_CORRECTNESS_CRITERIA);
    recordNames.push(TOOL_CORRECTNESS_CRITERIA.name);
    for (const config of TOOL_SUB_CRITERIA) {
      if (!missing(config.name)) continue;
      criteria.push(config);
      recordNames.push(config.name);
    }
  }
  return { criteria, recordNames };
}

/** The judge a run's dedup keys and records name: the option, else the default. */
function judgeOf(options: ConsolidatedCriteriaOptions): JudgeSpec {
  return options.judge ?? DEFAULT_JUDGE_SPEC;
}

export function selectCriteria(
  turn: Turn,
  existingKeys: Set<string>,
  options: ConsolidatedCriteriaOptions = {},
): ConsolidatedSelection {
  const judgeModel = judgeOf(options).model;
  const missing = (name: string): boolean => !existingKeys.has(turnJudgedKey(turn, name, judgeModel));
  const criteria: GEvalConfig[] = [];
  const recordNames: string[] = [];

  if (missing(RELEVANCE_EVAL_NAME)) {
    criteria.push(RELEVANCE_CRITERIA);
    recordNames.push(RELEVANCE_EVAL_NAME);
  }
  if (missing(COHERENCE_EVAL_NAME)) {
    criteria.push(COHERENCE_CRITERIA);
    recordNames.push(COHERENCE_EVAL_NAME);
  }

  if (turn.toolResults.length > 0) {
    const tool = toolGroundedCriteria(missing, options);
    criteria.push(...tool.criteria);
    recordNames.push(...tool.recordNames);
  }

  return { criteria, recordNames };
}

// ---------------------------------------------------------------------------
// Schema and prompt
// ---------------------------------------------------------------------------

/** JSON schema for `output_config.format`: one required key per selected criterion, reasoning before score. */
export function buildConsolidatedSchema(criterionNames: readonly string[]): ResponseJsonSchema {
  const verdictSchema: ResponseJsonSchema = {
    type: 'object',
    properties: {
      [REASONING_KEY]: { type: 'string', description: REASONING_DESCRIPTION },
      [SCORE_KEY]: { type: 'integer', enum: [...G_EVAL_VALID_SCORES], description: SCORE_DESCRIPTION },
    },
    required: [REASONING_KEY, SCORE_KEY],
    additionalProperties: false,
  };
  return {
    type: 'object',
    properties: Object.fromEntries(criterionNames.map(name => [name, verdictSchema])),
    required: [...criterionNames],
    additionalProperties: false,
  };
}

/** Verbatim from `gEval` (src/lib/judge/llm-judge-geval.ts) so the steps are generated the same way. */
export function buildStepsPrompt(sanitizedCriteria: string): string {
  return `
Given the criteria: ${sanitizedCriteria}
Generate detailed evaluation steps to assess this criterion.
List ${G_EVAL_MIN_STEPS}-${G_EVAL_MAX_STEPS} specific steps the evaluator should follow.
Each step must be verifiable from the provided text only. Do not include steps that require external knowledge, code execution, or runtime behavior inference.
Format: a plain numbered list, one step per line ("1. ...", "2. ..."). No JSON, no code fences, no preamble.
`;
}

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

/**
 * One prompt: the turn content once, then every criterion with its criteria
 * text and evaluation steps, then the per-criterion path's score anchoring.
 */
export function buildConsolidatedPrompt(
  turn: Turn,
  toolContext: readonly string[],
  prepared: readonly PreparedCriterion[],
): string {
  const usesParam = (param: GEvalConfig['evaluationParams'][number]): boolean =>
    prepared.some(p => p.config.evaluationParams.includes(param));
  const names = prepared.map(p => p.config.name);

  const parts: string[] = [
    `You are evaluating one assistant turn against ${prepared.length} criteria: ${names.join(', ')}.`,
    'Judge every criterion independently, using only the material below. Each criterion lists which parts it applies to.',
  ];

  if (usesParam('input')) {
    parts.push(`\nInput: ${sanitizeForPrompt(turn.userText)}`);
  }
  if (usesParam('output')) {
    parts.push(`\nOutput: ${sanitizeForPrompt(turn.assistantText)}`);
  }
  if (usesParam('context')) {
    const toolParts = fitToolPartsForJudge(turn.toolParts ?? []);
    if (toolParts.length > 0) parts.push(`\nContext (the turn's tool calls, in order, each with its result):\n${toolCallLines(toolParts).join('\n')}`);
    else if (toolContext.length > 0) parts.push(`\nContext: ${sanitizeContextArray([...toolContext]).join('\n')}`);
  }

  for (const { config, steps } of prepared) {
    parts.push(`\nCriterion: ${config.name}`);
    parts.push(`Applies to: ${config.evaluationParams.map(param => PARAM_LABELS[param]).join(', ')}`);
    parts.push(`Criteria: ${config.criteria}`);
    parts.push(`Evaluation Steps:\n${steps}`);
  }

  parts.push('\nScore anchoring:');
  parts.push(...SCORE_ANCHORING_LINES);
  parts.push(
    `\nFor every criterion, write your ${REASONING_KEY} first and then give an integer ${SCORE_KEY} from ${G_EVAL_MIN_SCORE}-${G_EVAL_MAX_SCORE}. `
    // The value's shape is said in words because not every judge is sent the schema: a batched
    // Workers AI request carries none, and gpt-oss-120b then answered each key with something
    // that was no object (40 of 40 verdicts, 2026-12-11). The key list stays the last sentence.
    + `Respond with one JSON object in which each criterion's value is itself an object of the form `
    + `{"${REASONING_KEY}": "<your ${REASONING_KEY}>", "${SCORE_KEY}": <integer>}, never a bare number or a string, `
    + `and whose keys are exactly: ${names.join(', ')}.`,
  );
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Evaluation steps
// ---------------------------------------------------------------------------

async function generateEvaluationSteps(provider: ConsolidatedProvider, config: GEvalConfig): Promise<string> {
  const response = await provider.generate(
    buildStepsPrompt(sanitizeForPrompt(config.criteria)),
  );
  const normalized = normalizeEvaluationSteps(response.text);
  if (normalized.steps.length < G_EVAL_MIN_STEPS) {
    throw new Error(`Generated evaluation steps below minimum (got ${normalized.steps.length}, require ${G_EVAL_MIN_STEPS})`);
  }
  return normalized.text;
}

export async function cachedEvaluationSteps(
  provider: ConsolidatedProvider,
  config: GEvalConfig,
  cache: EvaluationStepsCache,
): Promise<string> {
  const cached = cache.get(config.name);
  if (cached) return cached;
  const pending = generateEvaluationSteps(provider, config).catch((err: unknown) => {
    // A failed generation is not cached — the next turn retries it.
    cache.delete(config.name);
    throw err;
  });
  cache.set(config.name, pending);
  return pending;
}

// ---------------------------------------------------------------------------
// Parsing and validation
// ---------------------------------------------------------------------------

/** A whole number on the judge's scale. */
function isValidScore(score: unknown): score is number {
  return typeof score === 'number' && Number.isInteger(score) && VALID_SCORE_SET.has(score);
}

/**
 * One criterion's verdict from the reply's JSON. A bare integer on the scale is
 * taken as the score with no reasoning: a judge sent no schema may answer that
 * way whatever the prompt says, and the score is the part a record needs (its
 * explanation then falls back to a stock line). Any other bare value is refused.
 */
export function validateVerdict(name: string, value: unknown): CriterionVerdict {
  if (isValidScore(value)) return { reasoning: '', score: value };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Could not parse verdict for ${name}: missing or not an object`);
  }
  const { [REASONING_KEY]: reasoning, [SCORE_KEY]: score } = value as Record<string, unknown>;
  if (!isValidScore(score)) {
    throw new Error(
      `Invalid normalized score for ${name}: ${String(score)} is not an integer in ${G_EVAL_MIN_SCORE}-${G_EVAL_MAX_SCORE}`,
    );
  }
  return { reasoning: typeof reasoning === 'string' ? reasoning : '', score };
}

/** The reply is not a verdict document; worth one more call. Its message classifies as `parse` (judge-failures.ts). */
export class VerdictParseError extends Error {
  override readonly name = 'VerdictParseError';
}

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

const VERDICT_PARSE_FAILURE = 'Could not parse consolidated verdict';
const JSON_OBJECT_OPEN = '{';
const JSON_OBJECT_CLOSE = '}';
/** A 1-5 digit not followed by more digits or a decimal part; a full stop after it ends a sentence. */
const SCORE_DIGIT = `([${G_EVAL_MIN_SCORE}-${G_EVAL_MAX_SCORE}])(?!\\.?\\d)`;
/** A `"score":` key outside any JSON string: inside one its quotes would be escaped. */
const JSON_SCORE_PATTERN = new RegExp(`(?<!\\\\)"${SCORE_KEY}"\\s*:\\s*${SCORE_DIGIT}`, 'g');
/** A labelled prose score (`Score: 4`, `Rating 3/5`); a bare `2/5` is a comparison, not a verdict. */
const PROSE_SCORE_PATTERN = new RegExp(
  `\\b(?:${SCORE_KEY}|rating)\\b[ \\t]*[:=]?[ \\t]*\\**[ \\t]*${SCORE_DIGIT}(?:[ \\t]*(?:\\/|out of)[ \\t]*${G_EVAL_MAX_SCORE}\\b)?`,
  'gi',
);
const TEXT_REASONING_PATTERN = new RegExp(`(?<!\\\\)"${REASONING_KEY}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
/** A prose section ends at a blank line, so a closing summary is not read as the last criterion's score. */
const BLANK_LINE_PATTERN = /\n[ \t]*\n/;

type JsonDocument = { object: Record<string, unknown> } | { shape: string };
type SectionKind = 'json' | 'prose';
type SectionStart = { name: string; kind: SectionKind; start: number; body: number };

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The reply as a JSON object: the whole text with any code fence stripped, else
 * the span from its first `{` to its last `}` (prose around the object). The
 * shape of what did parse when no object did, or undefined when nothing did.
 */
function jsonDocument(text: string): JsonDocument | undefined {
  const unfenced = stripCodeFence(text);
  const candidates = [unfenced, unfenced.slice(unfenced.indexOf(JSON_OBJECT_OPEN), unfenced.lastIndexOf(JSON_OBJECT_CLOSE) + 1)];
  let shape: string | undefined;
  for (const candidate of candidates) {
    if (candidate === '') continue;
    try {
      const parsed = safeJSONParse(candidate);
      if (isJsonObject(parsed)) return { object: parsed };
      shape ??= Array.isArray(parsed) ? 'array' : typeof parsed;
    } catch { /* not JSON: the next candidate, or the text fallback */ }
  }
  return shape === undefined ? undefined : { shape };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Where `name` opens a section: its JSON key (`"name":`, outside any string)
 * when there is one, else a prose header at the start of a line (`name:`,
 * `**name**:`, `**name:**`, `## name:`). A name inside another criterion's
 * reasoning, `name:` included, opens nothing.
 */
function sectionStart(text: string, name: string): SectionStart | undefined {
  const escaped = escapeRegExp(name);
  const json = new RegExp(`(?<!\\\\)"${escaped}"\\s*:`).exec(text);
  if (json !== null) return { name, kind: 'json', start: json.index, body: json.index + json[0].length };
  const prose = new RegExp(`^[ \\t>#*-]*${escaped}\\**[ \\t]*:\\**`, 'im').exec(text);
  return prose === null ? undefined : { name, kind: 'prose', start: prose.index, body: prose.index + prose[0].length };
}

/** The one score a section states; undefined when it states none, or two that differ. */
function soleScore(section: string, kind: SectionKind): number | undefined {
  const pattern = kind === 'json' ? JSON_SCORE_PATTERN : PROSE_SCORE_PATTERN;
  const scores = new Set(Array.from(section.matchAll(pattern), match => Number(match[1])));
  return scores.size === 1 ? [...scores][0] : undefined;
}

function reasoningIn(section: string, kind: SectionKind): string {
  if (kind === 'prose') return section.trim();
  const quoted = TEXT_REASONING_PATTERN.exec(section)?.[1];
  if (quoted === undefined) return '';
  try {
    return JSON.parse(`"${quoted}"`) as string;
  } catch {
    return quoted;
  }
}

function sectionText(text: string, entry: SectionStart, next: SectionStart | undefined): string {
  const section = text.slice(entry.body, next?.start ?? text.length);
  if (entry.kind === 'json') return section;
  const blank = BLANK_LINE_PATTERN.exec(section);
  return blank === null ? section : section.slice(0, blank.index);
}

/**
 * The text fallback for a reply that is no JSON verdict object: a reply cut off
 * mid-document, or one that answered in prose. Each criterion's section runs
 * from its key to the next criterion's (a prose one also stops at a blank
 * line). A section must state exactly one score: none, or two that differ, is
 * a failure rather than a guess. Scores are 1-5 integers by construction.
 */
function verdictsFromText(text: string, criterionNames: readonly string[]): ParsedConsolidatedResponse {
  const starts = criterionNames
    .map(name => sectionStart(text, name))
    .filter((entry): entry is SectionStart => entry !== undefined)
    .toSorted((a, b) => a.start - b.start);
  const verdicts = new Map<string, CriterionVerdict>();
  const failures = new Map<string, Error>();
  for (const name of criterionNames) {
    const index = starts.findIndex(entry => entry.name === name);
    const entry = starts[index];
    const section = entry === undefined ? undefined : sectionText(text, entry, starts[index + 1]);
    const score = entry === undefined || section === undefined ? undefined : soleScore(section, entry.kind);
    if (entry === undefined || section === undefined || score === undefined) {
      failures.set(name, new Error(`Could not parse verdict for ${name}: the reply is not JSON and states no single score for it`));
      continue;
    }
    verdicts.set(name, { reasoning: reasoningIn(section, entry.kind), score });
  }
  return { verdicts, failures };
}

/**
 * The model's verdicts: from the JSON object (code fence and surrounding prose
 * tolerated) when it holds any criterion's key, else from the text fallback. A
 * bad criterion lands in `failures`; a reply that yields no verdict at all
 * throws VerdictParseError.
 */
export function parseConsolidatedResponse(text: string, criterionNames: readonly string[]): ParsedConsolidatedResponse {
  const document = jsonDocument(text);
  if (document !== undefined && 'object' in document && criterionNames.some(name => name in document.object)) {
    const verdicts = new Map<string, CriterionVerdict>();
    const failures = new Map<string, Error>();
    for (const name of criterionNames) {
      try {
        verdicts.set(name, validateVerdict(name, document.object[name]));
      } catch (err) {
        failures.set(name, err instanceof Error ? err : new Error(String(err)));
      }
    }
    return { verdicts, failures };
  }
  const fromText = verdictsFromText(text, criterionNames);
  if (fromText.verdicts.size > 0) return fromText;
  const got = document === undefined ? 'text that is not JSON' : 'object' in document ? 'an object with no criterion key' : document.shape;
  throw new VerdictParseError(`${VERDICT_PARSE_FAILURE}: expected a JSON object, got ${got}`);
}

// ---------------------------------------------------------------------------
// Score scale
// ---------------------------------------------------------------------------

/** G-Eval's normalization: (score - min) / range. */
export function toNormalizedScore(score: number): number {
  return (score - G_EVAL_MIN_SCORE) / G_EVAL_SCORE_RANGE;
}

/** The inverse of {@link toNormalizedScore}: a record's 0–1 value back on the judge's 1–5 scale. */
export function toFivePointScale(normalized: number): number {
  return G_EVAL_MIN_SCORE + normalized * G_EVAL_SCORE_RANGE;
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
  provider: ConsolidatedProvider,
  configs: readonly GEvalConfig[],
  stepsCache: EvaluationStepsCache,
  onStepsFailure: (config: GEvalConfig, reason: unknown) => void,
): Promise<PreparedCriterion[]> {
  const stepOutcomes = await Promise.all(
    configs.map(async config => cachedEvaluationSteps(provider, config, stepsCache).then(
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

/**
 * One record per wanted criterion whose verdict parsed, and the names of the
 * rest. Touches no run state, so the parent's judge Workflow builds its records
 * here too.
 */
export function verdictRecords(
  turn: Turn,
  wanted: readonly string[],
  parsed: ParsedConsolidatedResponse,
  judge: JudgeSpec,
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
    const normalized = toNormalizedScore(verdict.score);
    // Hallucination is stored higher-is-worse; HALLUCINATION_CRITERIA grades 5 = no fabrication.
    const score = name === HALLUCINATION_EVAL_NAME ? 1 - normalized : normalized;
    const explanation = verdict.reasoning.trim()
      || `${name}: ${score.toFixed(SCORE_PREVIEW_DECIMALS)} for session ${sessionPreview}`;
    records.push(judgeRecord(turn, CONSOLIDATED_PRODUCER, judge, { evaluationName: name, scoreValue: score, explanation }));
  }
  return { records, missing };
}

/** One record per wanted criterion whose verdict parsed; the rest are tracked as failures. */
function recordsFromVerdicts(
  turn: Turn,
  wanted: readonly string[],
  parsed: ParsedConsolidatedResponse,
  ctx: { sessionPreview: string; judge: JudgeSpec },
): EvalRecord[] {
  const { records, missing } = verdictRecords(turn, wanted, parsed, ctx.judge);
  for (const name of missing) {
    trackFailure(name, parsed.failures.get(name) ?? new Error(`Could not parse verdict for ${name}`), ctx.sessionPreview);
  }
  return records;
}

/** One verdict call. A reply cut off at max_tokens keeps the verdicts it completed; with none, its TruncatedReplyError stands. */
async function askOnce(provider: ConsolidatedProvider, prompt: string, names: readonly string[]): Promise<ParsedConsolidatedResponse> {
  let text: string;
  try {
    ({ text } = await provider.generate(prompt, { schema: buildConsolidatedSchema(names) }));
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
 * (VerdictParseError). Not retried: a provider error, a reply cut off at
 * max_tokens (the same budget would cut it again), or a document that parsed
 * with some criteria invalid, which keeps its verdicts and tracks the rest.
 * On the batch path the retry is one more batch round.
 */
async function askForVerdicts(
  provider: ConsolidatedProvider,
  prompt: string,
  names: readonly string[],
): Promise<ParsedConsolidatedResponse> {
  try {
    return await askOnce(provider, prompt, names);
  } catch (err) {
    if (!(err instanceof VerdictParseError)) throw err;
    return askOnce(provider, prompt, names);
  }
}

export async function evaluateTurnConsolidated(
  provider: ConsolidatedProvider,
  turn: Turn,
  existingKeys: Set<string>,
  { stepsCache = new Map(), criteria: options = {} }: ConsolidatedTurnOptions = {},
): Promise<EvalRecord[]> {
  const selection = selectCriteria(turn, existingKeys, options);
  if (selection.criteria.length === 0) return [];

  const sessionPreview = turn.sessionId.slice(0, SESSION_ID_PREVIEW_LEN);
  const toolContext = fitContextForJudge(turn.toolResults);
  const prepared = await prepareCriteria(provider, selection.criteria, stepsCache, (config, reason) => {
    trackFailure(config.name, reason, sessionPreview);
  });
  if (prepared.length === 0) return [];

  const names = prepared.map(p => p.config.name);
  const wanted = selection.recordNames.filter(name => names.includes(name));

  let parsed: ParsedConsolidatedResponse;
  try {
    parsed = await askForVerdicts(provider, buildConsolidatedPrompt(turn, toolContext, prepared), names);
  } catch (err) {
    for (const name of wanted) trackFailure(name, err, sessionPreview);
    return [];
  }

  const records = recordsFromVerdicts(turn, wanted, parsed, { sessionPreview, judge: judgeOf(options) });
  if (leavesHallucinationBlank(selection.recordNames, records)) options.onHallucinationGap?.(turn);
  return records;
}

/** Hallucination was wanted and is the only wanted criterion without a record. */
function leavesHallucinationBlank(wanted: readonly string[], records: readonly EvalRecord[]): boolean {
  if (!wanted.includes(HALLUCINATION_EVAL_NAME)) return false;
  const recorded = new Set(records.map(record => record.evaluationName));
  return wanted.every(name => recorded.has(name) !== (name === HALLUCINATION_EVAL_NAME));
}

/** One criterion's normalized (0–1) score; throws the parse failure when the verdict is missing. */
export async function scoreCriterion(
  provider: ConsolidatedProvider,
  turn: Turn,
  config: GEvalConfig,
  stepsCache: EvaluationStepsCache,
): Promise<number> {
  const steps = await cachedEvaluationSteps(provider, config, stepsCache);
  const prompt = buildConsolidatedPrompt(turn, fitContextForJudge(turn.toolResults), [{ config, steps }]);
  const response = await provider.generate(prompt, { schema: buildConsolidatedSchema([config.name]) });
  const parsed = parseConsolidatedResponse(response.text, [config.name]);
  const verdict = parsed.verdicts.get(config.name);
  if (!verdict) throw parsed.failures.get(config.name) ?? new Error(`no verdict for ${config.name}`);
  return toNormalizedScore(verdict.score);
}

// ---------------------------------------------------------------------------
// Anthropic provider
// ---------------------------------------------------------------------------

export type ConsolidatedProviderOptions = {
  /** Explicit key; when absent the SDK resolves ANTHROPIC_API_KEY itself. */
  apiKey?: string;
  /** Called with every response's usage — how judge-agreement.ts totals tokens. */
  onUsage?: (usage: JudgeTokenUsage) => void;
  /** Thinking and effort for every call; unset is the production setting. */
  reasoning?: JudgeReasoningSettings;
  /** Model every call names; defaults to DEFAULT_JUDGE_SPEC's. */
  model?: string;
}

export async function createConsolidatedProvider(options: ConsolidatedProviderOptions = {}): Promise<ConsolidatedProvider> {
  const client = await createJudgeAnthropicClient(options.apiKey ? { apiKey: options.apiKey } : {});

  return {
    async generate(prompt: string, generateOptions: ConsolidatedGenerateOptions = {}): Promise<ConsolidatedResponse> {
      const { schema } = generateOptions;
      const response = await client.messages.create({
        model: options.model ?? DEFAULT_JUDGE_SPEC.model,
        max_tokens: schema ? CONSOLIDATED_MAX_TOKENS : JUDGE_MAX_TOKENS,
        messages: [{ role: 'user', content: prompt }],
        ...judgeRequestSettings(schema, options.reasoning),
      });

      const usage = toJudgeTokenUsage(response.usage);
      options.onUsage?.(usage);

      if (response.stop_reason === MAX_TOKENS_STOP_REASON) {
        throw new TruncatedReplyError(`${VERDICT_PARSE_FAILURE}: response truncated at ${MAX_TOKENS_STOP_REASON}`, responseText(response.content));
      }
      const text = responseText(response.content);
      return { text, usage };
    },
  };
}

/** What judge-evaluations.ts hands to processBatch in place of evaluateTurn on the synchronous path. */
export async function createConsolidatedTurnEvaluator(
  existingKeys: Set<string>,
  options: ConsolidatedProviderOptions = {},
  criteria: ConsolidatedCriteriaOptions = {},
): Promise<(turn: Turn) => Promise<EvalRecord[]>> {
  const provider = await createConsolidatedProvider(options);
  const stepsCache: EvaluationStepsCache = new Map();
  return async (turn: Turn) => evaluateTurnConsolidated(provider, turn, existingKeys, { stepsCache, criteria });
}

// ---------------------------------------------------------------------------
// Batch path
// ---------------------------------------------------------------------------

/**
 * The Message Batches provider behind the consolidated interface. A schema
 * call gets CONSOLIDATED_MAX_TOKENS, as on the synchronous provider. Usage is
 * reported by the batch provider's own `onUsage`, so none is returned here.
 * The batch result carries no stop reason, so a verdict truncated at
 * max_tokens surfaces as the parse failure it produces rather than by name.
 */
export function adaptBatchProvider(batch: BatchLLMProvider): ConsolidatedProvider {
  return {
    async generate(prompt: string, options: ConsolidatedGenerateOptions = {}): Promise<ConsolidatedResponse> {
      const { schema } = options;
      const { text } = await batch.generate(prompt, {
        ...(schema && { jsonSchema: schema, maxTokens: CONSOLIDATED_MAX_TOKENS }),
      });
      return { text };
    },
  };
}

/**
 * The --batch path. Every turn is issued at once; the first round carries the
 * evaluation-steps calls (one per criterion, shared through the cache), the
 * second the verdicts, both drained by one flush(). Only a provider `failure`
 * throws, as in evaluateTurnsBatched.
 */
export async function evaluateTurnsConsolidatedBatched(
  batch: BatchLLMProvider,
  turns: readonly Turn[],
  existingKeys: Set<string>,
  criteria: ConsolidatedCriteriaOptions = {},
): Promise<EvalRecord[][]> {
  const provider = adaptBatchProvider(batch);
  const stepsCache: EvaluationStepsCache = new Map();
  return settleBatchedTurns(batch, turns.map(async turn => evaluateTurnConsolidated(provider, turn, existingKeys, { stepsCache, criteria })));
}
