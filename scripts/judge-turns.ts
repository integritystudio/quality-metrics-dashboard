/**
 * Turns: their shape, their key, anchoring to spans and fitting to the judge's input caps.
 * Imports no Node built-in itself, and loads under workerd (the parent's `pipeline-loads.workers.test.ts`);
 * reading turns out of transcripts is `transcript-turns.ts`.
 */

import { group } from 'd3-array';
import { evaluationContentHash, JUDGE_PROVIDER_VERSION, stableEvaluationKey, type ExplainedEvaluation } from 'observability-toolkit-judge-provider/evaluation-record';
import { MAX_TEXT_LENGTH, MAX_CONTEXT_ITEMS } from '../../src/lib/judge/llm-judge-constants.js';
import { turnAccount, turnSpan, type AccountIndex, type AccountRef } from './account-index.js';
import {
  LLM_EVALUATOR_KIND,
  NORMAL_COHORT,
  legacyEvaluatorTypeField,
  normalizeScore,
  type EvalRecord,
} from './eval-record.js';
import type { JudgeSpec } from './judge-spec.js';
import { scoreLabelForMetric } from '../../src/lib/quality/qfe-label-ordinals.js';
import { turnContentKey, type TurnToolPart } from '../../src/lib/validation/api-schemas.js';
import { TOOL_CALL_PART_TYPE, TOOL_CALL_RESPONSE_PART_TYPE } from '../../src/lib/core/obtool-contract.js';

/** Maximum tool context items to balance quality vs cost in evaluations */
export const MAX_TOOL_CONTEXT_ITEMS = 10;
/** Tool-call parts kept per turn: a call and its result for each of the last `MAX_TOOL_CONTEXT_ITEMS` calls. */
export const MAX_TOOL_PARTS = 2 * MAX_TOOL_CONTEXT_ITEMS;
/**
 * Characters of a call's arguments kept. A `Write` or `Edit` call's input holds whole
 * file contents; the judge needs what was asked for, and ten calls at the results'
 * 10,000 would double a prompt the route caps at 262,144 bytes.
 */
export const MAX_TOOL_ARGUMENTS_LENGTH = 2_000;

export type Turn = {
  sessionId: string;
  traceId: string;
  timestamp: string;
  userText: string;
  assistantText: string;
  toolResults: string[];
  /**
   * The turn's tool calls and their results, in order, as OpenTelemetry's GenAI
   * conventions shape message parts (`extractToolParts`). Absent on turns shipped
   * before 2026-12-11, which the judge then shows `toolResults` alone.
   */
  toolParts?: TurnToolPart[];
  /** Account the turn ran under (`anchorTurns`); absent when no stamped span covers it. */
  identityKeyRef?: AccountRef;
  /** The turn's first span (`anchorTurns`), which its evaluations are parented to. */
  spanId?: string;
  /** API response id of the turn's assistant message — semconv `gen_ai.response.id`. */
  responseId?: string;
  /**
   * The session's working directory when the turn closed, against which the
   * path denylist resolves a relative tool path of a call with no entry in
   * `toolCallCwds`. Never shipped.
   */
  cwd?: string;
  /**
   * Each tool call's working directory, by call id: the `cwd` of the transcript
   * entry holding the call, which differs from `cwd` when the session changed
   * directory mid-turn. Never shipped.
   */
  toolCallCwds?: Record<string, string>;
}

/**
 * What a record built from a turn carries to link it to that turn: its span
 * (Phase 2), the judged completion's response id, and its account stamp
 * (Phase 1).
 *
 * Spread, not assigned: an unstamped turn must yield a record with no
 * `identityKeyRef` key at all, which routing reads as "use the span's stamp, else the webhook";
 * `null` is a real stamp (unmapped account, withheld). The response id goes with
 * a known span too: that span is the turn's first, not the completion itself.
 */
export function turnSourceFields(turn: Turn): Pick<EvalRecord, 'identityKeyRef' | 'spanId' | 'responseId'> {
  return {
    ...(turn.spanId && { spanId: turn.spanId }),
    ...(turn.responseId && { responseId: turn.responseId }),
    ...(turn.identityKeyRef !== undefined && { identityKeyRef: turn.identityKeyRef }),
  };
}

