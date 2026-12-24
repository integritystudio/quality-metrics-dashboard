import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';

import { createHmac } from 'node:crypto';

import { DEV_OBTOOL_INGEST_URL } from 'observability-toolkit-judge-provider/service-urls';
import { evaluationId, INGEST_URL_ENV, keyedRequest, mapRecord, resolveIngestUrl, resolveSendConfig, sendBatch, WEBHOOK_DESTINATION, webhookRequest, type EvaluationPayload } from '../evaluation-delivery.js';
import { EVALUATION_ID_LENGTH, EVALUATION_RESULT_EVENT, JUDGE_RECORD_ATTRS } from 'observability-toolkit-judge-provider/evaluation-record';
import { toOTelRecord } from '../eval-record.js';
import { GENAI_EVALUATION_ATTRIBUTES } from '../../../src/lib/otel/genai-attributes.js';
import { SESSION_ATTRIBUTES } from '../../../src/lib/otel/constants-otel.js';
import { WEBHOOK_MAX_EXPLANATION_LENGTH, WEBHOOK_MAX_NAME_LENGTH, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER } from '../../../src/lib/core/obtool-contract.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../../src/lib/http-constants.js';

const OVER_LONG_EXPLANATION_LENGTH = 5000;
/** Together past MAX_EVALUATION_BYTES before the explanation is truncated. */
const OVERSIZED_FIELD_LENGTHS = { name: 500, explanation: 9000 };
const MAX_EVALUATION_BYTES = 10_000;
/** JSON writes it as six bytes. */
const CONTROL_CHARACTER = '\u0001';
/** Escaped, close enough to MAX_EVALUATION_BYTES that the judge attributes pass it. */
const NEAR_CAP_EXPLANATION_LENGTH = 1_500;
const STAMPED_EVALUATION_ID = 'f'.repeat(EVALUATION_ID_LENGTH);

function record(attrs: Record<string, unknown>, extra: Record<string, unknown> = {}): unknown {
  return {
    timestamp: '2026-09-15T11:00:00.000Z',
    name: EVALUATION_RESULT_EVENT,
    attributes: {
      [GENAI_EVALUATION_ATTRIBUTES.NAME]: 'relevance',
      [GENAI_EVALUATION_ATTRIBUTES.SCORE_VALUE]: 0.9,
      ...attrs,
    },
    ...extra,
  };
}

