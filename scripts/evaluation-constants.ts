/**
 * Telemetry paths and evaluation markers shared by the pipeline stages.
 *
 * Kept apart from judge-evaluations.ts so a stage that needs only these
 * (trace-coverage) does not load the judge and its dependencies.
 */

import { getTelemetryDir } from '../../src/lib/core/constants-telemetry.js';

export const HOME = process.env.HOME ?? '';
// The parent's getTelemetryDir() is the one reader of `TELEMETRY_DIR` (default
// ~/.claude-history/telemetry, where the hooks write), read at each call so a run
// can be pointed at a scratch directory.
export { getTelemetryDir };
/**
 * Where `.calibration-state.json` lives: derive writes it, and publish-calibration.ts reads it
 * to build `meta:calibration`. One constant for both: when the reader and writer used different
 * directories, the reader found nothing and the dashboard served stale percentiles.
 */
export function getCalibrationStateDir(): string {
  return getTelemetryDir();
}
