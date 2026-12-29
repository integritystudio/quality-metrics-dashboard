import { JUDGE_METRIC_NAMES, JUDGE_PRODUCERS } from 'observability-toolkit-judge-provider';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { writeFileSync, readFileSync, readdirSync, utimesSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { type Turn } from '../judge-turns.js';
import { extractTurns } from '../transcript-turns.js';
import {
  evaluateTurn,
  evaluateTurnsBatched,
  processBatch,
  anthropicProviderFor,
  createAnthropicProvider,
  acquireLock,
  type JudgeMessagesClient,
} from '../judge-evaluations.js';
import { JUDGE_RECORD_ATTRS } from 'observability-toolkit-judge-provider/evaluation-record';
import { INTEGRITYSTUDIO_EVALUATION_ATTRIBUTES } from '../../../src/lib/core/shared-schemas.js';
import {
  normalizeScore,
  toOTelRecord,
  EVAL_SCORE_PRECISION,
  legacyEvaluatorTypeField,
  type EvalRecord,
} from '../eval-record.js';
import { HAIKU_MODEL, JUDGE_EFFORT, JUDGE_THINKING, JUDGE_MAX_TOKENS, QAG_MODE_RECORDS } from '../judge-criteria.js';
import {
  evalFailures,
  classifyJudgeFailure,
  summarizeJudgeRun,
  resetFailureTracking,
  readRunState,
  writeRunState,
  type JudgeSpend,
  type JudgeFailureClass,
} from '../judge-failures.js';
import {
  addUsage,
  createUsageTotals,
  estimateJudgeRun,
  estimateTurnTokens,
  judgePricing,
  listCostUsd,
  type JudgeTokenUsage,
} from '../judge-usage.js';
import { EST_OUTPUT_TOKENS_PER_EVAL } from '../../src/lib/judge-estimate-constants.js';
import { batchMultiplierFor } from '../../../src/lib/core/constants-models.js';

/** Haiku's catalog batch multiplier, the default judge's. */
const BATCH_PRICE_RATIO = batchMultiplierFor(judgePricing(), 'batch');
import type { LLMProvider } from '../../../src/lib/judge/llm-as-judge.js';
import type { BatchLLMProvider } from '../judge-batch-provider.js';
import { MAX_TEXT_LENGTH } from '../../../src/lib/judge/llm-judge-constants.js';
import { JUDGE_EXIT_BILLING, JUDGE_EXIT_NO_SCORES, JUDGE_EXIT_HIGH_FAILURE_RATE, JUDGE_EXIT_BATCH_WALL_CLOCK } from '../pipeline-stages.js';
import { JUDGE_API_KEY_ENV, DEFAULT_API_KEY_ENV } from '../judge-credentials.js';
import { TIME_MS } from '../../../src/lib/core/units.js';
import { GENAI_EVALUATION_ATTRIBUTES } from '../../../src/lib/otel/genai-attributes.js';
import { SESSION_ATTRIBUTES } from '../../../src/lib/otel/constants-otel.js';
import { defined } from '../../src/__tests__/support/defined.js';
import { judgedKeys, makeSizedTurn, makeToolTurn, makeTurn, PER_CRITERION_TOOL_TURN_RECORDS } from './support/fixtures.js';
import { createMockLLM, judgeOver, mockResponse } from './support/mock-judge.js';
import { useTempDir } from './support/temp-dir.js';
import { transcriptMessage, writeJsonl } from './support/transcripts.js';
import { ACCOUNT_WINDOW_GRACE_MS, CONTEXT_TRUNCATION_MARKER, FORK_SESSION_START_HOOK, MAX_TOOL_CONTEXT_ITEMS, MAX_TOOL_RESULTS_PER_TURN, MAX_TURN_TEXT_LENGTH, extractTextFromContent, extractToolResults, fitContextForJudge, isSystemPrompt, isToolResultOnly } from 'observability-toolkit-turn-content';

const DEFAULT_SCORE = 0.85;
const PLAIN_CRITERIA = [JUDGE_METRIC_NAMES.RELEVANCE, JUDGE_METRIC_NAMES.COHERENCE];
const OTHER_JUDGE_MODEL = 'claude-opus-5';

function makeEvalRecord(overrides: Partial<EvalRecord> = {}): EvalRecord {
  return {
    timestamp: '2026-02-09T01:11:15.525Z',
    evaluationName: JUDGE_METRIC_NAMES.RELEVANCE,
    scoreValue: DEFAULT_SCORE,
    explanation: 'Test explanation',
    evaluator: JUDGE_PRODUCERS.DASHBOARD,
    ...legacyEvaluatorTypeField('llm'),
    evaluatorKind: 'llm',
    cohort: 'normal',
    judgeModel: HAIKU_MODEL,
    traceId: 'trace-001',
    sessionId: 'abc12345-session',
    ...overrides,
  };
}

// Transcript content

const SYSTEM_PROMPTS: Array<[string, unknown, boolean]> = [
  ['a system-reminder tag', '<system-reminder>some content</system-reminder>', true],
  ['a system-reminder after leading whitespace', '  <system-reminder>content', true],
  ['stop hook feedback', 'Stop hook feedback: some message', true],
  ['a background task notification', '<task-notification><result>done</result></task-notification>', true],
  ['another session\'s message', 'Another Claude session sent a message:\nreport', true],
  ['a compacted conversation', 'This session is being continued from a previous conversation that ran out of context.', true],
  ['regular user text', 'Fix the login bug', false],
  ['an empty string', '', false],
  ['a non-string', 42, false],
];

const TOOL_RESULT_ONLY: Array<[string, unknown, boolean]> = [
  ['one tool_result block', [{ type: 'tool_result', content: 'result' }], true],
  ['several tool_result blocks', [{ type: 'tool_result', content: 'a' }, { type: 'tool_result', content: 'b' }], true],
  ['tool results beside text', [{ type: 'text', text: 'hello' }, { type: 'tool_result', content: 'result' }], false],
  ['an empty array', [], false],
  ['a string', 'string', false],
  ['null', null, false],
];

const CONTENT_TEXT: Array<[string, unknown, string]> = [
  ['a string', 'hello world', 'hello world'],
  ['text blocks, one per line', [{ type: 'text', text: 'First part.' }, { type: 'text', text: 'Second part.' }], 'First part.\nSecond part.'],
  ['only the text blocks', [{ type: 'text', text: 'Hello' }, { type: 'tool_use', id: '123', name: 'Read' }, { type: 'tool_result', content: 'file contents' }], 'Hello'],
  ['nothing from a text block without text', [{ type: 'text' }], ''],
  ['nothing from null', null, ''],
  ['nothing from a number', 42, ''],
  ['nothing from undefined', undefined, ''],
];

const CONTENT_TOOL_RESULTS: Array<[string, unknown, string[]]> = [
  ['string content', [{ type: 'tool_result', content: 'File contents here' }], ['File contents here']],
  ['nested text blocks, one per line', [{ type: 'tool_result', content: [{ type: 'text', text: 'Line 1' }, { type: 'text', text: 'Line 2' }] }], ['Line 1\nLine 2']],
  ['only the tool_result blocks', [{ type: 'text', text: 'Not a tool result' }, { type: 'tool_result', content: 'Actual result' }], ['Actual result']],
  ['only the non-empty results', [{ type: 'tool_result', content: '' }, { type: 'tool_result', content: 'valid' }], ['valid']],
  ['nothing from null', null, []],
  ['nothing from a string', 'string', []],
];

describe('transcript content', () => {
  it.each(SYSTEM_PROMPTS)('isSystemPrompt: %s → %s', (_case, text, expected) => {
    expect(isSystemPrompt(text)).toBe(expected);
  });

  it.each(TOOL_RESULT_ONLY)('isToolResultOnly: %s → %s', (_case, content, expected) => {
    expect(isToolResultOnly(content)).toBe(expected);
  });

  it.each(CONTENT_TEXT)('extractTextFromContent reads %s', (_case, content, expected) => {
    expect(extractTextFromContent(content)).toBe(expected);
  });

  it.each(CONTENT_TOOL_RESULTS)('extractToolResults reads %s', (_case, content, expected) => {
    expect(extractToolResults(content)).toEqual(expected);
  });
});

describe('extractTurns', () => {
  const dir = useTempDir('judge-turns-');
  const SESSION = 'sess-1';
  const START_MS = Date.parse('2026-02-09T01:00:00Z');

  const user = (content: string | object[]): object =>
    transcriptMessage('user', typeof content === 'string' ? [{ type: 'text', text: content }] : content);
  const assistant = (text: string): object => transcriptMessage('assistant', [{ type: 'text', text }]);
  const call = (id: string): object => transcriptMessage('assistant', [{ type: 'tool_use', id, name: 'Bash', input: {} }]);
  const toolResult = (id: string, content: string): object => user([{ type: 'tool_result', tool_use_id: id, content }]);
  /** Dates the transcript's last write at the session's time, so the session counts as over. */
  const endSession = (path: string): string => {
    const lastWrite = new Date(START_MS);
    utimesSync(path, lastWrite, lastWrite);
    return path;
  };

  /** The turns of a finished transcript holding `entries`, a second apart, in one session. */
  async function extract(...entries: object[]): Promise<Turn[]> {
    const stamped = entries.map((entry, i) => ({ sessionId: SESSION, timestamp: new Date(START_MS + i * TIME_MS.SECOND).toISOString(), ...entry }));
    return extractTurns({ path: endSession(writeJsonl(join(dir(), 'session.jsonl'), stamped)), sessionId: SESSION });
  }

  it('leaves out the last turn while its session may still be writing it', async () => {
    const entries = [user('First'), assistant('One'), user('Second'), assistant('Looking')]
      .map((entry, i) => ({ timestamp: new Date(START_MS + i * TIME_MS.SECOND).toISOString(), ...entry }));
    const path = writeJsonl(join(dir(), 'open.jsonl'), entries);

    expect((await extractTurns({ path, sessionId: SESSION })).map((turn) => turn.userText)).toEqual(['First']);
  });

  it('pairs a user prompt with the assistant reply', async () => {
    expect(await extract(user('Fix the bug'), assistant('I fixed it in auth.ts'))).toEqual([expect.objectContaining({
      sessionId: SESSION,
      // Anchoring assigns each turn its own trace later; extraction leaves it empty.
      traceId: '',
      userText: 'Fix the bug',
      assistantText: 'I fixed it in auth.ts',
      toolResults: [],
    })]);
  });

  it('carries the working directory of the turn\'s last reply, for the path denylist', async () => {
    const [turn] = await extract(user('Fix the bug'), { ...assistant('Fixed'), cwd: '/repo/secrets' });
    expect(turn?.cwd).toBe('/repo/secrets');
    expect((await extract(user('Fix the bug'), assistant('Fixed')))[0]).not.toHaveProperty('cwd');
  });

  it('ends the account window after the turn\'s last activity, not its first reply, and not at an idle /login', async () => {
    const turns = await extract(
      user('Fix the bug'),
      assistant('Looking'),
      call('toolu_1'),
      toolResult('toolu_1', 'auth.ts'),
      assistant('Fixed'),
      user('<command-name>/login</command-name>'),
      user('Thanks'),
      assistant('Welcome'),
    );
    const lastActivityLines = [4, 7];
    expect(turns.map((turn) => turn.accountWindowEnd)).toEqual(
      lastActivityLines.map((line) => new Date(START_MS + line * TIME_MS.SECOND + ACCOUNT_WINDOW_GRACE_MS).toISOString()),
    );
  });

  it('keeps each tool call with its result, in order, as tool_call and tool_call_response parts', async () => {
    const callOf = (id: string, name: string, input: object): object => transcriptMessage('assistant', [{ type: 'tool_use', id, name, input }]);
    const result = (id: string, content: string, isError = false): object => user([{ type: 'tool_result', tool_use_id: id, content, ...(isError && { is_error: true }) }]);

    const [only] = await extract(
      user('Read the config'),
      callOf('toolu_1', 'Read', { file_path: 'config.ts' }),
      result('toolu_1', 'export const PORT = 3001'),
      callOf('toolu_2', 'Bash', { command: 'npm test' }),
      result('toolu_2', '1 failed', true),
      assistant('The port is 3001; one test fails.'),
    );

    expect(only?.toolResults).toEqual(['export const PORT = 3001', '1 failed']);
    expect(only?.toolParts).toEqual([
      { type: 'tool_call', id: 'toolu_1', name: 'Read', arguments: '{"file_path":"config.ts"}' },
      { type: 'tool_call_response', id: 'toolu_1', response: 'export const PORT = 3001' },
      { type: 'tool_call', id: 'toolu_2', name: 'Bash', arguments: '{"command":"npm test"}' },
      { type: 'tool_call_response', id: 'toolu_2', response: '1 failed', isError: true },
    ]);
  });

  it('holds every reply text up to the next prompt, with the calls made between them', async () => {
    const opening = transcriptMessage('assistant', [{ type: 'text', text: 'Reading it now.' }, { type: 'tool_use', id: 'toolu_9', name: 'Read', input: {} }]);

    const [first, second] = await extract(user('First'), opening, toolResult('toolu_9', 'file body'), assistant('It exports main.'), user('Second'), assistant('Done.'));

    expect(first?.assistantText).toBe('Reading it now.\nIt exports main.');
    expect(first?.toolParts).toEqual([
      { type: 'tool_call', id: 'toolu_9', name: 'Read', arguments: '{}' },
      { type: 'tool_call_response', id: 'toolu_9', response: 'file body' },
    ]);
    expect(second?.toolParts).toBeUndefined();
  });

  it('records each tool call\'s own working directory, which the turn\'s may not be', async () => {
    const callIn = (id: string, cwd: string): object => ({ ...transcriptMessage('assistant', [{ type: 'tool_use', id, name: 'Grep', input: { pattern: 'pw' } }]), cwd });

    const [turn] = await extract(
      user('Look for it'),
      callIn('toolu_1', '/repo/secrets'),
      user([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'db.yaml:1:pw' }]),
      callIn('toolu_2', '/repo'),
      user([{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'none' }]),
      { ...assistant('Done.'), cwd: '/elsewhere' },
    );

    expect(turn?.cwd).toBe('/elsewhere');
    expect(turn?.toolCallCwds).toEqual({ toolu_1: '/repo/secrets', toolu_2: '/repo' });
    expect((await extract(user('Hi'), assistant('Hello')))[0]).not.toHaveProperty('toolCallCwds');
  });

  it('skips a system prompt', async () => {
    expect(await extract(user('<system-reminder>hook info</system-reminder>'), assistant('Response'))).toEqual([]);
  });

  it('skips a user message holding only tool results', async () => {
    expect(await extract(toolResult('toolu_1', 'result data'), assistant('Response'))).toEqual([]);
  });

  it('leaves out the result of a call an earlier turn made, which may have run under another account', async () => {
    const turns = await extract(user('First'), assistant('Looking'), call('toolu_1'), user('Second'), toolResult('toolu_1', 'late output'), assistant('Done'));

    expect(turns.map(t => t.toolResults)).toEqual([[], []]);
  });

  it('keeps only the latest MAX_TOOL_RESULTS_PER_TURN tool results, dropping the oldest', async () => {
    const outputs = Array.from({ length: MAX_TOOL_RESULTS_PER_TURN + 1 }, (_, i) => `tool output ${i}`);

    const [turn] = await extract(user('Question'), ...outputs.flatMap((output, i) => [call(`toolu_${i}`), toolResult(`toolu_${i}`, output)]), assistant('Answer'));

    expect(defined(turn).toolResults).toEqual(outputs.slice(1));
  });

  it('keeps only a forked session\'s own turns, dropping the history copied from its parent', async () => {
    const forkStart = { type: 'attachment', attachment: { type: 'hook_success', hookName: FORK_SESSION_START_HOOK } };

    const turns = await extract(
      user('Copied question'), assistant('Copied answer'),
      toolResult('toolu_1', 'copied tool output'),
      forkStart,
      user('Fork question'), assistant('Fork answer'),
    );

    expect(turns.map(t => [t.userText, t.toolResults])).toEqual([['Fork question', []]]);
  });

  it('ignores attachment entries that are not the fork marker', async () => {
    const otherHook = { type: 'attachment', attachment: { type: 'hook_success', hookName: 'SessionStart:resume' } };

    const turns = await extract(user('First'), assistant('One'), otherHook, user('Second'), assistant('Two'));

    expect(turns.map(t => t.userText)).toEqual(['First', 'Second']);
  });

  it('skips progress and file-history-snapshot entries', async () => {
    const turns = await extract({ type: 'progress', message: null }, { type: 'file-history-snapshot', files: {} }, user('Hello'), assistant('Hi'));

    expect(turns.map(t => t.userText)).toEqual(['Hello']);
  });

  it('truncates each side of a turn to MAX_TURN_TEXT_LENGTH', async () => {
    const longText = 'x '.repeat(MAX_TURN_TEXT_LENGTH / 2 + 1);

    const [turn] = await extract(user(longText), assistant(longText));

    expect(defined(turn).userText).toHaveLength(MAX_TURN_TEXT_LENGTH);
    expect(defined(turn).assistantText).toHaveLength(MAX_TURN_TEXT_LENGTH);
  });

  it('skips a malformed line and reads the rest', async () => {
    const path = join(dir(), 'bad.jsonl');
    const lines = [user('Hello'), assistant('Hi')].map(entry => JSON.stringify({ sessionId: SESSION, timestamp: new Date(START_MS).toISOString(), ...entry }));
    writeFileSync(path, ['not json', ...lines].join('\n'));

    expect((await extractTurns({ path: endSession(path), sessionId: SESSION })).map(t => t.userText)).toEqual(['Hello']);
  });
});