describe('mapRecord', () => {
  it('maps a quality-evaluation hook record, never reading the judge-span attributes as its trace/span', () => {
    const { payload, skip } = mapRecord(record({
      [JUDGE_RECORD_ATTRS.PRODUCER]: 'hook:stop-quality-evaluation',
      [JUDGE_RECORD_ATTRS.EVALUATOR_KIND]: 'llm',
      [JUDGE_RECORD_ATTRS.COHORT]: 'normal',
      [SESSION_ATTRIBUTES.ID]: 'sess-1',
      'trace.id': 'judge-trace',
      'span.id': 'judge-span',
      [GENAI_EVALUATION_ATTRIBUTES.EXPLANATION]: 'because',
    }, { traceId: 'trace-1', spanId: 'span-1' }));

    expect(skip).toBeUndefined();
    expect(payload).toMatchObject({
      evaluationName: 'relevance',
      evaluator: 'hook:stop-quality-evaluation',
      evaluatorType: 'llm',
      scoreValue: 0.9,
      explanation: 'because',
      traceId: 'trace-1',
      spanId: 'span-1',
      sessionId: 'sess-1',
    });
    expect(payload?.cohort).toBe('normal');
    // The ISO evaluation time also rides in metadata, for auditability.
    expect(payload?.metadata).toEqual({ evaluatedAt: '2026-09-15T11:00:00.000Z' });
  });

  it('does not send a cohort outside the webhook enum, which would reject the batch', () => {
    const { payload } = mapRecord(record({ [JUDGE_RECORD_ATTRS.COHORT]: 'production' }));

    expect(payload).toBeDefined();
    expect(payload).not.toHaveProperty('cohort');
    expect(payload?.metadata).not.toHaveProperty('cohort');
  });

  it('carries a stamped schema URL under its canonical key, and none for a record without the stamp', () => {
    const schemaUrl = 'https://integritystudio.ai/schemas/evaluation/1.0.0';
    const { payload } = mapRecord(record({ [SESSION_ATTRIBUTES.ID]: 'sess-1' }, { schemaUrl }));
    const { payload: unstamped } = mapRecord(record({ [SESSION_ATTRIBUTES.ID]: 'sess-1' }));

    expect(payload?.[JUDGE_RECORD_ATTRS.SCHEMA_URL]).toBe(schemaUrl);
    expect(payload?.metadata).not.toHaveProperty('schemaUrl');
    expect(Object.keys(unstamped ?? {})).not.toContain(JUDGE_RECORD_ATTRS.SCHEMA_URL);
  });

  it('sends the judge model as its own field, not inside metadata', () => {
    const { payload } = mapRecord(record({
      [JUDGE_RECORD_ATTRS.EVALUATOR_KIND]: 'llm',
      [JUDGE_RECORD_ATTRS.JUDGE_MODEL]: 'claude-haiku-4-5-20251001',
      [SESSION_ATTRIBUTES.ID]: 'sess-1',
    }));

    expect(payload?.judgeModel).toBe('claude-haiku-4-5-20251001');
    expect(payload?.metadata).not.toHaveProperty('judgeModel');
  });

  it('sends the rest of the judge identity top-level under canonical keys, and none for a record without it', () => {
    const identity = {
      [JUDGE_RECORD_ATTRS.JUDGE_PROVIDER]: 'anthropic',
      [JUDGE_RECORD_ATTRS.JUDGE_TIER]: 'specified',
      [JUDGE_RECORD_ATTRS.JUDGE_PROMPT_VERSION]: '1',
      [JUDGE_RECORD_ATTRS.JUDGE_MODE]: 'batch',
    };
    const { payload } = mapRecord(record({ [JUDGE_RECORD_ATTRS.JUDGE_MODEL]: 'claude-haiku-5-5', ...identity }));
    const { payload: unjudged } = mapRecord(record({}));

    expect(payload).toMatchObject(identity);
    expect(Object.keys(payload?.metadata ?? {})).toEqual(['evaluatedAt']);
    expect(Object.keys(unjudged ?? {}).filter(key => key.startsWith('integritystudio.'))).toEqual([]);
  });

  it('names the producer and kind of a derive record', () => {
    const { payload } = mapRecord(record({
      [JUDGE_RECORD_ATTRS.PRODUCER]: 'derive-evaluations',
      [JUDGE_RECORD_ATTRS.EVALUATOR_KIND]: 'rule',
    }));

    expect(payload).toMatchObject({
      evaluator: 'derive-evaluations',
      evaluatorType: 'rule',
    });
  });

  it('no longer reads the score unit from the old gen_ai key (EVAL-KEY-COMPAT-REMOVAL)', () => {
    const { payload } = mapRecord(record({
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- asserting the retired key is ignored
      [GENAI_EVALUATION_ATTRIBUTES.SCORE_UNIT]: 'ratio_0_1',
    }));

    expect(payload?.scoreUnit).toBeUndefined();
  });

  it('carries a score label from toOTelRecord to the payload, and omits one never set', () => {
    const base = {
      timestamp: '2026-09-15T11:00:00.000Z',
      evaluationName: 'agent_overall',
      scoreValue: 0.4,
      explanation: 'x',
      evaluator: 'rule',
      evaluatorKind: 'rule' as const,
      cohort: 'normal' as const,
      traceId: 'trace-1',
      sessionId: 'sess-1',
    };

    const labelled = mapRecord(toOTelRecord({ ...base, scoreLabel: 'fail' })).payload;
    const unlabelled = mapRecord(toOTelRecord(base)).payload;

    expect(labelled?.scoreLabel).toBe('fail');
    expect(unlabelled).not.toHaveProperty('scoreLabel');
  });

  it('reads a top-level traceId, as toOTelRecord writes it', () => {
    const { payload } = mapRecord(record({}, { traceId: 'top-level-trace' }));
    expect(payload?.traceId).toBe('top-level-trace');
  });

  it('skips a record the hooks stamped with an evaluation id: it already shipped as a log event (RSR3)', () => {
    const stamped = record({
      [JUDGE_RECORD_ATTRS.PRODUCER]: 'hook:stop-quality-evaluation',
      [JUDGE_RECORD_ATTRS.COHORT]: 'canary',
      [JUDGE_RECORD_ATTRS.ID]: STAMPED_EVALUATION_ID,
    });
    expect(mapRecord(stamped).skip).toBe('shipped-as-event');
  });

  it('still maps a record whose id stamp is malformed, since no event carried it under that id', () => {
    const malformed = record({ [JUDGE_RECORD_ATTRS.ID]: 'not-an-id' });
    expect(mapRecord(malformed).skip).toBeUndefined();
  });

  it('drops non-evaluation lines', () => {
    expect(mapRecord({ name: 'something.else' }).skip).toBe('not-an-evaluation');
    expect(mapRecord(null).skip).toBe('not-an-evaluation');
  });

  it('drops records with no numeric score, which the webhook would reject', () => {
    const noScore = {
      timestamp: '2026-09-15T11:00:00.000Z',
      name: EVALUATION_RESULT_EVENT,
      attributes: { [GENAI_EVALUATION_ATTRIBUTES.NAME]: 'relevance' },
    };
    expect(mapRecord(noScore).skip).toBe('no-score');
  });

  it('truncates an over-long explanation to the webhook cap', () => {
    const { payload } = mapRecord(
      record({ [GENAI_EVALUATION_ATTRIBUTES.EXPLANATION]: 'x'.repeat(OVER_LONG_EXPLANATION_LENGTH) }),
    );
    expect(payload?.explanation).toHaveLength(WEBHOOK_MAX_EXPLANATION_LENGTH);
  });

  it('keeps every payload under the per-evaluation byte cap', () => {
    const { payload, skip } = mapRecord(
      record({
        [GENAI_EVALUATION_ATTRIBUTES.NAME]: 'n'.repeat(OVERSIZED_FIELD_LENGTHS.name),
        [GENAI_EVALUATION_ATTRIBUTES.EXPLANATION]: 'e'.repeat(OVERSIZED_FIELD_LENGTHS.explanation),
      }),
    );
    expect(skip).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(MAX_EVALUATION_BYTES);
  });

  it('counts the judge attributes toward the byte cap, dropping the explanation but never them', () => {
    const explanation = CONTROL_CHARACTER.repeat(NEAR_CAP_EXPLANATION_LENGTH);
    const contentHash = 'a'.repeat(EVALUATION_ID_LENGTH);
    const judged = record({
      [GENAI_EVALUATION_ATTRIBUTES.EXPLANATION]: explanation,
      [JUDGE_RECORD_ATTRS.JUDGE_PROVIDER]: 'p'.repeat(WEBHOOK_MAX_NAME_LENGTH),
      [JUDGE_RECORD_ATTRS.JUDGE_MODE]: 'm'.repeat(WEBHOOK_MAX_NAME_LENGTH),
      [JUDGE_RECORD_ATTRS.JUDGE_TIER]: 't'.repeat(WEBHOOK_MAX_NAME_LENGTH),
      [JUDGE_RECORD_ATTRS.JUDGE_METHOD]: 'c'.repeat(WEBHOOK_MAX_NAME_LENGTH),
      [JUDGE_RECORD_ATTRS.CONTENT_HASH]: contentHash,
    });

    expect(mapRecord(record({ [GENAI_EVALUATION_ATTRIBUTES.EXPLANATION]: explanation })).payload?.explanation).toBe(explanation);
    const { payload, skip } = mapRecord(judged);
    expect(skip).toBeUndefined();
    expect(payload).not.toHaveProperty('explanation');
    expect(payload?.[JUDGE_RECORD_ATTRS.CONTENT_HASH]).toBe(contentHash);
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(MAX_EVALUATION_BYTES);
  });
});

