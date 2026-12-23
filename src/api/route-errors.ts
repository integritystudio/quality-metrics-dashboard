import { Hono, type Context } from 'hono';
import type { z } from 'zod';
import { sanitizeErrorForResponse } from './parent/error-sanitizer.js';
import { getQualityMetric } from './parent/quality-metrics.js';
import { isValidParam } from './api-constants.js';
import type { QualityMetricConfig } from './aggregates/metric-detail.js';
import { ErrorMessage } from '../lib/constants.js';
import { ERR_INVALID_METRIC_NAME, ERR_INVALID_QUERY, ID_PATTERN, QUERY_FIELD_ERRORS } from '../lib/query-schemas.js';
import { queryValidator, requireParam } from '../lib/query-validator.js';
import { HttpStatus } from '../lib/http-constants.js';

/** The shared fields' messages, plus the fields only this server reads. */
const DEV_QUERY_FIELD_ERRORS: Readonly<Record<string, string>> = {
  ...QUERY_FIELD_ERRORS,
  topN: ErrorMessage.InvalidTopN,
  bucketCount: ErrorMessage.InvalidBucketCount,
  buckets: ErrorMessage.InvalidBuckets,
  startDate: ErrorMessage.InvalidDateBound,
  endDate: ErrorMessage.InvalidDateBound,
};

/** Route middleware validating the query string; `c.req.valid('query')` reads the result. */
export function validQuery<T extends z.ZodType>(schema: T): ReturnType<typeof queryValidator<T>> {
  return queryValidator(schema, DEV_QUERY_FIELD_ERRORS, ERR_INVALID_QUERY);
}

/** A `:name` metric param and its config, or the 400 (malformed) / 404 (unknown) response the route returns instead. */
export function resolveMetric(c: Context, name: string): { name: string; config: QualityMetricConfig } | Response {
  if (!isValidParam(name, ID_PATTERN)) {
    return c.json({ error: ERR_INVALID_METRIC_NAME }, HttpStatus.BadRequest);
  }
  const config = getQualityMetric(name);
  if (!config) {
    return c.json({ error: `Unknown metric: ${name}` }, HttpStatus.NotFound);
  }
  return { name, config };
}

/** Every route app's `onError`: a sanitized 500. */
export function handleRouteError(err: Error, c: Context): Response {
  return c.json({ error: sanitizeErrorForResponse(err) }, HttpStatus.InternalServerError);
}

/** A dev API router that answers thrown errors through `handleRouteError`. */
export function createRouter(): Hono {
  const router = new Hono();
  router.onError(handleRouteError);
  return router;
}

/** 400s with `error` unless the `name` path param matches `ID_PATTERN`. */
export const requireId = (name: string, error: string): ReturnType<typeof requireParam> => requireParam(name, ID_PATTERN, error);
