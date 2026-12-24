/**
 * The link a judge change email carries (`/admin/judge?org=<id>`), under the real `OrgProvider`,
 * router and react-query. Substituted: `useAuth`, which here reads the cached session as the real
 * provider does, and `fetch`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { useQuery } from '@tanstack/react-query';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { LinkedOrg } from '../components/LinkedOrg.js';
import { RequireAuth } from '../components/RequireAuth.js';
import { useOrg } from '../contexts/OrgContext.js';
import { APP_SESSION_QUERY_KEY } from '../lib/query-keys.js';
import { ROUTE_PATHS } from '../lib/routes.js';
import { HttpStatus } from '../lib/http-constants.js';
import type { AppSession, OrgMembershipSummary } from '../types/auth.js';
import { TEST_ACCESS_TOKEN, stubFetch } from './support/query-harness.js';
import { makeOrgQueryWrapper } from './support/org-query-harness.js';

const ORG_A = 'a0000000-0000-4000-8000-00000000000a';
const ORG_B = 'b0000000-0000-4000-8000-00000000000b';
const STRANGER_ORG = 'c0000000-0000-4000-8000-00000000000c';
const JUDGE_PAGE = ROUTE_PATHS.adminJudge;

const memberships: OrgMembershipSummary[] = [
  { orgId: ORG_A, slug: 'org-a', name: 'Org A', membershipRole: 'member', dashboardRole: 'read' },
  { orgId: ORG_B, slug: 'org-b', name: 'Org B', membershipRole: 'owner', dashboardRole: 'owner' },
];
const SESSION: AppSession = { email: 'owner@acme.example', permissions: ['dashboard.read'], allowedViews: [], activeOrgId: ORG_A, memberships, role: 'read', isStaff: false };
/** What the worker answers a switch to ORG_B with. */
const ME_IN_ORG_B = { email: SESSION.email, permissions: ['dashboard.read', 'dashboard.admin'], allowedViews: [], activeOrg: ORG_B, memberships, role: 'owner', isStaff: false };

const auth = vi.hoisted(() => ({ signedIn: true, isStaff: false }));
vi.mock('../contexts/AuthContext.js', () => ({
  useAuth: () => {
    const { data } = useQuery({ queryKey: APP_SESSION_QUERY_KEY, queryFn: () => SESSION, initialData: SESSION, staleTime: Infinity });
    return { session: auth.signedIn ? { ...data, isStaff: auth.isStaff } : null, isLoading: false, noOrg: false, getAccessToken: () => Promise.resolve(TEST_ACCESS_TOKEN) };
  },
}));

beforeEach(() => {
  globalThis.localStorage.clear();
  auth.signedIn = true;
  auth.isStaff = false;
});

function Page() {
  const { activeOrgId } = useOrg();
  return <p>judge of {activeOrgId}</p>;
}

function open(path: string, page = <LinkedOrg><Page /></LinkedOrg>) {
  const [pathname = '', searchPath = ''] = path.split('?');
  const { hook, searchHook, history } = memoryLocation({ path: pathname, searchPath, record: true });
  const { wrapper, queryClient } = makeOrgQueryWrapper();
  render(<Router hook={hook} searchHook={searchHook}>{page}</Router>, { wrapper });
  return { history, queryClient };
}

describe('LinkedOrg', () => {
  it('opens the linked org before the page shows, with that org\'s role, then drops the parameter', async () => {
    const fetchSpy = stubFetch(ME_IN_ORG_B);
    const { history, queryClient } = open(`${JUDGE_PAGE}?org=${ORG_B}`);

    expect(screen.queryByText(/judge of/)).not.toBeInTheDocument();
    expect(await screen.findByText(`judge of ${ORG_B}`)).toBeInTheDocument();
    expect(queryClient.getQueryData(APP_SESSION_QUERY_KEY)).toMatchObject({ activeOrgId: ORG_B, role: 'owner', permissions: ME_IN_ORG_B.permissions });
    await waitFor(() => expect(history.at(-1)).toBe(JUDGE_PAGE));
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('switches nothing when the linked org is already open', async () => {
    const fetchSpy = stubFetch({});
    const { history } = open(`${JUDGE_PAGE}?org=${ORG_A}`);

    expect(screen.getByText(`judge of ${ORG_A}`)).toBeInTheDocument();
    await waitFor(() => expect(history.at(-1)).toBe(JUDGE_PAGE));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([['a stranger', false], ['staff who are not a member', true]])('does not open an org for %s, nor show another org\'s page in its place', (_who, isStaff) => {
    auth.isStaff = isStaff;
    const fetchSpy = stubFetch({});
    open(`${JUDGE_PAGE}?org=${STRANGER_ORG}`);

    expect(screen.getByRole('alert')).toHaveTextContent('could not be opened');
    expect(screen.queryByText(/judge of/)).not.toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('says so when the switch fails, once, and links to the open org\'s page', async () => {
    const fetchSpy = stubFetch({ error: 'boom' }, { status: HttpStatus.InternalServerError });
    open(`${JUDGE_PAGE}?org=${ORG_B}`);

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be opened');
    expect(screen.getByRole('link')).toHaveAttribute('href', JUDGE_PAGE);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });
});

describe('RequireAuth', () => {
  it('keeps the linked org through sign-in', () => {
    auth.signedIn = false;
    const { history } = open(`${JUDGE_PAGE}?org=${ORG_B}`, <RequireAuth><Page /></RequireAuth>);

    expect(history.at(-1)).toBe(`${ROUTE_PATHS.login}?redirect=${encodeURIComponent(`${JUDGE_PAGE}?org=${ORG_B}`)}`);
  });
});