/** One judge criterion's result on a turn: the raw score, before normalisation. */
export type ScoredCriterion = {
  evaluationName: string;
  scoreValue: number;
  explanation: string;
  /** When the judge's answer was read: for a batch, when its results were. */
  judgedAtMs: number;
  /** On a meta-evaluation, the score whose explanation it judges. */
  explains?: ExplainedEvaluation;
};

/**
 * The record a judge path writes for one criterion on one turn; `producer` (the record's `evaluator`) and the
 * judge's method are the only differences between the per-criterion and consolidated paths. Field order is part of a record's
 * identity when it has no `stableEvaluationKey` (`eval-record.ts`), so keep it.
 */
export function judgeRecord(
  turn: Turn,
  producer: string,
  judge: JudgeSpec,
  { evaluationName, scoreValue, explanation, judgedAtMs, explains }: ScoredCriterion,
): EvalRecord {
  const score = normalizeScore(scoreValue);
  const label = scoreLabelForMetric(evaluationName, scoreValue);
  return {
    timestamp: turn.timestamp,
    evaluationName,
    scoreValue: score,
    scoreLabel: label,
    explanation,
    evaluator: producer,
    ...legacyEvaluatorTypeField(LLM_EVALUATOR_KIND),
    evaluatorKind: LLM_EVALUATOR_KIND,
    cohort: NORMAL_COHORT,
    judgeModel: judge.model,
    judgeProvider: judge.provider,
    judgeTier: judge.tier,
    judgeMethod: judge.method,
    judgePromptVersion: String(judge.promptVersion),
    judgeMode: judge.mode,
    judgeCompletedAt: new Date(judgedAtMs).toISOString(),
    contentHash: evaluationContentHash({ score, label, explanation }),
    writerVersion: JUDGE_PROVIDER_VERSION,
    ...(explains && { metaOriginalEvaluation: explains.name }),
    stableEvaluationKey: stableEvaluationKey({ turn, evaluationName, judge, ...(explains && { explains }) }),
    traceId: turn.traceId,
    sessionId: turn.sessionId,
    ...turnSourceFields(turn),
  };
}

export function turnKey(turn: { sessionId: string; timestamp: string }): string {
  return turnContentKey(turn.sessionId, turn.timestamp);
}

/**
 * Anchor each turn to its own spans: the session's spans between the turn's
 * start and the next turn's. The first of them gives the turn its trace and
 * the span its evaluations are parented to (Phase 2); the first stamped one
 * gives its account (Phase 1).
 *
 * Never from the transcript's trace id. A transcript's turns all share the
 * trace id of whichever prompt the token-metrics log recorded first, so it
 * names the wrong prompt for every turn but one — `extractTurns` no longer
 * copies it. And never from the account signed in now: the judge runs hours
 * after the turn, often under another account.
 */
export function anchorTurns(turns: Turn[], index: AccountIndex): void {
  for (const [sessionId, sessionTurns] of group(turns, turn => turn.sessionId)) {
    const timed = sessionTurns
      .map((turn) => ({ turn, atMs: Date.parse(turn.timestamp) }))
      .toSorted((a, b) => a.atMs - b.atMs);
    timed.forEach(({ turn, atMs }, i) => {
      const nextMs = timed[i + 1]?.atMs;
      const ref = turnAccount(index, sessionId, atMs, nextMs);
      if (ref !== undefined) turn.identityKeyRef = ref;
      const span = turnSpan(index, sessionId, atMs, nextMs);
      if (span) {
        turn.traceId = span.traceId;
        turn.spanId = span.spanId;
      }
    });
  }
}

export type TextBlock = { type: 'text'; text: string }

export type ToolResultBlock = { type: 'tool_result'; content: string | ContentBlock[]; tool_use_id?: string; is_error?: boolean }

export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input?: unknown }

export type ContentBlock = TextBlock | ToolResultBlock | ToolUseBlock;

export function isContentBlock(value: unknown): value is ContentBlock {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  return obj.type === 'text' || obj.type === 'tool_result' || obj.type === 'tool_use';
}

export function asContentBlocks(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) return [];
  return content.filter(isContentBlock);
}

export function isSystemPrompt(text: string): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trimStart();
  return trimmed.startsWith('<system-reminder>') || trimmed.startsWith('Stop hook feedback:');
}