// Scores

const NORMALIZED_SCORES = [
  ['rounds to 4 decimal places', 0.123456789, 0.1235],
  ['keeps a value already at that precision', 0.85, 0.85],
  ['keeps 0', 0, 0],
  ['keeps 1', 1, 1],
] as const;

describe('the synchronous provider\'s retries', () => {
  it('declares its SDK retries, so the judge retries only its own timeout', async () => {
    const provider = await createAnthropicProvider('sk-ant-test');

    expect(provider.retriesInternally).toBe(true);
  });
});

describe('normalizeScore', () => {
  it.each(NORMALIZED_SCORES)('%s', (_case, raw, normalized) => {
    expect(normalizeScore(raw)).toBe(normalized);
  });
});

describe('toOTelRecord', () => {
  const attributesOf = (record: EvalRecord): Record<string, unknown> =>
    (toOTelRecord(record) as { attributes: Record<string, unknown> }).attributes;

  it('produces the flat OTel evaluation format', () => {
    const record = toOTelRecord(makeEvalRecord());

    expect(record).toMatchObject({ timestamp: '2026-02-09T01:11:15.525Z', traceId: 'trace-001' });
    expect(attributesOf(makeEvalRecord())).toMatchObject({
      [GENAI_EVALUATION_ATTRIBUTES.NAME]: JUDGE_METRIC_NAMES.RELEVANCE,
      [GENAI_EVALUATION_ATTRIBUTES.SCORE_VALUE]: DEFAULT_SCORE,
      [GENAI_EVALUATION_ATTRIBUTES.EXPLANATION]: 'Test explanation',
      [JUDGE_RECORD_ATTRS.PRODUCER]: JUDGE_PRODUCERS.DASHBOARD,
      [JUDGE_RECORD_ATTRS.EVALUATOR_KIND]: 'llm',
      [JUDGE_RECORD_ATTRS.COHORT]: 'normal',
      [JUDGE_RECORD_ATTRS.JUDGE_MODEL]: HAIKU_MODEL,
      [SESSION_ATTRIBUTES.ID]: 'abc12345-session',
    });
  });

  it('stamps the evaluation schema URL as a record field, not an attribute', () => {
    expect(toOTelRecord(makeEvalRecord())).toMatchObject({ schemaUrl: 'https://integritystudio.ai/schemas/evaluation/1.0.0' });
    expect(attributesOf(makeEvalRecord()).schemaUrl).toBeUndefined();
  });

  it('omits session.id when empty', () => {
    expect(attributesOf(makeEvalRecord({ sessionId: '' }))[SESSION_ATTRIBUTES.ID]).toBeUndefined();
  });

  // OBP16: neither key is in the semconv registry, so both were local fields
  // squatting under an OpenTelemetry-owned namespace (AA3 Gate 1c).
  it('no longer writes the two overloaded gen_ai evaluator keys', () => {
    const attrs = attributesOf(makeEvalRecord());

    // eslint-disable-next-line @typescript-eslint/no-deprecated -- asserting the retired key is not written
    expect(attrs[GENAI_EVALUATION_ATTRIBUTES.EVALUATOR_TYPE]).toBeUndefined();
    expect(attrs[GENAI_EVALUATION_ATTRIBUTES.EVALUATOR]).toBeUndefined();
  });

  it('writes the score unit under integritystudio.*, not gen_ai.*', () => {
    const attrs = attributesOf(makeEvalRecord({ scoreUnit: 'seconds' }));

    expect(attrs[INTEGRITYSTUDIO_EVALUATION_ATTRIBUTES.SCORE_UNIT]).toBe('seconds');
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- asserting the retired key stays unwritten
    expect(attrs[GENAI_EVALUATION_ATTRIBUTES.SCORE_UNIT]).toBeUndefined();
  });

  it('omits the judge model for a score no model produced', () => {
    const { judgeModel: _noModel, ...unjudged } = makeEvalRecord({ evaluatorKind: 'rule' });

    expect(attributesOf(unjudged)[JUDGE_RECORD_ATTRS.JUDGE_MODEL]).toBeUndefined();
  });
});

