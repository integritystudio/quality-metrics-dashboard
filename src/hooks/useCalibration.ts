import type { UseQueryResult } from '@tanstack/react-query';
import type { PercentileDistribution } from '../lib/quality-utils.js';
import type { CalibrationResponse } from '../lib/validation/dashboard-schemas.js';
import { STALE_TIME } from '../lib/constants.js';
import { isWorkerNoData, WORKER_ERR_NO_CALIBRATION_DATA } from '../lib/worker-contract.js';
import { useApiQuery } from './useApiQuery.js';
import { useAuth } from '../contexts/AuthContext.js';

export type MetricCalibration = {
  distribution: PercentileDistribution;
  sampleSize: number;
}

/**
 * The org's calibration, or `undefined` while loading or when none has been synced:
 * a new org has none, and the worker's 404 for that is no data, not an error.
 */
export function useCalibration(): UseQueryResult<CalibrationResponse | undefined> {
  // CalibrationProvider wraps every route, /login and the no-org page included: read only
  // with a session, or each of those fires a request the worker can only refuse.
  const { session } = useAuth();
  return useApiQuery<CalibrationResponse | null, CalibrationResponse | undefined>(
    ['calibration'],
    () => `/api/calibration`,
    {
      enabled: session !== null,
      staleTime: STALE_TIME.AGGREGATE,
      retry: 1,
      onNotFound: (body) => (isWorkerNoData(body, WORKER_ERR_NO_CALIBRATION_DATA) ? null : undefined),
      select: (raw) => raw ?? undefined,
    },
  );
}

export function getMetricCalibration(
  data: CalibrationResponse | undefined,
  metricName: string,
): MetricCalibration | undefined {
  if (!data) return undefined;
  const distribution = data.distributions[metricName];
  const sampleSize = data.sampleCounts[metricName];
  if (!distribution || sampleSize == null) return undefined;
  return { distribution, sampleSize };
}
