import { JUDGE_METRIC_NAMES, TOOL_ARGUMENTS_CRITERIA, TOOL_CORRECTNESS_CRITERIA, TOOL_INTEGRATION_CRITERIA, TOOL_SELECTION_CRITERIA } from 'observability-toolkit-judge-provider';
import type { ModelPricingEntry } from '../../../../src/lib/core/constants-models.js';
import { HAIKU_MODEL, QAG_MODE_RECORDS } from '../../judge-criteria.js';
import type { EvalRecord } from '../../eval-record.js';
import { recordEvaluationId } from '../../evaluation-delivery.js';
import type { MetaEvalOriginal } from '../../judge-meta-eval.js';
import { turnJudgedKey } from 'observability-toolkit-judge-provider/evaluation-record';
import type { Turn } from '../../judge-turns.js';

/** Round per-million rates, so expected costs are easy to compute by hand. */
export const TEST_PRICING: ModelPricingEntry = { input: 1, output: 5, provider: 'anthropic' };

/** `toBeCloseTo` digits for USD costs: the default two would pass a fraction-of-a-cent estimate of $0. */
export const COST_CLOSE_TO_DIGITS = 10;

/** What the consolidated path writes for a turn with tool results, in emit order; also the criteria either path scores. */
export const TOOL_TURN_RECORDS = [
  JUDGE_METRIC_NAMES.RELEVANCE,
  JUDGE_METRIC_NAMES.COHERENCE,
  JUDGE_METRIC_NAMES.FAITHFULNESS,
  JUDGE_METRIC_NAMES.HALLUCINATION,
  TOOL_CORRECTNESS_CRITERIA.name,
  TOOL_SELECTION_CRITERIA.name,
  TOOL_ARGUMENTS_CRITERIA.name,
  TOOL_INTEGRATION_CRITERIA.name,
];

/** What the per-criterion path writes for the same turn: its QAG rows carry their own names. */
export const PER_CRITERION_TOOL_TURN_RECORDS = TOOL_TURN_RECORDS.map(name => Object.values(QAG_MODE_RECORDS).find(({ criterion }) => criterion === name)?.evalName ?? name);

/** A short, tool-free turn; each test overrides what it exercises. */
export function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    sessionId: 'abc12345-session',
    traceId: 'trace-001',
    timestamp: '2026-02-09T01:11:15.525Z',
    userText: 'Fix the login bug',
    assistantText: 'I found the issue in auth.ts and fixed it.',
    toolResults: [],
    ...overrides,
  };
}

/** A turn with one tool result, which brings in the faithfulness, hallucination and tool criteria. */
export function makeToolTurn(overrides: Partial<Turn> = {}): Turn {
  return makeTurn({ toolResults: ['tool output'], ...overrides });
}

/** The keys an LLM judgement of each name leaves in the dedup set, which the LLM paths check. */
export function judgedKeys(turn: Turn, names: readonly string[], judgeModel: string = HAIKU_MODEL): Set<string> {
  return new Set(names.map(name => turnJudgedKey(turn, name, judgeModel)));
}

/** Text lengths long enough that token estimates are not rounding noise. */
export const SIZED_TURN_CHARS = { user: 400, assistant: 800 } as const;

/** A turn with SIZED_TURN_CHARS-long texts. */
export function makeSizedTurn(overrides: Partial<Turn> = {}): Turn {
  return makeTurn({ userText: 'u'.repeat(SIZED_TURN_CHARS.user), assistantText: 'a'.repeat(SIZED_TURN_CHARS.assistant), ...overrides });
}

/** A record as its meta-evaluation reads it, under the id it is stored by. */
export function metaEvalOriginal(record: EvalRecord): MetaEvalOriginal {
  return { ...record, evaluationId: recordEvaluationId(record) };
}