describe('processBatch', () => {
  const CONCURRENCY = 2;
  const items = [1, 2, 3, 4, 5, 6];

  it('returns every result in input order', async () => {
    expect(await processBatch(items, CONCURRENCY, 0, n => Promise.resolve(n * 2))).toEqual(items.map(n => n * 2));
  });

  it('returns nothing for no items', async () => {
    expect(await processBatch([], CONCURRENCY, 0, (n: number) => Promise.resolve(n))).toEqual([]);
  });

  it('drops a failed item and keeps the rest', async () => {
    const failing = 2;
    const results = await processBatch(items, CONCURRENCY, 0, (n) => {
      if (n === failing) throw new Error('fail');
      return Promise.resolve(n);
    });

    expect(results).toEqual(items.filter(n => n !== failing));
  });

  it('runs exactly the concurrency limit at once', async () => {
    const WORK_MS = 10;
    let maxConcurrent = 0;
    let current = 0;

    await processBatch(items, CONCURRENCY, 0, async (n) => {
      current++;
      maxConcurrent = Math.max(maxConcurrent, current);
      await new Promise(r => setTimeout(r, WORK_MS));
      current--;
      return n;
    });

    expect(maxConcurrent).toBe(CONCURRENCY);
  });
});

// evaluateTurn (B14)
//
function createFailingLLM(failKeyword: string): LLMProvider {
  return {
    generate(prompt: string) {
      if (prompt.toLowerCase().includes(failKeyword.toLowerCase())) return Promise.reject(new Error(`Mock ${failKeyword} failure`));
      return Promise.resolve(mockResponse(prompt));
    },
  };
}

