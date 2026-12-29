import { finishDegradationSignals } from '../parent/qfe-backtest.js';
import { getQualityMetric } from '../parent/quality-metrics.js';
import { loadEvaluationsByMetric } from '../data-loader.js';
import { LIVE_WINDOW_MS, PERIOD_MS } from '../../lib/constants.js';
import { summarizeQualityLive } from '../../lib/quality-live.js';
import { PeriodQuery } from '../../lib/query-schemas.js';
import { validQuery, createRouter } from '../route-errors.js';
import { statelessDegradation, trendEntry } from '../aggregates/evaluation-entries.js';
import { newestFirst } from '../aggregates/evaluation-rows.js';

export const qualityRoutes = createRouter();

/**
 * GET /api/quality/live
 * Returns latest quality evaluation results from today's evaluations.
 * Response: { metrics, sessionCount, lastUpdated }
 */
qualityRoutes.get('/quality/live', async (c) => {
  const now = new Date();
  const start = new Date(now.getTime() - LIVE_WINDOW_MS);

  const evaluationsByMetric = await loadEvaluationsByMetric(
    start.toISOString(),
    now.toISOString(),
  );

  const sortedByMetric = [...evaluationsByMetric].map(([name, evals]) => [
    name,
    evals
      .toSorted(newestFirst)
      .map((ev) => ({ score: ev.scoreValue, evaluatorType: ev.evaluatorType, timestamp: ev.timestamp, traceId: ev.traceId })),
  ] as const);

  return c.json(summarizeQualityLive(sortedByMetric, now));
});

/**
 * GET /api/degradation-signals
 * Returns per-metric EWMA degradation signals computed from local evaluation data.
 * Mirrors the KV-backed worker route for use in local dev.
 *
 * Query params:
 *   period: '24h' | '7d' | '30d' | '90d' (default: '7d')
 */
qualityRoutes.get('/degradation-signals', validQuery(PeriodQuery), async (c) => {
  const { period } = c.req.valid('query');

  const now = new Date();
  const window = { startDate: new Date(now.getTime() - PERIOD_MS[period]).toISOString(), endDate: now.toISOString() };
  const evaluationsByMetric = await loadEvaluationsByMetric(window.startDate, window.endDate);

  // The sync's own steps, so both paths judge a metric on the same scores.
  const prepared = [...evaluationsByMetric].flatMap(([name, evaluations]) => {
    const config = getQualityMetric(name);
    const input = config && trendEntry({ name, period }, evaluations, config, now).degradation;
    return input ? [input] : [];
  });
  const reports = finishDegradationSignals(prepared, statelessDegradation(), window);

  return c.json({ period, reports, computedAt: now.toISOString() });
});
