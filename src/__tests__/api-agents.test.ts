/**
 * API route tests: /api/agents, /api/agents/:sessionId and /api/agents/:sessionId/graph.
 *
 * Approach C — fixture HTTP server. The real queryTraces (with Zod validation)
 * and real data-loader run end-to-end against a local stub server. A test run
 * with OBTOOL_API_URL unset fails loudly.
 *
 * This is the critical file for ROUTE-TESTS-MOCK-FREE: the /api/agents 500
 * that ran undetected for the lifetime of the route (until PR #6, 2026-09-14)
 * would have been caught here if the real queryTraces had been running.
 * Neither `buildWorkflowGraph` nor the parent's `computeMultiAgentEvaluation`
 * is mocked: the graph and evaluation come from the served spans.
 */

import { describe, it, expect } from 'vitest';
import { installFixtureServer, evalToWire, spanToWire } from './support/fixture-server.js';

import { agentRoutes } from '../api/routes/agents.js';
import type { AgentDetailResponse, AgentGraphResponse, ErrorResponse } from './support/api-responses.js';
import type { AgentStatsResponse } from '../api/aggregates/agent-stats.js';
import { makeEvaluation, EVAL_NANOS } from './support/fixtures.js';
import { GENAI_AGENT_ATTRIBUTES, SESSION_ATTRIBUTES } from '../lib/otel-attributes.js';
import { AGENT_ATTRIBUTES, HOOK_ATTRIBUTES, TOOL_ATTRIBUTES } from '../lib/hook-attributes.js';
import { defined } from './support/defined.js';
import { skipRetryBackoff } from './support/skip-retry-backoff.js';
import { captureConsoleWarnings } from '../../worker/__tests__/support/console.js';
import { HttpStatus } from '../lib/http-constants.js';

const ONE_SECOND_NANOS = 1_000_000_000n;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const fixture = installFixtureServer();

/** Build a wire-format span with agent-specific attributes. */
function makeAgentSpanWire({
  traceId = 'trace-001',
  spanId = 'span-001',
  agentName = 'general-purpose',
  attrs = {},
}: { traceId?: string; spanId?: string; agentName?: string; attrs?: Record<string, unknown> } = {}) {
  return spanToWire({
    traceId,
    spanId,
    name: 'hook:agent.operation.finalize',
    startTimeUnixNano: EVAL_NANOS,
    endTimeUnixNano: EVAL_NANOS + ONE_SECOND_NANOS,
    attributes: {
      // 'integritystudio.hook.name' is the attributeFilter key the agents route
      // uses. CloudBackend applies non-sessionId attributeFilter client-side, so
      // this must be present or the span is dropped after fetch. Copied from a
      // real span, not from HOOK_NAME: the fixture said 'agent-post-tool' for six
      // weeks after the hooks renamed it, and passed against a route that matched
      // nothing in production (AGENT-POST-TOOL-READERS-DEAD).
      [HOOK_ATTRIBUTES.NAME]: 'agent.operation.finalize',
      [GENAI_AGENT_ATTRIBUTES.AGENT_NAME]: agentName,
      [AGENT_ATTRIBUTES.HAS_ERROR]: false,
      [AGENT_ATTRIBUTES.HAS_RATE_LIMIT]: false,
      [AGENT_ATTRIBUTES.OUTPUT_SIZE]: 500,
      [AGENT_ATTRIBUTES.SOURCE_TYPE]: 'active',
      [SESSION_ATTRIBUTES.ID]: 'sess-001',
      ...attrs,
    },
  });
}

