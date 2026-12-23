/**
 * ScoreBadge: labels, tooltip, and the colour band, which
 * adaptiveScoreColorBand() picks when a `calibration` prop is given.
 */

import { describe, it, expect } from 'vitest';
import { render, screen, within, cleanup } from '@testing-library/react';
import { ScoreBadge } from '../components/ScoreBadge.js';
import type { PercentileDistribution } from '../lib/quality-utils.js';
import { defined } from './support/defined.js';

function makeDistribution(overrides: Partial<PercentileDistribution> = {}): PercentileDistribution {
  return {
    p10: 0.30,
    p25: 0.48,
    p50: 0.60,
    p75: 0.72,
    p90: 0.83,
    ...overrides,
  };
}

function getBadgeLabel(container: HTMLElement): string {
  return container.querySelector('[aria-label]')?.getAttribute('aria-label') ?? '';
}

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

describe('ScoreBadge without calibration prop', () => {
  it('renders failing band for score 0.3 without calibration', () => {
    const { container } = render(<ScoreBadge score={0.3} metricName="relevance" />);
    expect(getBadgeLabel(container)).toMatch(/failing/i);
  });

  it('renders adequate band for score 0.75 without calibration (uniform baseline)', () => {
    // 0.75 >= 0.6 but < 0.8 → adequate on uniform scale
    const { container } = render(<ScoreBadge score={0.75} metricName="relevance" />);
    expect(getBadgeLabel(container)).toMatch(/adequate/i);
  });
});

describe('ScoreBadge with calibration prop', () => {
  it('accepts calibration prop as part of the component interface', () => {
    const calibration = { distribution: makeDistribution(), sampleSize: 250 };
    expect(() =>
      render(
        <ScoreBadge
          score={0.75}
          metricName="relevance"
          calibration={calibration}
        />
      )
    ).not.toThrow();
  });

  it('uses excellent/good band for score 0.75 when calibration shows it is above p75', () => {
    // Distribution where 0.75 > p75 (0.72) — empiricalCDF(0.75) > 0.75 → should be 'good' or 'excellent'
    // Without calibration: 0.75 → 'adequate' (uniform).
    // With calibration: should be 'good' or 'excellent' because 0.75 is above p75.
    const distribution = makeDistribution({ p75: 0.72, p90: 0.83 });
    const calibration = { distribution, sampleSize: 200 };

    const { container } = render(
      <ScoreBadge
        score={0.75}
        metricName="relevance"
        calibration={calibration}
      />
    );
    const label = getBadgeLabel(container);
    // Should be 'good' or 'excellent', NOT 'adequate' (which uniform gives)
    expect(label).toMatch(/excellent|good/i);
    expect(label).not.toMatch(/adequate/i);
  });

  it('aria-label differs from uniform when calibration shifts the band', () => {
    const distribution = makeDistribution({ p50: 0.6, p75: 0.72, p90: 0.83 });

    const { container: noCalContainer } = render(
      <ScoreBadge score={0.75} metricName="relevance" />
    );
    const uniformLabel = getBadgeLabel(noCalContainer);

    cleanup();

    const { container: withCalContainer } = render(
      <ScoreBadge
        score={0.75}
        metricName="relevance"
        calibration={{ distribution, sampleSize: 200 }}
      />
    );
    const adaptiveLabel = getBadgeLabel(withCalContainer);

    // With calibration, 0.75 is above p75 → band should be higher than uniform 'adequate'
    expect(adaptiveLabel).not.toBe(uniformLabel);
  });

  it('behaves same as no-calibration when sampleSize is below MIN_QUANTILE_SAMPLE_SIZE', () => {
    // sampleSize=50 < 100 → quantile falls back to uniform → same aria-label as no-cal
    const calibration = { distribution: makeDistribution(), sampleSize: 50 };

    const { container: withCalContainer } = render(
      <ScoreBadge
        score={0.95}
        metricName="relevance"
        calibration={calibration}
      />
    );
    const withCalLabel = getBadgeLabel(withCalContainer);

    cleanup();

    const { container: noCalContainer } = render(
      <ScoreBadge score={0.95} metricName="relevance" />
    );
    const noCalLabel = getBadgeLabel(noCalContainer);

    // Both should be 'excellent' (0.95 on uniform = excellent, and sampleSize fallback = same)
    expect(withCalLabel).toBe(noCalLabel);
  });

  it('renders same band with and without calibration when no calibration is provided', () => {
    const { container: noCalContainer } = render(
      <ScoreBadge score={0.85} metricName="relevance" />
    );
    const noCalLabel = getBadgeLabel(noCalContainer);

    cleanup();

    const { container: undefinedCalContainer } = render(
      <ScoreBadge
        score={0.85}
        metricName="relevance"
        calibration={undefined}
      />
    );
    const undefinedCalLabel = getBadgeLabel(undefinedCalContainer);

    expect(undefinedCalLabel).toBe(noCalLabel);
  });

  it('uses within() to scope queries to the rendered container', () => {
    // Scope assertion to this render's container only — avoids leaking between tests
    const calibration = { distribution: makeDistribution(), sampleSize: 150 };

    const { container } = render(
      <ScoreBadge
        score={0.75}
        metricName="relevance"
        calibration={calibration}
      />
    );

    // The badge should show a band label in aria-label
    const scope = within(container);
    const allLabeled = scope.getAllByRole('generic', { hidden: true });
    const labeled = allLabeled.filter(el => el.hasAttribute('aria-label'));
    expect(labeled.length).toBeGreaterThan(0);

    // The aria-label should show 'good' or 'excellent' (adaptive), not 'adequate' (uniform)
    const ariaLabel = defined(labeled[0]).getAttribute('aria-label') ?? '';
    expect(ariaLabel).toMatch(/excellent|good/i);
  });
});
