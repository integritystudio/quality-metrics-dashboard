import { JUDGE_METRIC_NAMES, JUDGE_PRODUCERS, TOOL_CORRECTNESS_CRITERIA, type GenerateOptions, type LLMProvider } from 'observability-toolkit-judge-provider';
import { turnJudgedKey } from 'observability-toolkit-judge-provider/evaluation-record';
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import {
  createAnthropicConsolidatedProvider,
  CONSOLIDATED_MAX_TOKENS,
  CONSOLIDATED_TIMEOUT_MS,
  selectCriteria,
  buildConsolidatedSchema,
  buildConsolidatedPrompt,
  buildStepsPrompt,
  parseConsolidatedResponse,
  toFivePointScale,
  toNormalizedScore,
  evaluateTurnConsolidated,
  cachedEvaluationSteps,
  REASONING_KEY,
  SCORE_KEY,
  VerdictParseError,
  TruncatedReplyError,
  type EvaluationStepsCache,
} from '../judge-consolidated.js';
import { evalFailures, failureClasses, PARSE_FAILURE_PATTERN, resetFailureTracking } from '../judge-failures.js';
import { HAIKU_MODEL, JUDGE_MAX_TOKENS } from '../judge-criteria.js';
import { createLLMJudge } from '../judge-evaluations.js';
import { JUDGE_SLOT_QUEUE_LIMIT, judgeCallSlot } from '../judge-call-slot.js';
import { JudgeBusyError } from 'observability-toolkit-judge-provider/judge-slot';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_JUDGE_SPEC } from '../judge-spec.js';
import { toOTelRecord, type EvalRecord } from '../eval-record.js';
import { evaluationId } from '../evaluation-delivery.js';
import { type Turn } from '../judge-turns.js';
import { MAX_TOKENS_STOP_REASON } from '../judge-anthropic-client.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../../src/lib/http-constants.js';
import { startRecordingServer, type RecordingServer } from './support/recording-server.js';
import { RELEVANCE_CRITERIA, COHERENCE_CRITERIA, type LLMJudge } from '../../../src/lib/judge/llm-judge-config.js';
import { LLMRateLimitError } from '../../../src/lib/judge/llm-judge-security.js';
import { G_EVAL_MAX_SCORE, G_EVAL_MIN_SCORE } from '../../../src/lib/judge/llm-judge-constants.js';
import { judgedKeys, makeTurn as makeBaseTurn, PER_CRITERION_TOOL_TURN_RECORDS, TOOL_TURN_RECORDS } from './support/fixtures.js';
import { defined } from '../../src/__tests__/support/defined.js';

const USER_TEXT = 'Fix the login bug in auth.ts';
const ASSISTANT_TEXT = 'I found the null check missing in auth.ts and fixed it.';
const TOOL_RESULT = 'export function login() { /* … */ }';
const FAKE_STEPS = '1. Read the input\n2. Compare with the output\n3. Check every claim';
const DEFAULT_RAW_SCORE = 4;
const DEFAULT_SCORE_NORMALIZED = 0.75;
const LOW_SCORE = 2;
const LOW_SCORE_NORMALIZED = 0.25;
const MID_SCORE = 3;
const FRACTIONAL_SCORE = 3.5;
const FIVE_POINT_SCALE = [1, 2, 3, 4, 5];
const OUT_OF_RANGE_SCORE = G_EVAL_MAX_SCORE + 1;
const OTHER_JUDGE_MODEL = 'claude-opus-5';

const PLAIN_CRITERIA = [JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE];

const makeTurn = (overrides: Partial<Turn> = {}): Turn =>
  makeBaseTurn({ userText: USER_TEXT, assistantText: ASSISTANT_TEXT, ...overrides });
const toolTurn = (): Turn => makeTurn({ toolResults: [TOOL_RESULT] });

type RecordedCall = {
  prompt: string;
  options: GenerateOptions | undefined;
}

/** Answers steps prompts with a numbered list and schema calls with one verdict per required key. */
function createFakeProvider(
  scores: Record<string, unknown> = {},
  calls: RecordedCall[] = [],
  verdictText?: string,
): LLMProvider {
  return {
    generate(prompt, options) {
      calls.push({ prompt, options });
      if (!options?.jsonSchema) return Promise.resolve({ text: FAKE_STEPS });
      if (verdictText !== undefined) return Promise.resolve({ text: verdictText });
      const body = Object.fromEntries(requiredOf(options).map(name => [
        name,
        { [REASONING_KEY]: `${name} reasoning`, [SCORE_KEY]: scores[name] ?? DEFAULT_RAW_SCORE },
      ]));
      return Promise.resolve({ text: JSON.stringify(body) });
    },
  };
}

/** The pipeline's synchronous judge over `llm`. */
function judgeOver(llm: LLMProvider): LLMJudge {
  return createLLMJudge(llm);
}

function requiredOf(options: GenerateOptions | undefined): string[] {
  return (defined(options).jsonSchema as { required: string[] }).required;
}