async function judgedNames(llm: LLMProvider, turn: Turn, existingKeys = new Set<string>()): Promise<string[]> {
  return (await evaluateTurn(judgeOver(llm), turn, existingKeys)).map(e => e.evaluationName);
}

describe('evaluateTurn', () => {
  beforeEach(() => {
    resetFailureTracking();
  });

  it('judges relevance and coherence for a turn without tool results', async () => {
    expect(await judgedNames(createMockLLM(), makeTurn())).toEqual(PLAIN_CRITERIA);
  });

  it('judges every criterion for a turn with tool results, as llm-scored normal-cohort records', async () => {
    const evals = await evaluateTurn(judgeOver(createMockLLM()), makeToolTurn(), new Set());

    expect(evals).toMatchObject(PER_CRITERION_TOOL_TURN_RECORDS.map(evaluationName =>
      ({ evaluationName, evaluatorKind: 'llm', cohort: 'normal', judgeModel: HAIKU_MODEL })));
  });

  it('keys each record by its turn, criterion and instrument, so a turn judged again posts under the same id', async () => {
    const turn = makeTurn();
    const evals = await evaluateTurn(judgeOver(createMockLLM()), turn, new Set());

    expect(evals.map(e => e.stableEvaluationKey)).toEqual([...judgedKeys(turn, PLAIN_CRITERIA)].map(key => `v2:${key}#per_criterion/7`));
    expect(evals.map(e => [e.judgeMethod, e.judgePromptVersion])).toEqual(PLAIN_CRITERIA.map(() => ['per_criterion', '7']));
  });

  it('skips criteria this model already judged', async () => {
    const turn = makeTurn();

    expect(await judgedNames(createMockLLM(), turn, judgedKeys(turn, PLAIN_CRITERIA))).toEqual([]);
  });

  it('judges a turn again when only a different model has judged it', async () => {
    const turn = makeTurn();

    expect(await judgedNames(createMockLLM(), turn, judgedKeys(turn, PLAIN_CRITERIA, OTHER_JUDGE_MODEL))).toEqual(PLAIN_CRITERIA);
  });

  it('counts a failed criterion and still records the others', async () => {
    // "evaluating: relevance" matches only relevance prompts — "relevant" also
    // appears in the shared score anchoring text ("irrelevant").
    expect(await judgedNames(createFailingLLM('evaluating: relevance'), makeTurn())).toEqual([JUDGE_METRIC_NAMES.COHERENCE]);
    expect(evalFailures).toEqual({ [JUDGE_METRIC_NAMES.RELEVANCE]: 1 });
  });

  it('judges every criterion of a turn whose tool result is over the judge\'s length cap', async () => {
    const turn = makeToolTurn({ toolResults: ['x'.repeat(MAX_TEXT_LENGTH + 1)] });

    expect(await judgedNames(createMockLLM(), turn)).toEqual(PER_CRITERION_TOOL_TURN_RECORDS);
    expect(evalFailures).toEqual({});
  });
});