describe('evaluationId', () => {
  const base = {
    timestamp: '2026-09-15T11:00:00.000Z',
    name: EVALUATION_RESULT_EVENT,
    traceId: 'trace-1',
    attributes: { [GENAI_EVALUATION_ATTRIBUTES.NAME]: 'tool_correctness', [GENAI_EVALUATION_ATTRIBUTES.SCORE_VALUE]: 1 },
  };

  it('does not depend on the environment the record is built in, so a Worker and the CLI agree on it', () => {
    const ruleRecord = { timestamp: base.timestamp, evaluationName: 'tool_correctness', scoreValue: 1, explanation: 'ok', evaluator: 'rule', evaluatorKind: 'rule' as const, cohort: 'normal' as const, traceId: 'trace-1', sessionId: 'sess-1' };
    const idUnder = (homeOrgId: string | undefined): string => {
      const previous = process.env.HOME_ORG_ID;
      if (homeOrgId === undefined) delete process.env.HOME_ORG_ID;
      else process.env.HOME_ORG_ID = homeOrgId;
      try {
        return evaluationId({ ...toOTelRecord(ruleRecord) });
      } finally {
        if (previous === undefined) delete process.env.HOME_ORG_ID;
        else process.env.HOME_ORG_ID = previous;
      }
    };

    expect(idUnder('org-a')).toBe(idUnder(undefined));
  });

  it('is the same whether or not the record carries an account stamp', () => {
    // A cloud-sourced derive stamps records a local one could not; both are one evaluation.
    expect(evaluationId({ ...base, identityKeyRef: 'OBTOOL_API_KEY' })).toBe(evaluationId(base));
  });

  it('separates parallel spans that differ only in span id', () => {
    expect(evaluationId({ ...base, spanId: 'span-a' })).not.toBe(evaluationId({ ...base, spanId: 'span-b' }));
  });

  it('is sent on every mapped payload, so a re-send is dropped by the ingest worker', () => {
    const r = record({ [GENAI_EVALUATION_ATTRIBUTES.EVALUATOR]: 'derive-evaluations' }) as Record<string, unknown>;
    expect(mapRecord(r).payload?.evaluationId).toBe(evaluationId(r));
  });

  it('keeps the id the hooks stamped on the record, whatever else changes (HDF12)', () => {
    const stamped = { ...base, attributes: { ...base.attributes, [JUDGE_RECORD_ATTRS.ID]: STAMPED_EVALUATION_ID } };
    expect(evaluationId(stamped)).toBe(STAMPED_EVALUATION_ID);
    expect(evaluationId({ ...stamped, spanId: 'span-b', identityKeyRef: 'OBTOOL_API_KEY' })).toBe(STAMPED_EVALUATION_ID);
  });

  it('ignores a stamp that is not 32 hex characters, so a bad producer cannot collapse rows', () => {
    const malformed = { ...base, attributes: { ...base.attributes, [JUDGE_RECORD_ATTRS.ID]: 'not-an-id' } };
    expect(evaluationId(malformed)).toMatch(/^[0-9a-f]{32}$/);
    expect(evaluationId(malformed)).not.toBe('not-an-id');
  });

  it('uses stableEvaluationKey when present, so session records hash the same across different span anchors', () => {
    const key = 'session:sess-abc:conversation_completeness';
    const withKeySpanA = { ...base, spanId: 'span-a', traceId: 'trace-1', stableEvaluationKey: key };
    const withKeySpanB = { ...base, spanId: 'span-b', traceId: 'trace-2', stableEvaluationKey: key };
    expect(evaluationId(withKeySpanA)).toBe(evaluationId(withKeySpanB));
  });

  it('excludes stableEvaluationKey from the hash for records without one', () => {
    // A record without the field must produce the same id regardless of whether
    // the field was stripped — it was never part of the hash for ordinary records.
    expect(evaluationId(base)).toBe(evaluationId({ ...base, stableEvaluationKey: undefined }));
  });

  it('falls back to full-record hash when stableEvaluationKey is an empty string', () => {
    // An empty key collapsing many records to sha256('') would be a data bug.
    expect(evaluationId({ ...base, stableEvaluationKey: '' })).toBe(evaluationId(base));
  });
});