/** The required keys of each structured (schema) call, in call order. */
function schemaCallKeys(calls: RecordedCall[]): string[][] {
  return calls.filter(c => c.options?.jsonSchema).map(c => requiredOf(c.options));
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function names(selection: { criteria: Array<{ name: string }> }): string[] {
  return selection.criteria.map(c => c.name);
}

describe('selectCriteria', () => {
  it('selects relevance and coherence for a turn without tool results', () => {
    const selection = selectCriteria(makeTurn(), new Set());
    expect(names(selection)).toEqual(PLAIN_CRITERIA);
    expect(selection.recordNames).toEqual(PLAIN_CRITERIA);
  });

  it('drops a criterion whose dedup key already exists', () => {
    const turn = makeTurn();
    const selection = selectCriteria(turn, judgedKeys(turn, [JUDGE_METRIC_NAMES.RELEVANCE]));
    expect(names(selection)).toEqual([JUDGE_METRIC_NAMES.COHERENCE]);
    expect(selection.recordNames).toEqual([JUDGE_METRIC_NAMES.COHERENCE]);
  });

  it('does not skip a criterion another model judged, since the dedup key is per judge model', () => {
    const turn = makeTurn();
    const otherModel = judgedKeys(turn, [JUDGE_METRIC_NAMES.RELEVANCE], OTHER_JUDGE_MODEL);

    expect(selectCriteria(turn, otherModel).recordNames).toContain(JUDGE_METRIC_NAMES.RELEVANCE);
    expect(selectCriteria(turn, otherModel, { judge: { ...DEFAULT_JUDGE_SPEC, model: OTHER_JUDGE_MODEL } }).recordNames).not.toContain(JUDGE_METRIC_NAMES.RELEVANCE);
  });

  it('selects a tool turn again for hallucination alone when it is the only criterion missing', () => {
    const turn = toolTurn();
    const selection = selectCriteria(turn, judgedKeys(turn, TOOL_TURN_RECORDS.filter(n => n !== JUDGE_METRIC_NAMES.HALLUCINATION)));
    expect(selection.recordNames).toEqual([JUDGE_METRIC_NAMES.HALLUCINATION]);
  });

  it('still asks faithfulness and hallucination of a turn the per-criterion path scored with QAG', () => {
    const turn = toolTurn();
    const selection = selectCriteria(turn, judgedKeys(turn, PER_CRITERION_TOOL_TURN_RECORDS));
    expect(selection.recordNames).toEqual([JUDGE_METRIC_NAMES.FAITHFULNESS, JUDGE_METRIC_NAMES.HALLUCINATION]);
  });

  it('skips the tool sub-criteria when tool_correctness already exists, as evaluateTurn does', () => {
    const turn = toolTurn();
    const selection = selectCriteria(turn, judgedKeys(turn, [TOOL_CORRECTNESS_CRITERIA.name]));
    expect(names(selection)).toEqual([JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE, JUDGE_METRIC_NAMES.FAITHFULNESS, JUDGE_METRIC_NAMES.HALLUCINATION]);
  });

  it('selects nothing when every key exists', () => {
    const turn = toolTurn();
    const selection = selectCriteria(turn, judgedKeys(turn, TOOL_TURN_RECORDS));
    expect(selection.criteria).toEqual([]);
    expect(selection.recordNames).toEqual([]);
  });

  it('puts hallucination in the schema as its own criterion on a tool turn', () => {
    const selection = selectCriteria(toolTurn(), new Set());
    expect(names(selection)).toEqual(TOOL_TURN_RECORDS);
    expect(selection.recordNames).toEqual(TOOL_TURN_RECORDS);
  });

  it('leaves an already-judged faithfulness out of the schema and keeps hallucination', () => {
    const turn = toolTurn();
    const selection = selectCriteria(turn, judgedKeys(turn, [JUDGE_METRIC_NAMES.FAITHFULNESS]));
    expect(names(selection)).toEqual(TOOL_TURN_RECORDS.filter(n => n !== JUDGE_METRIC_NAMES.FAITHFULNESS));
  });
});

describe('buildConsolidatedSchema', () => {
  it('requires exactly the selected criteria and nothing else', () => {
    const schema = buildConsolidatedSchema(PLAIN_CRITERIA);
    expect(schema.required).toEqual(PLAIN_CRITERIA);
    expect(Object.keys(schema.properties as object)).toEqual(PLAIN_CRITERIA);
    expect(schema.additionalProperties).toBe(false);
  });

  it('asks for reasoning before an integer score limited to 1-5', () => {
    const schema = buildConsolidatedSchema([JUDGE_METRIC_NAMES.RELEVANCE]);
    const verdict = defined((schema.properties as Record<string, { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean }>)[JUDGE_METRIC_NAMES.RELEVANCE]);
    expect(Object.keys(verdict.properties)).toEqual([REASONING_KEY, SCORE_KEY]);
    expect(verdict.required).toEqual([REASONING_KEY, SCORE_KEY]);
    expect(verdict.additionalProperties).toBe(false);
    expect(verdict.properties[SCORE_KEY]).toMatchObject({ type: 'integer', enum: FIVE_POINT_SCALE });
  });
});

describe('buildConsolidatedPrompt', () => {
  const prepared = [
    { config: RELEVANCE_CRITERIA, steps: FAKE_STEPS },
    { config: COHERENCE_CRITERIA, steps: FAKE_STEPS },
  ];

  it('includes the turn content once and every criterion with its text and steps', () => {
    const prompt = buildConsolidatedPrompt(makeTurn(), [], prepared);
    expect(occurrences(prompt, USER_TEXT)).toBe(1);
    expect(occurrences(prompt, ASSISTANT_TEXT)).toBe(1);
    expect(prompt).toContain(`Criterion: ${JUDGE_METRIC_NAMES.RELEVANCE}`);
    expect(prompt).toContain(`Criterion: ${JUDGE_METRIC_NAMES.COHERENCE}`);
    expect(prompt).toContain(`Criteria: ${RELEVANCE_CRITERIA.criteria}`);
    expect(prompt).toContain(`Criteria: ${COHERENCE_CRITERIA.criteria}`);
    expect(occurrences(prompt, FAKE_STEPS)).toBe(prepared.length);
    expect(prompt).toContain('Score anchoring:');
    expect(prompt).toContain(`${G_EVAL_MIN_SCORE}-${G_EVAL_MAX_SCORE}`);
  });

  it('says which parts each criterion applies to, under that criterion', () => {
    const prompt = buildConsolidatedPrompt(makeTurn(), [], prepared);
    expect(prompt).toContain(`Criterion: ${JUDGE_METRIC_NAMES.RELEVANCE}\nApplies to: Input, Output, Context\n`);
    expect(prompt).toContain(`Criterion: ${JUDGE_METRIC_NAMES.COHERENCE}\nApplies to: Output\n`);
  });

  it('omits the context block when there are no tool results and includes it otherwise', () => {
    expect(buildConsolidatedPrompt(makeTurn(), [], prepared)).not.toContain('Context:');
    const withContext = buildConsolidatedPrompt(makeTurn(), [TOOL_RESULT], prepared);
    expect(withContext).toContain('Context:');
    expect(withContext).toContain(TOOL_RESULT);
  });

  it('shows a turn\'s tool calls in order, each with its name, arguments and result, in place of the bare results', () => {
    const withContext = [{ config: TOOL_CORRECTNESS_CRITERIA, steps: FAKE_STEPS }];
    const turn = makeTurn({
      toolResults: ['bare result'],
      toolParts: [
        { type: 'tool_call_response', id: 'toolu_0', response: 'from before the kept calls' },
        { type: 'tool_call', id: 'toolu_1', name: 'Read', arguments: '{"file_path":"config.ts"}' },
        { type: 'tool_call_response', id: 'toolu_1', response: 'export const PORT = 3001' },
        { type: 'tool_call', id: 'toolu_2', name: 'Bash', arguments: '{"command":"npm test"}' },
        { type: 'tool_call_response', id: 'toolu_2', response: '1 failed', isError: true },
      ],
    });

    const prompt = buildConsolidatedPrompt(turn, ['bare result'], withContext);

    expect(prompt).toContain([
      "Context (the turn's tool calls, in order, each with its result):",
      '   result of an earlier call: from before the kept calls',
      '1. Read {"file_path":"config.ts"}',
      '   result of call 1: export const PORT = 3001',
      '2. Bash {"command":"npm test"}',
      '   result of call 2 (the tool reported an error): 1 failed',
    ].join('\n'));
    expect(prompt).not.toContain('bare result');
  });

  it('shows the bare results of a turn shipped without tool parts', () => {
    const prompt = buildConsolidatedPrompt(makeTurn({ toolResults: ['bare result'] }), ['bare result'], [{ config: TOOL_CORRECTNESS_CRITERIA, steps: FAKE_STEPS }]);

    expect(prompt).toContain('Context: bare result');
  });

  it('names the exact JSON keys expected', () => {
    const prompt = buildConsolidatedPrompt(makeTurn(), [], prepared);
    expect(prompt).toContain(`keys are exactly: ${JUDGE_METRIC_NAMES.RELEVANCE}, ${JUDGE_METRIC_NAMES.COHERENCE}.`);
  });

  it('says what each key\'s value must be, for a judge that is sent no schema, and ends on the key list', () => {
    const prompt = buildConsolidatedPrompt(makeTurn(), [], prepared);
    expect(prompt).toContain(`{"${REASONING_KEY}": "<your ${REASONING_KEY}>", "${SCORE_KEY}": <integer>}, never a bare number or a string`);
    expect(prompt.endsWith(`keys are exactly: ${JUDGE_METRIC_NAMES.RELEVANCE}, ${JUDGE_METRIC_NAMES.COHERENCE}.`)).toBe(true);
  });
});

describe('buildStepsPrompt', () => {
  it('asks for evaluation steps for the given criteria, as the per-criterion path does', () => {
    const prompt = buildStepsPrompt(RELEVANCE_CRITERIA.criteria);
    expect(prompt).toContain(`Given the criteria: ${RELEVANCE_CRITERIA.criteria}`);
    expect(prompt).toContain('Generate detailed evaluation steps');
  });
});

describe('parseConsolidatedResponse', () => {
  it('parses one verdict per criterion', () => {
    const text = JSON.stringify({
      [JUDGE_METRIC_NAMES.RELEVANCE]: { [REASONING_KEY]: 'on topic', [SCORE_KEY]: 5 },
      [JUDGE_METRIC_NAMES.COHERENCE]: { [REASONING_KEY]: 'flows', [SCORE_KEY]: 3 },
    });
    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);
    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)).toEqual({ reasoning: 'on topic', score: 5 });
    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.COHERENCE)).toEqual({ reasoning: 'flows', score: 3 });
    expect(parsed.failures.size).toBe(0);
  });

  it('rejects a score out of range and keeps the other criteria', () => {
    const text = JSON.stringify({
      [JUDGE_METRIC_NAMES.RELEVANCE]: { [REASONING_KEY]: 'x', [SCORE_KEY]: OUT_OF_RANGE_SCORE },
      [JUDGE_METRIC_NAMES.COHERENCE]: { [REASONING_KEY]: 'y', [SCORE_KEY]: 2 },
    });
    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);
    expect(parsed.verdicts.has(JUDGE_METRIC_NAMES.RELEVANCE)).toBe(false);
    expect(parsed.failures.get(JUDGE_METRIC_NAMES.RELEVANCE)?.message).toMatch(/Invalid normalized score/);
    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.COHERENCE)?.score).toBe(2);
  });

  it.each([
    ['a fraction', FRACTIONAL_SCORE],
    ['zero', 0],
    ['a string', '4'],
    ['missing', undefined],
  ])('records %s as a score as an invalid-score failure', (_label, score) => {
    const text = JSON.stringify({ [JUDGE_METRIC_NAMES.RELEVANCE]: { [REASONING_KEY]: 'r', [SCORE_KEY]: score } });

    const parsed = parseConsolidatedResponse(text, [JUDGE_METRIC_NAMES.RELEVANCE]);

    expect(parsed.verdicts.has(JUDGE_METRIC_NAMES.RELEVANCE)).toBe(false);
    expect(parsed.failures.get(JUDGE_METRIC_NAMES.RELEVANCE)?.message).toMatch(/Invalid normalized score/);
  });

  it('takes a bare integer on the scale as the score, with no reasoning', () => {
    const parsed = parseConsolidatedResponse(JSON.stringify({ [JUDGE_METRIC_NAMES.RELEVANCE]: 4, [JUDGE_METRIC_NAMES.COHERENCE]: { [REASONING_KEY]: 'flows', [SCORE_KEY]: 3 } }), PLAIN_CRITERIA);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)).toEqual({ reasoning: '', score: 4 });
    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.COHERENCE)).toEqual({ reasoning: 'flows', score: 3 });
    expect(parsed.failures.size).toBe(0);
  });

  it.each([
    ['a bare fraction', FRACTIONAL_SCORE],
    ['a bare number off the scale', OUT_OF_RANGE_SCORE],
    ['a bare string', '4'],
    ['an array', [OUT_OF_RANGE_SCORE]],
    ['null', null],
  ])('refuses %s as a criterion\'s value', (_label, value) => {
    const parsed = parseConsolidatedResponse(JSON.stringify({ [JUDGE_METRIC_NAMES.RELEVANCE]: value, [JUDGE_METRIC_NAMES.COHERENCE]: { [REASONING_KEY]: 'flows', [SCORE_KEY]: 3 } }), PLAIN_CRITERIA);

    expect(parsed.verdicts.has(JUDGE_METRIC_NAMES.RELEVANCE)).toBe(false);
    expect(parsed.failures.get(JUDGE_METRIC_NAMES.RELEVANCE)?.message).toMatch(/missing or not an object/);
  });

  it('records a missing criterion as a failure', () => {
    const text = JSON.stringify({ [JUDGE_METRIC_NAMES.COHERENCE]: { [REASONING_KEY]: 'flows', [SCORE_KEY]: 3 } });

    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);

    expect(parsed.failures.get(JUDGE_METRIC_NAMES.RELEVANCE)?.message).toMatch(/Could not parse verdict/);
  });

  it('throws a VerdictParseError for an object that holds no criterion key', () => {
    expect(() => parseConsolidatedResponse(JSON.stringify({}), [JUDGE_METRIC_NAMES.RELEVANCE])).toThrow(/an object with no criterion key/);
  });

  it('throws when the document is a JSON array rather than an object', () => {
    expect(() => parseConsolidatedResponse('[1,2]', [JUDGE_METRIC_NAMES.RELEVANCE])).toThrow(/expected a JSON object, got array/);
  });

  it('throws a VerdictParseError when the reply is not JSON and names no score', () => {
    expect(() => parseConsolidatedResponse('not json', [JUDGE_METRIC_NAMES.RELEVANCE])).toThrow(VerdictParseError);
  });

  it('classifies an unparseable reply as a parse failure', () => {
    expect(() => parseConsolidatedResponse('not json', [JUDGE_METRIC_NAMES.RELEVANCE])).toThrow(PARSE_FAILURE_PATTERN);
  });

  const plainVerdicts = { [JUDGE_METRIC_NAMES.RELEVANCE]: { [REASONING_KEY]: 'on topic', [SCORE_KEY]: 5 }, [JUDGE_METRIC_NAMES.COHERENCE]: { [REASONING_KEY]: 'flows', [SCORE_KEY]: 3 } };

  it.each([
    ['a code fence', `\`\`\`json\n${JSON.stringify(plainVerdicts)}\n\`\`\``],
    ['prose around the object', `Here is my evaluation:\n${JSON.stringify(plainVerdicts, null, 2)}\nLet me know if you need more.`],
  ])('reads the JSON object through %s', (_label, text) => {
    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)).toEqual({ reasoning: 'on topic', score: 5 });
    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.COHERENCE)).toEqual({ reasoning: 'flows', score: 3 });
    expect(parsed.failures.size).toBe(0);
  });

  it('recovers the complete criteria of a reply cut off mid-document and fails the cut one', () => {
    const whole = JSON.stringify(plainVerdicts);
    const cut = whole.slice(0, whole.indexOf('flows') + 2);

    const parsed = parseConsolidatedResponse(cut, PLAIN_CRITERIA);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)).toEqual({ reasoning: 'on topic', score: 5 });
    expect(parsed.verdicts.has(JUDGE_METRIC_NAMES.COHERENCE)).toBe(false);
    expect(parsed.failures.get(JUDGE_METRIC_NAMES.COHERENCE)?.message).toMatch(/Could not parse verdict for coherence/);
  });

  it('reads a prose reply by criterion from each section\'s labelled score', () => {
    const text = [
      `**${JUDGE_METRIC_NAMES.RELEVANCE}**: The reply answers the question directly. Score: 4`,
      `${JUDGE_METRIC_NAMES.COHERENCE}: Clear and ordered. Rating ${MID_SCORE}/${G_EVAL_MAX_SCORE}.`,
    ].join('\n');

    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)?.score).toBe(DEFAULT_RAW_SCORE);
    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.COHERENCE)?.score).toBe(MID_SCORE);
  });

  it('fails a prose section that states two different scores rather than pick one', () => {
    const text = `${JUDGE_METRIC_NAMES.RELEVANCE}: It would earn score: 2 if it ignored the question, but it answers it. Score: 4`;

    expect(() => parseConsolidatedResponse(text, [JUDGE_METRIC_NAMES.RELEVANCE])).toThrow(VerdictParseError);
  });

  it('does not read a bare N/5 comparison as a section\'s score', () => {
    const text = `${JUDGE_METRIC_NAMES.RELEVANCE}: Score: 4. Unlike a 2/${G_EVAL_MAX_SCORE} reply, this one is direct.`;

    const parsed = parseConsolidatedResponse(text, [JUDGE_METRIC_NAMES.RELEVANCE]);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)?.score).toBe(DEFAULT_RAW_SCORE);
  });

  it('ends the last prose section at a blank line, so a closing summary is not its score', () => {
    const text = `${JUDGE_METRIC_NAMES.RELEVANCE}: Score: 5\n${JUDGE_METRIC_NAMES.COHERENCE}: Clear. Score: 4\n\nOverall rating: 3`;

    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.COHERENCE)?.score).toBe(DEFAULT_RAW_SCORE);
  });

  it('opens no section at a criterion named with a colon inside another criterion\'s reasoning', () => {
    const text = `**${JUDGE_METRIC_NAMES.RELEVANCE}**: Answers directly; ${JUDGE_METRIC_NAMES.COHERENCE}: fine. Score: 4\n**${JUDGE_METRIC_NAMES.COHERENCE}**: Clear and ordered.`;

    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)?.score).toBe(DEFAULT_RAW_SCORE);
    expect(parsed.verdicts.has(JUDGE_METRIC_NAMES.COHERENCE)).toBe(false);
  });

  it('takes no score from inside the reasoning string of a cut-off criterion', () => {
    const text = `{"${JUDGE_METRIC_NAMES.RELEVANCE}":{"${REASONING_KEY}":"ok","${SCORE_KEY}":5},"${JUDGE_METRIC_NAMES.COHERENCE}":{"${REASONING_KEY}":"Score: 2 would be too low, \\"${SCORE_KEY}\\": 2 too, but the flow`;

    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)?.score).toBe(G_EVAL_MAX_SCORE);
    expect(parsed.verdicts.has(JUDGE_METRIC_NAMES.COHERENCE)).toBe(false);
  });

  it('decodes JSON escapes in a recovered reasoning string', () => {
    const text = `{"${JUDGE_METRIC_NAMES.RELEVANCE}":{"${REASONING_KEY}":"says \\"done\\"\\nthen stops","${SCORE_KEY}":4},"${JUDGE_METRIC_NAMES.COHERENCE}":{"${REASONING_KEY}":"cut`;

    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)?.reasoning).toBe('says "done"\nthen stops');
  });

  it('reads prose verdicts past a JSON object that holds no criterion key', () => {
    const text = `{"note":"see below"}\n${JUDGE_METRIC_NAMES.RELEVANCE}: Score: 4`;

    const parsed = parseConsolidatedResponse(text, [JUDGE_METRIC_NAMES.RELEVANCE]);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)?.score).toBe(DEFAULT_RAW_SCORE);
  });

  it('classifies a criterion the fallback could not score as a parse failure', () => {
    const text = `${JUDGE_METRIC_NAMES.RELEVANCE}: Score: 4\n${JUDGE_METRIC_NAMES.COHERENCE}: no verdict given`;

    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);

    expect(parsed.failures.get(JUDGE_METRIC_NAMES.COHERENCE)?.message).toMatch(PARSE_FAILURE_PATTERN);
  });

  it.each([
    ['a fraction', `${JUDGE_METRIC_NAMES.RELEVANCE}: score: ${FRACTIONAL_SCORE}`],
    ['a score above the scale', `${JUDGE_METRIC_NAMES.RELEVANCE}: score: ${OUT_OF_RANGE_SCORE}`],
    ['a two-digit score', `${JUDGE_METRIC_NAMES.RELEVANCE}: score: 10`],
  ])('takes no score from %s in a prose reply', (_label, text) => {
    expect(() => parseConsolidatedResponse(text, [JUDGE_METRIC_NAMES.RELEVANCE])).toThrow(VerdictParseError);
  });

  it('does not open a section at a criterion named as a word in another criterion\'s reasoning', () => {
    const text = `${JUDGE_METRIC_NAMES.RELEVANCE}: weighs coherence and scope together. score: 4\n${JUDGE_METRIC_NAMES.COHERENCE}: score: 2`;

    const parsed = parseConsolidatedResponse(text, PLAIN_CRITERIA);

    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.RELEVANCE)?.score).toBe(DEFAULT_RAW_SCORE);
    expect(parsed.verdicts.get(JUDGE_METRIC_NAMES.COHERENCE)?.score).toBe(LOW_SCORE);
  });
});

