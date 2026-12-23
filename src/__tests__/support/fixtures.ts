/**
 * Typed fixtures for the API route suites.
 *
 * Every factory is annotated with the real parent type (via `../../types.js`,
 * which is type-only and therefore erased — safe under `parentDistStub` when
 * standalone CI runs without a parent build). That makes the fixtures
 * drift-detecting: a parent shape change fails `npm run typecheck` here rather
 * than silently leaving a mock that models nothing.
 */
import type { AgentStat } from '../../hooks/useAgentStats.js';
import type {
  CompositeQualityIndex,
  EvaluationResult,
  MetricTrend,
  QualityMetricResult,
  TriggeredAlert,
} from '../../types.js';

/** Epoch nanoseconds. `EvaluationResult.timestamp` is a `bigint`, never an ISO string. */
export const EVAL_NANOS = 1737000000000000000n;

const NANOS_PER_MS = 1_000_000n;
const ONE_HOUR_MS = 3_600_000;

/**
 * Epoch nanoseconds `agoMs` before now. Routes window evaluations to the
 * requested period, so real computation over `EVAL_NANOS` (January 2025)
 * sees an empty period.
 */
export function recentEvalNanos(agoMs = ONE_HOUR_MS): bigint {
  return BigInt(Date.now() - agoMs) * NANOS_PER_MS;
}

export function makeEvaluation(overrides: Partial<EvaluationResult> = {}): EvaluationResult {
  return {
    evaluationName: 'relevance',
    scoreValue: 0.85,
    timestamp: EVAL_NANOS,
    traceId: 'trace-001',
    evaluatorType: 'seed',
    scoreLabel: 'relevant',
    explanation: 'Response is relevant.',
    evaluator: 'seed-hash',
    ...overrides,
  };
}

export function makeMetricResult(overrides: Partial<QualityMetricResult> = {}): QualityMetricResult {
  return {
    name: 'relevance',
    displayName: 'Relevance',
    values: { avg: 0.85, min: null, max: null, count: 1, p50: null, p95: null, p99: null },
    sampleCount: 1,
    alerts: [],
    status: 'healthy',
    ...overrides,
  };
}

export function makeTrend(overrides: Partial<MetricTrend> = {}): MetricTrend {
  return {
    direction: 'improving',
    delta: 0.05,
    previousValue: 0.80,
    currentValue: 0.85,
    percentChange: 6.25,
    aggregation: 'avg',
    ...overrides,
  };
}

/** Carries the `metricName` the role views require; `AlertList` takes it as optional. */
export function makeAlert(overrides: Partial<TriggeredAlert & { metricName: string }> = {}): TriggeredAlert & { metricName: string } {
  return {
    severity: 'warning',
    message: 'Relevance below threshold',
    aggregation: 'avg',
    threshold: 0.8,
    actualValue: 0.75,
    direction: 'below',
    metricName: 'relevance',
    ...overrides,
  };
}

export function makeCQI(overrides: Partial<CompositeQualityIndex> = {}): CompositeQualityIndex {
  return {
    featureVersion: 'test',
    value: 0.82,
    weights: { relevance: 1 },
    contributions: [],
    ...overrides,
  };
}

export function makeAgentStat(overrides: Partial<AgentStat> = {}): AgentStat {
  return {
    agentName: 'alpha',
    invocations: 1,
    errors: 0,
    errorRate: 0,
    rateLimitCount: 0,
    avgOutputSize: 0,
    sessionCount: 0,
    sessionIds: [],
    sessionIdsTruncated: false,
    traceIdsTotal: 0,
    traceIds: [],
    traceIdsTruncated: false,
    sourceTypes: {},
    dailyCounts: [],
    evalSummary: {},
    ...overrides,
  };
}
