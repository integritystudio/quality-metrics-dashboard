import type { SortBy } from './query-schemas.js';

/**
 * Filtering, sorting and paging of `GET /api/metrics/:name/evaluations`, shared by the Worker
 * (over the rows the KV sync wrote) and the dev API server. Worker-safe: types only.
 */

/** What paging reads of a row; KV rows are not validated, so nothing is assumed of the values. */
type PageableRow = { score?: unknown; unscored?: unknown; label?: unknown };

export type EvaluationPageQuery = { limit: number; offset: number; sortBy: SortBy; scoreLabel?: string | undefined };

export type EvaluationPage<T> = { rows: T[]; total: number; limit: number; offset: number; hasMore: boolean };

/** The row's score, or null: an unscored row is stored with `score: 0` and `unscored: true`. */
function scoreOf({ score, unscored }: PageableRow): number | null {
  return typeof score === 'number' && unscored !== true ? score : null;
}

/** Orders by score, `direction` 1 for lowest first; a row without a score goes last either way. */
function byScore(direction: 1 | -1): (a: PageableRow, b: PageableRow) => number {
  return (a, b) => {
    const aScore = scoreOf(a);
    const bScore = scoreOf(b);
    if (aScore === null || bScore === null) return Number(aScore === null) - Number(bScore === null);
    return direction * (aScore - bScore);
  };
}

/** One page of `rows`, which must arrive newest first: `timestamp_desc` keeps their order. */
export function pageEvaluationRows<T extends PageableRow>(
  rows: readonly T[],
  { limit, offset, sortBy, scoreLabel }: EvaluationPageQuery,
): EvaluationPage<T> {
  const matching = scoreLabel ? rows.filter((row) => row.label === scoreLabel) : rows;
  const sorted = sortBy === 'timestamp_desc' ? matching : matching.toSorted(byScore(sortBy === 'score_asc' ? 1 : -1));
  const total = sorted.length;
  return { rows: sorted.slice(offset, offset + limit), total, limit, offset, hasMore: offset + limit < total };
}