describe('evaluateTurn faithfulness and hallucination', () => {
  beforeEach(() => {
    resetFailureTracking();
  });

  /**
   * A QAG sweep over four statements: two the context supports, one it contradicts
   * and one it cannot settle. The counts are deliberately unequal — with an even
   * split the two modes score the same and a test could not tell a mode-mapping
   * bug from correct behaviour. Counts only the sweep's own calls so the
   * surrounding G-Eval criteria do not pollute the total.
   */
  const QAG_FAITHFULNESS_NAME = QAG_MODE_RECORDS.faithfulness.evalName;
  const QAG_HALLUCINATION_NAME = QAG_MODE_RECORDS.fabrication.evalName;
  const QAG_STATEMENTS = ['A', 'B', 'C', 'D'];
  const QAG_ANSWERS = ['yes', 'yes', 'no', 'maybe'];
  const QAG_FAITHFULNESS = QAG_ANSWERS.filter(a => a === 'yes').length / QAG_ANSWERS.length;
  const QAG_HALLUCINATION = QAG_ANSWERS.filter(a => a === 'no').length / QAG_ANSWERS.length;
  /** 1 extraction + a question and an answer per statement; a second sweep doubles it. */
  const SINGLE_SWEEP_CALLS = 1 + 2 * QAG_STATEMENTS.length;

  function createQagLLM(): { llm: LLMProvider; sweepCalls: () => number } {
    let answerIndex = 0;
    let sweepCalls = 0;
    const llm: LLMProvider = {
      generate(prompt: string) {
        if (prompt.includes('Extract all factual claims')) {
          sweepCalls++;
          return Promise.resolve({ text: JSON.stringify(QAG_STATEMENTS) });
        }
        if (prompt.includes('yes/no question')) {
          sweepCalls++;
          return Promise.resolve({ text: 'Is it so?' });
        }
        if (prompt.includes('answer the question with')) {
          sweepCalls++;
          return Promise.resolve({ text: QAG_ANSWERS[answerIndex++] ?? 'maybe' });
        }
        return Promise.resolve(mockResponse(prompt));
      },
    };
    return { llm, sweepCalls: () => sweepCalls };
  }

  const scoreOf = (evals: EvalRecord[], name: string): number | undefined => evals.find(e => e.evaluationName === name)?.scoreValue;

  it('scores both from a single sweep, and hallucination is not 1 - faithfulness', async () => {
    const { llm, sweepCalls } = createQagLLM();

    const evals = await evaluateTurn(judgeOver(llm), makeToolTurn(), new Set());

    // 2 of 4 supported, 1 of 4 contradicted, 1 inconclusive and counted by neither.
    expect(scoreOf(evals, QAG_FAITHFULNESS_NAME)).toBe(QAG_FAITHFULNESS);
    expect(scoreOf(evals, QAG_HALLUCINATION_NAME)).toBe(QAG_HALLUCINATION);
    expect(sweepCalls()).toBe(SINGLE_SWEEP_CALLS);
  });

  it('runs the sweep only for the metric that is missing', async () => {
    const { llm, sweepCalls } = createQagLLM();
    const turn = makeToolTurn();

    const evals = await evaluateTurn(judgeOver(llm), turn, judgedKeys(turn, [QAG_FAITHFULNESS_NAME]));

    expect(evals.map(e => e.evaluationName)).not.toContain(QAG_FAITHFULNESS_NAME);
    // The score is the fabrication tally, not the faithfulness one it sits beside.
    expect(scoreOf(evals, QAG_HALLUCINATION_NAME)).toBe(QAG_HALLUCINATION);
    expect(sweepCalls()).toBe(SINGLE_SWEEP_CALLS);
  });

  it('still runs the sweep on a turn the shared G-Eval verdicts already scored', async () => {
    const { llm, sweepCalls } = createQagLLM();
    const turn = makeToolTurn();
    const gEvalScored = judgedKeys(turn, [JUDGE_METRIC_NAMES.FAITHFULNESS, JUDGE_METRIC_NAMES.HALLUCINATION]);

    const evals = await evaluateTurn(judgeOver(llm), turn, gEvalScored);

    expect(scoreOf(evals, QAG_FAITHFULNESS_NAME)).toBe(QAG_FAITHFULNESS);
    expect(scoreOf(evals, QAG_HALLUCINATION_NAME)).toBe(QAG_HALLUCINATION);
    expect(sweepCalls()).toBe(SINGLE_SWEEP_CALLS);
  });

  it('counts a failed sweep against every metric that asked for it', async () => {
    const names = await judgedNames(createFailingLLM('Convert this statement'), makeToolTurn());

    // One shared failure, two metrics missing — recording it once would leave the
    // hallucination series looking merely absent rather than failed.
    expect(evalFailures).toEqual({ [QAG_FAITHFULNESS_NAME]: 1, [QAG_HALLUCINATION_NAME]: 1 });
    expect(names).not.toContain(QAG_HALLUCINATION_NAME);
  });
});

describe('fitContextForJudge', () => {
  it('leaves items within the cap untouched', () => {
    const items = ['a', 'b'.repeat(MAX_TEXT_LENGTH)];

    expect(fitContextForJudge(items)).toEqual(items);
  });

  it('truncates an oversized item to exactly the cap and marks the cut', () => {
    const [fitted] = fitContextForJudge(['x '.repeat(MAX_TEXT_LENGTH / 2 + 1)]);

    expect(fitted).toHaveLength(MAX_TEXT_LENGTH);
    expect(defined(fitted).endsWith(CONTEXT_TRUNCATION_MARKER)).toBe(true);
  });

  it('keeps the latest MAX_TOOL_CONTEXT_ITEMS tool results, dropping the oldest', () => {
    const many = Array.from({ length: MAX_TOOL_CONTEXT_ITEMS + 1 }, (_, i) => `result ${i}`);

    expect(fitContextForJudge(many)).toEqual(many.slice(1));
  });
});

describe('classifyJudgeFailure', () => {
  it.each<[JudgeFailureClass, string]>([
    ['billing', '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'],
    // A QAG sweep reports its own summary; the provider's text has to survive
    // inside it, or a billing refusal mid-sweep is counted as `other` and the
    // run-level escalation never fires.
    ['billing', 'QAG evaluation failed: no verification questions generated (400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}})'],
    ['network', 'Connection error.'],
    ['network', 'getaddrinfo ENOTFOUND api.anthropic.com'],
    ['network', 'connect EHOSTUNREACH 160.79.104.10:443'],
    ['network', 'connect ENETUNREACH 160.79.104.10:443'],
    ['network', 'UND_ERR_CONNECT_TIMEOUT'],
    ['network', 'Request timed out.'],
    ['schema-rejection', '400 {"type":"error","error":{"type":"invalid_request_error","message":"output_config.format.schema is invalid: minimum is not a supported keyword"}}'],
    ['schema-rejection', 'Request failed: output_config validation failed'],
    ['parse', 'Generated evaluation steps below minimum (got 0, require 3)'],
    ['parse', "Unexpected token '`', \"```json\" is not valid JSON"],
    ['invalid-input', 'Invalid TestCase: [ { "code": "too_big" } ]'],
    // The batch provider's BatchWallClockExceededError, as the 09-29 and 09-30 06:00 runs logged it.
    ['wall-clock', 'Message batch msgbatch_01HkcTjaV5uDC8jWR4ZsDV8d still processing at the 10800000ms wall clock; cancelled'],
    ['other', 'something nobody anticipated'],
  ])('classifies as %s: %s', (expected, message) => {
    expect(classifyJudgeFailure(message)).toBe(expected);
  });

  it('does not classify billing errors as schema-rejection even if they share keywords', () => {
    expect(classifyJudgeFailure('credit balance is too low; output_config ignored')).toBe('billing');
  });

  it('does not read a reply that merely mentions a wall clock as an overrun', () => {
    expect(classifyJudgeFailure('Could not parse verdict for coherence: "the wall clock time was not measured"')).toBe('parse');
  });
});

