import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ScoreBadge } from '../components/ScoreBadge.js';
import { CQIHero } from '../components/CQIHero.js';
import { EvaluationTable, type EvalRow } from '../components/EvaluationTable.js';
import { CorrelationHeatmap } from '../components/CorrelationHeatmap.js';
import type { CorrelationFeature } from '../types.js';
import { makeCQI } from './support/fixtures.js';

describe('ScoreBadge', () => {
  it('renders null score as N/A with aria-label', () => {
    render(<ScoreBadge score={null} metricName="relevance" />);
    const badge = screen.getByLabelText('relevance: no data');
    expect(badge).toHaveTextContent('N/A');
  });

  it('renders high score with excellent band', () => {
    render(<ScoreBadge score={0.95} metricName="relevance" />);
    const badge = screen.getByLabelText(/Score: 0.95, excellent/);
    expect(badge).toHaveTextContent('0.95');
  });

  it('renders minimize direction hint', () => {
    render(<ScoreBadge score={0.05} metricName="hallucination" direction="minimize" />);
    expect(screen.getByLabelText(/lower is better/)).toBeInTheDocument();
  });

  it('uses custom label when provided', () => {
    render(<ScoreBadge score={0.85} metricName="coherence" label="0.8500" />);
    const badge = screen.getByLabelText(/Score: 0.85/);
    expect(badge).toHaveTextContent('0.8500');
  });

  it('renders tooltip content when tooltip props provided', () => {
    render(
      <ScoreBadge
        score={0.85}
        metricName="relevance"
        evaluator="gpt-4o"
        evaluatorType="llm"
        explanation="This response is highly relevant to the query."
      />
    );
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('gpt-4o');
    expect(tooltip).toHaveTextContent('llm');
    expect(tooltip).toHaveTextContent('This response is highly relevant');
  });

  it('does not render tooltip without tooltip props', () => {
    render(<ScoreBadge score={0.85} metricName="relevance" />);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders "View full explanation" link with traceId', () => {
    render(<ScoreBadge score={0.85} metricName="relevance" traceId="trace-abc-123" />);
    expect(screen.getByRole('link', { name: /View full explanation/ }))
      .toHaveAttribute('href', '/evaluations/trace/trace-abc-123');
  });
});

describe('CQIHero', () => {
  it('renders CQI value as percentage in a labelled region', () => {
    render(<CQIHero cqi={makeCQI()} />);
    expect(screen.getByRole('region', { name: 'Composite Quality Index: 82.0' })).toHaveTextContent('82.0');
  });

  it('renders contribution segments with titles', () => {
    const contributions = [
      { metric: 'relevance', rawScore: 0.9, normalizedScore: 0.9, weight: 0.2, contribution: 0.18 },
      { metric: 'hallucination', rawScore: 0.05, normalizedScore: 0.95, weight: 0.2, contribution: 0.19 },
    ];
    render(<CQIHero cqi={makeCQI({ contributions })} />);
    expect(screen.getAllByTitle(/weight/)).toHaveLength(contributions.length);
  });

  it('renders screen reader table with caption', () => {
    render(<CQIHero cqi={makeCQI()} />);
    expect(screen.getByRole('table', { name: 'CQI Metric Breakdown' })).toBeInTheDocument();
  });

  it('handles empty contributions', () => {
    const { container } = render(<CQIHero cqi={makeCQI({ contributions: [] })} />);
    expect(container).toHaveTextContent('82.0');
    expect(screen.queryAllByTitle(/weight/)).toHaveLength(0);
  });
});

const EVAL_ROWS: EvalRow[] = [
  { score: 0.95, label: 'excellent', explanation: 'Great output', evaluator: 'judge-1', timestamp: '2026-02-17T00:00:00Z' },
  { score: 0.5, label: 'partial', explanation: 'Needs work', evaluator: 'judge-1', timestamp: '2026-02-16T00:00:00Z' },
  { score: 0.1, label: 'hallucinated', explanation: 'Contains hallucination', evaluator: 'judge-2', timestamp: '2026-02-15T00:00:00Z' },
];
const DETAIL_ROW: EvalRow = { score: 0.95, evaluatorType: 'llm', traceId: 'abc-123', sessionId: 'sess-456' };

