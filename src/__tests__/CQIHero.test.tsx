import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CQIHero } from '../components/CQIHero.js';
import { makeCQI } from './support/fixtures.js';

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
