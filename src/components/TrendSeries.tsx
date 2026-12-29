import {
  ComposedChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Area,
  ResponsiveContainer,
} from 'recharts';
import { extent } from 'd3-array';
import { format, differenceInMilliseconds } from 'date-fns';
import type { JudgeTrend, TrendBucket } from '../api/aggregates/trend.js';
import { AGENT_PALETTE, CHART_COLORS, CHART_HEIGHT, CHART_MARGIN, CHART_GRID_PROPS, CHART_AXIS_TICK, CHART_TOOLTIP_CONTENT_STYLE, CHART_TOOLTIP_LABEL_STYLE, CHART_YAXIS_WIDTH, CHART_YAXIS_TICK_FORMATTER, TIME_MS, DAYS_PER_WEEK, CHART_Y_PAD_RATIO, CHART_Y_PAD_MIN } from '../lib/constants.js';
import { judgeSeriesLabel } from '../lib/judge-series-label.js';
import { formatScore } from '../lib/quality-utils.js';
import { EmptyState } from './EmptyState.js';

type TrendSeriesProps = {
  data: TrendBucket[];
  metricName: string;
  /** Every judge's series, the one `data` averages first; the others are drawn beside it. */
  judges?: JudgeTrend[] | undefined;
}

const TREND_COLORS = {
  band: 'rgba(88, 166, 255, 0.1)',
  bandStroke: 'rgba(88, 166, 255, 0.3)',
  background: '#131920', // --bg-card; must be a hex literal for SVG fill attribute
} as const;

/** Pixels; the legend's square for each comparison series. */
const LEGEND_SWATCH_SIZE = 8;

type ComparisonSeries = { key: string; label: string; color: string; points: Array<number | null> };

function comparisonSeries(judges: readonly JudgeTrend[]): ComparisonSeries[] {
  return judges.slice(1).filter(judge => judge.count > 0).map((judge, i) => ({
    key: `judge${i}`,
    label: judgeSeriesLabel(judge),
    color: AGENT_PALETTE[i % AGENT_PALETTE.length] ?? CHART_COLORS.text,
    points: judge.points,
  }));
}

function formatTime(iso: string, spanDays: number): string {
  const d = new Date(iso);
  if (spanDays <= 1) return format(d, 'HH:mm');
  if (spanDays <= DAYS_PER_WEEK) return format(d, 'EEE HH:mm');
  return format(d, 'MMM d');
}

export function TrendSeries({ data, metricName, judges }: TrendSeriesProps) {
  const first = data[0];
  const last = data.at(-1);
  if (!first || !last) {
    return <EmptyState message="No trend data available" />;
  }

  const spanMs = differenceInMilliseconds(
    new Date(last.endTime),
    new Date(first.startTime)
  );
  const spanDays = spanMs / TIME_MS.DAY;

  const headline = judges?.[0];
  const comparisons = comparisonSeries(judges ?? []);
  const headlineLabel = headline ? `avg, ${judgeSeriesLabel(headline)}` : 'avg';
  const seriesNames = new Map([['avg', 'Average'], ...comparisons.map(({ key, label }) => [key, label] as const)]);

  const chartData = data.map((bucket, idx) => ({
    ...Object.fromEntries(comparisons.map(({ key, points }) => [key, points[idx] ?? null])),
    time: formatTime(bucket.startTime, spanDays),
    avg: bucket.avg,
    p10: bucket.percentiles?.p10 ?? null,
    p50: bucket.percentiles?.p50 ?? null,
    p90: bucket.percentiles?.p90 ?? null,
    count: bucket.count,
  }));

  const allVals: number[] = comparisons.flatMap(({ points }) => points.filter(point => point !== null));
  for (const d of chartData) {
    if (d.avg !== null) allVals.push(d.avg);
    if (d.p10 !== null) allVals.push(d.p10);
    if (d.p90 !== null) allVals.push(d.p90);
  }
  if (allVals.length === 0) {
    return <EmptyState message="No scored evaluations in period" />;
  }

  const [yMin, yMax] = extent(allVals) as [number, number];
  const yPad = (yMax - yMin) * CHART_Y_PAD_RATIO || CHART_Y_PAD_MIN;

  return (
    <div role="img" aria-label={`Time series trend for ${metricName}`}>
      <ResponsiveContainer width="100%" height={CHART_HEIGHT}>
        <ComposedChart data={chartData} margin={CHART_MARGIN}>
          <CartesianGrid {...CHART_GRID_PROPS} />
          <XAxis
            dataKey="time"
            tick={CHART_AXIS_TICK}
            stroke={CHART_COLORS.grid}
          />
          <YAxis
            domain={[yMin - yPad, yMax + yPad]}
            tick={CHART_AXIS_TICK}
            stroke={CHART_COLORS.grid}
            tickFormatter={CHART_YAXIS_TICK_FORMATTER}
            width={CHART_YAXIS_WIDTH}
          />
          <Tooltip
            contentStyle={CHART_TOOLTIP_CONTENT_STYLE}
            formatter={(v, name) => [
              formatScore(typeof v === 'number' ? v : null),
              seriesNames.get(String(name)) ?? (String(name ?? '')).toUpperCase(),
            ]}
            labelStyle={CHART_TOOLTIP_LABEL_STYLE}
          />
          <Area
            type="monotone"
            dataKey="p90"
            stroke="none"
            fill={TREND_COLORS.band}
            connectNulls
          />
          <Area
            type="monotone"
            dataKey="p10"
            stroke="none"
            fill={TREND_COLORS.background}
            connectNulls
          />
          <Line
            type="monotone"
            dataKey="p50"
            stroke={TREND_COLORS.bandStroke}
            strokeWidth={1}
            strokeDasharray="4 3"
            dot={false}
            connectNulls
          />
          <Line
            type="monotone"
            dataKey="avg"
            stroke={CHART_COLORS.line}
            strokeWidth={2}
            dot={{ fill: CHART_COLORS.line, r: 3 }}
            activeDot={{ r: 5 }}
            connectNulls
          />
          {comparisons.map(({ key, color }) => (
            <Line key={key} type="monotone" dataKey={key} stroke={color} strokeWidth={1} dot={{ fill: color, r: 2 }} connectNulls />
          ))}
        </ComposedChart>
      </ResponsiveContainer>
      <div className="flex-center justify-center gap-4 mt-1 text-xs chart-dynamics">
        <span><span className="chart-line-indicator">&#9473;</span> {headlineLabel}</span>
        {comparisons.map(({ key, label, color }) => (
          <span key={key}><svg width={LEGEND_SWATCH_SIZE} height={LEGEND_SWATCH_SIZE} aria-hidden="true"><rect width="100%" height="100%" fill={color} /></svg> {label}</span>
        ))}
        <span><span className="opacity-50">- -</span> p50</span>
        <span><span className="opacity-30">&#9608;</span> p10-p90</span>
      </div>
    </div>
  );
}
