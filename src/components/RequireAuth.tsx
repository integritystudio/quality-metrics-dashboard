import { type ReactNode } from 'react';
import { Redirect, useLocation, useSearch } from 'wouter';
import { useAuth } from '../contexts/AuthContext.js';
import { NoOrganizationPage } from '../pages/NoOrganizationPage.js';

type RequireAuthProps = {
  children: ReactNode;
}

export function RequireAuth({ children }: RequireAuthProps) {
  const { session, noOrg, isLoading } = useAuth();
  const [location] = useLocation();
  const search = useSearch();

  if (isLoading) return <div className="auth-loading" role="status" aria-label="Loading" />;
  // Before the redirect: /login would sign this user straight back in, and loop.
  if (noOrg) return <NoOrganizationPage />;
  if (!session) {
    const page = search ? `${location}?${search}` : location;
    const redirect = location !== '/login' ? `?redirect=${encodeURIComponent(page)}` : '';
    return <Redirect to={`/login${redirect}`} />;
  }
  return <>{children}</>;
}