export function isToolResultOnly(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  const blocks = asContentBlocks(content);
  return blocks.length > 0 && blocks.every(b => b.type === 'tool_result');
}

export function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  return asContentBlocks(content)
    .filter((b): b is TextBlock => b.type === 'text')
    .map(b => b.text)
    .join('\n')
    .trim();
}

/** A tool result's text: the string, or its text blocks joined. */
function toolResultText(block: ToolResultBlock): string {
  if (typeof block.content === 'string') return block.content;
  if (!Array.isArray(block.content)) return '';
  return block.content
    .filter((inner): inner is TextBlock => inner.type === 'text')
    .map(inner => inner.text)
    .join('\n');
}

export function extractToolResults(content: unknown): string[] {
  return asContentBlocks(content)
    .filter((b): b is ToolResultBlock => b.type === 'tool_result')
    .map(b => toolResultText(b))
    .filter(Boolean);
}

/** A tool call's input as JSON text, or `{}` for none: what the judge is shown as its arguments. */
function argumentsText(input: unknown): string {
  if (input === undefined || input === null) return '{}';
  try {
    // `JSON.stringify` answers undefined for a function or symbol, whatever its type says.
    const text = JSON.stringify(input) as string | undefined;
    return typeof text === 'string' ? text : '{}';
  } catch {
    return '{}';
  }
}

/**
 * A message's tool calls (`tool_use`) and tool results (`tool_result`), in order,
 * as `tool_call` and `tool_call_response` parts linked by id. A block without an id
 * cannot be paired and is left out.
 */
export function extractToolParts(content: unknown): TurnToolPart[] {
  return asContentBlocks(content).flatMap((block): TurnToolPart[] => {
    if (block.type === 'tool_use' && typeof block.id === 'string' && block.id && typeof block.name === 'string' && block.name) {
      return [{ type: TOOL_CALL_PART_TYPE, id: block.id, name: block.name, arguments: argumentsText(block.input) }];
    }
    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
      return [{ type: TOOL_CALL_RESPONSE_PART_TYPE, id: block.tool_use_id, response: toolResultText(block), ...(block.is_error === true && { isError: true }) }];
    }
    return [];
  });
}

/** Appended when a context item is cut to fit the judge's schema. */
export const CONTEXT_TRUNCATION_MARKER = '\n…[truncated to fit the judge input cap]';

/**
 * Fit tool results to what `testCaseSchema` accepts: the latest
 * MAX_TOOL_CONTEXT_ITEMS / MAX_CONTEXT_ITEMS entries (whichever is smaller),
 * each at most MAX_TEXT_LENGTH characters, so one oversized tool result cannot
 * fail every metric for its turn with "Invalid TestCase … too_big". Keeps the
 * latest, matching `extractTurns`.
 */
/**
 * The last `MAX_TOOL_PARTS` parts, each text cut with the truncation marker (a
 * call's arguments to `MAX_TOOL_ARGUMENTS_LENGTH`, a result to `MAX_TEXT_LENGTH`):
 * what is shipped and shown.
 */
export function fitToolPartsForJudge(parts: readonly TurnToolPart[]): TurnToolPart[] {
  const cut = (text: string, max: number): string => (text.length <= max ? text : text.slice(0, max - CONTEXT_TRUNCATION_MARKER.length) + CONTEXT_TRUNCATION_MARKER);
  return parts.slice(-MAX_TOOL_PARTS).map(part => (part.type === TOOL_CALL_PART_TYPE
    ? { ...part, arguments: cut(part.arguments, MAX_TOOL_ARGUMENTS_LENGTH) }
    : { ...part, response: cut(part.response, MAX_TEXT_LENGTH) }));
}

export function fitContextForJudge(toolResults: readonly string[]): string[] {
  const itemLimit = Math.min(MAX_TOOL_CONTEXT_ITEMS, MAX_CONTEXT_ITEMS);
  return toolResults.slice(-itemLimit).map(item =>
    item.length <= MAX_TEXT_LENGTH
      ? item
      : item.slice(0, MAX_TEXT_LENGTH - CONTEXT_TRUNCATION_MARKER.length) + CONTEXT_TRUNCATION_MARKER,
  );
}
