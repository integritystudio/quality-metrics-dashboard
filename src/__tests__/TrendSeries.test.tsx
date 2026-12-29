/** Which judge a trend chart says it averages, and which it draws beside it. */
import { render, screen } from '@testing-library/react';
import { JUDGE_PRODUCERS } from 'observability-toolkit-judge-provider';
import { describe, expect, it } from 'vitest';
import type { JudgeTrend, TrendBucket } from '../api/aggregates/trend.js';
import { TrendSeries } from '../components/TrendSeries.js';

const BUCKET: TrendBucket = {
  startTime: '2026-12-01T00:00:00.000Z', endTime: '2026-12-02T00:00:00.000Z',
  count: 1, avg: 0.8, percentiles: undefined, trend: null, dynamics: null,
};
const WORKFLOW: JudgeTrend = { producer: JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED, judgeModel: 'claude-haiku-5-5', count: 1, avg: 0.8, points: [0.8] };
const HOOK: JudgeTrend = { producer: JUDGE_PRODUCERS.HOOK, judgeModel: 'mlx/gemma', count: 1, avg: 1, points: [1] };
const RULES: JudgeTrend = { producer: null, judgeModel: null, count: 0, avg: null, points: [null] };

describe('TrendSeries', () => {
  it('names the averaged judge and each other judge that scored', () => {
    render(<TrendSeries data={[BUCKET]} metricName="Relevance" judges={[WORKFLOW, HOOK, RULES]} />);

    expect(screen.getByText('avg, Workflow judge (claude-haiku-5-5)', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('Hooks judge (mlx/gemma)', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText('Rules and other evaluators', { exact: false })).not.toBeInTheDocument();
  });

  it('draws a value synced before judges were split', () => {
    render(<TrendSeries data={[BUCKET]} metricName="Relevance" />);

    expect(screen.getByText('avg')).toBeInTheDocument();
  });
});