describe('GET /agents', () => {
  it('returns 400 for invalid period', async () => {
    const res = await agentRoutes.request('/agents?period=99d');
    expect(res.status).toBe(HttpStatus.BadRequest);
    const body = await res.json<ErrorResponse>();
    expect(body).toHaveProperty('error');
  });

  // Regression for the /api/agents 500: the route used to pass date-only
  // 'YYYY-MM-DD' bounds to queryTraces, which validates its string arm as an ISO
  // datetime and threw ZodError on every request. The 200 proves the route sends
  // datetimes; the response itself keeps date-only bounds.
  it('returns 200 with date-only bounds and no agents when there are no spans', async () => {
    const res = await agentRoutes.request('/agents?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    expect(await res.json<AgentStatsResponse>()).toEqual({
      period: '7d',
      startDate: expect.stringMatching(DATE_ONLY) as string,
      endDate: expect.stringMatching(DATE_ONLY) as string,
      agents: [],
    });
  });

  it('aggregates spans into agent records', async () => {
    fixture.setTraces([
      makeAgentSpanWire(),
      makeAgentSpanWire({ traceId: 'trace-002', spanId: 'span-002' }),
    ]);

    const res = await agentRoutes.request('/agents?period=7d');
    const body = await res.json<AgentStatsResponse>();
    expect(body.agents).toHaveLength(1);
    expect(defined(body.agents[0]).agentName).toBe('general-purpose');
    expect(defined(body.agents[0]).invocations).toBe(2);
  });

  it('counts only agent-finalize spans', async () => {
    fixture.setTraces([
      makeAgentSpanWire(),
      makeAgentSpanWire({
        traceId: 'trace-002',
        spanId: 'span-002',
        agentName: 'Explore',
        attrs: { [HOOK_ATTRIBUTES.NAME]: 'builtin-post-tool' },
      }),
    ]);

    const res = await agentRoutes.request('/agents?period=7d');
    const body = await res.json<AgentStatsResponse>();
    expect(body.agents.map(a => a.agentName)).toEqual(['general-purpose']);
  });

  it('computes errorRate correctly', async () => {
    fixture.setTraces([
      makeAgentSpanWire({ attrs: { [AGENT_ATTRIBUTES.HAS_ERROR]: true } }),
      makeAgentSpanWire({ traceId: 'trace-002', spanId: 'span-002', attrs: { [AGENT_ATTRIBUTES.HAS_ERROR]: false } }),
    ]);

    const res = await agentRoutes.request('/agents?period=7d');
    const body = await res.json<AgentStatsResponse>();
    const oneOfTwoErrored = 1 / 2;
    expect(defined(body.agents[0]).errorRate).toBe(oneOfTwoErrored);
  });

  it("projects a span and its trace's evaluations into the agent record", async () => {
    const evaluation = makeEvaluation();
    const score = evaluation.scoreValue;
    fixture.setTraces([makeAgentSpanWire()]);
    fixture.setEvals([evalToWire(evaluation)]);

    const res = await agentRoutes.request('/agents?period=7d');
    const body = await res.json<AgentStatsResponse>();
    expect(body.agents).toHaveLength(1);
    expect(body.agents[0]).toMatchObject({
      agentName: 'general-purpose',
      invocations: 1,
      errors: 0,
      errorRate: 0,
      sessionCount: 1,
      sourceTypes: { active: 1 },
      evalSummary: { relevance: { avg: score, min: score, max: score, count: 1 } },
    });
    expect(body.agents[0]).toHaveProperty('dailyCounts');
  });

  it('sorts agents by invocations descending', async () => {
    fixture.setTraces([
      makeAgentSpanWire({ traceId: 'trace-r', spanId: 'span-r', agentName: 'rare-agent' }),
      makeAgentSpanWire({ traceId: 'trace-b1', spanId: 'span-b1', agentName: 'busy-agent' }),
      makeAgentSpanWire({ traceId: 'trace-b2', spanId: 'span-b2', agentName: 'busy-agent' }),
    ]);

    const res = await agentRoutes.request('/agents?period=7d');
    const body = await res.json<AgentStatsResponse>();
    expect(defined(body.agents[0]).agentName).toBe('busy-agent');
    expect(defined(body.agents[0]).invocations).toBe(2);
    expect(defined(body.agents[1]).invocations).toBe(1);
  });

  it('returns 500 when backend throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/traces');
    const res = await agentRoutes.request('/agents?period=7d');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/traces');
  });
});

describe('GET /agents/:sessionId', () => {
  it("returns the session's spans, agentMap and evaluations, which the /graph route omits", async () => {
    fixture.setTraces([makeAgentSpanWire()]);
    fixture.setEvals([
      evalToWire(makeEvaluation(), 1),
      evalToWire(makeEvaluation({ traceId: 'trace-other' }), 2),
    ]);

    const res = await agentRoutes.request('/agents/sess-001');

    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<AgentDetailResponse>();
    expect(body.sessionId).toBe('sess-001');
    expect(body.spans.map(s => s.spanId)).toEqual(['span-001']);
    expect(body.evaluations.map(e => e.traceId)).toEqual(['trace-001']);
    expect(Object.values(body.agentMap)).toEqual(['general-purpose']);
  });

  it('returns 500 when backend throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/traces');
    const res = await agentRoutes.request('/agents/sess-001');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/traces');
  });
});

describe('GET /agents/:sessionId/graph', () => {
  it('returns the graph and evaluation with no spans, evaluations or agentMap', async () => {
    // The graph's nodes come from the evaluation's turns. A session with one
    // distinct agent is scored as single-agent and names no agents, so serve two.
    fixture.setTraces([
      makeAgentSpanWire(),
      makeAgentSpanWire({ spanId: 'span-002', agentName: 'Explore' }),
    ]);

    const res = await agentRoutes.request('/agents/sess-001/graph');

    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<AgentGraphResponse>();
    expect(Object.keys(body).toSorted()).toEqual(['evaluation', 'graph', 'sessionId']);
    expect(body.sessionId).toBe('sess-001');
    expect(body.evaluation?.turns.map(t => t.agentName)).toEqual(['general-purpose', 'Explore']);
    expect(body.graph.nodes.map(n => n.id).toSorted()).toEqual(['Explore', 'general-purpose']);
  });

  // The route once scored a step as failed only on status 'ERROR', so a span that
  // failed by a has_error attribute scored 1 here and 0 in the graph KV serves.
  // No numeric-status row: CloudBackend turns status code 2 into 'ERROR' before the route reads it.
  it.each([
    AGENT_ATTRIBUTES.HAS_ERROR,
    TOOL_ATTRIBUTES.HAS_ERROR,
  ])('scores a step that failed by %s as 0, as the KV graph does', async (errorAttribute) => {
    fixture.setTraces([
      makeAgentSpanWire(),
      makeAgentSpanWire({ spanId: 'span-002', agentName: 'Explore', attrs: { [errorAttribute]: true } }),
    ]);

    const res = await agentRoutes.request('/agents/sess-001/graph');

    const body = await res.json<AgentGraphResponse>();
    expect(body.evaluation?.turns.map(t => t.relevance)).toEqual([1, 0]);
  });

  it('reads the session traces and never requests evaluations', async () => {
    fixture.setTraces([makeAgentSpanWire()]);

    await agentRoutes.request('/agents/sess-001/graph');

    expect(fixture.requestedPaths()).toContain('/v1/traces');
    expect(fixture.requestedPaths()).not.toContain('/v1/evaluations');
  });

  it('returns 400 for an invalid sessionId', async () => {
    const res = await agentRoutes.request('/agents/bad%20id/graph');
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 500 when backend throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/traces');
    const res = await agentRoutes.request('/agents/sess-001/graph');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/traces');
  });
});
