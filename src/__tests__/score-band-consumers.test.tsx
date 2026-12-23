/**
 * QualityLiveIndicator and ConfidencePanel band through scoreColorBand
 * (the parent's SCORE_BAND_* thresholds), exposed as `data-band`; a live chip
 * whose metric the org has calibrated bands on that metric's own scale, as
 * ScoreBadge does. The live indicator runs on the real query stack with only
 * useAuth and fetch substituted; ConfidencePanel is rendered from props.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QualityLiveIndicator } from '../components/QualityLiveIndicator.js';
import { ConfidencePanel } from '../components/ConfidencePanel.js';
import { CalibrationProvider } from '../contexts/CalibrationContext.js';
import { HttpStatus } from '../lib/http-constants.js';
import type { CalibrationResponse } from '../lib/validation/dashboard-schemas.js';
import { MIN_QUANTILE_SAMPLE_SIZE } from '../lib/quality-utils.js';
import type { LiveMetric, QualityLiveData } from '../types.js';
import { TEST_ACCESS_TOKEN, jsonResponse, makeQueryWrapper, stubFetch } from './support/query-harness.js';

vi.mock('../contexts/AuthContext.js', () => ({
  useAuth: () => ({ session: { allowedViews: [] }, getAccessToken: () => Promise.resolve(TEST_ACCESS_TOKEN) }),
}));

const TIMESTAMP = '2026-01-15T12:00:00.000Z';

type MetricScore = Pick<LiveMetric, 'name' | 'score'>;

function liveData(metric: MetricScore): QualityLiveData {
  return {
    metrics: [{ ...metric, evaluatorType: 'seed', timestamp: TIMESTAMP }],
    sessionCount: 1,
    lastUpdated: TIMESTAMP,
  };
}

const LIVE_PATH = '/api/quality/live';
const CALIBRATION_PATH = '/api/calibration';

const CALIBRATED_DISTRIBUTION = { p10: 0.30, p25: 0.48, p50: 0.60, p75: 0.72, p90: 0.83 };
const CALIBRATED_METRICS = ['relevance', 'faithfulness', 'task_completion'];
const CALIBRATION: CalibrationResponse = {
  distributions: Object.fromEntries(CALIBRATED_METRICS.map((name) => [name, CALIBRATED_DISTRIBUTION])),
  sampleCounts: Object.fromEntries(CALIBRATED_METRICS.map((name) => [name, MIN_QUANTILE_SAMPLE_SIZE])),
  lastCalibrated: TIMESTAMP,
};
/** Adequate on the uniform scale, excellent on the calibrated one. */
const FAITHFULNESS: MetricScore = { name: 'faithfulness', score: 0.72 };

const unroutedPaths: string[] = [];

function stubFetchByPath(routes: Record<string, () => Promise<Response>>) {
  vi.stubGlobal('fetch', (path: string) => {
    const respond = routes[path];
    if (respond) return respond();
    unroutedPaths.push(path);
    return Promise.resolve(jsonResponse(null, HttpStatus.NotFound));
  });
}

function liveChip(name: string): HTMLElement {
  return screen.getByTitle((title) => title.startsWith(`${name}: `));
}

async function expectChipBand(name: string, band: string) {
  await waitFor(() => expect(liveChip(name)).toHaveAttribute('data-band', band));
}

function renderCalibratedIndicator(metric: MetricScore, readCalibration: () => Promise<Response>) {
  stubFetchByPath({
    [LIVE_PATH]: () => Promise.resolve(jsonResponse(liveData(metric))),
    [CALIBRATION_PATH]: readCalibration,
  });
  const { wrapper, queryClient } = makeQueryWrapper();
  render(<CalibrationProvider><QualityLiveIndicator /></CalibrationProvider>, { wrapper });
  return queryClient;
}

afterEach(() => {
  expect(unroutedPaths.splice(0), 'fetch paths with no stubbed route').toEqual([]);
});

describe('QualityLiveIndicator', () => {
  it.each([
    { name: 'relevance', score: 0.95, band: 'excellent' },
    { name: 'relevance', score: 0.85, band: 'good' },
    { name: 'coherence', score: 0.45, band: 'poor' },
    { name: 'hallucination', score: 0.05, band: 'excellent' },
    { name: 'hallucination', score: 0.9, band: 'failing' },
    { name: 'Hallucination', score: 0.9, band: 'failing' },
  ])('bands $name at $score as $band', async ({ name, score, band }) => {
    stubFetch(liveData({ name, score }));

    render(<QualityLiveIndicator />, makeQueryWrapper());

    await expectChipBand(name, band);
  });
});

describe('QualityLiveIndicator with calibration', () => {
  it.each([
    { name: 'faithfulness', score: 0.72, band: 'excellent' },
    { name: 'task_completion', score: 0.55, band: 'adequate' },
    { name: 'relevance', score: 0.75, band: 'good' },
    { name: 'coherence', score: 0.45, band: 'poor' },
  ])('bands $name at $score as $band', async ({ name, score, band }) => {
    renderCalibratedIndicator({ name, score }, () => Promise.resolve(jsonResponse(CALIBRATION)));

    await expectChipBand(name, band);
  });

  it('bands on the uniform scale until calibration arrives, then recolours', async () => {
    let deliverCalibration: (response: Response) => void = () => undefined;
    const calibrationArrives = new Promise<Response>((resolve) => {
      deliverCalibration = resolve;
    });

    renderCalibratedIndicator(FAITHFULNESS, () => calibrationArrives);

    await expectChipBand('faithfulness', 'adequate');
    deliverCalibration(jsonResponse(CALIBRATION));
    await expectChipBand('faithfulness', 'excellent');
  });

  it('stays on the uniform scale when the calibration read fails', async () => {
    const readCalibration = vi.fn(() => Promise.resolve(jsonResponse(null, HttpStatus.InternalServerError)));

    const queryClient = renderCalibratedIndicator(FAITHFULNESS, readCalibration);

    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(readCalibration).toHaveBeenCalled();
    await expectChipBand('faithfulness', 'adequate');
  });
});

describe('ConfidencePanel agreement', () => {
  it.each([
    { agreement: 0.95, band: 'excellent' },
    { agreement: 0.85, band: 'good' },
    { agreement: 0.3, band: 'failing' },
  ])('bands agreement $agreement as $band', ({ agreement, band }) => {
    render(
      <ConfidencePanel
        confidence={{ level: 'high', sampleCount: 10, scoreStdDev: null, evaluatorCount: 2, evaluatorAgreement: agreement }}
      />,
    );

    expect(screen.getByText(/%$/)).toHaveAttribute('data-band', band);
  });
});
