/**
 * A signed-in user with no org membership. The worker answers every route, /api/me included,
 * with 403 `WORKER_ERR_NO_ORG`. Before, the client read that as "no session": RequireAuth sent
 * the user to /login, Auth0 signed them straight back in, /api/me refused again, and the browser
 * bounced between the dashboard and Auth0, while CalibrationProvider fired a refused request on
 * every load. Now the no-organization page is shown and nothing else is requested.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, cleanup, within, fireEvent } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { AuthProvider } from '../contexts/AuthContext.js';
import { CalibrationProvider } from '../contexts/CalibrationContext.js';
import { RequireAuth } from '../components/RequireAuth.js';
import { WORKER_ERR_NO_ORG } from '../lib/worker-contract.js';
import { LANDING_SIGN_IN_URL } from '../lib/constants.js';
import { HttpStatus } from '../lib/http-constants.js';

const mockLogout = vi.fn();

vi.mock('../lib/auth0.js', () => ({
  useAuth0: () => ({
    isLoading: false,
    isAuthenticated: true,
    getAccessTokenSilently: () => Promise.resolve('mock-access-token'),
    logout: mockLogout,
  }),
  AUTH0_AUDIENCE: 'https://placeholder.api.dev',
}));

const ME_URL = '/api/me';
const CALIBRATION_URL = '/api/calibration';
const ACTIVITY_URL = '/api/activity';
const DASHBOARD_TEXT = 'dashboard content';

type FetchCall = [string, RequestInit | undefined];

function json(body: unknown, status: number): Promise<Response> {
  return Promise.resolve(new Response(JSON.stringify(body), { status }));
}

/** Answers /api/me with `me`, and every other route with an empty 404. */
function stubFetch(me: () => Promise<Response>): ReturnType<typeof vi.fn> {
  const fetchSpy = vi.fn().mockImplementation((url: string) =>
    url === ME_URL ? me() : json({ error: 'No calibration data available' }, HttpStatus.NotFound));
  vi.stubGlobal('fetch', fetchSpy);
  return fetchSpy;
}

function urlsCalled(fetchSpy: ReturnType<typeof vi.fn>): string[] {
  return (fetchSpy.mock.calls as FetchCall[]).map(([url]) => url);
}

function renderApp() {
  const location = memoryLocation({ path: '/', record: true });
  function Wrapper({ children }: { children: ReactNode }) {
    const [queryClient] = useState(() => new QueryClient());
    return (
      <QueryClientProvider client={queryClient}>
        <Router hook={location.hook}>
          <AuthProvider>
            <CalibrationProvider>{children}</CalibrationProvider>
          </AuthProvider>
        </Router>
      </QueryClientProvider>
    );
  }
  const { container } = render(<RequireAuth><div>{DASHBOARD_TEXT}</div></RequireAuth>, { wrapper: Wrapper });
  return { scope: within(container), location };
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  mockLogout.mockImplementation(() => Promise.resolve());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a signed-in user with no organization', () => {
  it('sees the no-organization page, with the way to get one, and is not sent to /login', async () => {
    stubFetch(() => json({ error: WORKER_ERR_NO_ORG }, HttpStatus.Forbidden));
    const { scope, location } = renderApp();

    await waitFor(() => {
      expect(scope.getByRole('heading', { name: 'No organization yet' })).toBeDefined();
    });
    expect(scope.getByRole('link', { name: /Get an API key/ }).getAttribute('href')).toBe(LANDING_SIGN_IN_URL);
    expect(scope.queryByText(DASHBOARD_TEXT)).toBeNull();
    expect(location.history).toEqual(['/']);
  });

  it('requests nothing but /api/me: no calibration read, no login event', async () => {
    const fetchSpy = stubFetch(() => json({ error: WORKER_ERR_NO_ORG }, HttpStatus.Forbidden));
    const { scope } = renderApp();

    await waitFor(() => {
      expect(scope.getByRole('heading', { name: 'No organization yet' })).toBeDefined();
    });
    expect(urlsCalled(fetchSpy)).toEqual([ME_URL]);
  });

  it('signs out from the page', async () => {
    stubFetch(() => json({ error: WORKER_ERR_NO_ORG }, HttpStatus.Forbidden));
    const { scope } = renderApp();

    fireEvent.click(await scope.findByRole('button', { name: 'Sign out' }));

    await waitFor(() => {
      expect(mockLogout).toHaveBeenCalledTimes(1);
    });
  });
});

describe('other /api/me answers keep their old handling', () => {
  it('sends a user refused with a different 403 to /login, without the page', async () => {
    stubFetch(() => json({ error: 'Forbidden' }, HttpStatus.Forbidden));
    const { scope, location } = renderApp();

    await waitFor(() => {
      expect(location.history.at(-1)).toMatch(/^\/login/);
    });
    expect(scope.queryByRole('heading', { name: 'No organization yet' })).toBeNull();
  });

  it('renders the dashboard for a user with an org, and reads its calibration', async () => {
    const fetchSpy = stubFetch(() => json({
      email: 'user@test.com',
      roles: ['operator'],
      permissions: ['dashboard.read'],
      allowedViews: ['operator'],
    }, HttpStatus.Ok));
    const { scope } = renderApp();

    await waitFor(() => {
      expect(scope.getByText(DASHBOARD_TEXT)).toBeDefined();
    });
    await waitFor(() => {
      expect(urlsCalled(fetchSpy)).toContain(CALIBRATION_URL);
    });
    expect(urlsCalled(fetchSpy)).toContain(ACTIVITY_URL);
  });
});
