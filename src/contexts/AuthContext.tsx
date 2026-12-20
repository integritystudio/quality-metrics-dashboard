import { createContext, use, useCallback, useMemo, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth0, AUTH0_AUDIENCE } from '../lib/auth0.js';
import type { AppSession } from '../types/auth.js';
import { MeResponseSchema } from '../lib/validation/auth-schemas.js';
import { postActivityEvent } from '../lib/activity-logger.js';
import { apiFetch } from '../lib/api-client.js';
import { APP_SESSION_QUERY_KEY } from '../lib/query-keys.js';
import { HttpStatus } from '../lib/http-constants.js';
import { isWorkerNoData, WORKER_ERR_NO_ORG } from '../lib/worker-contract.js';

/** sessionStorage key used to prevent duplicate login events on page refresh. */
export const SESSION_LOGIN_KEY = 'obs:login_recorded';

/** Rejection reason when Auth0 resolves without a token (typed `string | undefined` since auth0-react 2.28). */
const MISSING_ACCESS_TOKEN_ERROR = 'Auth0 returned no access token';

type AuthContextValue = {
  session: AppSession | null;
  /**
   * Signed in to Auth0, but the worker refused `/api/me` because the user belongs to no org
   * (403 `WORKER_ERR_NO_ORG`). `session` is null then. Kept apart from "signed out": sending such
   * a user to /login looped, since Auth0 signs them straight back in and `/api/me` refuses again.
   */
  noOrg: boolean;
  isLoading: boolean;
  signOut: () => Promise<void>;
  getAccessToken: () => Promise<string>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * Record login once per browser tab session — guards against duplicate rows on page
 * refresh while still capturing the event on the initial sign-in redirect.
 */
function recordLoginOncePerTab(jwt: string): void {
  try {
    if (sessionStorage.getItem(SESSION_LOGIN_KEY)) return;
    sessionStorage.setItem(SESSION_LOGIN_KEY, '1');
    void postActivityEvent('login', jwt);
  } catch {
    // sessionStorage unavailable (private browsing, blocked) — skip silently.
  }
}

/** What `/api/me` answered: a session, the no-org refusal, or nothing usable. */
type SessionRead = AppSession | typeof NO_ORG | null;
const NO_ORG = 'no-org';

async function isNoOrgRefusal(res: Response): Promise<boolean> {
  if (res.status !== HttpStatus.Forbidden) return false;
  const body: unknown = await res.json().catch(() => null);
  return isWorkerNoData(body, WORKER_ERR_NO_ORG);
}

async function fetchAppSession(jwt: string, signal: AbortSignal): Promise<SessionRead> {
  try {
    const res = await apiFetch(`/api/me`, jwt, null, { method: 'GET', signal });
    if (!res.ok) return (await isNoOrgRefusal(res)) ? NO_ORG : null;
    const data: unknown = await res.json();
    const meResult = MeResponseSchema.safeParse(data);
    if (!meResult.success) return null;
    const me = meResult.data;
    return {
      email: me.email,
      roles: me.roles,
      permissions: me.permissions,
      allowedViews: me.allowedViews,
      ...(me.activeOrg !== undefined && { activeOrgId: me.activeOrg }),
      ...(me.memberships !== undefined && { memberships: me.memberships }),
      ...(me.role !== undefined && { role: me.role }),
      ...(me.isStaff !== undefined && { isStaff: me.isStaff }),
    };
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const { isLoading: auth0Loading, isAuthenticated, getAccessTokenSilently, logout } = useAuth0();
  const getAccessToken = useCallback(async (): Promise<string> => {
    const token = await getAccessTokenSilently({ authorizationParams: { audience: AUTH0_AUDIENCE } });
    if (!token) throw new Error(MISSING_ACCESS_TOKEN_ERROR);
    return token;
  }, [getAccessTokenSilently]);

  const sessionQuery = useQuery({
    queryKey: APP_SESSION_QUERY_KEY,
    enabled: !auth0Loading && isAuthenticated,
    queryFn: async ({ signal }) => {
      const jwt = await getAccessToken();
      const read = await fetchAppSession(jwt, signal);
      if (read !== null && read !== NO_ORG) recordLoginOncePerTab(jwt);
      return read;
    },
    // One read per sign-in: a failed /api/me means no session, never a retry loop,
    // and an offline load settles to no session instead of pausing on the loading screen.
    retry: false,
    staleTime: Infinity,
    networkMode: 'always',
  });

  const read = isAuthenticated ? sessionQuery.data ?? null : null;
  const noOrg = read === NO_ORG;
  const session = read === NO_ORG ? null : read;
  const isLoading = auth0Loading || (isAuthenticated && sessionQuery.isPending);

  const handleSignOut = useCallback(async () => {
    if (session) {
      const jwt = await getAccessToken().catch(() => null);
      if (jwt) void apiFetch(`/api/logout`, jwt, null, { method: 'POST' }).catch(() => undefined);
    }
    // Deliberately no session clear here. logout() resolves after CALLING
    // window.location.assign, while the page is still alive — clearing the
    // session at that point re-renders RequireAuth → /login, whose auto
    // loginWithRedirect issues a second navigation that stomps the pending
    // /v2/logout one; Auth0's still-live session then silently re-authenticates
    // and the user lands back signed-in. On success the page unloads and takes
    // all local state with it; on failure the rejection propagates so Layout
    // can re-enable its button and the user retries.
    await logout({ logoutParams: { returnTo: window.location.origin } });
  }, [session, logout, getAccessToken]);

  const value = useMemo<AuthContextValue>(
    () => ({ session, noOrg, isLoading, signOut: handleSignOut, getAccessToken }),
    [session, noOrg, isLoading, handleSignOut, getAccessToken],
  );

  return (
    <AuthContext value={value}>
      {children}
    </AuthContext>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = use(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}
