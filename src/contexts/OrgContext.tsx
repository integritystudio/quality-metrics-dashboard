/**
 * Org context (P6, org-scoped-multi-tenancy.md): the client's view of the
 * active org and its memberships.
 *
 * - activeOrgId: the chosen org — localStorage choice when still valid,
 *   otherwise the session's server-resolved activeOrg. Threaded into every
 *   React Query key (useApiQuery) and every request header (api-client).
 * - switchOrg: POST /api/org/switch (server persists default_organization_id),
 *   then removes every other org's cached queries so no stale prior-org data
 *   can render after a switch (Risk 10).
 */

import { createContext, use, useState, useCallback, useMemo, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from './AuthContext.js';
import { apiFetch, getStoredOrgId, setStoredOrgId } from '../lib/api-client.js';
import { APP_SESSION_QUERY_KEY } from '../lib/query-keys.js';
import { appSessionFrom } from '../lib/app-session.js';
import type { OrgMembershipSummary } from '../types/auth.js';
import { CONTENT_TYPE_HEADER, ContentType } from '../lib/http-constants.js';

type OrgContextValue = {
  activeOrgId: string | null;
  memberships: OrgMembershipSummary[];
  isStaff: boolean;
  switchOrg: (orgId: string) => Promise<boolean>;
}

const OrgContext = createContext<OrgContextValue | null>(null);

export function OrgProvider({ children }: { children: ReactNode }) {
  const { session, getAccessToken } = useAuth();
  const queryClient = useQueryClient();
  const [chosenOrgId, setChosenOrgId] = useState<string | null>(() => getStoredOrgId());

  const memberships = useMemo(() => session?.memberships ?? [], [session?.memberships]);
  const isStaff = session?.isStaff ?? false;

  // A stored choice survives only while it names an org the user can still use
  // (member, or staff anywhere) — Risk 15's stale-default problem, client side.
  const activeOrgId = useMemo(() => {
    if (chosenOrgId && (isStaff || memberships.some(m => m.orgId === chosenOrgId))) {
      return chosenOrgId;
    }
    return session?.activeOrgId ?? null;
  }, [chosenOrgId, isStaff, memberships, session?.activeOrgId]);

  const switchOrg = useCallback(async (orgId: string): Promise<boolean> => {
    try {
      const token = await getAccessToken();
      // Deliberately the TARGET org in X-Org-Id, not the current one: the
      // middleware validates it against memberships either way, and using the
      // target keeps the switch working when the current org just became
      // invalid (e.g. the user was removed from it) — passing the stale org
      // would 403 the very request that escapes it.
      const res = await apiFetch(`/api/org/switch`, token, orgId, {
        method: 'POST',
        headers: { [CONTENT_TYPE_HEADER]: ContentType.Json },
        body: JSON.stringify({ orgId }),
      });
      if (!res.ok) return false;
      // The reply is the session under the new org. Guards read the role and permissions from it,
      // which would otherwise stay the previous org's until a reload.
      const switched = appSessionFrom(await res.json().catch(() => null));
      if (switched) queryClient.setQueryData(APP_SESSION_QUERY_KEY, switched);
      setStoredOrgId(orgId);
      setChosenOrgId(orgId);
      // Drop every other org's cached queries — prior-org data must never render
      // under the new org. No refetch here: every query key leads with the org
      // id, so the re-render moves each mounted query to a new-org key, which
      // fetches once. invalidateQueries() would first refetch the old keys with
      // the old X-Org-Id, one wasted round trip per mounted query.
      queryClient.removeQueries({
        predicate: (query) => query.queryKey[0] !== orgId && query.queryKey[0] !== APP_SESSION_QUERY_KEY[0],
      });
      return true;
    } catch {
      return false;
    }
  }, [getAccessToken, queryClient]);

  const value = useMemo(
    () => ({ activeOrgId, memberships, isStaff, switchOrg }),
    [activeOrgId, memberships, isStaff, switchOrg],
  );
  return <OrgContext value={value}>{children}</OrgContext>;
}

export function useOrg(): OrgContextValue {
  const ctx = use(OrgContext);
  if (!ctx) throw new Error('useOrg must be used within an OrgProvider');
  return ctx;
}

/**
 * Nullable variant for hooks that must work outside OrgProvider (tests, e2e
 * stubs). Returns null context instead of throwing.
 */
export function useOrgOptional(): OrgContextValue | null {
  return use(OrgContext);
}
