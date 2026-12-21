/**
 * The active org's content privacy (parent docs/BACKLOG.md REDACTION-CONTENT-LEVELS, step 3):
 * how much free text its telemetry may carry, whether its turns are stored for the judge, which
 * redaction categories it turned off, and who changed each setting. Read-only: the level and
 * the categories are set by an operator in the parent's D1 until the org-admin control exists.
 * The status is what the KV sync Workflow last read from D1, so a change shows after its next run.
 */
import { useApiQuery } from '../hooks/useApiQuery.js';
import { DetailPageHeader } from '../components/DetailPageHeader.js';
import { PageShell } from '../components/PageShell.js';
import { EmptyState } from '../components/EmptyState.js';
import { MonoTableHead, type TableColumn } from '../components/MonoTableHead.js';
import { TimestampCell } from '../components/TimestampCell.js';
import { SKELETON_HEIGHT_MD } from '../lib/constants.js';
import { isWorkerNoData, WORKER_ERR_NO_PRIVACY_DATA } from '../lib/worker-contract.js';
import { PRIVACY_API_PATH, PrivacyStatusSchema, type PrivacyStatus } from '../lib/validation/privacy-schemas.js';

const PRIVACY_QUERY_KEY = ['org', 'privacy'] as const;

/** Display names for the categories an org may turn off; an unknown one shows as written. */
const CATEGORY_LABELS: Record<string, string> = { email: 'Email addresses', phone: 'Phone numbers', ipAddress: 'IP addresses' };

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
      <dl className="text-xs mt-2">
        <div><dt className="field-label text-muted">Set</dt><dd>{status.levelSetAt === null ? 'Default (never set)' : <TimestampCell timestamp={status.levelSetAt} />}</dd></div>
        <div className="mt-2"><dt className="field-label text-muted">Turn text for the judge</dt><dd>{turnTextLabel(status)}</dd></div>
        <div className="mt-2"><dt className="field-label text-muted">Redaction ruleset</dt><dd>Version {status.rulesetVersion}</dd></div>
      </dl>
      <details className="text-xs mt-2">
        <summary>All levels</summary>
        <ul>
          {status.levels.map(({ level, description }) => <li key={level}><strong>{level}</strong>: {description}</li>)}
        </ul>
      </details>
    </div>
  );
}

function CategoriesSection({ disableable, disabled }: { disableable: readonly string[]; disabled: readonly string[] }) {
  return (
    <div className="card">
      <h3 className="text-sm font-semibold mb-1">Redaction categories</h3>
      <div className="text-xs text-muted mb-1">These may be turned off for this organization&apos;s turns; every other category, secrets included, is always redacted.</div>
      <ul className="text-xs">
        {disableable.map((category) => (
          <li key={category}>{categoryLabel(category)}: {disabled.includes(category) ? 'kept (redaction off)' : 'redacted'}</li>
        ))}
      </ul>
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
