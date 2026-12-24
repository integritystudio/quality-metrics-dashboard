import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'wouter';
import { useOrg } from '../contexts/OrgContext.js';
import { LINKED_ORG_PARAM } from '../lib/routes.js';

/**
 * Opens the org an emailed link names (`?org=`) before showing the page, so an owner of several
 * orgs lands on the one that changed. Wrap it around the page's permission guard, which reads the
 * open org's role. Only an org the user is a member of is opened, staff included: a link must not
 * move anyone into another org. The parameter is dropped once it has been followed, so choosing
 * another org afterwards is not undone.
 */
export function LinkedOrg({ children }: { children: ReactNode }) {
  const [searchParams] = useSearchParams();
  const [location, navigate] = useLocation();
  const { activeOrgId, memberships, switchOrg } = useOrg();
  const [failedOrgId, setFailedOrgId] = useState<string | null>(null);

  const linkedOrgId = searchParams.get(LINKED_ORG_PARAM);
  const isOpen = linkedOrgId === null || linkedOrgId === activeOrgId;
  const cannotOpen = !isOpen && (failedOrgId === linkedOrgId || !memberships.some(({ orgId }) => orgId === linkedOrgId));

  useEffect(() => {
    if (linkedOrgId === null || cannotOpen) return;
    if (isOpen) {
      navigate(location, { replace: true });
      return;
    }
    void switchOrg(linkedOrgId).then((switched) => {
      if (!switched) setFailedOrgId(linkedOrgId);
    });
  }, [linkedOrgId, isOpen, cannotOpen, switchOrg, navigate, location]);

  if (cannotOpen) {
    return (
      <div className="empty-state" role="alert">
        <h2>This link&apos;s organization could not be opened</h2>
        <p>You may no longer be a member of it. If you are, reload the page to try again.</p>
        <p><Link href={location}>Continue with the organization you have open</Link></p>
      </div>
    );
  }
  if (!isOpen) return <div className="auth-loading" role="status" aria-label="Opening the organization" />;
  return <>{children}</>;
}
