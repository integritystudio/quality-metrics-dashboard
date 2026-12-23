import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StatusBadge, TrendIndicator, ConfidenceBadge } from '../components/Indicators.js';
import { HealthOverview } from '../components/HealthOverview.js';
import { AlertList } from '../components/AlertList.js';
import { SLATable } from '../components/SLATable.js';
import { ChainOfThoughtPanel } from '../components/ChainOfThoughtPanel.js';
import type { QualityDashboardSummary, SLAComplianceResult, ConfidenceIndicator } from '../types.js';
import { makeAlert, makeMetricResult, makeTrend } from './support/fixtures.js';
import { TIME_MS } from '../lib/constants.js';

function makeDashboard(overrides: Partial<QualityDashboardSummary> = {}): QualityDashboardSummary {
  return {
    overallStatus: 'healthy',
    metrics: [],
    alerts: [],
    summary: {
      totalMetrics: 7,
      healthyMetrics: 5,
      warningMetrics: 1,
      criticalMetrics: 1,
      noDataMetrics: 0,
    },
    timestamp: '2026-02-10T00:00:00Z',
    ...overrides,
  };
}

function makeSLA(overrides: Partial<SLAComplianceResult> = {}): SLAComplianceResult {
  return {
    sla: { metric: 'relevance', aggregation: 'avg', target: 0.8, direction: 'above' },
    compliant: true,
    status: 'compliant',
    actualValue: 0.9,
    gap: 0.1,
    marginPercent: 12.5,
    ...overrides,
  };
}

describe('StatusBadge', () => {
  it.each(['healthy', 'critical', 'no_data'])('renders %s status', (status) => {
    render(<StatusBadge status={status} />);
    expect(screen.getByLabelText(`Status: ${status}`)).toHaveTextContent(status);
  });
});

