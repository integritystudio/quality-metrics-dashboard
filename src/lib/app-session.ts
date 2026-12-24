import type { AppSession } from '../types/auth.js';
import { MeResponseSchema } from './validation/auth-schemas.js';

/** The session a `/api/me` or `/api/org/switch` body describes, or null when it is not one. */
export function appSessionFrom(body: unknown): AppSession | null {
  const parsed = MeResponseSchema.safeParse(body);
  if (!parsed.success) return null;
  const { email, permissions, allowedViews, activeOrg, memberships, role, isStaff } = parsed.data;
  return {
    email,
    permissions,
    allowedViews,
    ...(activeOrg !== undefined && { activeOrgId: activeOrg }),
    ...(memberships !== undefined && { memberships }),
    ...(role !== undefined && { role }),
    ...(isStaff !== undefined && { isStaff }),
  };
}
