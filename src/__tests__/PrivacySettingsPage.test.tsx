/**
 * PrivacySettingsPage against the real useApiQuery + react-query + apiFetch stack, with `fetch`
 * answering `/api/org/privacy` as the Worker would: the synced status, or 404 before a sync.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { PrivacySettingsPage } from '../pages/PrivacySettingsPage.js';
import { PRIVACY_API_PATH, type PrivacyStatus } from '../lib/validation/privacy-schemas.js';
import { TEST_ACCESS_TOKEN, makeQueryWrapper } from './support/query-harness.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../lib/http-constants.js';
import { WORKER_ERR_NO_PRIVACY_DATA } from '../lib/worker-contract.js';

const getAccessToken = () => Promise.resolve(TEST_ACCESS_TOKEN);

vi.mock('../contexts/AuthContext.js', () => ({
  useAuth: () => ({ session: null, getAccessToken }),
}));

const STATUS: PrivacyStatus = {
  orgId: 'b0000000-0000-4000-8000-0000000000e1',
  contentLevel: 'metadata',
  description: 'Ids, names, counts, durations and outcomes; no free text',
  storesTurnText: false,
  omitsFreeText: true,
  levelSetAt: '2026-12-11T21:13:57.000Z',
  turnContentOptedOut: false,
  rulesetVersion: 8,
  disabledCategories: ['email'],
  disableableCategories: ['email', 'phone', 'ipAddress'],
  changes: [{ setting: 'category:email', oldValue: null, newValue: 'off', changedAt: '2026-12-11T21:13:57.000Z', changedBy: 'operator-alice' }],
  levels: [{ level: 'redacted', description: 'Text after redaction' }, { level: 'metadata', description: 'No free text' }],
};

function answer(status: number, body: unknown) {
  vi.stubGlobal('fetch', (url: string) => Promise.resolve(url === PRIVACY_API_PATH
    ? new Response(JSON.stringify(body), { status, headers: { [CONTENT_TYPE_HEADER]: ContentType.Json } })
    : new Response(null, { status: HttpStatus.NotFound })));
}

function renderPage() {
  const { wrapper } = makeQueryWrapper();
  return render(<PrivacySettingsPage />, { wrapper });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('PrivacySettingsPage', () => {
  it('shows the level, the categories turned off and who changed them', async () => {
    answer(HttpStatus.Ok, STATUS);
    renderPage();

    expect(await screen.findByText('Content level: metadata')).toBeTruthy();
    expect(screen.getByText(STATUS.description)).toBeTruthy();
    expect(screen.getByText('Not stored at this level')).toBeTruthy();
    expect(screen.getByText('Version 8')).toBeTruthy();
    expect(screen.getByText('Email addresses: kept (redaction off)')).toBeTruthy();
    expect(screen.getByText('Phone numbers: redacted')).toBeTruthy();
    expect(screen.getByText('operator-alice')).toBeTruthy();
  });

  it("says the status is not synced yet on the worker's not-synced 404", async () => {
    answer(HttpStatus.NotFound, { error: WORKER_ERR_NO_PRIVACY_DATA });
    renderPage();

    expect(await screen.findByText('Privacy status not synced yet')).toBeTruthy();
    expect(screen.queryByText(/Content level:/)).toBeNull();
  });

  it('shows any other 404 as a failure, not as not synced', async () => {
    answer(HttpStatus.NotFound, { error: 'Not found' });
    renderPage();

    expect(await screen.findByText('Failed to load')).toBeTruthy();
    expect(screen.queryByText('Privacy status not synced yet')).toBeNull();
  });
});