describe('EvaluationTable', () => {
  it('renders every evaluation as a row with an expand toggle', () => {
    const { container } = render(<EvaluationTable evaluations={EVAL_ROWS} />);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(EVAL_ROWS.length);
    expect(screen.getAllByLabelText('Expand row')).toHaveLength(EVAL_ROWS.length);
  });

  it('renders score values in table cells', () => {
    const { container } = render(<EvaluationTable evaluations={EVAL_ROWS} />);
    expect(container).toHaveTextContent('0.9500');
    expect(container).toHaveTextContent('0.5000');
    expect(container).toHaveTextContent('0.1000');
  });

  it.each(['Pass', 'Review', 'Fail'])('renders the %s category filter button', (name) => {
    render(<EvaluationTable evaluations={EVAL_ROWS} />);
    expect(screen.getByRole('button', { name })).toBeInTheDocument();
  });

  it('keeps only the matching rows when a category button is clicked', () => {
    render(<EvaluationTable evaluations={EVAL_ROWS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Fail' }));
    expect(screen.getAllByLabelText('Expand row')).toHaveLength(1);
    expect(screen.getByText('hallucinated')).toBeInTheDocument();
  });

  it('renders empty state when no evaluations', () => {
    render(<EvaluationTable evaluations={[]} />);
    expect(screen.getByText(/No evaluations match/)).toBeInTheDocument();
  });

  it('reports a clicked column\'s sort direction in aria-sort and its indicator', () => {
    render(<EvaluationTable evaluations={EVAL_ROWS} />);
    const header = screen.getByRole('columnheader', { name: /^Label/ });
    const sortButton = within(header).getByRole('button');
    expect(header).toHaveAttribute('aria-sort', 'none');

    fireEvent.click(sortButton);
    expect(header).toHaveAttribute('aria-sort', 'ascending');
    expect(header).toHaveTextContent('\u2191');

    fireEvent.click(sortButton);
    expect(header).toHaveAttribute('aria-sort', 'descending');
    expect(header).toHaveTextContent('\u2193');
  });

  it('expands a row to show full detail and collapses it again', () => {
    const { container } = render(<EvaluationTable evaluations={[DETAIL_ROW]} />);
    expect(container).not.toHaveTextContent('Evaluator Type');

    fireEvent.click(screen.getByLabelText('Expand row'));
    expect(container).toHaveTextContent(/Evaluator Type:?\s*llm/);
    expect(container).toHaveTextContent('abc-123');
    expect(container).toHaveTextContent('sess-456');

    fireEvent.click(screen.getByLabelText('Collapse row'));
    expect(container).not.toHaveTextContent('Evaluator Type');
  });
});

function makeCorrelation(metricA: string, metricB: string, overrides: Partial<CorrelationFeature>): CorrelationFeature {
  return {
    metricA,
    metricB,
    pearsonR: 0,
    spearmanR: 0,
    effectSize: 0,
    pValue: 0.05,
    significant: false,
    lagHours: 0,
    isKnownToxicCombo: false,
    coOccurrenceRate: 0,
    causalConfidence: 'correlation',
    featureVersion: '3.0',
    ...overrides,
  };
}

const METRICS = ['relevance', 'coherence', 'hallucination'];
const CORRELATIONS = [
  makeCorrelation('relevance', 'coherence', { pearsonR: 0.73 }),
  makeCorrelation('relevance', 'hallucination', { pearsonR: -0.85, isKnownToxicCombo: true }),
  makeCorrelation('coherence', 'hallucination', { pearsonR: -0.45 }),
];

function renderHeatmap() {
  return render(<CorrelationHeatmap correlations={CORRELATIONS} metrics={METRICS} />);
}

describe('CorrelationHeatmap', () => {
  it('renders a labelled grid with a column header per metric', () => {
    renderHeatmap();
    expect(screen.getByRole('grid', { name: 'Metric correlation matrix' })).toBeInTheDocument();
    expect(screen.getAllByRole('columnheader')).toHaveLength(METRICS.length);
  });

  it('renders diagonal cells as 1.00', () => {
    renderHeatmap();
    for (const metric of METRICS) {
      expect(screen.getByRole('gridcell', { name: `${metric} vs ${metric}: 1.00` })).toHaveTextContent('1.00');
    }
  });

  it.each([
    { pair: 'relevance vs coherence', value: '0.73' },
    { pair: 'relevance vs hallucination', value: '-0.85' },
  ])('renders and labels the $pair cell', ({ pair, value }) => {
    renderHeatmap();
    expect(screen.getByRole('gridcell', { name: `${pair}: ${value}` })).toHaveTextContent(value);
  });

  it('marks both mirrored cells of a toxic pair', () => {
    const { container } = renderHeatmap();
    expect(container.querySelectorAll('[data-toxic="true"]')).toHaveLength(2);
  });
});
