/**
 * API route tests: /api/compliance/sla and /api/compliance/verifications.
 *
 * Approach C — fixture HTTP server for the evaluations path (SLA), with the
 * parent's real computeDashboardSummary. Verifications are read through the
 * parent's real CloudBackend.queryVerifications, from human.verification.result
 * spans on the fixture's GET /v1/traces.
 */

import { describe, it, expect } from 'vitest';
import { installFixtureServer, spanToWire } from './support/fixture-server.js';

import { complianceRoutes } from '../api/routes/compliance.js';
import type { SlaComplianceResponse, VerificationsResponse } from './support/api-responses.js';
import { skipRetryBackoff } from './support/skip-retry-backoff.js';
import { captureConsoleWarnings } from '../../worker/__tests__/support/console.js';
import { HttpStatus } from '../lib/http-constants.js';

const fixture = installFixtureServer();

const ONE_HOUR_MS = 3_600_000;
const NANOS_PER_MS = 1_000_000n;
// The wire contract CloudBackend reads (parent lib/observability/verification-events.ts),
// spelled out so a rename on either side fails here.
const HUMAN_VERIFICATION_SPAN_NAME = 'human.verification.result';
const VERIFICATION_TYPE_ATTR = 'human.verification.type';

/** A human.verification.result span for `sessionId`, an hour old. */
function verificationSpan(sessionId: string): ReturnType<typeof spanToWire> {
  return spanToWire({
    name: HUMAN_VERIFICATION_SPAN_NAME,
    sessionId,
    startTimeUnixNano: BigInt(Date.now() - ONE_HOUR_MS) * NANOS_PER_MS,
    attributes: { [VERIFICATION_TYPE_ATTR]: 'approval' },
  });
}

// /compliance/sla

describe('GET /compliance/sla', () => {
  it('rejects invalid period with 400', async () => {
    const res = await complianceRoutes.request('/compliance/sla?period=99d');
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 200 with period, results, noSLAsConfigured', async () => {
    const res = await complianceRoutes.request('/compliance/sla?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<SlaComplianceResponse>();
    expect(body).toEqual({ period: '7d', results: [], noSLAsConfigured: true });
  });

  it('returns 500 when data-loader throws', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/evaluations');
    const res = await complianceRoutes.request('/compliance/sla?period=7d');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/evaluations');
  });
});

// /compliance/verifications

describe('GET /compliance/verifications', () => {
  it('rejects invalid period with 400', async () => {
    const res = await complianceRoutes.request('/compliance/verifications?period=bad');
    expect(res.status).toBe(HttpStatus.BadRequest);
  });

  it('returns 200 with period, count, verifications', async () => {
    const res = await complianceRoutes.request('/compliance/verifications?period=7d');
    expect(res.status).toBe(HttpStatus.Ok);
    const body = await res.json<VerificationsResponse>();
    expect(body).toEqual({ period: '7d', count: 0, verifications: [] });
  });

  it('returns the verifications recorded in the period', async () => {
    fixture.setTraces([verificationSpan('sess-1'), verificationSpan('sess-2')]);
    const res = await complianceRoutes.request('/compliance/verifications?period=7d');
    const body = await res.json<VerificationsResponse>();
    expect(body.count).toBe(2);
    expect(body.verifications.map((v) => v.sessionId).toSorted()).toEqual(['sess-1', 'sess-2']);
  });

  it('reads verifications from the cloud, as human.verification.result spans', async () => {
    await complianceRoutes.request('/compliance/verifications?period=7d');
    const [read] = fixture.requests().filter((r) => r.path === '/v1/traces');
    expect(read?.query.get('spanName')).toBe(HUMAN_VERIFICATION_SPAN_NAME);
  });

  it('returns 500 when the cloud read fails', async () => {
    skipRetryBackoff();
    const warnings = captureConsoleWarnings();
    fixture.failPath('/v1/traces');
    const res = await complianceRoutes.request('/compliance/verifications?period=7d');
    expect(res.status).toBe(HttpStatus.InternalServerError);
    expect(warnings()).toContain('request failed: GET /v1/traces');
  });
});
