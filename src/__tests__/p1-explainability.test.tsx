import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ScoreBadge } from '../components/ScoreBadge.js';
import { ChainOfThoughtPanel } from '../components/ChainOfThoughtPanel.js';
import { AlertList } from '../components/AlertList.js';
import { EvaluationDetailPage } from '../pages/EvaluationDetailPage.js';
import { routes } from '../lib/routes.js';
import type { TraceEvaluationsResponse, WireEvaluation } from './support/api-responses.js';
import { TEST_ACCESS_TOKEN, expectBearerToken, stubFetch } from './support/query-harness.js';
import { PAGE_SHELL_SKELETON_SELECTOR, renderPage, stubPendingFetch } from './support/page-harness.js';
import { defined } from './support/defined.js';
import { EVAL_NANOS, makeAlert, makeEvaluation } from './support/fixtures.js';

vi.mock('../contexts/AuthContext.js', () => ({
  useAuth: () => ({ getAccessToken: () => Promise.resolve(TEST_ACCESS_TOKEN) }),
}));

describe('ScoreBadge tooltip', () => {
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

describe('AlertList compound alerts', () => {
  const HINTS = ['Review prompt templates', 'Check model configuration', 'Audit training data'];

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

const TRACE_ID = 'trace-123';
const RELEVANCE_EXPLANATION = 'Highly relevant response';
const COHERENCE_EXPLANATION = 'Mostly coherent';

function makeWireEvaluation(evaluationName: string, explanation: string): WireEvaluation {
  return { ...makeEvaluation({ evaluationName, explanation, traceId: TRACE_ID }), timestamp: String(EVAL_NANOS) };
}

const WIRE_EVALUATIONS = [
  makeWireEvaluation('relevance', RELEVANCE_EXPLANATION),
  makeWireEvaluation('coherence', COHERENCE_EXPLANATION),
];

/** Mount the page at `path` under the real query stack and a memory router. */
function renderDetailPage(
  evaluations: TraceEvaluationsResponse['evaluations'] = WIRE_EVALUATIONS,
  path = routes.evaluationDetail(TRACE_ID),
) {
  const fetchSpy = stubFetch({ evaluations } satisfies TraceEvaluationsResponse);
  renderPage(<EvaluationDetailPage traceId={TRACE_ID} />, path);
  return fetchSpy;
}

describe('EvaluationDetailPage', () => {
  it('fetches the trace evaluations endpoint with the bearer token', async () => {
    const fetchSpy = renderDetailPage();
    await screen.findByRole('heading', { name: 'Trace Evaluations' });
    const [url, init] = defined(fetchSpy.mock.calls[0]);
    expect(url).toBe(`/api/evaluations/trace/${TRACE_ID}`);
    expectBearerToken(init);
  });

  it('renders a card per evaluation when data is available', async () => {
    renderDetailPage();
    await screen.findByRole('heading', { name: 'Trace Evaluations' });
    for (const text of [TRACE_ID, 'relevance', 'coherence']) {
      expect(document.body).toHaveTextContent(text);
    }
    expect(screen.getByText(RELEVANCE_EXPLANATION)).toBeInTheDocument();
    expect(screen.getByText(COHERENCE_EXPLANATION)).toBeInTheDocument();
  });

  it('filters by metric query param', async () => {
    renderDetailPage(WIRE_EVALUATIONS, routes.evaluationDetail(TRACE_ID, 'relevance'));
    await screen.findByRole('heading', { name: 'relevance Evaluations' });
    expect(screen.getByRole('link', { name: 'View all evaluations' }))
      .toHaveAttribute('href', routes.evaluationDetail(TRACE_ID));
    expect(screen.getByText(RELEVANCE_EXPLANATION)).toBeInTheDocument();
    expect(screen.queryByText(COHERENCE_EXPLANATION)).not.toBeInTheDocument();
  });

  it('renders loading state', () => {
    stubPendingFetch();
    const { container } = renderPage(<EvaluationDetailPage traceId={TRACE_ID} />, routes.evaluationDetail(TRACE_ID));
    expect(container.querySelector(PAGE_SHELL_SKELETON_SELECTOR)).toBeInTheDocument();
  });

  it('renders empty state when no evaluations', async () => {
    renderDetailPage([]);
    await screen.findByText('No Evaluations Found');
    expect(screen.getByText(/may not have been synced yet/)).toBeInTheDocument();
  });
});
