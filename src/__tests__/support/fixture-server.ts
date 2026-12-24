/**
 * Local HTTP fixture server for route tests (ROUTE-TESTS-MOCK-FREE).
 *
 * Serves canned wire-format payloads to CloudBackend, exercising the real
 * route → data-loader → CloudBackend → HTTP path end-to-end without hitting
 * the production API.
 *
 * Typical usage:
 *   const fixture = installFixtureServer(); // starts, resets per test, closes
 *   // Per-test:
 *   fixture.setEvals([evalToWire(makeEvaluation())]);
 *   fixture.setTraces([spanToWire(makeSpan())]);
 *   fixture.failPath('/v1/evaluations'); // triggers 500 for error-path tests
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach } from 'vitest';
import type { TraceSpan } from '@obtool-api/types';
import type { EvaluationRow, LogRow } from '../../types.js';
import { SESSION_ATTRIBUTES } from '../../lib/otel-attributes.js';
import { TIME_MS } from '../../lib/constants.js';
import { listenLoopback, type LoopbackServer } from './listen-loopback.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../../lib/http-constants.js';

// ── Wire-format row types ─────────────────────────────────────────────────────
// Typed off the rows obtool-api serves (type-only imports, erased at runtime),
// so a column the API adds or retypes fails typecheck here instead of surfacing
// as a 500 when CloudBackend's schema rejects the canned payload.

/** Evaluation row as served by GET /v1/evaluations (snake_case). */
export type EvalWireRow = EvaluationRow;

/**
 * Trace span row as served by GET /v1/traces (snake_case). `kind` and
 * `status_code` also accept the enum names CloudBackend still decodes from rows
 * flushed before ingest normalized them to ints.
 */
export type TraceWireRow = Omit<TraceSpan, 'kind' | 'status_code'> & {
  kind: TraceSpan['kind'] | string;
  status_code: TraceSpan['status_code'] | string;
};

/** Log record row as served by GET /v1/logs (snake_case). */
export type LogWireRow = LogRow;

// ── Fixture server ────────────────────────────────────────────────────────────

/** What a test serves and inspects; usable before the server is listening. */
export type FixtureControls = {
  /** Set evaluation rows returned by GET /v1/evaluations, narrowed by its `evaluationName` and `traceId` params (and its window, under `dateWindow`). */
  setEvals: (rows: EvalWireRow[]) => void;
  /** Set trace span rows returned by GET /v1/traces, narrowed by its `sessionId` param (and its window, under `dateWindow`). */
  setTraces: (rows: TraceWireRow[]) => void;
  /** Set log rows returned by the next GET /v1/logs. */
  setLogs: (rows: LogWireRow[]) => void;
  /**
   * Make every request whose path starts with `prefix` return HTTP 500.
   * Used for error-path tests that need a collaborator to fail.
   */
  failPath: (prefix: string) => void;
  /**
   * Make requests to `path` whose query has `param=value` return HTTP 500, for
   * error paths where one of several parallel reads must fail.
   */
  failQuery: (path: string, param: string, value: string) => void;
  /**
   * Paths requested since the last reset, query strings stripped. For reads a
   * caller swallows on failure, where `failPath` cannot show they were skipped.
   */
  requestedPaths: () => string[];
  /** Requests since the last reset, with their query strings. */
  requests: () => FixtureRequest[];
  /** Clear rows, fail-paths and requested paths. */
  reset: () => void;
}

/** A listening fixture: `url` is the value for `process.env.OBTOOL_API_URL`. */
export type FixtureServer = FixtureControls & LoopbackServer;

/** GET /v1/evaluations query params the fixture applies, as obtool-api does. */
const EVALUATION_NAME_PARAM = 'evaluationName';
const TRACE_ID_PARAM = 'traceId';

/** `evaluationName` case-insensitively (obtool-api's SQL LIKE); `traceId` exactly. */
function filterEvals(rows: EvalWireRow[], query: URLSearchParams): EvalWireRow[] {
  const name = query.get(EVALUATION_NAME_PARAM)?.toLowerCase();
  const traceId = query.get(TRACE_ID_PARAM);
  return rows.filter((row) =>
    (!name || row.evaluation_name.toLowerCase() === name)
    && (!traceId || row.trace_id === traceId));
}

const NANOS_PER_MS = 1_000_000n;
const NANOS_PER_DAY = BigInt(TIME_MS.DAY) * NANOS_PER_MS;
const START_DATE_PARAM = 'startDate';
const END_DATE_PARAM = 'endDate';
const SESSION_ID_PARAM = 'sessionId';

export type FixtureServerOptions = {
  /**
   * Narrow evaluation, trace and log reads to their `startDate`/`endDate` window
   * as obtool-api does: from midnight UTC of `startDate` up to, not including,
   * the midnight after `endDate`. Off by default, so rows at the fixed fixture
   * timestamps reach routes that read a window relative to the real clock.
   */
  dateWindow?: boolean;
}

