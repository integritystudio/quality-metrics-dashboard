/**
 * Component tests for Sparkline, TrendChart, TrendSeries and the role views.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Sparkline } from '../components/Sparkline.js';
import { TrendChart } from '../components/TrendChart.js';
import { TrendSeries } from '../components/TrendSeries.js';
import { AuditorView } from '../components/views/AuditorView.js';
import { ExecutiveView } from '../components/views/ExecutiveView.js';
import { OperatorView } from '../components/views/OperatorView.js';
import type {
  AuditorView as AuditorViewType,
  ExecutiveView as ExecutiveViewType,
  MetricDynamics,
  MetricTrend,
  OperatorView as OperatorViewType,
  TriggeredAlert,
} from '../types.js';
import type { TrendBucket } from '../api/aggregates/trend.js';
import { defined } from './support/defined.js';
import { makeMetricResult } from './support/fixtures.js';

function makeTrend(overrides: Partial<MetricTrend> = {}): MetricTrend {
  return {
    direction: 'improving',
    delta: 0.05,
    previousValue: 0.80,
    currentValue: 0.85,
    percentChange: 6.25,
    aggregation: 'avg',
    ...overrides,
  };
}

function makeDynamics(overrides: Partial<MetricDynamics> = {}): MetricDynamics {
  return {
    featureVersion: '1.0',
    velocity: 0.02,
    acceleration: 0.001,
    inflectionDetected: false,
    projectedStatus: 'healthy',
    confidence: 0.75,
    ...overrides,
  };
}

function makeTrendBucket(overrides: Partial<TrendBucket> = {}): TrendBucket {
  return {
    startTime: '2026-02-20T00:00:00Z',
    endTime: '2026-02-21T00:00:00Z',
    count: 5,
    avg: 0.82,
    percentiles: { p10: 0.7, p25: 0.77, p50: 0.82, p75: 0.88, p90: 0.93 },
    trend: null,
    dynamics: null,
    ...overrides,
  };
}

const RISING_SCORES = [0.5, 0.7, 0.9];
const SCORES_WITH_GAP = [0.5, null, 0.9];
const SCORE_PAIR = [0.5, 0.7];
const SPARKLINE_EMPTY_CASES: Array<{ label: string; data: Array<number | null> }> = [
  { label: 'fewer than 2 valid data points', data: [0.5] },
  { label: 'empty data', data: [] },
  { label: 'all values null', data: [null, null, null] },
  { label: 'only 1 of multiple finite', data: [NaN, Infinity, 0.5] },
];

function polylinePoints(container: HTMLElement): string[] {
  return defined(defined(container.querySelector('svg polyline')).getAttribute('points')).split(' ');
}

describe('Sparkline', () => {
  it.each(SPARKLINE_EMPTY_CASES)('renders null for $label', ({ data }) => {
    const { container } = render(<Sparkline data={data} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders SVG with polyline when 2+ valid values', () => {
    const { container } = render(<Sparkline data={RISING_SCORES} />);
    expect(polylinePoints(container)).toHaveLength(RISING_SCORES.length);
  });

  it('handles null gaps — excludes them from polyline points', () => {
    const { container } = render(<Sparkline data={SCORES_WITH_GAP} />);
    // Only 2 valid values, so polyline has 2 points
    expect(polylinePoints(container)).toHaveLength(2);
  });

  it('uses custom label as aria-label', () => {
    render(<Sparkline data={SCORE_PAIR} label="relevance trend" />);
    expect(screen.getByLabelText('relevance trend')).toBeInTheDocument();
  });

  it('uses default aria-label when none provided', () => {
    render(<Sparkline data={SCORE_PAIR} />);
    expect(screen.getByLabelText('Score trend sparkline')).toBeInTheDocument();
  });

  it('respects custom width and height', () => {
    const { container } = render(<Sparkline data={SCORE_PAIR} width={120} height={40} />);
    const svg = container.querySelector('svg');
    expect(svg).toHaveAttribute('width', '120');
    expect(svg).toHaveAttribute('height', '40');
  });

  it('uses custom color on polyline stroke', () => {
    const { container } = render(<Sparkline data={SCORE_PAIR} color="#ff0000" />);
    const polyline = container.querySelector('polyline');
    expect(polyline).toHaveAttribute('stroke', '#ff0000');
  });
});

const PINNED_NOW = new Date('2026-02-22T12:00:00.000Z');

describe('TrendChart', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders empty state when no trend provided', () => {
    render(<TrendChart metricName="relevance" />);
    expect(screen.getByText('No trend data available')).toBeInTheDocument();
  });

  it('renders chart container with aria-label when trend provided', () => {
    render(<TrendChart trend={makeTrend()} metricName="relevance" />);
    expect(screen.getByLabelText('Trend chart for relevance')).toBeInTheDocument();
  });

  it('shows velocity and acceleration when dynamics provided', () => {
    render(<TrendChart trend={makeTrend()} dynamics={makeDynamics()} metricName="relevance" />);
    expect(screen.getByText('Velocity:')).toBeInTheDocument();
    expect(screen.getByText('Acceleration:')).toBeInTheDocument();
  });

  it('does not show dynamics section when dynamics is undefined', () => {
    render(<TrendChart trend={makeTrend()} metricName="relevance" />);
    expect(screen.queryByText('Velocity:')).toBeNull();
  });

  it('shows zero-velocity dynamics section without projection', () => {
    const dynamics = makeDynamics({ velocity: 0 });
    render(<TrendChart trend={makeTrend()} dynamics={dynamics} metricName="relevance" />);
    expect(screen.getByText('Velocity:')).toBeInTheDocument();
    // No "Breach in" when velocity is 0 and no projectedBreachTime
    expect(screen.queryByText('Breach in:')).toBeNull();
  });

  it.each([
    { label: 'hours when under 2 days away', projectedBreachTime: '2026-02-23T13:00:00Z', expected: '25.0h' },
    { label: '"threshold exceeded" when past', projectedBreachTime: '2026-02-22T11:00:00Z', expected: 'threshold exceeded' },
    { label: 'minutes when under 1 hour away', projectedBreachTime: '2026-02-22T12:30:00Z', expected: '30m' },
    { label: 'days when 2 or more days away', projectedBreachTime: '2026-02-25T12:00:00Z', expected: '3.0d' },
  ])('shows breach time as $label', ({ projectedBreachTime, expected }) => {
    render(<TrendChart trend={makeTrend()} dynamics={makeDynamics({ projectedBreachTime })} metricName="relevance" />);
    expect(screen.getByText('Breach in:')).toBeInTheDocument();
    expect(screen.getByText(expected)).toBeInTheDocument();
  });

  it('shows confidence percentage', () => {
    render(<TrendChart trend={makeTrend()} dynamics={makeDynamics({ confidence: 0.75 })} metricName="relevance" />);
    expect(screen.getByText('Confidence:')).toBeInTheDocument();
    expect(screen.getByText('75%')).toBeInTheDocument();
  });

  // Zero extent, so the y-domain padding falls back to CHART_Y_PAD_MIN
  it('renders chart (not empty state) when previous and current values are equal (flat trend)', () => {
    const flatTrend = makeTrend({ previousValue: 0.8, currentValue: 0.8, delta: 0 });
    render(<TrendChart trend={flatTrend} metricName="relevance" />);
    expect(screen.getByLabelText('Trend chart for relevance')).toBeInTheDocument();
  });

  it('renders chart when warningThreshold and criticalThreshold provided', () => {
    render(
      <TrendChart
        trend={makeTrend()}
        warningThreshold={0.7}
        criticalThreshold={0.5}
        metricName="relevance"
      />,
    );
    expect(screen.getByLabelText('Trend chart for relevance')).toBeInTheDocument();
  });
});

describe('TrendSeries', () => {
  it('renders empty state when data is empty array', () => {
    render(<TrendSeries data={[]} metricName="relevance" />);
    expect(screen.getByText('No trend data available')).toBeInTheDocument();
  });

  it('renders "no scored evaluations" when all avg values are null', () => {
    const buckets = [
      makeTrendBucket({ avg: null, percentiles: undefined }),
      makeTrendBucket({ avg: null, percentiles: undefined }),
    ];
    render(<TrendSeries data={buckets} metricName="relevance" />);
    expect(screen.getByText('No scored evaluations in period')).toBeInTheDocument();
  });

  it('renders chart container when data has valid avg values', () => {
    const buckets = [
      makeTrendBucket({ startTime: '2026-02-20T00:00:00Z', endTime: '2026-02-21T00:00:00Z', avg: 0.82 }),
      makeTrendBucket({ startTime: '2026-02-21T00:00:00Z', endTime: '2026-02-22T00:00:00Z', avg: 0.85 }),
    ];
    render(<TrendSeries data={buckets} metricName="relevance" />);
    expect(screen.getByLabelText('Time series trend for relevance')).toBeInTheDocument();
  });

  it('renders legend row with avg, p50, p10-p90 labels', () => {
    const buckets = [
      makeTrendBucket({ avg: 0.82 }),
      makeTrendBucket({ avg: 0.85 }),
    ];
    const { container } = render(<TrendSeries data={buckets} metricName="relevance" />);
    expect(container.textContent).toContain('avg');
    expect(container.textContent).toContain('p50');
    expect(container.textContent).toContain('p10-p90');
  });

  it('renders chart for a single-day span', () => {
    const buckets = [
      makeTrendBucket({ startTime: '2026-02-22T00:00:00Z', endTime: '2026-02-22T12:00:00Z' }),
      makeTrendBucket({ startTime: '2026-02-22T12:00:00Z', endTime: '2026-02-23T00:00:00Z', avg: 0.84 }),
    ];
    render(<TrendSeries data={buckets} metricName="relevance" />);
    expect(screen.getByLabelText('Time series trend for relevance')).toBeInTheDocument();
  });
});

function makeAlert(overrides: Partial<TriggeredAlert & { metricName: string }> = {}): TriggeredAlert & { metricName: string } {
  return {
    severity: 'warning',
    message: 'Relevance below threshold',
    aggregation: 'avg',
    threshold: 0.8,
    actualValue: 0.75,
    direction: 'below',
    metricName: 'relevance',
    ...overrides,
  };
}

describe('AuditorView', () => {
  function makeAuditorData(): AuditorViewType {
    return {
      role: 'auditor',
      totalEvaluationCount: 150,
      metrics: [makeMetricResult()],
      alerts: [makeAlert()],
      timestamp: '2026-02-22T12:00:00Z',
      slaCompliance: [],
    };
  }

  it('renders total evaluation count', () => {
    render(<AuditorView data={makeAuditorData()} />);
    expect(screen.getByText('Total Evaluations').parentElement).toHaveTextContent(/^150\s*Total Evaluations$/);
  });

  it('renders metrics count as 1', () => {
    render(<AuditorView data={makeAuditorData()} />);
    expect(screen.getByText('Metrics').parentElement).toHaveTextContent(/^1\s*Metrics$/);
  });

  it('shows All Metrics section', () => {
    render(<AuditorView data={makeAuditorData()} />);
    expect(screen.getByText('All Metrics')).toBeInTheDocument();
  });

  it('shows All Alerts section when alerts present', () => {
    render(<AuditorView data={makeAuditorData()} />);
    expect(screen.getByText('All Alerts')).toBeInTheDocument();
  });

  it('does not show alerts section when no alerts', () => {
    const data = { ...makeAuditorData(), alerts: [] };
    render(<AuditorView data={data} />);
    expect(screen.queryByText('All Alerts')).toBeNull();
  });

  it('renders computed-at timestamp', () => {
    render(<AuditorView data={makeAuditorData()} />);
    expect(screen.getByText('Computed At')).toBeInTheDocument();
  });
});

describe('ExecutiveView', () => {
  function makeExecutiveData(): ExecutiveViewType {
    return {
      role: 'executive',
      overallStatus: 'healthy',
      summary: { totalMetrics: 7, healthyMetrics: 6, warningMetrics: 1, criticalMetrics: 0, noDataMetrics: 0 },
      topIssues: [
        { name: 'hallucination', displayName: 'Hallucination Rate', status: 'warning', alertCount: 2 },
      ],
      metricStatuses: [
        { name: 'relevance', displayName: 'Relevance', status: 'healthy' },
        { name: 'hallucination', displayName: 'Hallucination Rate', status: 'warning' },
      ],
      alertCounts: { warning: 1, critical: 0, info: 0 },
    };
  }

  it('renders Executive Summary header', () => {
    render(<ExecutiveView data={makeExecutiveData()} />);
    expect(screen.getByText('Executive Summary')).toBeInTheDocument();
  });

  it('renders top issues when present', () => {
    render(<ExecutiveView data={makeExecutiveData()} />);
    expect(screen.getByText('Top Issues')).toBeInTheDocument();
    // Once in top issues, once in metric statuses
    expect(screen.getAllByText('Hallucination Rate')).toHaveLength(2);
  });

  it('renders metric statuses', () => {
    render(<ExecutiveView data={makeExecutiveData()} />);
    expect(screen.getByText('Metric Statuses')).toBeInTheDocument();
    expect(screen.getByText('Relevance')).toBeInTheDocument();
  });

  it('renders alert summary counts', () => {
    render(<ExecutiveView data={makeExecutiveData()} />);
    expect(screen.getByText('Alert Summary')).toBeInTheDocument();
  });

  it('renders SLA counts when provided', () => {
    const data = { ...makeExecutiveData(), slaCompliantCount: 3, slaTotalCount: 4 };
    render(<ExecutiveView data={data} />);
    expect(screen.getByText('3/4')).toBeInTheDocument();
    expect(screen.getByText('SLAs Met')).toBeInTheDocument();
  });

  it('shows plural alerts in top issues', () => {
    render(<ExecutiveView data={makeExecutiveData()} />);
    expect(screen.getByText(/2 alerts/)).toBeInTheDocument();
  });

  it('shows singular alert in top issues', () => {
    const data = {
      ...makeExecutiveData(),
      topIssues: [{ name: 'relevance', displayName: 'Relevance', status: 'warning', alertCount: 1 }],
    };
    render(<ExecutiveView data={data} />);
    expect(screen.getByText(/\b1 alert$/)).toBeInTheDocument();
  });
});

describe('OperatorView', () => {
  function makeOperatorData(): OperatorViewType {
    return {
      role: 'operator',
      overallStatus: 'warning',
      prioritizedAlerts: [makeAlert()],
      degradingTrends: [
        {
          metricName: 'relevance',
          trend: makeTrend({ direction: 'degrading', delta: -0.05, previousValue: 0.85, currentValue: 0.80, percentChange: -5.88 }),
        },
      ],
      alertingMetrics: [],
    };
  }

  it('renders "All Clear" when no alerts and no degrading trends', () => {
    const data = { ...makeOperatorData(), prioritizedAlerts: [], degradingTrends: [] };
    render(<OperatorView data={data} />);
    expect(screen.getByText('All Clear')).toBeInTheDocument();
    expect(screen.getByText('No active alerts or degrading trends.')).toBeInTheDocument();
  });

  it('renders prioritized alerts when present', () => {
    render(<OperatorView data={makeOperatorData()} />);
    expect(screen.getByText('Prioritized Alerts')).toBeInTheDocument();
    expect(screen.getByText('Relevance below threshold')).toBeInTheDocument();
  });

  it('renders degrading trends section when present', () => {
    render(<OperatorView data={makeOperatorData()} />);
    expect(screen.getByText('Degrading Trends')).toBeInTheDocument();
    expect(screen.getByText(/relevance/)).toBeInTheDocument();
  });

  it('renders alert count in header banner', () => {
    render(<OperatorView data={makeOperatorData()} />);
    expect(screen.getByText(/1 active alert/)).toBeInTheDocument();
  });

  it('renders plural in banner for multiple alerts', () => {
    const data = {
      ...makeOperatorData(),
      prioritizedAlerts: [
        makeAlert({ message: 'Alert 1' }),
        makeAlert({ message: 'Alert 2', severity: 'critical', metricName: 'faithfulness' }),
      ],
    };
    render(<OperatorView data={data} />);
    expect(screen.getByText(/2 active alerts/)).toBeInTheDocument();
  });

  it('does not show All Clear when only degrading trends present', () => {
    const data = { ...makeOperatorData(), prioritizedAlerts: [] };
    render(<OperatorView data={data} />);
    expect(screen.queryByText('All Clear')).toBeNull();
  });
});
