/**
 * The active org's content privacy (parent docs/BACKLOG.md REDACTION-CONTENT-LEVELS, step 3):
 * how much free text its telemetry may carry, whether its turns are stored for the judge, which
 * redaction categories it turned off, and who changed each setting. An org admin may turn a
 * category off or back on here (step 4); the level is set by an operator in the parent's D1.
 * The status is what the KV sync Workflow last read from D1, or what a change made here left, so
 * an operator's change shows after the next run.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../contexts/AuthContext.js';
import { useOrgOptional } from '../contexts/OrgContext.js';
import { apiFetch } from '../lib/api-client.js';
import { CONTENT_TYPE_HEADER, ContentType } from '../lib/http-constants.js';
import { useApiQuery } from '../hooks/useApiQuery.js';
import { DetailPageHeader } from '../components/DetailPageHeader.js';
import { PageShell } from '../components/PageShell.js';
import { EmptyState } from '../components/EmptyState.js';
import { FieldList, FieldRow } from '../components/FieldList.js';
import { MonoTableHead, type TableColumn } from '../components/MonoTableHead.js';
import { TimestampCell } from '../components/TimestampCell.js';
import { SKELETON_HEIGHT_MD } from '../lib/constants.js';
import { isWorkerNoData, WORKER_ERR_NO_PRIVACY_DATA } from '../lib/worker-contract.js';
import { PRIVACY_API_PATH, PRIVACY_CATEGORY_API_PATH, PrivacyStatusSchema, type PrivacyStatus, type SetPrivacyCategoryRequest } from '../lib/validation/privacy-schemas.js';

const PRIVACY_QUERY_KEY = ['org', 'privacy'] as const;

/** Display names for the categories an org may turn off; an unknown one shows as written. */
const CATEGORY_LABELS: Record<string, string> = { email: 'Email addresses', phone: 'Phone numbers', ipAddress: 'IP addresses' };

const ERR_NETWORK = 'Network error: no answer from the server, so the change may not have been saved. Reload to check.';
const ERR_CHANGE_FAILED = 'Changing the privacy setting failed';
const confirmTurnOff = (label: string): string =>
  `Stop redacting ${label.toLowerCase()} in this organization's turns? Turns shipped from now on keep them, and the judge reads them. Turning redaction back on does not change turns already stored.`;

const CHANGE_COLUMNS: readonly TableColumn[] = [{ label: 'When' }, { label: 'Setting' }, { label: 'From' }, { label: 'To' }, { label: 'By' }];

const categoryLabel = (category: string): string => CATEGORY_LABELS[category] ?? category;

/** Module scope, so react-query keeps one `select` and parses once per fetch, not per render. */
const selectPrivacy = (raw: unknown): PrivacyStatus | null => (raw === null ? null : PrivacyStatusSchema.parse(raw));

function turnTextLabel({ turnContentOptedOut, storesTurnText }: PrivacyStatus): string {
  if (turnContentOptedOut) return 'Opted out: turns are refused';
  return storesTurnText ? 'Stored, after redaction' : 'Not stored at this level';
}

function LevelSection({ status }: { status: PrivacyStatus }) {
  return (
    <div className="card">
      <h3 className="text-sm font-semibold mb-1">Content level: {status.contentLevel}</h3>
      <div className="text-xs text-secondary">{status.description}</div>
      <FieldList className="mt-2">
        <FieldRow label="Set">{status.levelSetAt === null ? 'Default (never set)' : <TimestampCell timestamp={status.levelSetAt} />}</FieldRow>
        <FieldRow label="Turn text for the judge">{turnTextLabel(status)}</FieldRow>
        <FieldRow label="Redaction ruleset">Version {status.rulesetVersion}</FieldRow>
      </FieldList>
      <details className="text-xs mt-2">
        <summary>All levels</summary>
        <ul>
          {status.levels.map(({ level, description }) => <li key={level}><strong>{level}</strong>: {description}</li>)}
        </ul>
      </details>
    </div>
  );
}

type CategoryChange = { category: string } & SetPrivacyCategoryRequest;

/** The worker's `{ error }` message, or the page's own. */
async function failureMessage(res: Response): Promise<string> {
  const body = await res.json().catch(() => null) as { error?: unknown } | null;
  return typeof body?.error === 'string' && body.error !== '' ? body.error : ERR_CHANGE_FAILED;
}

