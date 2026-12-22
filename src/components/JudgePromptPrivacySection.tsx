import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useApiQuery } from '../hooks/useApiQuery.js';
import { useAuth } from '../contexts/AuthContext.js';
import { useOrgOptional } from '../contexts/OrgContext.js';
import { apiFetch } from '../lib/api-client.js';
import { CONTENT_TYPE_HEADER, ContentType } from '../lib/http-constants.js';
import { SKELETON_HEIGHT_MD } from '../lib/constants.js';
import { JUDGE_SETTINGS_API_PATH, JudgeSettingsSchema, type JudgeSettings } from '../lib/validation/judge-settings-schemas.js';
import { PERMISSION } from '../lib/org-rbac.js';
import { DetailPageHeader } from './DetailPageHeader.js';
import { PageShell } from './PageShell.js';

const JUDGE_SETTINGS_QUERY_KEY = ['org', 'judge-settings'] as const;
const ERR_SAVE = 'Failed to save the judge prompt setting';
const ERR_NETWORK = 'Network error';
const READ_ONLY_NOTE = 'Only an organization owner or admin can change this.';
const PRIVATE_EXPLANATION = 'While on, no judge prompt is sent on this organization\'s own provider key, so it is not judged on that key. Nothing runs on the platform\'s key instead.';

/**
 * The active org's judge prompt setting: public by default. Every member can see it; only a session
 * holding `dashboard.admin` can change it (decided 2026-12-22), so for anyone else the checkbox is
 * read-only. The server refuses such a write too. Bound server-side to the session's active org.
 */
export function JudgePromptPrivacySection() {
  const { getAccessToken, session } = useAuth();
  const canEdit = session?.permissions.includes(PERMISSION.admin) ?? false;
  const activeOrgId = useOrgOptional()?.activeOrgId ?? null;
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useApiQuery<unknown, JudgeSettings>(JUDGE_SETTINGS_QUERY_KEY, () => JUDGE_SETTINGS_API_PATH, {
    select: (raw) => JudgeSettingsSchema.parse(raw),
  });

  const mutation = useMutation({
    networkMode: 'always',
    mutationFn: async (promptsPrivate: boolean) => {
      let res: Response;
      try {
        res = await apiFetch(JUDGE_SETTINGS_API_PATH, await getAccessToken(), activeOrgId, {
          method: 'PUT',
          headers: { [CONTENT_TYPE_HEADER]: ContentType.Json },
          body: JSON.stringify({ promptsPrivate } satisfies JudgeSettings),
        });
      } catch {
        throw new Error(ERR_NETWORK);
      }
      if (!res.ok) throw new Error(ERR_SAVE);
    },
    onSettled: async () => queryClient.invalidateQueries({ queryKey: [activeOrgId, ...JUDGE_SETTINGS_QUERY_KEY] }),
  });

  return (
    <PageShell isLoading={isLoading} error={error} skeletonHeight={SKELETON_HEIGHT_MD}>
      <DetailPageHeader title="Judge Prompts" />
      <div className="card">
        <label className="text-xs">
          <input
            type="checkbox"
            checked={data?.promptsPrivate ?? false}
            disabled={!canEdit || mutation.isPending || data === undefined}
            onChange={(event) => mutation.mutate(event.target.checked)}
          />
          {' '}Keep judge prompts private
        </label>
        <div className="text-xs text-muted mt-1">{PRIVATE_EXPLANATION}</div>
        {!canEdit && <div className="text-xs text-muted mt-1">{READ_ONLY_NOTE}</div>}
        {mutation.error && <div className="text-xs text-critical mt-1" role="alert">{mutation.error.message}</div>}
      </div>
    </PageShell>
  );
}