/** A `YYYY-MM-DD` window bound as epoch nanoseconds at midnight UTC. */
function dateParamNs(date: string): bigint {
  return BigInt(Date.parse(date)) * NANOS_PER_MS;
}

function hasInvalidDateParam(query: URLSearchParams): boolean {
  return [START_DATE_PARAM, END_DATE_PARAM].some((param) => {
    const date = query.get(param);
    return date !== null && Number.isNaN(Date.parse(date));
  });
}

const ATTR_PARAM_PREFIX = 'attr.';

/**
 * `sessionId` exactly, against the `session_id` column; `attr.<key>=<value>`
 * entries against the parsed `attributes` JSON column — both as obtool-api does.
 */
function filterTraces(rows: TraceWireRow[], query: URLSearchParams): TraceWireRow[] {
  const sessionId = query.get(SESSION_ID_PARAM);
  const attrFilters: Array<[string, string]> = [];
  for (const [key, value] of query.entries()) {
    if (key.startsWith(ATTR_PARAM_PREFIX)) attrFilters.push([key.slice(ATTR_PARAM_PREFIX.length), value]);
  }
  if (!sessionId && attrFilters.length === 0) return rows;
  return rows.filter((row) => {
    if (sessionId && row.session_id !== sessionId) return false;
    if (attrFilters.length > 0) {
      if (row.attributes === null) return false;
      let attrs: Record<string, unknown>;
      try { attrs = JSON.parse(row.attributes) as Record<string, unknown>; }
      catch { return false; }
      if (attrFilters.some(([k, v]) => attrs[k] !== v)) return false;
    }
    return true;
  });
}

function inDateWindow(timestampNs: string, query: URLSearchParams): boolean {
  const ns = BigInt(timestampNs);
  const start = query.get(START_DATE_PARAM);
  const end = query.get(END_DATE_PARAM);
  return (!start || ns >= dateParamNs(start)) && (!end || ns < dateParamNs(end) + NANOS_PER_DAY);
}

/** A request the fixture received: its path and parsed query string. */
export type FixtureRequest = {
  path: string;
  query: URLSearchParams;
}

/**
 * Cursor encoding: a decimal offset into the row set, held as a plain decimal
 * string (e.g. `"1000"`). Simple enough for the fixture; decodes without Base64
 * so tests can read the query string directly.
 */
const CURSOR_RADIX = 10;

function pagedBody<T>(rows: T[], query?: URLSearchParams): unknown {
  const limitStr = query?.get('limit');
  const cursorStr = query?.get('cursor');

  const limit = limitStr ? parseInt(limitStr, CURSOR_RADIX) : undefined;
  const offset = cursorStr ? (parseInt(cursorStr, CURSOR_RADIX) || 0) : 0;

  const validLimit = limit !== undefined && !Number.isNaN(limit) && limit > 0 ? limit : undefined;
  const pageEnd = validLimit !== undefined ? offset + validLimit : rows.length;
  const pageRows = rows.slice(offset, pageEnd);
  const hasMore = pageEnd < rows.length;
  const nextCursor = hasMore ? String(pageEnd) : undefined;

  return {
    data: pageRows,
    count: pageRows.length,
    hasMore,
    ...(nextCursor !== undefined && { nextCursor }),
  };
}