/** Sends one category change; the status it answers replaces the page's, with no refetch of a possibly older copy. */
function useCategoryMutation() {
  const { getAccessToken } = useAuth();
  const queryClient = useQueryClient();
  const activeOrgId = useOrgOptional()?.activeOrgId ?? null;
  return useMutation({
    // Fail with ERR_NETWORK offline instead of waiting to send a privacy change on reconnect.
    networkMode: 'always',
    mutationFn: async ({ category, redacted }: CategoryChange): Promise<unknown> => {
      const token = await getAccessToken();
      let res: Response;
      try {
        res = await apiFetch(`${PRIVACY_CATEGORY_API_PATH}/${category}`, token, activeOrgId, {
          method: 'PUT',
          headers: { [CONTENT_TYPE_HEADER]: ContentType.Json },
          body: JSON.stringify({ redacted } satisfies SetPrivacyCategoryRequest),
        });
      } catch {
        throw new Error(ERR_NETWORK);
      }
      if (!res.ok) throw new Error(await failureMessage(res));
      return res.json();
    },
    onSuccess: (status) => { queryClient.setQueryData([activeOrgId, ...PRIVACY_QUERY_KEY], status); },
  });
}

function CategoriesSection({ disableable, disabled }: { disableable: readonly string[]; disabled: readonly string[] }) {
  const change = useCategoryMutation();
  function toggle(category: string, redacted: boolean): void {
    if (!redacted && !window.confirm(confirmTurnOff(categoryLabel(category)))) return;
    change.mutate({ category, redacted });
  }
  return (
    <div className="card">
      <h3 className="text-sm font-semibold mb-1">Redaction categories</h3>
      <div className="text-xs text-muted mb-1">These may be turned off for this organization&apos;s turns; every other category, secrets included, is always redacted.</div>
      <ul className="text-xs">
        {disableable.map((category) => {
          const isOff = disabled.includes(category);
          const label = categoryLabel(category);
          return (
            <li key={category}>
              <span>{label}: {isOff ? 'kept (redaction off)' : 'redacted'}</span>{' '}
              <button className="btn-sm" type="button" disabled={change.isPending} onClick={() => toggle(category, isOff)} aria-label={`Turn redaction ${isOff ? 'on' : 'off'} for ${label}`}>
                Turn redaction {isOff ? 'on' : 'off'}
              </button>
            </li>
          );
        })}
      </ul>
      {change.error && <div className="text-xs text-critical mt-1" role="alert">{change.error.message}</div>}
    </div>
  );
}

function ChangesSection({ changes }: { changes: PrivacyStatus['changes'] }) {
  return (
    <div className="card">
      <h3 className="text-sm font-semibold mb-1">Recent changes</h3>
      {changes.length === 0
        ? <EmptyState message="No setting has been changed." />
        : (
          <table className="data-table">
            <MonoTableHead variant="plain" columns={CHANGE_COLUMNS} />
            <tbody>
              {changes.map((change) => (
                <tr key={`${change.changedAt}-${change.setting}-${change.newValue ?? ''}`}>
                  <td><TimestampCell timestamp={change.changedAt} /></td>
                  <td>{change.setting}</td>
                  <td>{change.oldValue ?? '—'}</td>
                  <td>{change.newValue ?? '—'}</td>
                  <td>{change.changedBy}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </div>
  );
}

export function PrivacySettingsPage() {
  const { data, isLoading, error } = useApiQuery<unknown, PrivacyStatus | null>(PRIVACY_QUERY_KEY, () => PRIVACY_API_PATH, {
    select: selectPrivacy,
    // Only the worker's not-synced 404 reads as empty; any other 404 stays an error.
    onNotFound: (body) => (isWorkerNoData(body, WORKER_ERR_NO_PRIVACY_DATA) ? null : undefined),
  });

  return (
    <PageShell isLoading={isLoading} error={error} skeletonHeight={SKELETON_HEIGHT_MD}>
      <DetailPageHeader title="Content Privacy" />
      {data === null && (
        <EmptyState
          title="Privacy status not synced yet"
          description="This organization's privacy status appears after the next hourly sync that includes the organization."
          showSyncHint
        />
      )}
      {data && (
        <>
          <LevelSection status={data} />
          <CategoriesSection disableable={data.disableableCategories} disabled={data.disabledCategories} />
          <ChangesSection changes={data.changes} />
        </>
      )}
    </PageShell>
  );
}
