import { useMutation, useQueryClient, type QueryKey, type UseMutationResult } from '@tanstack/react-query';
import { useAuth } from '../contexts/AuthContext.js';
import { useOrgOptional } from '../contexts/OrgContext.js';
import { apiFetch } from '../lib/api-client.js';
import { CONTENT_TYPE_HEADER, ContentType } from '../lib/http-constants.js';

export type ApiMutationRequest = {
  path: string;
  method: 'POST' | 'PUT' | 'DELETE';
  /** Sent as JSON; omitted when undefined. */
  body?: unknown;
  /** Shown when the worker refuses without a message of its own. */
  failureMessage: string;
}

/** The worker's `{ error }` message, or `fallback`. */
async function refusalMessage(res: Response, fallback: string): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  if (typeof body !== 'object' || body === null || !('error' in body)) return fallback;
  const { error } = body;
  return typeof error === 'string' && error !== '' ? error : fallback;
}

/**
 * One write to the worker, the counterpart of `useApiQuery`: the bearer token and the active org
 * go out through `apiFetch`, and the thrown error's message is what the page shows.
 *
 * - `networkMode: 'always'`: the default pauses a mutation while the browser reports offline and
 *   sends it on reconnect. A confirmed change must fail with `networkMessage` instead.
 * - `networkMessage` also covers a failed token fetch: either way nothing was sent.
 * - `onStart` and `onSuccess` run even when a refetch unmounts the calling component, which
 *   callbacks passed to `mutate` do not.
 * - `invalidates` holds query keys as given to `useApiQuery`, without the org it leads them with.
 * - `mutationKey` groups mutations that reload the same lists: they reload once the group's last
 *   in-flight mutation settles, and the reload is not awaited, or it would count as in flight.
 *   Without it the mutation stays pending until its reload is done.
 */
export function useApiMutation<TVars, TData = void>({ request, networkMessage, readResponse, onStart, onSuccess, invalidates = [], mutationKey }: {
  request: (vars: TVars) => ApiMutationRequest;
  networkMessage: string;
  /** Reads an ok response; throw to show the thrown message as the mutation's error. */
  readResponse: (res: Response, vars: TVars) => Promise<TData> | TData;
  onStart?: () => void;
  onSuccess?: (data: TData, vars: TVars) => void;
  invalidates?: readonly QueryKey[];
  mutationKey?: QueryKey;
}): UseMutationResult<TData, Error, TVars> {
  const { getAccessToken } = useAuth();
  const queryClient = useQueryClient();
  const activeOrgId = useOrgOptional()?.activeOrgId ?? null;

  return useMutation<TData, Error, TVars>({
    ...(mutationKey !== undefined && { mutationKey }),
    networkMode: 'always',
    mutationFn: async (vars) => {
      const { path, method, body, failureMessage } = request(vars);
      let res: Response;
      try {
        res = await apiFetch(path, await getAccessToken(), activeOrgId, {
          method,
          headers: { [CONTENT_TYPE_HEADER]: ContentType.Json },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
      } catch {
        throw new Error(networkMessage);
      }
      if (!res.ok) throw new Error(await refusalMessage(res, failureMessage));
      return readResponse(res, vars);
    },
    onMutate: () => { onStart?.(); },
    onSuccess: (data, vars) => { onSuccess?.(data, vars); },
    onSettled: async () => {
      // onSettled runs while this mutation still counts as pending, so 1 means it is the last.
      if (mutationKey !== undefined && queryClient.isMutating({ mutationKey }) > 1) return;
      // Refetch in place, not under a new key: a new key has no data yet, so PageShell would swap
      // the page for a skeleton and unmount the form or row whose error was just set.
      const reload = Promise.all(invalidates.map(async (key) => queryClient.invalidateQueries({ queryKey: [activeOrgId, ...key] })));
      if (mutationKey === undefined) await reload;
    },
  });
}
