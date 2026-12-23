import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { EvaluationTable, type EvalRow } from '../components/EvaluationTable.js';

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
