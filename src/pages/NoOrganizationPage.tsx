import { useState } from 'react';
import { useAuth } from '../contexts/AuthContext.js';
import { LANDING_SIGN_IN_URL } from '../lib/constants.js';

/**
 * For a signed-in user who belongs to no organization: the worker answers every route with
 * 403 `WORKER_ERR_NO_ORG`, so no dashboard page can load. A user gets a personal org with their
 * first API key, which they create in the landing app.
 */
export function NoOrganizationPage() {
  const { signOut } = useAuth();
  const [signingOut, setSigningOut] = useState(false);

  const handleSignOut = (): void => {
    setSigningOut(true);
    signOut().catch(() => setSigningOut(false));
  };

  return (
    <div className="empty-state">
      <h2>No organization yet</h2>
      <p>
        You are signed in, but your account does not belong to an organization, so there is no
        dashboard to show yet. Your first API key creates your organization.
      </p>
      <p>
        <a href={LANDING_SIGN_IN_URL}>Get an API key at Integrity Studio</a>
        , then come back and reload this page.
      </p>
      <p>
        If you expected a team&apos;s dashboard, sign in there and use Join your team.
      </p>
      <p>
        <button type="button" className="btn-xs" onClick={handleSignOut} disabled={signingOut}>
          Sign out
        </button>
      </p>
    </div>
  );
}
