import { JUDGE_PRODUCERS } from 'observability-toolkit-judge-provider';
import { describe, expect, it } from 'vitest';
import { CliArgError } from '../cli-args.js';
import {
  EVALUATOR_FLAG,
  JSON_FLAG,
  SINCE_FLAG,
  parseRunDistributionArgs,
  receiptGroupsSql,
  scheduledRunLabel,
  summarizeRuns,
  type ReceiptGroup,
} from '../judge-run-distribution.js';

const AT = {
  firstRunStart: Date.parse('2026-12-21T02:00:00Z'),
  beforeSecondRun: Date.parse('2026-12-21T13:59:00Z'),
  secondRunStart: Date.parse('2026-12-21T14:00:00Z'),
  secondRunPost: Date.parse('2026-12-21T14:08:00Z'),
  secondRunLate: Date.parse('2026-12-21T15:00:00Z'),
  afterMidnight: Date.parse('2026-12-22T01:30:00Z'),
  monthStart: Date.parse('2026-12-01T00:05:00Z'),
};

const SINCE_MS = 1_795_046_400_000;

const group = (overrides: Partial<ReceiptGroup>): ReceiptGroup => ({
  hour_ms: AT.secondRunStart,
  evaluation_name: 'coherence',
  score_value: 1,
  judge_model: 'claude-haiku-5-5',
  has_judge_attrs: 0,
  n: 1,
  ...overrides,
});

describe('scheduledRunLabel', () => {
  it('assigns a receipt to the run that started at or before it', () => {
    expect(scheduledRunLabel(AT.secondRunPost)).toBe('2026-12-21 14:00Z');
    expect(scheduledRunLabel(AT.firstRunStart)).toBe('2026-12-21 02:00Z');
    expect(scheduledRunLabel(AT.beforeSecondRun)).toBe('2026-12-21 02:00Z');
  });

  it('assigns a receipt before the first run of the day to the last run of the day before', () => {
    expect(scheduledRunLabel(AT.afterMidnight)).toBe('2026-12-21 14:00Z');
    expect(scheduledRunLabel(AT.monthStart)).toBe('2026-11-30 14:00Z');
  });
});

describe('summarizeRuns', () => {
  it('folds groups into runs with model counts, judge-attribute coverage and per-criterion distributions', () => {
    const runs = summarizeRuns([
      group({ score_value: 1, n: 3, has_judge_attrs: 1 }),
      group({ score_value: 0.5, n: 1, hour_ms: AT.secondRunLate }),
      group({ score_value: null, n: 2, judge_model: null }),
      group({ hour_ms: AT.firstRunStart, evaluation_name: 'relevance', score_value: 0.25, n: 4 }),
    ]);

    expect(Object.keys(runs)).toEqual(['2026-12-21 02:00Z', '2026-12-21 14:00Z']);
    expect(runs['2026-12-21 14:00Z']).toEqual({
      rows: 6,
      judgeModels: { 'claude-haiku-5-5': 4, '(none)': 2 },
      withJudgeAttrs: 3,
      criteria: { coherence: { n: 6, mean: 0.875, dist: { '0.50': 1, '1.00': 3, null: 2 } } },
    });
    expect(runs['2026-12-21 02:00Z']?.criteria.relevance).toEqual({ n: 4, mean: 0.25, dist: { '0.25': 4 } });
  });

  it('reports no mean for a criterion with only unscored rows', () => {
    const runs = summarizeRuns([group({ score_value: null })]);
    expect(runs['2026-12-21 14:00Z']?.criteria.coherence?.mean).toBeNull();
  });
});

describe('receiptGroupsSql', () => {
  it('filters on the evaluator and receipt time and flags the canonical judge keys', () => {
    const sql = receiptGroupsSql(JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED, SINCE_MS);
    expect(sql).toContain(`evaluator = '${JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED}'`);
    expect(sql).toContain(`>= ${SINCE_MS}`);
    expect(sql).toContain("(attributes LIKE '%integritystudio.evaluation.judge.%') AS has_judge_attrs");
  });
});

describe('parseRunDistributionArgs', () => {
  it('defaults the evaluator to the consolidated judge', () => {
    expect(parseRunDistributionArgs([SINCE_FLAG, '2026-11-21'])).toEqual({
      sinceMs: Date.parse('2026-11-21'),
      evaluator: JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED,
      json: false,
    });
  });

  it('takes an evaluator and the json switch', () => {
    const args = parseRunDistributionArgs([SINCE_FLAG, '2026-11-21T13:00:00Z', EVALUATOR_FLAG, 'dashboard:judge-evaluations', JSON_FLAG]);
    expect(args).toEqual({ sinceMs: Date.parse('2026-11-21T13:00:00Z'), evaluator: 'dashboard:judge-evaluations', json: true });
  });

  it.each([
    [[]],
    [[SINCE_FLAG, 'yesterday']],
    [[SINCE_FLAG, '2026-11-21', EVALUATOR_FLAG, "x'; DROP TABLE evaluations; --"]],
    [[SINCE_FLAG, '2026-11-21', '--days', '7']],
  ])('rejects %j', argv => {
    expect(() => parseRunDistributionArgs(argv)).toThrow(CliArgError);
  });
});
