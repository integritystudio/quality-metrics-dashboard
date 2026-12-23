import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CorrelationHeatmap } from '../components/CorrelationHeatmap.js';
import type { CorrelationFeature } from '../types.js';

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
