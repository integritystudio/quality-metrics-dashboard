import { JUDGE_METRIC_NAMES } from 'observability-toolkit-judge-provider';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  parseArgs,
  resolveAgreementPath,
  readAgreementTurns,
  estimateCallInputTokens,
  estimateReferenceSpend,
  compareToReference,
  closerConfiguration,
  turnKey,
  AGREEMENT_FLAG,
  REFERENCE_MODEL_FLAG,
  PROMPT_OVERHEAD_TOKENS_ESTIMATE,
  OUTPUT_TOKENS_PER_CALL_ESTIMATE,
  type QualityTurn,
} from '../judge-quality-eval.js';
import { YES_FLAG } from '../one-shot-eval.js';
import { RELEVANCE_CRITERIA, FAITHFULNESS_CRITERIA } from '../../../src/lib/judge/llm-judge-config.js';
import { TOKENS_PER_CHAR } from '../../../src/lib/core/constants-models.js';
import { COST_CLOSE_TO_DIGITS, makeSizedTurn, SIZED_TURN_CHARS } from './support/fixtures.js';
import { defined } from '../../src/__tests__/support/defined.js';

const PRICING = { input: 5.0, output: 25.0, provider: 'anthropic' } as const;
const ONE_MILLION = 1_000_000;
const TOOL_RESULT_CHARS = 2000;
const LONG_INPUT_CHARS = 4000;
/** 0–1 values that land exactly on the 1–5 grid: 0 → 1, 0.25 → 2, 0.5 → 3, 0.75 → 4, 1 → 5. */
const SCORE_1 = 0;
const SCORE_3 = 0.5;
const SCORE_4 = 0.75;
const SCORE_5 = 1;
const GRID_LOWEST = 1;
const GRID_HIGHEST = 5;

function makeQualityTurn(overrides: Partial<QualityTurn>): QualityTurn {
  return {
    sessionId: 's1',
    timestamp: '2026-02-09T01:11:15.525Z',
    hasTools: false,
    expected: [JUDGE_METRIC_NAMES.RELEVANCE],
    perCriterion: {},
    consolidated: {},
    reference: {},
    ...overrides,
  };
}

describe('parseArgs', () => {
  it('accepts --yes with an agreement path', () => {
    expect(parseArgs([YES_FLAG, AGREEMENT_FLAG, 'a.json'])).toEqual({ yes: true, agreementPath: 'a.json' });
  });

  it('takes the reference model from --reference-model, and refuses one it cannot price', () => {
    expect(parseArgs([YES_FLAG, REFERENCE_MODEL_FLAG, 'claude-haiku-5-5'])).toEqual({ yes: true, referenceModel: 'claude-haiku-5-5' });
    expect(parseArgs([YES_FLAG, REFERENCE_MODEL_FLAG, 'no-such-model-0']).error).toMatch(/cannot be priced/);
  });

  it('rejects --agreement without a value', () => {
    expect(parseArgs([AGREEMENT_FLAG, YES_FLAG]).error).toContain('needs a value');
  });
});

describe('agreement input files', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'judge-quality-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('picks the newest agreement file unless one is named', () => {
    writeFileSync(join(dir, 'judge-agreement-2026-09-21.json'), '{}');
    writeFileSync(join(dir, 'judge-agreement-2026-09-22.json'), '{}');
    expect(resolveAgreementPath(dir)).toBe(join(dir, 'judge-agreement-2026-09-22.json'));
    expect(resolveAgreementPath(dir, 'explicit.json')).toBe('explicit.json');
  });

  it('returns undefined when there is no agreement file', () => {
    expect(resolveAgreementPath(dir)).toBeUndefined();
  });

  it('rejects a file without a turns array', () => {
    const path = join(dir, 'bad.json');
    writeFileSync(path, '{"agreement":{}}');
    expect(() => readAgreementTurns(path)).toThrow('no turns array');
  });
});

describe('turnKey', () => {
  it('distinguishes turns of one session by timestamp', () => {
    const a = turnKey({ sessionId: 's', timestamp: 't1' });
    const b = turnKey({ sessionId: 's', timestamp: 't2' });
    expect(a).not.toBe(b);
  });
});

describe('estimateCallInputTokens', () => {
  it('counts only the parts the criterion reads', () => {
    // faithfulness reads output + context, never the user's input.
    const short = makeSizedTurn({ userText: 'u', toolResults: ['c'.repeat(TOOL_RESULT_CHARS)] });
    const long = makeSizedTurn({ userText: 'u'.repeat(LONG_INPUT_CHARS), toolResults: ['c'.repeat(TOOL_RESULT_CHARS)] });
    expect(estimateCallInputTokens(long, FAITHFULNESS_CRITERIA)).toBe(estimateCallInputTokens(short, FAITHFULNESS_CRITERIA));
    expect(estimateCallInputTokens(long, RELEVANCE_CRITERIA)).toBeGreaterThan(estimateCallInputTokens(short, RELEVANCE_CRITERIA));
    expect(estimateCallInputTokens(makeSizedTurn(), FAITHFULNESS_CRITERIA)).toBeGreaterThanOrEqual(PROMPT_OVERHEAD_TOKENS_ESTIMATE);
  });
});