describe('summarizeJudgeRun', () => {
  const noFailures: Record<JudgeFailureClass, number> = { billing: 0, network: 0, 'schema-rejection': 0, parse: 0, 'invalid-input': 0, 'wall-clock': 0, other: 0 };
  const noSpend: JudgeSpend = { usage: createUsageTotals(), estimatedUsd: 0, keySource: DEFAULT_API_KEY_ENV };

  type Run = {
    succeeded: number;
    failed?: number;
    byClass?: Partial<Record<JudgeFailureClass, number>>;
    previous?: { succeeded: number; attempted: number };
  };

  function summarize({ succeeded, failed = 0, byClass = {}, previous }: Run, spend: JudgeSpend = noSpend): ReturnType<typeof summarizeJudgeRun> {
    const byMetric = failed > 0 ? { [JUDGE_METRIC_NAMES.COHERENCE]: failed } : {};
    return summarizeJudgeRun(succeeded, { byMetric, byClass: { ...noFailures, ...byClass } }, spend, previous);
  }

  const PREVIOUS_FULL_RUN = { succeeded: 536, attempted: 536 };

  /**
   * [case, run, exit code, fragments the summary line must contain]. The failure-rate
   * alarm fires above 50% failed; the drop alarm above a 25-point fall in success
   * rate, compared only when both runs attempted enough. Precedence: billing, then
   * wall clock, then no scores, then rate, then drop.
   */
  const RUN_OUTCOMES: Array<[string, Run, number, string[]]> = [
    ['a run whose failures stay under half', { succeeded: 200, failed: 40, byClass: { parse: 40 } }, 0, ['attempted=240 succeeded=200 failed=40', 'parse=40']],
    ['a run that attempted nothing', { succeeded: 0 }, 0, []],
    ['a run where every attempt failed', { succeeded: 0, failed: 200, byClass: { parse: 200 } }, JUDGE_EXIT_NO_SCORES, ['NO SCORES PRODUCED']],
    ['a run at 100% failure, before the rate check', { succeeded: 0, failed: 100 }, JUDGE_EXIT_NO_SCORES, []],
    ['a billing refusal, even beside scores', { succeeded: 3, failed: 10, byClass: { billing: 10 } }, JUDGE_EXIT_BILLING, ['BILLING REFUSED']],
    ['a billing refusal beside a wall-clock overrun', { succeeded: 3, failed: 20, byClass: { billing: 10, 'wall-clock': 10 } }, JUDGE_EXIT_BILLING, []],
    // JUDGE-BATCH-WALLCLOCK-ABORTS-RUN: an overrun once threw out of main and cost the 09-29 and 09-30 runs their sync.
    ['a wall-clock overrun that abandoned most evaluations', { succeeded: 40, failed: 60, byClass: { 'wall-clock': 60 } }, JUDGE_EXIT_BATCH_WALL_CLOCK,
      ['BATCH WALL CLOCK EXCEEDED — 60 evaluations were abandoned', 'the 40 scored before it are kept', 'wall-clock=60']],
    ['a wall-clock overrun that abandoned every evaluation', { succeeded: 0, failed: 100, byClass: { 'wall-clock': 100 } }, JUDGE_EXIT_BATCH_WALL_CLOCK, []],
    ['91% failing (the 09-22 collapse)', { succeeded: 46, failed: 490, byClass: { 'schema-rejection': 490 } }, JUDGE_EXIT_HIGH_FAILURE_RATE, ['HIGH FAILURE RATE', '490 of 536']],
    ['49.7% failing', { succeeded: 100, failed: 99 }, 0, []],
    ['exactly 50% failing, which is not above half', { succeeded: 100, failed: 100 }, 0, []],
    ['50.25% failing', { succeeded: 100, failed: 101 }, JUDGE_EXIT_HIGH_FAILURE_RATE, []],
    ['a 40-point fall in success rate with only 40% failing', { succeeded: 300, failed: 200, previous: PREVIOUS_FULL_RUN }, JUDGE_EXIT_HIGH_FAILURE_RATE,
      ['SUCCESS RATE DROP', '60.0% of 500', '100.0% of 536']],
    ['a 21.8-point fall', { succeeded: 419, failed: 117, previous: PREVIOUS_FULL_RUN }, 0, []],
    ['exactly a 25-point fall, which is not above the threshold', { succeeded: 75, failed: 25, previous: { succeeded: 100, attempted: 100 } }, 0, []],
    ['a fall measured over exactly the minimum attempts on both runs', { succeeded: 30, failed: 20, previous: { succeeded: 50, attempted: 50 } }, JUDGE_EXIT_HIGH_FAILURE_RATE,
      ['SUCCESS RATE DROP']],
    ['a smaller run with no failures, however far its count falls', { succeeded: 60, previous: PREVIOUS_FULL_RUN }, 0, []],
    ['a fall measured over too few attempts this run', { succeeded: 6, failed: 4, previous: PREVIOUS_FULL_RUN }, 0, []],
    ['a fall against too small a previous run', { succeeded: 300, failed: 200, previous: { succeeded: 10, attempted: 10 } }, 0, []],
    ['no previous run to compare', { succeeded: 300, failed: 200 }, 0, []],
    ['a run that trips both alarms, as the rate alarm', { succeeded: 10, failed: 200, previous: { succeeded: 500, attempted: 500 } }, JUDGE_EXIT_HIGH_FAILURE_RATE, ['HIGH FAILURE RATE']],
  ];

  it.each(RUN_OUTCOMES)('exits for %s with %i', (_case, run, exitCode, fragments) => {
    const summary = summarize(run);

    expect(summary.exitCode).toBe(exitCode);
    expect(fragments.filter(fragment => !summary.line.includes(fragment))).toEqual([]);
  });

  it('carries the usage totals, both cost figures and the key source name on the line', () => {
    const usage: JudgeTokenUsage = { inputTokens: 5_000_000, outputTokens: 1_000_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    const estimatedUsd = 1.8;
    const succeeded = 5;

    // Judge list rates: 5M input at $0.10/M plus 1M output at $0.50/M.
    const actualUsd = 1;

    const summary = summarize({ succeeded }, { usage, estimatedUsd, keySource: JUDGE_API_KEY_ENV });

    expect(summary).toMatchObject({ usage, estimatedUsd, actualUsd, keySource: JUDGE_API_KEY_ENV });
    expect(summary.line).toContain(
      `usage: in=5000000 out=1000000 cache_read=0 cache_creation=0 est=$${estimatedUsd.toFixed(EVAL_SCORE_PRECISION)} actual=$${actualUsd.toFixed(EVAL_SCORE_PRECISION)} key=LLM_JUDGE_ANTHROPIC_KEY`,
    );
  });

  it('prices a batched run at the batch rate, as Message Batches bill it', () => {
    const usage: JudgeTokenUsage = { inputTokens: 5_000_000, outputTokens: 1_000_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    const spend: JudgeSpend = { usage, estimatedUsd: 0, keySource: JUDGE_API_KEY_ENV };

    const sync = summarize({ succeeded: 1 }, spend);
    const batched = summarize({ succeeded: 1 }, { ...spend, batch: true });

    expect(batched.actualUsd).toBeCloseTo(sync.actualUsd * BATCH_PRICE_RATIO);
  });

  it('copies the totals rather than sharing the accumulator', () => {
    const usage = createUsageTotals();
    const summary = summarize({ succeeded: 0 }, { ...noSpend, usage });

    addUsage(usage, { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 });

    expect(summary.usage.inputTokens).toBe(0);
  });
});

describe('readRunState / writeRunState', () => {
  // A temp path, never the default: that is the live file the
  // scheduled pipeline's drop check reads.
  const dir = useTempDir('judge-run-state-');
  const stateFile = (): string => join(dir(), 'state.json');

  it('returns undefined when no state file exists', () => {
    expect(readRunState(stateFile())).toBeUndefined();
  });

  it('round-trips the succeeded and attempted counts', () => {
    const succeeded = 420;
    const attempted = 536;

    writeRunState(succeeded, attempted, stateFile());

    const state = readRunState(stateFile());
    expect(state).toMatchObject({ succeeded, attempted });
    expect(state?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('returns undefined for a state file written before attempted was recorded', () => {
    // The shape the live file had on 2026-09-22: a count alone gives no rate
    writeFileSync(stateFile(), JSON.stringify({ succeeded: 536, timestamp: '2026-09-23T01:23:37.000Z' }), 'utf-8');
    expect(readRunState(stateFile())).toBeUndefined();
  });

  it('returns undefined for a corrupt state file without throwing', () => {
    writeFileSync(stateFile(), 'not-json', 'utf-8');
    expect(readRunState(stateFile())).toBeUndefined();
  });
});

describe('estimateJudgeRun', () => {
  // SIZED_TURN_CHARS: 1200 chars of text at 4 chars per token.
  const SIZED_TURN_TOKENS = 300;
  // A 400-char tool result adds to the same turn what the judge is sent of it.
  const SIZED_TOOL_RESULT_CHARS = 400;
  /** Relevance and coherence, two G-Eval calls each (evaluation steps, then the verdict). */
  const CALLS_PER_PLAIN_TURN = 2 * 2;
  /** Content-bearing calls on a plain turn: each criterion's verdict. */
  const CONTENT_CALLS_PER_PLAIN_TURN = 2;
  /** QAG's estimated statements: half of MAX_STATEMENTS (20). */
  const QAG_STATEMENTS = 10;
  /** Relevance, coherence, tool_correctness and its three sub-criteria. */
  const GEVAL_CRITERIA_PER_TOOL_TURN = 6;
  /** Each G-Eval criterion's two calls, plus one QAG sweep for faithfulness and hallucination: an extraction call and two per statement. */
  const CALLS_PER_TOOL_TURN = GEVAL_CRITERIA_PER_TOOL_TURN * 2 + 1 + QAG_STATEMENTS * 2;
  /** Each verdict, the extraction call and one answer per statement carry the turn. */
  const CONTENT_CALLS_PER_TOOL_TURN = GEVAL_CRITERIA_PER_TOOL_TURN + 1 + QAG_STATEMENTS;

  it('counts every call the per-criterion path makes', () => {
    const est = estimateJudgeRun([makeTurn(), makeToolTurn()]);

    expect(est.evals).toBe(CALLS_PER_PLAIN_TURN + CALLS_PER_TOOL_TURN);
    expect(est.outputTokens).toBe(est.evals * EST_OUTPUT_TOKENS_PER_EVAL);
  });

  it('sends the turn content on each verdict and QAG call, as the judge fits it', () => {
    const toolTurn = makeSizedTurn({ toolResults: ['t'.repeat(SIZED_TOOL_RESULT_CHARS)] });

    const est = estimateJudgeRun([makeSizedTurn(), toolTurn]);

    expect(estimateTurnTokens(makeSizedTurn())).toBe(SIZED_TURN_TOKENS);
    expect(est.inputTokens).toBe(SIZED_TURN_TOKENS * CONTENT_CALLS_PER_PLAIN_TURN + estimateTurnTokens(toolTurn) * CONTENT_CALLS_PER_TOOL_TURN);
  });

  it('prices the estimate through the catalog at the judge model\'s list rates', () => {
    const est = estimateJudgeRun([makeSizedTurn()]);

    expect(est.costUsd).toBe(listCostUsd(est.inputTokens, est.outputTokens, judgePricing()));
  });

  it('applies no batch discount by default', () => {
    expect(estimateJudgeRun([makeSizedTurn()])).toEqual(estimateJudgeRun([makeSizedTurn()], false));
  });

  it('is free for no turns', () => {
    expect(estimateJudgeRun([])).toEqual({ evals: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
  });

  it('applies the batch discount to the cost and nothing else', () => {
    const { costUsd: listCost, ...listCounts } = estimateJudgeRun([makeSizedTurn()], false);
    const { costUsd: batchCost, ...batchCounts } = estimateJudgeRun([makeSizedTurn()], true);

    expect(batchCounts).toEqual(listCounts);
    expect(batchCost).toBe(listCost * BATCH_PRICE_RATIO);
  });
});

// anthropicProviderFor (structured score output)

/** Room for two to three sentences of reasoning plus the score object. */
const STRUCTURED_OUTPUT_MAX_TOKENS_FLOOR = 512;
const SCORE_SCHEMA = {
  type: 'object',
  properties: { reasoning: { type: 'string' }, score: { type: 'integer', enum: [1, 2, 3, 4, 5] } },
  required: ['reasoning', 'score'],
  additionalProperties: false,
};

type JudgeCreateParams = Parameters<JudgeMessagesClient['messages']['create']>[0];

function makeFakeAnthropicClient(text: string): { client: JudgeMessagesClient; calls: JudgeCreateParams[] } {
  const calls: JudgeCreateParams[] = [];
  const client: JudgeMessagesClient = {
    messages: {
      create(params) {
        calls.push(params);
        return Promise.resolve({ content: [{ type: 'text', text, citations: null }] });
      },
    },
  };
  return { client, calls };
}

describe('anthropicProviderFor', () => {
  it('sends output_config with the json_schema format when a schema is given', async () => {
    const verdict = '{"reasoning": "Clear.", "score": 4}';
    const { client, calls } = makeFakeAnthropicClient(verdict);

    const result = await anthropicProviderFor(client).generate('rate it', { jsonSchema: SCORE_SCHEMA });

    expect(calls).toEqual([expect.objectContaining({
      output_config: { effort: JUDGE_EFFORT, format: { type: 'json_schema', schema: SCORE_SCHEMA } },
      thinking: { type: JUDGE_THINKING },
      max_tokens: JUDGE_MAX_TOKENS,
    })]);
    expect(result).toEqual({ text: verdict });
  });

  it('sends only the judge settings when no schema is given, and never a temperature', async () => {
    const { client, calls } = makeFakeAnthropicClient('Score: 4');

    await anthropicProviderFor(client).generate('rate it');

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ thinking: { type: JUDGE_THINKING }, output_config: { effort: JUDGE_EFFORT } });
    expect(calls[0]).not.toHaveProperty('temperature');
    expect(calls[0]).not.toHaveProperty('output_config.format');
  });

  it('folds usage into the totals and hands each response to onUsage', async () => {
    const usage = { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: null, cache_creation_input_tokens: 5 };
    const client: JudgeMessagesClient = { messages: { create: () => Promise.resolve({ content: [], usage }) } };
    const totals = createUsageTotals();
    const seen: unknown[] = [];

    await anthropicProviderFor(client, totals, u => seen.push(u)).generate('rate it', { jsonSchema: SCORE_SCHEMA });

    const folded = { inputTokens: 120, outputTokens: 30, cacheCreationInputTokens: 5, cacheReadInputTokens: 0 };
    expect(totals).toEqual(folded);
    expect(seen).toEqual([folded]);
  });

  it('keeps max_tokens high enough for the reasoning and the score', () => {
    expect(JUDGE_MAX_TOKENS).toBeGreaterThanOrEqual(STRUCTURED_OUTPUT_MAX_TOKENS_FLOOR);
  });
});

// evaluateTurn concurrent mode + evaluateTurnsBatched (--batch wiring)

/**
 * A provider that answers nothing until released, so in-flight calls can be
 * counted; once released it answers every waiting and later call.
 */
function createDeferredLLM() {
  const waiting: Array<{ prompt: string; resolve: (r: { text: string }) => void }> = [];
  let released = false;
  const llm: LLMProvider = {
    generate(prompt: string) {
      if (released) return Promise.resolve(mockResponse(prompt));
      return new Promise(resolve => { waiting.push({ prompt, resolve }); });
    },
  };
  const release = () => {
    released = true;
    for (const { prompt, resolve } of waiting.splice(0)) resolve(mockResponse(prompt));
  };
  return { llm, waiting, release };
}

describe('evaluateTurn in concurrent mode', () => {
  it('issues one criterion at a time by default', async () => {
    const deferred = createDeferredLLM();
    const run = evaluateTurn(judgeOver(deferred.llm), makeTurn(), new Set());

    await vi.waitFor(() => expect(deferred.waiting).toHaveLength(1));
    deferred.release();

    expect((await run).map(e => e.evaluationName)).toEqual(PLAIN_CRITERIA);
  });

  it('issues every criterion before any result comes back', async () => {
    const deferred = createDeferredLLM();
    const run = evaluateTurn(judgeOver(deferred.llm), makeTurn(), new Set(), { concurrent: true });

    await vi.waitFor(() => expect(deferred.waiting).toHaveLength(PLAIN_CRITERIA.length));
    deferred.release();

    expect((await run).map(e => e.evaluationName).toSorted()).toEqual(PLAIN_CRITERIA.toSorted());
  });
});

describe('evaluateTurnsBatched', () => {
  function batchProvider(overrides: Partial<BatchLLMProvider> = {}): BatchLLMProvider {
    const mock = createMockLLM();
    return { generate: (prompt: string) => mock.generate(prompt), flush: vi.fn(() => Promise.resolve({ settled: 0, abandoned: 0 })), failure: undefined, ...overrides };
  }

  it('flushes the provider exactly once for a small run and scores every turn', async () => {
    resetFailureTracking();
    const flush = vi.fn(() => Promise.resolve({ settled: 0, abandoned: 0 }));
    const provider = batchProvider({ flush });
    const turns = [makeTurn({ sessionId: 'batch-1' }), makeToolTurn({ sessionId: 'batch-2' })];

    const perTurn = await evaluateTurnsBatched(provider, judgeOver(provider), turns, { existingKeys: new Set() });

    expect(flush).toHaveBeenCalledTimes(1);
    expect(perTurn.map(evals => evals.map(e => e.evaluationName).toSorted())).toEqual([PLAIN_CRITERIA.toSorted(), PER_CRITERION_TOOL_TURN_RECORDS.toSorted()]);
    expect(evalFailures).toEqual({});
  });

  // A run failure, not the wall clock: the wall clock settles what it can and
  // resolves flush() (see judge-batch-provider.test.ts); only an error that
  // escapes a batch rejects it and is recorded as the provider's failure.
  const runFailure = new Error('a batch response the provider could not read');
  const FAILING_PROVIDERS: Array<[string, Partial<BatchLLMProvider>]> = [
    ['flush() rejects', { flush: vi.fn(() => Promise.reject(runFailure)) }],
    ['the provider records a failure', { failure: runFailure }],
  ];

  it.each(FAILING_PROVIDERS)('throws instead of returning partial records when %s', async (_case, overrides) => {
    const provider = batchProvider(overrides);

    await expect(evaluateTurnsBatched(provider, judgeOver(provider), [makeTurn()], { existingKeys: new Set() })).rejects.toBe(runFailure);
  });
});

describe('acquireLock', () => {
  const dir = useTempDir('judge-lock-');
  const LOCK_NAME = '.judge-evaluations.lock';
  const lockFile = (): string => join(dir(), LOCK_NAME);
  const owner = (): string => readFileSync(lockFile(), 'utf-8');
  const exitedPid = (): number => spawnSync(process.execPath, ['-e', '']).pid;

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('takes a free lock and records this pid', () => {
    expect(acquireLock(lockFile())).toBe(true);
    expect(owner()).toBe(String(process.pid));
  });

  it('refuses a lock held by a live process', () => {
    writeFileSync(lockFile(), String(process.ppid));

    expect(acquireLock(lockFile())).toBe(false);
    expect(owner()).toBe(String(process.ppid));
  });

  it.each([
    ['an exited process', () => String(exitedPid())],
    ['a malformed pid', () => 'not-a-pid'],
    ['pid 0, which would signal this process group', () => '0'],
    ['an empty file, which no current writer leaves behind', () => ''],
  ])('reclaims a lock left by %s', (_label, previousOwner) => {
    writeFileSync(lockFile(), previousOwner());

    expect(acquireLock(lockFile())).toBe(true);
    expect(owner()).toBe(String(process.pid));
    expect(readdirSync(dir())).toEqual([LOCK_NAME]);
  });

  it('refuses a second acquire once this process holds the lock', () => {
    expect(acquireLock(lockFile())).toBe(true);
    expect(acquireLock(lockFile())).toBe(false);
    expect(readdirSync(dir())).toEqual([LOCK_NAME]);
  });
});
