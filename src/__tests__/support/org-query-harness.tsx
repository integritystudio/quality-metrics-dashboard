/**
 * `makeQueryWrapper` with the real `OrgProvider` nested inside, for tests that need an
 * active org. Kept apart from query-harness so that tests without one do not load
 * `OrgContext`. The active org comes from the session the per-file `useAuth` mock returns.
 */

import type { ReactNode } from 'react';
import { OrgProvider } from '../../contexts/OrgContext.js';
import { makeQueryWrapper } from './query-harness.js';

export function makeOrgQueryWrapper() {
  const { wrapper: QueryWrapper, queryClient } = makeQueryWrapper();
  function OrgQueryWrapper({ children }: { children: ReactNode }) {
    return <QueryWrapper><OrgProvider>{children}</OrgProvider></QueryWrapper>;
  }
  return { wrapper: OrgQueryWrapper, queryClient };
}
