import { z } from 'zod';
import { subMilliseconds } from 'date-fns';
import { loadEvaluationsForMetric } from '../data-loader.js';
import { jsonSafe } from '../api-constants.js';
import { PeriodSchema, PERIOD_MS, DEFAULT_TOP_N, MAX_TOP_N, DEFAULT_BUCKET_COUNT, MAX_BUCKET_COUNT, computePeriodDates } from '../../lib/constants.js';
import { pageEvaluationRows } from '../../lib/evaluation-page.js';
import { LimitSchema, OffsetSchema, SortBySchema } from '../../lib/query-schemas.js';
import { WidePeriodQuery, blankAsAbsent, validQuery, createRouter, resolveMetric } from '../route-errors.js';
import { projectEvaluationRow } from '../aggregates/evaluation-rows.js';
import { computeMetricDetailView, previousWindow } from '../aggregates/metric-detail.js';

const TopNSchema = z.coerce.number().int().min(1).max(MAX_TOP_N).default(DEFAULT_TOP_N);
const BucketCountSchema = z.coerce.number().int().min(2).max(MAX_BUCKET_COUNT).default(DEFAULT_BUCKET_COUNT);
const ScoreLabelSchema = z.string().optional();

const MetricDetailQuery = WidePeriodQuery.extend({ topN: TopNSchema, bucketCount: BucketCountSchema });
const MetricEvaluationsQuery = z.object({
  period: PeriodSchema,
  limit: LimitSchema,
  offset: OffsetSchema,
  sortBy: SortBySchema,
  scoreLabel: blankAsAbsent(ScoreLabelSchema),
});

export const metricsRoutes = createRouter();

metricsRoutes.get('/metrics/:name', validQuery(MetricDetailQuery), async (c) => {
  const metric = resolveMetric(c, c.req.param('name'));
  if (metric instanceof Response) return metric;
  const { name, config } = metric;

  const { period, topN, bucketCount } = c.req.valid('query');

  const now = new Date();
  const start = subMilliseconds(now, PERIOD_MS[period]);
  const previous = previousWindow(period, now);

  const [evaluations, prevEvaluations] = await Promise.all([
    loadEvaluationsForMetric(name, start.toISOString(), now.toISOString()),
    loadEvaluationsForMetric(name, previous.start.toISOString(), previous.end.toISOString()),
  ]);

  return c.json(jsonSafe(computeMetricDetailView(evaluations, prevEvaluations, config, { period, topN, bucketCount })));
});

metricsRoutes.get('/metrics/:name/evaluations', validQuery(MetricEvaluationsQuery), async (c) => {
  const metric = resolveMetric(c, c.req.param('name'));
  if (metric instanceof Response) return metric;
  const { name } = metric;

  const { period, ...pageQuery } = c.req.valid('query');

  const { start, end } = computePeriodDates(period);
  const evaluations = await loadEvaluationsForMetric(name, start, end);
  // Newest first, as the KV sync stores the rows the Worker pages.
  const rows = evaluations
    .toSorted((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0))
    .map((e) => projectEvaluationRow(e));

  return c.json(jsonSafe(pageEvaluationRows(rows, pageQuery)));
});
