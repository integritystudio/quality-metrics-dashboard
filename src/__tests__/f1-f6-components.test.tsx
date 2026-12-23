import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { ScoreBadge } from '../components/ScoreBadge.js';
import { CQIHero } from '../components/CQIHero.js';
import { EvaluationTable, type EvalRow } from '../components/EvaluationTable.js';
import { CorrelationHeatmap } from '../components/CorrelationHeatmap.js';
import { KeyboardNavProvider, useShortcut, useKeyboardNav } from '../contexts/KeyboardNavContext.js';
import type { CompositeQualityIndex, CorrelationFeature } from '../types.js';
import { defined } from './support/defined.js';

describe('ScoreBadge', () => {
  it('renders null score as N/A with aria-label', () => {
    render(<ScoreBadge score={null} metricName="relevance" />);
    const badge = screen.getByLabelText('relevance: no data');
    expect(badge).toBeInTheDocument();
    expect(badge.textContent).toContain('N/A');
  });

  it('renders high score with excellent band', () => {
    render(<ScoreBadge score={0.95} metricName="relevance" direction="maximize" />);
    const badge = screen.getByLabelText(/Score: 0.95, excellent/);
    expect(badge).toBeInTheDocument();
    expect(badge.textContent).toContain('0.95');
  });

  it('renders minimize direction hint', () => {
    render(<ScoreBadge score={0.05} metricName="hallucination" direction="minimize" />);
    expect(screen.getByLabelText(/lower is better/)).toBeInTheDocument();
  });

  it('uses custom label when provided', () => {
    render(<ScoreBadge score={0.85} metricName="coherence" label="0.8500" />);
    const badge = screen.getByLabelText(/Score: 0.85/);
    expect(badge.textContent).toContain('0.8500');
  });

  it('renders failing band for low maximize score', () => {
    render(<ScoreBadge score={0.3} metricName="relevance" direction="maximize" />);
    expect(screen.getByLabelText(/failing/)).toBeInTheDocument();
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


function makeCQI(overrides: Partial<CompositeQualityIndex> = {}): CompositeQualityIndex {
  return {
    value: 0.82,
    featureVersion: '1.0',
    weights: { relevance: 0.2, coherence: 0.15, hallucination: 0.2 },
    contributions: [
      { metric: 'relevance', rawScore: 0.9, normalizedScore: 0.9, weight: 0.2, contribution: 0.18 },
      { metric: 'coherence', rawScore: 0.85, normalizedScore: 0.85, weight: 0.15, contribution: 0.1275 },
      { metric: 'hallucination', rawScore: 0.05, normalizedScore: 0.95, weight: 0.2, contribution: 0.19 },
    ],
    ...overrides,
  };
}

describe('CQIHero', () => {
  it('renders CQI value as percentage', () => {
    const { container } = render(<CQIHero cqi={makeCQI()} />);
    expect(container.textContent).toContain('82.0');
  });

  it('has correct region role and aria-label', () => {
    render(<CQIHero cqi={makeCQI()} />);
    const region = screen.getByRole('region');
    expect(region).toHaveAttribute('aria-label', 'Composite Quality Index: 82.0');
  });

  it('renders contribution segments with titles', () => {
    const cqi = makeCQI();
    const { container } = render(<CQIHero cqi={cqi} />);
    const segments = container.querySelectorAll('[title*="weight"]');
    expect(segments).toHaveLength(cqi.contributions.length);
  });

  it('renders screen reader table with caption', () => {
    const { container } = render(<CQIHero cqi={makeCQI()} />);
    const caption = container.querySelector('caption');
    expect(caption).toHaveTextContent('CQI Metric Breakdown');
  });

  it('handles empty contributions', () => {
    const { container } = render(<CQIHero cqi={makeCQI({ contributions: [] })} />);
    expect(container.textContent).toContain('82.0');
    expect(container.querySelectorAll('[title*="weight"]')).toHaveLength(0);
  });
});


function makeEvalRows(): EvalRow[] {
  return [
    { score: 0.95, label: 'excellent', explanation: 'Great output', evaluator: 'judge-1', timestamp: '2026-02-17T00:00:00Z' },
    { score: 0.5, label: 'partial', explanation: 'Needs work', evaluator: 'judge-1', timestamp: '2026-02-16T00:00:00Z' },
    { score: 0.1, label: 'hallucinated', explanation: 'Contains hallucination', evaluator: 'judge-2', timestamp: '2026-02-15T00:00:00Z' },
  ];
}

describe('EvaluationTable', () => {
  it('renders all evaluation rows', () => {
    const evaluations = makeEvalRows();
    const { container } = render(<EvaluationTable evaluations={evaluations} />);
    const rows = container.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(evaluations.length);
  });

  it('renders score values in table cells', () => {
    const { container } = render(<EvaluationTable evaluations={makeEvalRows()} />);
    expect(container.textContent).toContain('0.9500');
    expect(container.textContent).toContain('0.5000');
    expect(container.textContent).toContain('0.1000');
  });

  it('renders category filter buttons', () => {
    render(<EvaluationTable evaluations={makeEvalRows()} />);
    const buttons = screen.getAllByRole('button');
    const labels = buttons.map(b => b.textContent);
    expect(labels).toContain('Pass');
    expect(labels).toContain('Review');
    expect(labels).toContain('Fail');
  });

  it('filters rows when category button clicked', () => {
    const evaluations = makeEvalRows();
    const { container } = render(<EvaluationTable evaluations={evaluations} />);
    const failBtn = defined(screen.getAllByRole('button').find(b => b.textContent === 'Fail'));
    fireEvent.click(failBtn);
    const rows = container.querySelectorAll('tbody tr');
    expect(rows.length).toBeLessThan(evaluations.length);
  });

  it('renders empty state when no evaluations', () => {
    const { container } = render(<EvaluationTable evaluations={[]} />);
    expect(container.textContent).toContain('No evaluations match');
  });

  it('has sortable column headers with aria-sort', () => {
    const { container } = render(<EvaluationTable evaluations={makeEvalRows()} />);
    const sortableHeaders = container.querySelectorAll('th[aria-sort]');
    expect(sortableHeaders.length).toBeGreaterThan(0);
  });

  it('reports a clicked column\'s sort direction in aria-sort and its indicator', () => {
    const { container } = render(<EvaluationTable evaluations={makeEvalRows()} />);
    const header = defined([...container.querySelectorAll('th[aria-sort]')].find((th) => th.textContent.startsWith('Label')));
    expect(header.getAttribute('aria-sort')).toBe('none');

    const sortButton = within(header as HTMLElement).getByRole('button');
    fireEvent.click(sortButton);
    const first = header.getAttribute('aria-sort');
    fireEvent.click(sortButton);
    const second = header.getAttribute('aria-sort');

    expect([first, second].toSorted()).toEqual(['ascending', 'descending']);
    expect(header.textContent).toContain(second === 'ascending' ? '\u2191' : '\u2193');
  });

  it('renders expand toggle on each row', () => {
    const evaluations = makeEvalRows();
    render(<EvaluationTable evaluations={evaluations} />);
    const expandBtns = screen.getAllByLabelText('Expand row');
    expect(expandBtns).toHaveLength(evaluations.length);
  });

  it('expands row on click to show full detail', () => {
    const rows: EvalRow[] = [{
      score: 0.95,
      label: 'excellent',
      explanation: 'A very detailed explanation that should be fully visible when expanded',
      evaluator: 'judge-1',
      timestamp: '2026-02-17T00:00:00Z',
      evaluatorType: 'llm',
      traceId: 'abc-123',
      sessionId: 'sess-456',
    }];
    const { container } = render(<EvaluationTable evaluations={rows} />);
    const expandBtn = screen.getByLabelText('Expand row');
    fireEvent.click(expandBtn);
    expect(container.textContent).toContain('Evaluator Type');
    expect(container.textContent).toContain('llm');
    expect(container.textContent).toContain('abc-123');
    expect(container.textContent).toContain('sess-456');
  });

  it('collapses row on second click', () => {
    const rows: EvalRow[] = [{
      score: 0.95,
      label: 'excellent',
      explanation: 'Detail text',
      evaluatorType: 'llm',
      traceId: 'abc-123',
    }];
    const { container } = render(<EvaluationTable evaluations={rows} />);
    const expandBtn = screen.getByLabelText('Expand row');
    fireEvent.click(expandBtn);
    expect(container.textContent).toContain('Evaluator Type');
    const collapseBtn = screen.getByLabelText('Collapse row');
    fireEvent.click(collapseBtn);
    expect(container.textContent).not.toContain('Evaluator Type');
  });
});


function makeCorrelations(): { correlations: CorrelationFeature[]; metrics: string[] } {
  const metrics = ['relevance', 'coherence', 'hallucination'];
  const correlations: CorrelationFeature[] = [
    {
      metricA: 'relevance', metricB: 'coherence',
      pearsonR: 0.73, spearmanR: 0.7, effectSize: 0.5,
      pValue: 0.001, significant: true,
      lagHours: 0, isKnownToxicCombo: false,
      coOccurrenceRate: 0, causalConfidence: 'correlation',
      featureVersion: '3.0',
    },
    {
      metricA: 'relevance', metricB: 'hallucination',
      pearsonR: -0.85, spearmanR: -0.82, effectSize: 0.9,
      pValue: 0.0001, significant: true,
      lagHours: 1, isKnownToxicCombo: true,
      coOccurrenceRate: 0.6, causalConfidence: 'correlation',
      featureVersion: '3.0',
    },
    {
      metricA: 'coherence', metricB: 'hallucination',
      pearsonR: -0.45, spearmanR: -0.4, effectSize: 0.3,
      pValue: 0.05, significant: false,
      lagHours: 0, isKnownToxicCombo: false,
      coOccurrenceRate: 0, causalConfidence: 'correlation',
      featureVersion: '3.0',
    },
  ];
  return { correlations, metrics };
}

describe('CorrelationHeatmap', () => {
  it('renders table with correct role', () => {
    const { correlations, metrics } = makeCorrelations();
    const { container } = render(<CorrelationHeatmap correlations={correlations} metrics={metrics} />);
    expect(container.querySelector('[role="grid"]')).toBeInTheDocument();
  });

  it('renders column headers', () => {
    const { correlations, metrics } = makeCorrelations();
    const { container } = render(<CorrelationHeatmap correlations={correlations} metrics={metrics} />);
    const headers = container.querySelectorAll('[role="columnheader"]');
    expect(headers).toHaveLength(metrics.length);
  });

  it('renders diagonal cells as 1.00', () => {
    const { correlations, metrics } = makeCorrelations();
    const { container } = render(<CorrelationHeatmap correlations={correlations} metrics={metrics} />);
    // Diagonal cells have aria-label like "relevance vs relevance: 1.00"
    const allCells = container.querySelectorAll('[role="gridcell"]');
    let diagCount = 0;
    allCells.forEach(cell => {
      if (cell.textContent === '1.00') diagCount++;
    });
    expect(diagCount).toBe(metrics.length);
  });

  it('renders off-diagonal correlation values', () => {
    const { correlations, metrics } = makeCorrelations();
    const { container } = render(<CorrelationHeatmap correlations={correlations} metrics={metrics} />);
    expect(container.textContent).toContain('0.73');
    expect(container.textContent).toContain('-0.85');
  });

  it('renders cells with aria-labels', () => {
    const { correlations, metrics } = makeCorrelations();
    const { container } = render(<CorrelationHeatmap correlations={correlations} metrics={metrics} />);
    const cell = container.querySelector('[aria-label*="relevance vs coherence"]');
    expect(cell).toBeInTheDocument();
  });

  it('applies toxic border styling', () => {
    const { correlations, metrics } = makeCorrelations();
    const { container } = render(<CorrelationHeatmap correlations={correlations} metrics={metrics} />);
    const toxicCells = container.querySelectorAll('[data-toxic="true"]');
    expect(toxicCells.length).toBeGreaterThanOrEqual(2);
  });
});


function ShortcutConsumer({ shortcutKey, desc }: { shortcutKey: string; desc: string }) {
  const action = vi.fn();
  useShortcut(shortcutKey, desc, 'test', action);
  return <div data-testid="consumer">{desc}</div>;
}

const SHORTCUTS = [
  { shortcutKey: 'h', desc: 'Go home' },
  { shortcutKey: 's', desc: 'Search' },
  { shortcutKey: '?', desc: 'Help' },
];

describe('KeyboardNavProvider', () => {
  it('renders children without infinite loop', () => {
    const { getByTestId } = render(
      <KeyboardNavProvider>
        <ShortcutConsumer shortcutKey="h" desc="Go home" />
      </KeyboardNavProvider>,
    );
    expect(getByTestId('consumer')).toBeInTheDocument();
  });

  it('registers multiple shortcuts without loop', () => {
    const { getAllByTestId } = render(
      <KeyboardNavProvider>
        {SHORTCUTS.map(({ shortcutKey, desc }) => <ShortcutConsumer key={shortcutKey} shortcutKey={shortcutKey} desc={desc} />)}
      </KeyboardNavProvider>,
    );
    expect(getAllByTestId('consumer')).toHaveLength(SHORTCUTS.length);
  });

  it('useKeyboardNav throws outside provider', () => {
    function Orphan() {
      useKeyboardNav();
      return null;
    }
    expect(() => render(<Orphan />)).toThrow('useKeyboardNav must be used within KeyboardNavProvider');
  });

  it('fires shortcut action on keydown', () => {
    const action = vi.fn();
    function ActionConsumer() {
      useShortcut('x', 'Test action', 'test', action);
      return null;
    }
    render(
      <KeyboardNavProvider>
        <ActionConsumer />
      </KeyboardNavProvider>,
    );
    act(() => {
      fireEvent.keyDown(document, { key: 'x' });
    });
    expect(action).toHaveBeenCalledOnce();
  });

  it('toggles overlay on ? key', () => {
    function OverlayReader() {
      const { overlayOpen } = useKeyboardNav();
      return <div data-testid="overlay">{overlayOpen ? 'open' : 'closed'}</div>;
    }
    render(
      <KeyboardNavProvider>
        <OverlayReader />
      </KeyboardNavProvider>,
    );
    expect(screen.getByTestId('overlay').textContent).toBe('closed');
    act(() => {
      fireEvent.keyDown(document, { key: '?' });
    });
    expect(screen.getByTestId('overlay').textContent).toBe('open');
  });
});