describe('TrendIndicator', () => {
  it('renders nothing when trend is undefined', () => {
    const { container } = render(<TrendIndicator trend={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    { direction: 'improving', percentChange: 5.3, text: '+5.3%' },
    { direction: 'degrading', percentChange: -3.1, text: '-3.1%' },
  ] as const)('renders $direction trend as $text', ({ direction, percentChange, text }) => {
    render(<TrendIndicator trend={makeTrend({ direction, percentChange })} />);
    expect(screen.getByLabelText(new RegExp(direction))).toHaveTextContent(text);
  });

  it('shows low sample warning indicator', () => {
    render(<TrendIndicator trend={makeTrend({ lowSampleWarning: true })} />);
    expect(screen.getByText('*')).toBeInTheDocument();
  });
});

describe('ConfidenceBadge', () => {
  it('renders nothing when confidence is undefined', () => {
    const { container } = render(<ConfidenceBadge confidence={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders high confidence', () => {
    const confidence: ConfidenceIndicator = {
      level: 'high',
      sampleCount: 100,
      scoreStdDev: 0.1,
      evaluatorCount: 1,
      evaluatorAgreement: null,
    };
    render(<ConfidenceBadge confidence={confidence} />);
    expect(screen.getByLabelText('Confidence: high')).toBeInTheDocument();
  });
});

describe('HealthOverview', () => {
  it.each([
    { overallStatus: 'healthy', message: 'All metrics within thresholds' },
    { overallStatus: 'warning', message: 'Some metrics need attention' },
    { overallStatus: 'critical', message: 'Critical issues detected' },
    { overallStatus: 'no_data', message: 'No evaluation data available' },
  ] as const)('renders $overallStatus banner text', ({ overallStatus, message }) => {
    render(<HealthOverview dashboard={makeDashboard({ overallStatus })} />);
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it('renders summary counts', () => {
    const dash = makeDashboard({
      summary: { totalMetrics: 7, healthyMetrics: 3, warningMetrics: 2, criticalMetrics: 1, noDataMetrics: 1 },
    });
    const { container } = render(<HealthOverview dashboard={dash} />);
    const counts = [...container.querySelectorAll('.summary-count')].map((cell) => cell.textContent);
    expect(counts).toEqual(['7Total', '3Healthy', '2Warning', '1Critical']);
  });

  it.each([
    { sampleCount: 500, hours: 1, rate: '500/hr' },
    { sampleCount: 1500, hours: 1, rate: '1.5K/hr' },
    { sampleCount: 12, hours: 24, rate: '12/day' },
  ])('shows $sampleCount evaluations over $hours h as $rate', ({ sampleCount, hours, rate }) => {
    const start = new Date('2026-02-10T00:00:00Z');
    const end = new Date(start.getTime() + hours * TIME_MS.HOUR);
    const metric = makeMetricResult({ sampleCount, period: { start: start.toISOString(), end: end.toISOString() } });
    render(<HealthOverview dashboard={makeDashboard({ metrics: [metric] })} />);
    expect(screen.getByText(rate)).toBeInTheDocument();
  });
});

describe('AlertList', () => {
  const HINTS = ['Review prompt templates', 'Check model configuration', 'Audit training data'];

  it('renders nothing for empty alerts', () => {
    const { container } = render(<AlertList alerts={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('sorts alerts by severity (critical first)', () => {
    const alerts = [
      makeAlert({ severity: 'info', message: 'info alert' }),
      makeAlert({ severity: 'critical', message: 'critical alert' }),
      makeAlert({ severity: 'warning', message: 'warning alert' }),
    ];
    render(<AlertList alerts={alerts} />);
    const items = screen.getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('critical alert');
    expect(items[1]).toHaveTextContent('warning alert');
    expect(items[2]).toHaveTextContent('info alert');
  });

  it('renders aggregation and threshold metadata', () => {
    const alerts = [makeAlert({ aggregation: 'p50', actualValue: 0.45, threshold: 0.7 })];
    render(<AlertList alerts={alerts} />);
    expect(screen.getByText('p50 = 0.4500 (threshold: 0.7000)')).toBeInTheDocument();
  });

  it('renders every remediation hint of a compound alert', () => {
    render(<AlertList alerts={[makeAlert({ isCompound: true, remediationHints: HINTS })]} />);
    for (const hint of HINTS) {
      expect(screen.getByText(hint)).toBeInTheDocument();
    }
  });

  it('renders only the first remediation hint of a simple alert', () => {
    render(<AlertList alerts={[makeAlert({ remediationHints: HINTS })]} />);
    expect(screen.getByRole('listitem')).toHaveTextContent(/Hint: Review prompt templates$/);
  });

  it('renders related metric links for compound alerts', () => {
    const relatedMetrics = ['relevance', 'hallucination', 'coherence'];
    render(<AlertList alerts={[makeAlert({ isCompound: true, relatedMetrics })]} />);
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href')))
      .toEqual(['/metrics/relevance', '/metrics/hallucination', '/metrics/coherence']);
  });
});

describe('SLATable', () => {
  it('renders nothing for empty SLAs', () => {
    const { container } = render(<SLATable slas={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders metric, target, actual value and gap', () => {
    const { container } = render(<SLATable slas={[makeSLA()]} />);
    const [metric, target, actual, gap] = container.querySelectorAll('td');
    expect(metric).toHaveTextContent('relevance (avg)');
    expect(target).toHaveTextContent('>= 0.8000');
    expect(actual).toHaveTextContent('0.9000');
    expect(gap).toHaveTextContent('+0.1000');
  });

  it('renders N/A for null actual value', () => {
    const slas = [makeSLA({ actualValue: null, gap: null, status: 'no_data', compliant: false })];
    render(<SLATable slas={slas} />);
    expect(screen.getByText('N/A')).toBeInTheDocument();
  });

  it.each([
    { name: 'a non-compliant gap as critical', compliant: false, gap: -0.1, text: '-0.1000', status: 'critical' },
    { name: 'a compliant gap as healthy', compliant: true, gap: 0.05, text: '+0.0500', status: 'healthy' },
    { name: 'a non-compliant row with no gap as healthy', compliant: false, gap: null, text: '-', status: 'healthy' },
  ])('marks $name', ({ compliant, gap, text, status }) => {
    const { container } = render(<SLATable slas={[makeSLA({ compliant, gap })]} />);
    const gapCell = container.querySelector('.sla-gap-cell');
    expect(gapCell).toHaveTextContent(text);
    expect(gapCell).toHaveAttribute('data-status', status);
  });
});

describe('ChainOfThoughtPanel', () => {
  it('renders explanation in an open details element', () => {
    render(<ChainOfThoughtPanel explanation="The model output is coherent and well-structured." />);
    expect(screen.getByText(/The model output is coherent/).closest('details')).toHaveAttribute('open');
  });

  it('renders evaluator inline without expandable config', () => {
    const { container } = render(<ChainOfThoughtPanel evaluator="claude-3.5-sonnet" />);
    expect(container.querySelector('details')).not.toBeInTheDocument();
    expect(container).toHaveTextContent('claude-3.5-sonnet');
  });

  it('renders fallback when no data available', () => {
    render(<ChainOfThoughtPanel />);
    expect(screen.getByText(/No chain-of-thought data available/)).toBeInTheDocument();
  });
});