function buildFixture(options: FixtureServerOptions): { server: Server; controls: FixtureControls } {
  const windowed = <T>(rows: T[], query: URLSearchParams, timestampNs: (row: T) => string): T[] =>
    options.dateWindow ? rows.filter((row) => inDateWindow(timestampNs(row), query)) : rows;

  let evalRows: EvalWireRow[] = [];
  let traceRows: TraceWireRow[] = [];
  let logRows: LogWireRow[] = [];
  const failPaths = new Set<string>();
  let failQueries: Array<{ path: string; param: string; value: string }> = [];
  let requested: FixtureRequest[] = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const rawPath = req.url ?? '/';
    const path = rawPath.split('?')[0] ?? '/';
    const query = new URLSearchParams(rawPath.slice(path.length + 1));
    requested.push({ path, query });

    const failed = [...failPaths].some((fp) => path.startsWith(fp))
      || failQueries.some((fq) => fq.path === path && query.get(fq.param) === fq.value);
    if (failed) {
      res.writeHead(HttpStatus.InternalServerError, { [CONTENT_TYPE_HEADER]: ContentType.Json });
      res.end(JSON.stringify({ error: 'fixture failure' }));
      return;
    }

    res.setHeader(CONTENT_TYPE_HEADER, ContentType.Json);

    if (options.dateWindow && hasInvalidDateParam(query)) {
      res.writeHead(HttpStatus.BadRequest);
      res.end(JSON.stringify({ error: 'invalid date window' }));
    } else if (path === '/health') {
      res.writeHead(HttpStatus.Ok);
      res.end(JSON.stringify({ status: 'ok' }));
    } else if (path === '/v1/evaluations') {
      res.writeHead(HttpStatus.Ok);
      res.end(JSON.stringify(pagedBody(windowed(filterEvals(evalRows, query), query, (row) => row.timestamp_ns), query)));
    } else if (path === '/v1/traces') {
      res.writeHead(HttpStatus.Ok);
      res.end(JSON.stringify(pagedBody(windowed(filterTraces(traceRows, query), query, (row) => row.start_time_ns), query)));
    } else if (path === '/v1/logs') {
      res.writeHead(HttpStatus.Ok);
      res.end(JSON.stringify(pagedBody(windowed(logRows, query, (row) => row.timestamp_ns), query)));
    } else {
      res.writeHead(HttpStatus.NotFound);
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });

  const controls: FixtureControls = {
    setEvals(rows) { evalRows = rows; },
    setTraces(rows) { traceRows = rows; },
    setLogs(rows) { logRows = rows; },
    failPath(prefix) { failPaths.add(prefix); },
    failQuery(path, param, value) { failQueries.push({ path, param, value }); },
    requestedPaths() { return requested.map((r) => r.path); },
    requests() { return [...requested]; },
    reset() {
      evalRows = [];
      traceRows = [];
      logRows = [];
      failPaths.clear();
      failQueries = [];
      requested = [];
    },
  };
  return { server, controls };
}

/**
 * Start a fixture server whose lifecycle the caller manages. Suites that serve
 * rows per test want `installFixtureServer` instead.
 */
export async function createFixtureServer(options: FixtureServerOptions = {}): Promise<FixtureServer> {
  const { server, controls } = buildFixture(options);
  return { ...controls, ...await listenLoopback(server) };
}

/**
 * Run a fixture server for the calling file or `describe`: `OBTOOL_API_URL`
 * points at it while its tests run, and it is reset before each one. Call it
 * before registering any `beforeEach` that serves rows, or the reset clears them.
 */
export function installFixtureServer(options: FixtureServerOptions = {}): FixtureControls {
  const { server, controls } = buildFixture(options);
  let listening: LoopbackServer | undefined;

  beforeAll(async () => {
    listening = await listenLoopback(server);
    process.env.OBTOOL_API_URL = listening.url;
  });

  beforeEach(() => { controls.reset(); });

  afterAll(async () => {
    delete process.env.OBTOOL_API_URL;
    await listening?.close();
  });

  return controls;
}

// ── Conversion helpers ────────────────────────────────────────────────────────

const FIXTURE_ORG_ID = 'test-org';
const FIXTURE_R2_KEY = 'fixture/r2/key';
const FIXTURE_SERVICE_NAME = 'claude-code';
const FIXTURE_EVAL_SOURCE = 'fixture';
const FIXTURE_TIMESTAMP_NS = 1737000000000000000n;
const FIXTURE_LOG_TIMESTAMP = '2026-01-01T00:00:00.000Z';
const FIXTURE_LOG_SEVERITY = 'INFO';
/** OTLP SeverityNumber for INFO. */
const FIXTURE_LOG_SEVERITY_NUMBER = 9;
const EMPTY_ATTRIBUTES = '{}';
/** obtool-api serves '' (never null) for absent evaluation trace/span/session ids — migration 0006. */
const ABSENT_EVAL_ID = '';

/**
 * Drops undefined values so a spread leaves the row defaults beneath them in
 * place. The return type excludes `undefined` from each value, because a key
 * carrying it is absent from the result rather than set to it.
 */
type Supplied<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

function present<T extends object>(fields: T): Supplied<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Supplied<T>;
}

/** The wire row an empty `evalToWire({})` produces. */
const EVAL_WIRE_DEFAULTS: EvalWireRow = {
  org_id: FIXTURE_ORG_ID,
  id: 1,
  timestamp_ns: String(FIXTURE_TIMESTAMP_NS),
  evaluation_name: 'relevance',
  evaluator: ABSENT_EVAL_ID,
  evaluator_type: 'seed',
  score_value: 0.85,
  score_label: null,
  score_unit: null,
  explanation: null,
  error_type: null,
  judge_model: null,
  trace_id: ABSENT_EVAL_ID,
  span_id: ABSENT_EVAL_ID,
  session_id: ABSENT_EVAL_ID,
  response_id: null,
  agent_id: null,
  agent_name: null,
  trajectory_length: null,
  service_name: null,
  source: FIXTURE_EVAL_SOURCE,
  attributes: EMPTY_ATTRIBUTES,
  r2_key: FIXTURE_R2_KEY,
  batch_index: 0,
  evaluation_id: null,
};