describe('toNormalizedScore', () => {
  it('maps the 1-5 scale onto 0-1 exactly as G-Eval does', () => {
    expect(toNormalizedScore(G_EVAL_MIN_SCORE)).toBe(0);
    expect(toNormalizedScore(DEFAULT_RAW_SCORE)).toBe(DEFAULT_SCORE_NORMALIZED);
    expect(toNormalizedScore(G_EVAL_MAX_SCORE)).toBe(1);
  });

  it.each(FIVE_POINT_SCALE)('is inverted by toFivePointScale at %i', (score) => {
    expect(toFivePointScale(toNormalizedScore(score))).toBe(score);
  });
});

describe('evaluateTurnConsolidated', () => {
  beforeEach(() => {
    resetFailureTracking();
  });

  it('judges every selected criterion in one structured call carrying the tool result once', async () => {
    const calls: RecordedCall[] = [];

    await evaluateTurnConsolidated(judgeOver(createFakeProvider({}, calls)), toolTurn(), new Set());

    expect(schemaCallKeys(calls)).toEqual([TOOL_TURN_RECORDS]);
    expect(occurrences(defined(calls.find(c => c.options?.jsonSchema)).prompt, TOOL_RESULT)).toBe(1);
  });

  // Its own producer, distinct from the per-criterion path's: the two measure
  // faithfulness and hallucination with different instruments, and this is the
  // only field that says which one a stored record came from.
  it('stamps its records with a producer the per-criterion path does not use', async () => {
    const records = await evaluateTurnConsolidated(judgeOver(createFakeProvider({})), makeTurn(), new Set());

    expect(records.map(r => r.evaluator)).toEqual(PLAIN_CRITERIA.map(() => JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED));
    expect(records.some(r => r.evaluator === JUDGE_PRODUCERS.DASHBOARD)).toBe(false);
  });

  it('produces the per-criterion path\'s record fields for each criterion', async () => {
    const turn = toolTurn();

    const records = await evaluateTurnConsolidated(judgeOver(createFakeProvider({})), turn, new Set());

    expect(records).toMatchObject(TOOL_TURN_RECORDS.map(evaluationName => ({
      evaluationName,
      evaluator: JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED,
      // The mirrored legacy field must keep matching evaluatorKind.
      evaluatorType: 'llm',
      evaluatorKind: 'llm',
      cohort: 'normal',
      judgeModel: HAIKU_MODEL,
      traceId: turn.traceId,
      sessionId: turn.sessionId,
      timestamp: turn.timestamp,
    })));
  });

  it('stamps records with the run\'s judge model, so they dedup under the key selection checked', async () => {
    const turn = makeTurn();
    const criteria = { judge: { ...DEFAULT_JUDGE_SPEC, model: OTHER_JUDGE_MODEL } };

    const records = await evaluateTurnConsolidated(judgeOver(createFakeProvider({})), turn, new Set(), { criteria });

    expect(records.map(r => r.judgeModel)).toEqual(PLAIN_CRITERIA.map(() => OTHER_JUDGE_MODEL));
    const judged = new Set(records.map(r => turnJudgedKey(turn, r.evaluationName, defined(r.judgeModel))));
    expect(selectCriteria(turn, judged, criteria).recordNames).toEqual([]);
  });

  it('posts a turn judged again under the same evaluation ids, so ingest keeps the first scores', async () => {
    const turn = toolTurn();
    const postedIds = (records: EvalRecord[]): string[] =>
      records.map(r => evaluationId(toOTelRecord(r) as Record<string, unknown>));
    const relevanceOf = (records: EvalRecord[]): number | undefined =>
      records.find(r => r.evaluationName === JUDGE_METRIC_NAMES.RELEVANCE)?.scoreValue;

    const first = await evaluateTurnConsolidated(judgeOver(createFakeProvider({})), turn, new Set());
    const again = await evaluateTurnConsolidated(judgeOver(createFakeProvider({ [JUDGE_METRIC_NAMES.RELEVANCE]: LOW_SCORE })), turn, new Set());

    expect(relevanceOf(again)).not.toBe(relevanceOf(first));
    expect(postedIds(again)).toEqual(postedIds(first));
  });

  it('normalizes scores like G-Eval', async () => {
    const provider = createFakeProvider({ [JUDGE_METRIC_NAMES.RELEVANCE]: DEFAULT_RAW_SCORE, [JUDGE_METRIC_NAMES.FAITHFULNESS]: LOW_SCORE });
    const records = await evaluateTurnConsolidated(judgeOver(provider), toolTurn(), new Set());
    const byName = Object.fromEntries(records.map(r => [r.evaluationName, r]));

    expect(byName[JUDGE_METRIC_NAMES.RELEVANCE]).toMatchObject({ scoreValue: DEFAULT_SCORE_NORMALIZED, explanation: `${JUDGE_METRIC_NAMES.RELEVANCE} reasoning` });
    expect(byName[JUDGE_METRIC_NAMES.FAITHFULNESS]).toMatchObject({ scoreValue: LOW_SCORE_NORMALIZED });
  });

  it('scores hallucination from its own verdict, so it and faithfulness do not sum to 1', async () => {
    const calls: RecordedCall[] = [];
    const provider = createFakeProvider({ [JUDGE_METRIC_NAMES.FAITHFULNESS]: LOW_SCORE, [JUDGE_METRIC_NAMES.HALLUCINATION]: G_EVAL_MAX_SCORE }, calls);
    const records = await evaluateTurnConsolidated(judgeOver(provider), toolTurn(), new Set());
    const byName = Object.fromEntries(records.map(r => [r.evaluationName, r]));

    expect(schemaCallKeys(calls)).toEqual([TOOL_TURN_RECORDS]);
    expect(byName[JUDGE_METRIC_NAMES.FAITHFULNESS]).toMatchObject({ scoreValue: LOW_SCORE_NORMALIZED });
    // 5 = no fabrication on HALLUCINATION_CRITERIA, stored higher-is-worse.
    expect(byName[JUDGE_METRIC_NAMES.HALLUCINATION]).toMatchObject({ scoreValue: 0, explanation: `${JUDGE_METRIC_NAMES.HALLUCINATION} reasoning` });
  });

  it('skips criteria already covered by existingKeys', async () => {
    const turn = makeTurn();

    const partial = await evaluateTurnConsolidated(judgeOver(createFakeProvider()), turn, judgedKeys(turn, [JUDGE_METRIC_NAMES.RELEVANCE]));

    expect(partial.map(r => r.evaluationName)).toEqual([JUDGE_METRIC_NAMES.COHERENCE]);
  });

  it('emits nothing and calls no model when every criterion is already covered', async () => {
    const turn = makeTurn();
    const calls: RecordedCall[] = [];

    const none = await evaluateTurnConsolidated(judgeOver(createFakeProvider({}, calls)), turn, judgedKeys(turn, PLAIN_CRITERIA));

    expect(none).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('rejects a score out of range for that metric only and tracks the failure', async () => {
    const provider = createFakeProvider({ [JUDGE_METRIC_NAMES.RELEVANCE]: OUT_OF_RANGE_SCORE });
    const records = await evaluateTurnConsolidated(judgeOver(provider), makeTurn(), new Set());

    expect(records.map(r => r.evaluationName)).toEqual([JUDGE_METRIC_NAMES.COHERENCE]);
    expect(evalFailures).toEqual({ [JUDGE_METRIC_NAMES.RELEVANCE]: 1 });
    expect(failureClasses.parse).toBe(1);
  });

  it('fails every selected metric when the response is not JSON, after asking once more', async () => {
    const calls: RecordedCall[] = [];
    const provider = createFakeProvider({}, calls, 'Sure! Here is my evaluation.');
    const records = await evaluateTurnConsolidated(judgeOver(provider), makeTurn(), new Set());

    expect(records).toEqual([]);
    expect(schemaCallKeys(calls)).toEqual([PLAIN_CRITERIA, PLAIN_CRITERIA]);
    expect(evalFailures).toEqual({ [JUDGE_METRIC_NAMES.RELEVANCE]: 1, [JUDGE_METRIC_NAMES.COHERENCE]: 1 });
    expect(failureClasses.parse).toBe(PLAIN_CRITERIA.length);
  });

  it('records the verdicts of the retry when the first reply is not one', async () => {
    const calls: RecordedCall[] = [];
    const replies = ['Sure! Here is my evaluation.'];
    const fallback = createFakeProvider({}, calls);
    const provider: LLMProvider = {
      generate: async (prompt, options) => {
        const unparseable = options?.jsonSchema ? replies.shift() : undefined;
        if (unparseable === undefined) return fallback.generate(prompt, options);
        calls.push({ prompt, options });
        return { text: unparseable };
      },
    };

    const records = await evaluateTurnConsolidated(judgeOver(provider), makeTurn(), new Set());

    expect(records.map(r => r.evaluationName)).toEqual(PLAIN_CRITERIA);
    expect(schemaCallKeys(calls)).toHaveLength(2);
    expect(evalFailures).toEqual({});
  });

  it('does not retry a reply whose document parsed with one criterion invalid', async () => {
    const calls: RecordedCall[] = [];
    const provider = createFakeProvider({ [JUDGE_METRIC_NAMES.RELEVANCE]: OUT_OF_RANGE_SCORE }, calls);

    await evaluateTurnConsolidated(judgeOver(provider), makeTurn(), new Set());

    expect(schemaCallKeys(calls)).toHaveLength(1);
  });

  it('keeps the verdicts a reply cut off at max_tokens completed, without asking again', async () => {
    let verdictCalls = 0;
    const cut = `{"${JUDGE_METRIC_NAMES.RELEVANCE}":{"${REASONING_KEY}":"on topic","${SCORE_KEY}":4},"${JUDGE_METRIC_NAMES.COHERENCE}":{"${REASONING_KEY}":"fl`;
    const provider: LLMProvider = {
      generate(_prompt, options) {
        if (!options?.jsonSchema) return Promise.resolve({ text: FAKE_STEPS });
        verdictCalls++;
        return Promise.reject(new TruncatedReplyError('Could not parse consolidated verdict: response truncated at max_tokens', cut));
      },
    };

    const records = await evaluateTurnConsolidated(judgeOver(provider), makeTurn(), new Set());

    expect(records.map(r => r.evaluationName)).toEqual([JUDGE_METRIC_NAMES.RELEVANCE]);
    expect(verdictCalls).toBe(1);
    expect(evalFailures).toEqual({ [JUDGE_METRIC_NAMES.COHERENCE]: 1 });
  });

  it('does not ask again when a reply cut off at max_tokens completed no verdict', async () => {
    let verdictCalls = 0;
    const provider: LLMProvider = {
      generate(_prompt, options) {
        if (!options?.jsonSchema) return Promise.resolve({ text: FAKE_STEPS });
        verdictCalls++;
        return Promise.reject(new TruncatedReplyError('Could not parse consolidated verdict: response truncated at max_tokens', `{"${JUDGE_METRIC_NAMES.RELEVANCE}":{"${REASONING_KEY}":"cut`));
      },
    };

    const records = await evaluateTurnConsolidated(judgeOver(provider), makeTurn(), new Set());

    expect(records).toEqual([]);
    expect(verdictCalls).toBe(1);
    expect(failureClasses.parse).toBe(PLAIN_CRITERIA.length);
  });

  it('does not retry a provider error', async () => {
    let verdictCalls = 0;
    const provider: LLMProvider = {
      generate(_prompt, options) {
        if (!options?.jsonSchema) return Promise.resolve({ text: FAKE_STEPS });
        verdictCalls++;
        return Promise.reject(new Error('Connection error.'));
      },
    };

    const records = await evaluateTurnConsolidated(judgeOver(provider), makeTurn(), new Set());

    expect(records).toEqual([]);
    expect(verdictCalls).toBe(1);
  });

  it('asks each verdict with the consolidated output budget, and the steps with the provider\'s', async () => {
    const calls: RecordedCall[] = [];
    await evaluateTurnConsolidated(judgeOver(createFakeProvider({}, calls)), makeTurn(), new Set());

    const [steps, verdict] = [calls.filter(c => !c.options?.jsonSchema), calls.filter(c => c.options?.jsonSchema)];
    expect(steps.every(c => c.options?.maxTokens === undefined)).toBe(true);
    expect(verdict.map(c => c.options?.maxTokens)).toEqual([CONSOLIDATED_MAX_TOKENS]);
  });

  it('retries a rate-limited verdict call through the judge', async () => {
    const calls: RecordedCall[] = [];
    const answer = createFakeProvider({}, calls);
    let limited = false;
    const provider: LLMProvider = {
      generate: async (prompt, options) => {
        if (options?.jsonSchema && !limited) {
          limited = true;
          throw new LLMRateLimitError();
        }
        return answer.generate(prompt, options);
      },
    };

    const records = await evaluateTurnConsolidated(judgeOver(provider), makeTurn(), new Set());

    expect(records.map(r => r.evaluationName)).toEqual(PLAIN_CRITERIA);
    expect(evalFailures).toEqual({});
  });

  it('generates evaluation steps once per criterion across turns', async () => {
    const calls: RecordedCall[] = [];
    const provider = createFakeProvider({}, calls);
    const cache: EvaluationStepsCache = new Map();

    await evaluateTurnConsolidated(judgeOver(provider), makeTurn(), new Set(), { stepsCache: cache });
    await evaluateTurnConsolidated(judgeOver(provider), makeTurn({ timestamp: '2026-02-09T02:00:00.000Z' }), new Set(), { stepsCache: cache });

    expect(calls.filter(c => !c.options?.jsonSchema)).toHaveLength(PLAIN_CRITERIA.length);
    expect(schemaCallKeys(calls)).toHaveLength(2);
  });

  it('retries steps generation after a failure instead of caching it', async () => {
    let failOnce = true;
    const provider: LLMProvider = {
      generate() {
        if (failOnce) {
          failOnce = false;
          return Promise.reject(new Error('Connection error.'));
        }
        return Promise.resolve({ text: FAKE_STEPS });
      },
    };
    const cache: EvaluationStepsCache = new Map();
    await expect(cachedEvaluationSteps(judgeOver(provider), RELEVANCE_CRITERIA, cache)).rejects.toThrow('Connection error.');
    expect(cache.has(RELEVANCE_CRITERIA.name)).toBe(false);
    await expect(cachedEvaluationSteps(judgeOver(provider), RELEVANCE_CRITERIA, cache)).resolves.toBe(FAKE_STEPS);
  });
});

describe('createAnthropicConsolidatedProvider', () => {
  // Placeholder, not a credential: the local server only records it.
  const API_KEY = 'test-key-value';
  const END_TURN_STOP_REASON = 'end_turn';
  const REPLY_TEXT = '{"relevance":{}}';
  const EARLIER_TICKET = '000000000000001-000001';
  let server: RecordingServer | undefined;
  let slotDir: string;

  beforeAll(async () => {
    server = await startRecordingServer({ tls: true });
    vi.stubEnv('ANTHROPIC_BASE_URL', server.url);
    slotDir = mkdtempSync(join(tmpdir(), 'judge-slots-'));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await server?.close();
    rmSync(slotDir, { recursive: true, force: true });
  });

  /** The provider, its calls queued in a slot under a scratch directory. */
  async function slotted(): Promise<LLMProvider> {
    return createAnthropicConsolidatedProvider({ apiKey: API_KEY, slot: judgeCallSlot(HAIKU_MODEL, CONSOLIDATED_TIMEOUT_MS, slotDir) });
  }

  function answerWith(stopReason: string): void {
    defined(server).respondWith(() => ({
      status: HttpStatus.Ok,
      headers: { [CONTENT_TYPE_HEADER]: ContentType.Json },
      body: JSON.stringify({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: HAIKU_MODEL,
        content: [{ type: 'text', text: REPLY_TEXT }],
        stop_reason: stopReason,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    }));
  }

  it('returns the reply text when the response ends normally', async () => {
    answerWith(END_TURN_STOP_REASON);
    const provider = await slotted();

    await expect(provider.generate('prompt')).resolves.toMatchObject({ text: REPLY_TEXT });
  });

  it('sends the caller\'s output budget, else the per-criterion one', async () => {
    defined(server).reset();
    answerWith(END_TURN_STOP_REASON);
    const provider = await slotted();

    await provider.generate('prompt');
    await provider.generate('prompt', { maxTokens: CONSOLIDATED_MAX_TOKENS });

    const budgets = defined(server).requests.map(request => (JSON.parse(request.body) as { max_tokens: number }).max_tokens);
    expect(budgets).toEqual([JUDGE_MAX_TOKENS, CONSOLIDATED_MAX_TOKENS]);
  });

  it('sends nothing and fails as busy when the model\'s slot queue is full', async () => {
    defined(server).reset();
    const queue = join(slotDir, HAIKU_MODEL, 'queue');
    mkdirSync(queue, { recursive: true });
    const others = Array.from({ length: JUDGE_SLOT_QUEUE_LIMIT }, (_unused, index) => join(queue, `${EARLIER_TICKET}.${process.pid}.other-${index}`));
    for (const ticket of others) writeFileSync(ticket, '');
    try {
      await expect((await slotted()).generate('prompt')).rejects.toBeInstanceOf(JudgeBusyError);
    } finally {
      for (const ticket of others) rmSync(ticket, { force: true });
    }
    expect(defined(server).requests).toEqual([]);
  });

  it('tells the judge it retries on its own', async () => {
    expect((await slotted()).retriesInternally).toBe(true);
  });

  it('rejects a response cut off at max_tokens rather than parsing a partial verdict', async () => {
    answerWith(MAX_TOKENS_STOP_REASON);
    const provider = await slotted();

    await expect(provider.generate('prompt')).rejects.toThrow(`truncated at ${MAX_TOKENS_STOP_REASON}`);
  });

  it('hands the cut-off text over on the error, for the verdicts it completed', async () => {
    answerWith(MAX_TOKENS_STOP_REASON);
    const provider = await slotted();

    const error: unknown = await provider.generate('prompt').catch((err: unknown) => err);

    expect(error).toBeInstanceOf(TruncatedReplyError);
    expect((error as TruncatedReplyError).text).toBe(REPLY_TEXT);
  });
});