describe('keyedRequest', () => {
  it('builds a keyed backfill request the ingest drain reads line by line', () => {
    const payload = (extra: Partial<EvaluationPayload>): EvaluationPayload => ({
      evaluationName: 'relevance', evaluator: 'judge', evaluatorType: 'llm', scoreValue: 4, ...extra,
    });
    const req = keyedRequest('https://ingest.example', [payload({ traceId: 'a' }), payload({ traceId: 'b' })], 'k');
    expect(req.url).toBe('https://ingest.example/v1/ingest/backfill?signal=evaluations');
    expect(req.headers).toEqual({ [CONTENT_TYPE_HEADER]: ContentType.Ndjson, Authorization: 'Bearer k' });
    const lines = req.body.trimEnd().split('\n').map((l) => JSON.parse(l) as { traceId: string });
    expect(lines.map((l) => l.traceId)).toEqual(['a', 'b']);
  });
});

describe('webhookRequest', () => {
  const SECRET = 'hmac-secret';
  const PAYLOAD: EvaluationPayload = { evaluationName: 'relevance', evaluator: 'judge', evaluatorType: 'llm', scoreValue: 4 };
  const SIGNED_AT = 1_765_300_000_000;

  it('signs `${x-timestamp}.${body}`, the message ingest verifies (EVAL-WEBHOOK-NO-REPLAY-PROTECTION)', () => {
    const req = webhookRequest('https://ingest.example', [PAYLOAD], SECRET, SIGNED_AT);
    const expected = `sha256=${createHmac('sha256', SECRET).update(`${SIGNED_AT}.${req.body}`).digest('hex')}`;
    expect(req.url).toBe('https://ingest.example/v1/evaluations');
    expect(req.headers[WEBHOOK_TIMESTAMP_HEADER]).toBe(String(SIGNED_AT));
    expect(req.headers[WEBHOOK_SIGNATURE_HEADER]).toBe(expected);
  });

  it('signs the same body differently at another time', () => {
    const first = webhookRequest('https://ingest.example', [PAYLOAD], SECRET, SIGNED_AT);
    const later = webhookRequest('https://ingest.example', [PAYLOAD], SECRET, SIGNED_AT + 1);
    expect(later.body).toBe(first.body);
    expect(later.headers[WEBHOOK_SIGNATURE_HEADER]).not.toBe(first.headers[WEBHOOK_SIGNATURE_HEADER]);
  });

  it('re-signs a retried webhook batch, so ingest does not refuse the retry as a replay', async () => {
    const received: IncomingHttpHeaders[] = [];
    const server = createServer((request, response) => {
      received.push(request.headers);
      request.resume();
      response.statusCode = received.length === 1 ? HttpStatus.ServiceUnavailable : HttpStatus.Ok;
      response.end('{}');
    });
    await new Promise<void>(listening => { server.listen(0, '127.0.0.1', listening); });
    try {
      const { port } = server.address() as AddressInfo;
      const result = await sendBatch(WEBHOOK_DESTINATION, [PAYLOAD], { baseUrl: `http://127.0.0.1:${port}`, secret: SECRET }, {});
      expect(result.ok).toBe(true);
      expect(received).toHaveLength(2);
      const [first, retry] = received.map(headers => headers[WEBHOOK_SIGNATURE_HEADER]);
      expect(retry).not.toBe(first);
    } finally {
      await new Promise(closed => { server.close(closed); });
    }
  });
});