/**
 * Convert an `EvaluationResult`-shaped object to the wire row that
 * CloudBackend serves and parses back to `EvaluationResult`.
 */
export function evalToWire(
  e: {
    evaluationName?: string | undefined;
    scoreValue?: number | undefined;
    timestamp?: bigint | undefined;
    traceId?: string | undefined;
    spanId?: string | undefined;
    sessionId?: string | undefined;
    evaluator?: string | undefined;
    evaluatorType?: string | undefined;
    scoreLabel?: string | undefined;
    explanation?: string | undefined;
    agentName?: string | undefined;
    trajectoryLength?: number | undefined;
  },
  id = 1,
): EvalWireRow {
  return {
    ...EVAL_WIRE_DEFAULTS,
    id,
    ...present({
      timestamp_ns: e.timestamp === undefined ? undefined : String(e.timestamp),
      evaluation_name: e.evaluationName,
      evaluator: e.evaluator,
      evaluator_type: e.evaluatorType,
      score_value: e.scoreValue,
      score_label: e.scoreLabel,
      explanation: e.explanation,
      trace_id: e.traceId,
      span_id: e.spanId,
      session_id: e.sessionId,
      agent_name: e.agentName,
      trajectory_length: e.trajectoryLength,
    }),
  };
}

/** The wire row an empty `spanToWire({})` produces. */
const SPAN_WIRE_DEFAULTS: TraceWireRow = {
  org_id: FIXTURE_ORG_ID,
  trace_id: 'trace-001',
  span_id: 'span-001',
  parent_span_id: null,
  name: 'tool:unknown',
  kind: 'INTERNAL',
  start_time_ns: String(FIXTURE_TIMESTAMP_NS),
  end_time_ns: String(FIXTURE_TIMESTAMP_NS),
  status_code: 'OK',
  status_message: null,
  service_name: FIXTURE_SERVICE_NAME,
  session_id: null,
  attributes: EMPTY_ATTRIBUTES,
  r2_key: FIXTURE_R2_KEY,
};

/**
 * Convert a span-shaped object to the trace wire row that CloudBackend
 * serves and parses back to a `TraceSpan`.
 *
 * `attributes` is JSON-stringified; timestamps stay as decimal bigint strings.
 * An absent end time is served as the start time (zero duration).
 */
export function spanToWire(s: {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string | null;
  name?: string;
  kind?: string;
  startTimeUnixNano?: bigint;
  endTimeUnixNano?: bigint;
  status?: { code?: string; message?: string };
  attributes?: Record<string, unknown>;
  sessionId?: string;
  serviceName?: string;
}): TraceWireRow {
  const attrs = { ...(s.attributes ?? {}) };
  if (s.sessionId && !attrs[SESSION_ATTRIBUTES.ID]) attrs[SESSION_ATTRIBUTES.ID] = s.sessionId;
  const start = s.startTimeUnixNano ?? FIXTURE_TIMESTAMP_NS;
  return {
    ...SPAN_WIRE_DEFAULTS,
    ...present({
      trace_id: s.traceId,
      span_id: s.spanId,
      parent_span_id: s.parentSpanId,
      name: s.name,
      kind: s.kind,
      status_code: s.status?.code,
      status_message: s.status?.message,
      service_name: s.serviceName,
      session_id: (attrs[SESSION_ATTRIBUTES.ID] as string | undefined) ?? s.sessionId,
    }),
    start_time_ns: String(start),
    end_time_ns: String(s.endTimeUnixNano ?? start),
    attributes: JSON.stringify(attrs),
  };
}

/**
 * Convert a loaded-log-shaped object to the log wire row that CloudBackend
 * parses back to a log record with an ISO timestamp string.
 */
export function logToWire(
  l: {
    timestamp?: string;
    severity?: string;
    body?: string;
    traceId?: string;
    attributes?: Record<string, unknown>;
  },
  id = 1,
): LogWireRow {
  const ts = l.timestamp ?? FIXTURE_LOG_TIMESTAMP;
  const ms = BigInt(new Date(ts).getTime());
  return {
    org_id: FIXTURE_ORG_ID,
    id,
    timestamp_ns: String(ms * NANOS_PER_MS),
    severity_number: FIXTURE_LOG_SEVERITY_NUMBER,
    severity_text: l.severity ?? FIXTURE_LOG_SEVERITY,
    body_preview: l.body ?? null,
    trace_id: l.traceId ?? null,
    span_id: null,
    service_name: FIXTURE_SERVICE_NAME,
    session_id: null,
    event_name: null,
    attributes: l.attributes ? JSON.stringify(l.attributes) : EMPTY_ATTRIBUTES,
    r2_key: FIXTURE_R2_KEY,
  };
}
