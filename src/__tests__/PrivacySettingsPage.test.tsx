/**
 * PrivacySettingsPage against the real useApiQuery + react-query + apiFetch stack, with `fetch`
 * answering `/api/org/privacy` as the Worker would: the synced status, or 404 before a sync.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { PrivacySettingsPage } from '../pages/PrivacySettingsPage.js';
import { PRIVACY_API_PATH, PRIVACY_CATEGORY_API_PATH, type PrivacyStatus } from '../lib/validation/privacy-schemas.js';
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
  vi.restoreAllMocks();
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

describe('turning a category off or on', () => {
  type Put = { url: string; body: unknown };

  /** The Worker answering the read with STATUS and a change with `reply`; returns the changes sent. */
  function answerChange(status: number, reply: unknown): Put[] {
    const puts: Put[] = [];
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      const isPut = init?.method === 'PUT';
      if (isPut) puts.push({ url, body: JSON.parse(init.body as string) as unknown });
      return Promise.resolve(new Response(JSON.stringify(isPut ? reply : STATUS), {
        status: isPut ? status : HttpStatus.Ok, headers: { [CONTENT_TYPE_HEADER]: ContentType.Json },
      }));
    });
    return puts;
  }

  it('turns a category off once confirmed and shows the status the change left', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const puts = answerChange(HttpStatus.Ok, { ...STATUS, disabledCategories: ['email', 'phone'] });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Turn redaction off for Phone numbers' }));

    expect(await screen.findByText('Phone numbers: kept (redaction off)')).toBeTruthy();
    expect(puts).toEqual([{ url: `${PRIVACY_CATEGORY_API_PATH}/phone`, body: { redacted: false } }]);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('sends nothing when the confirmation is declined', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const puts = answerChange(HttpStatus.Ok, STATUS);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Turn redaction off for Phone numbers' }));

    expect(puts).toEqual([]);
    expect(screen.getByText('Phone numbers: redacted')).toBeTruthy();
  });

  it('turns a category back on without asking', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    const puts = answerChange(HttpStatus.Ok, { ...STATUS, disabledCategories: [] });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Turn redaction on for Email addresses' }));

    expect(await screen.findByText('Email addresses: redacted')).toBeTruthy();
    expect(puts).toEqual([{ url: `${PRIVACY_CATEGORY_API_PATH}/email`, body: { redacted: true } }]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("shows the worker's reason and leaves the setting as it was when a change is refused", async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    answerChange(HttpStatus.Forbidden, { error: 'Only an org owner or admin may change privacy settings' });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Turn redaction off for Phone numbers' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Only an org owner or admin may change privacy settings');
    expect(screen.getByText('Phone numbers: redacted')).toBeTruthy();
  });
});