describe('estimateReferenceSpend', () => {
  it('prices one call per selected criterion at the reference rates', () => {
    const turn = makeSizedTurn();
    const estimate = estimateReferenceSpend([turn], PRICING);
    // A turn without tool results selects relevance and coherence only.
    expect(estimate.calls).toBe(2);
    expect(estimate.outputTokens).toBe(2 * OUTPUT_TOKENS_PER_CALL_ESTIMATE);
    const expectedUsd = (estimate.inputTokens * PRICING.input + estimate.outputTokens * PRICING.output) / ONE_MILLION;
    expect(estimate.usd).toBeCloseTo(expectedUsd, COST_CLOSE_TO_DIGITS);
    expect(estimate.inputTokens).toBeGreaterThan(Math.ceil((SIZED_TURN_CHARS.user + SIZED_TURN_CHARS.assistant) * TOKENS_PER_CHAR));
  });
});

describe('compareToReference', () => {
  const turns: QualityTurn[] = [
    makeQualityTurn({
      perCriterion: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_5, [JUDGE_METRIC_NAMES.COHERENCE]: SCORE_3 },
      consolidated: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_4, [JUDGE_METRIC_NAMES.COHERENCE]: SCORE_5 },
      reference: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_4, [JUDGE_METRIC_NAMES.COHERENCE]: SCORE_3 },
    }),
  ];

  it('scores exact match and MAE against the reference', () => {
    const pc = compareToReference(turns, 'perCriterion');
    expect(pc.byCriterion[JUDGE_METRIC_NAMES.RELEVANCE]).toMatchObject({ paired: 1, exactMatchRate: 0, meanAbsDiff: 1 });
    expect(pc.byCriterion[JUDGE_METRIC_NAMES.COHERENCE]).toMatchObject({ paired: 1, exactMatchRate: 1, meanAbsDiff: 0 });
    expect(pc.overall).toMatchObject({ paired: 2, exactMatchRate: 0.5, meanAbsDiff: 0.5 });
  });

  it('signs the bias: positive when the configuration is more lenient', () => {
    const cons = compareToReference(turns, 'consolidated');
    expect(defined(cons.byCriterion[JUDGE_METRIC_NAMES.COHERENCE]).meanSignedDiff).toBe(2);
    const harsh = compareToReference(
      [makeQualityTurn({ perCriterion: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_1 }, reference: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_5 } })],
      'perCriterion',
    );
    expect(defined(harsh.byCriterion[JUDGE_METRIC_NAMES.RELEVANCE]).meanSignedDiff).toBe(GRID_LOWEST - GRID_HIGHEST);
  });

  it('counts scores present on only one side instead of pairing them', () => {
    const summary = compareToReference(
      [makeQualityTurn({
        perCriterion: { [JUDGE_METRIC_NAMES.FAITHFULNESS]: SCORE_3 },
        reference: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_4 },
      })],
      'perCriterion',
    );
    expect(summary.byCriterion[JUDGE_METRIC_NAMES.FAITHFULNESS]).toMatchObject({ paired: 0, configOnly: 1, meanSignedDiff: null });
    expect(summary.byCriterion[JUDGE_METRIC_NAMES.RELEVANCE]).toMatchObject({ paired: 0, referenceOnly: 1 });
  });
});

describe('closerConfiguration', () => {
  it('names the configuration with the lower MAE per criterion', () => {
    const turns: QualityTurn[] = [
      makeQualityTurn({
        perCriterion: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_5, [JUDGE_METRIC_NAMES.COHERENCE]: SCORE_3 },
        consolidated: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_4, [JUDGE_METRIC_NAMES.COHERENCE]: SCORE_5 },
        reference: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_4, [JUDGE_METRIC_NAMES.COHERENCE]: SCORE_3 },
      }),
    ];
    const verdict = closerConfiguration(compareToReference(turns, 'perCriterion'), compareToReference(turns, 'consolidated'));
    expect(verdict).toEqual({ [JUDGE_METRIC_NAMES.COHERENCE]: 'perCriterion', [JUDGE_METRIC_NAMES.RELEVANCE]: 'consolidated' });
  });

  it('calls a tie when either side is unpaired or both are equal', () => {
    const turns: QualityTurn[] = [
      makeQualityTurn({
        perCriterion: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_4 },
        consolidated: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_4, [JUDGE_METRIC_NAMES.COHERENCE]: SCORE_4 },
        reference: { [JUDGE_METRIC_NAMES.RELEVANCE]: SCORE_4, [JUDGE_METRIC_NAMES.COHERENCE]: SCORE_4 },
      }),
    ];
    const verdict = closerConfiguration(compareToReference(turns, 'perCriterion'), compareToReference(turns, 'consolidated'));
    expect(verdict).toEqual({ [JUDGE_METRIC_NAMES.COHERENCE]: 'tie', [JUDGE_METRIC_NAMES.RELEVANCE]: 'tie' });
  });
});
