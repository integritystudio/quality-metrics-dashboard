import { describe, it, expect, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { EvaluationDetailPage } from '../pages/EvaluationDetailPage.js';
import { routes } from '../lib/routes.js';
import type { TraceEvaluationsResponse, WireEvaluation } from './support/api-responses.js';
import { TEST_ACCESS_TOKEN, expectBearerToken, stubFetch } from './support/query-harness.js';
import { PAGE_SHELL_SKELETON_SELECTOR, renderPage, stubPendingFetch } from './support/page-harness.js';
import { defined } from './support/defined.js';
import { EVAL_NANOS, makeEvaluation } from './support/fixtures.js';

vi.mock('../contexts/AuthContext.js', () => ({
  useAuth: () => ({ getAccessToken: () => Promise.resolve(TEST_ACCESS_TOKEN) }),
}));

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