describe('MAX_EVALUATION_BYTES mirrored from the ingest worker', () => {
  // The other webhook caps come from src/lib/core/obtool-contract.ts. This one
  // is still module-private in the ingest worker, so delivery copies it and
  // this test keeps the copy honest: if the worker tightens it, delivery
  // starts sending payloads the worker rejects, and nothing else would catch it.
  it('matches services/obtool-ingest/src/evaluations.ts', () => {
    const source = readFileSync(
      resolve(__dirname, '../../../services/obtool-ingest/src/evaluations.ts'),
      'utf8',
    );
    const delivery = readFileSync(resolve(__dirname, '../../../src/lib/dashboard/pipeline/evaluation-delivery.ts'), 'utf8');

    const pattern = /const MAX_EVALUATION_BYTES = ([0-9_]+)/;
    const fromSource = pattern.exec(source)?.[1];
    expect(fromSource, 'MAX_EVALUATION_BYTES not found in ingest worker').toBeDefined();
    expect(pattern.exec(delivery)?.[1], 'MAX_EVALUATION_BYTES not found in evaluation-delivery.ts').toBe(fromSource);
  });
});

describe('network failure handling', () => {
  // Guards three defects an earlier sender had: a thrown fetch escaped the
  // batch loop, no retry let one blip abort a long run, and no timeout let a
  // hung connection stall it.
  const SCRIPT = readFileSync(resolve(__dirname, '../../../src/lib/dashboard/pipeline/evaluation-delivery.ts'), 'utf8');

  it('never lets a transport error escape as an exception', () => {
    // postBatchOnce must convert a thrown fetch into a returned result.
    const once = SCRIPT.slice(SCRIPT.indexOf('async function postBatchOnce'));
    const body = once.slice(0, once.indexOf('\n}\n'));
    expect(body).toContain('try {');
    expect(body).toContain('catch');
    expect(body).toMatch(/retryable:\s*true/);
  });

  it('retries transient failures and logs once on exhaustion', () => {
    const retry = SCRIPT.slice(SCRIPT.indexOf('async function postBatch(request'));
    const body = retry.slice(0, retry.indexOf('\n}\n'));
    expect(body).toContain('MAX_SEND_ATTEMPTS');
    expect(body).toMatch(/console\.error\(`\[ingest\] giving up/);
  });

  it('retries throttling and server faults but not payload rejections', () => {
    // A 400 means the same bytes will be rejected again — retrying wastes the
    // budget and delays the real error reaching the operator.
    expect(SCRIPT).toMatch(/response\.status === HttpStatus\.TooManyRequests \|\| response\.status >= HttpStatus\.InternalServerError/);
  });

  it('bounds every request with a timeout', () => {
    expect(SCRIPT).toContain('AbortSignal.timeout(REQUEST_TIMEOUT_MS)');
  });
});

describe('the environment is a parameter, so a Worker can pass its bindings', () => {
  const ACCOUNT_REF = 'OBTOOL_API_KEY_WORKER_BOUND';
  const BOUND_KEY = 'key-from-bindings';
  const PAYLOAD: EvaluationPayload = { evaluationName: 'relevance', evaluator: 'rule', evaluatorType: 'rule', scoreValue: 0.9 };

  it('reads the ingest URL and the HMAC secret from the env it is given, an empty value reading as unset', () => {
    expect(resolveSendConfig({ [INGEST_URL_ENV]: DEV_OBTOOL_INGEST_URL, INJECT_HMAC_SECRET: 'hmac' }))
      .toEqual({ baseUrl: DEV_OBTOOL_INGEST_URL, secret: 'hmac' });
    expect(resolveSendConfig({ [INGEST_URL_ENV]: '', INJECT_HMAC_SECRET: '' })).toEqual({ baseUrl: undefined, secret: undefined });
  });

  it('refuses an ingest URL on a host that is not an obtool service', () => {
    const env = { [INGEST_URL_ENV]: 'https://ingest.example', INJECT_HMAC_SECRET: 'hmac' };
    expect(resolveIngestUrl(env)).toEqual({ refusal: expect.stringContaining('does not name an obtool service host') as string });
    expect(resolveSendConfig(env).baseUrl).toBeUndefined();
  });

  it('sends a keyed batch with the account key from the env it is given', async () => {
    const received: IncomingHttpHeaders[] = [];
    const server = createServer((request, response) => {
      received.push(request.headers);
      request.resume();
      response.end('{}');
    });
    await new Promise<void>(listening => { server.listen(0, '127.0.0.1', listening); });
    try {
      const { port } = server.address() as AddressInfo;
      const result = await sendBatch(ACCOUNT_REF, [PAYLOAD], { baseUrl: `http://127.0.0.1:${port}`, secret: undefined }, { [ACCOUNT_REF]: BOUND_KEY });
      expect(result.ok).toBe(true);
      expect(received.map(headers => headers.authorization)).toEqual([`Bearer ${BOUND_KEY}`]);
    } finally {
      await new Promise(closed => { server.close(closed); });
    }
  });

  it('refuses a keyed batch whose key the given env does not hold', async () => {
    await expect(sendBatch(ACCOUNT_REF, [PAYLOAD], { baseUrl: 'http://127.0.0.1:1', secret: undefined }, {})).rejects.toThrow(`${ACCOUNT_REF} is not set`);
  });
});
