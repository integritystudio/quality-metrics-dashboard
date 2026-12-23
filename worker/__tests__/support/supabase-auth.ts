/**
 * Supabase as the auth middleware sees it: the signed-in user's `users` row and their memberships.
 *
 * Only the middleware's own two reads are answered here. A route's reads and writes of the same
 * tables go to `others`, as does every other request.
 */
import { HttpStatus } from '../../../src/lib/http-constants.js';
import { jsonResponse } from './http.js';
import type { FetchLike } from './jwt.js';
import type { membershipRows } from './worker-env.js';

const USERS_PATH = '/rest/v1/users';
const MEMBERSHIPS_PATH = '/rest/v1/organization_memberships';
/** The embed that sets the middleware's membership read apart from the admin routes' reads. */
const ORGANIZATION_EMBED = 'organizations(';

type MembershipRow = ReturnType<typeof membershipRows>[number] & { status?: string };

export type SupabaseUser = {
  userId: string;
  defaultOrgId?: string | undefined;
  /** Rows as `membershipRows` builds them; one that carries a `status` is subject to the request's filter on it. */
  memberships: readonly MembershipRow[];
};

/** An empty 200, for requests whose answer the test does not read. */
export const emptyOk: FetchLike = () => Promise.resolve(new Response(null, { status: HttpStatus.Ok }));

function passesStatusFilter(status: string | undefined, filter: string | null): boolean {
  return status === undefined || filter === null || filter === `eq.${status}`;
}

/** Answers the auth middleware's reads for `user` and hands every other request to `others`. */
export function withSupabaseAuth({ userId, defaultOrgId, memberships }: SupabaseUser, others: FetchLike = emptyOk): FetchLike {
  return (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === USERS_PATH && searchParams.has('auth0_id')) {
      return Promise.resolve(jsonResponse([{ id: userId, email: 'user@test.com', default_organization_id: defaultOrgId ?? null }]));
    }
    if (pathname === MEMBERSHIPS_PATH && searchParams.get('select')?.includes(ORGANIZATION_EMBED)) {
      const filter = searchParams.get('status');
      return Promise.resolve(jsonResponse(memberships.filter(({ status }) => passesStatusFilter(status, filter))));
    }
    return others(url, init);
  };
}
