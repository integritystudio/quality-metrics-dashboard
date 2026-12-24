import { JUDGE_HISTORY_LIMIT } from '../lib/validation/judge-config-schemas.js';
import { actorLabel, describeJudgeEvent, type JudgeEvent } from '../lib/judge-history.js';
import { EmptyState } from './EmptyState.js';
import { MonoTableHead } from './MonoTableHead.js';
import { TimestampCell } from './TimestampCell.js';

const COLUMNS = [{ label: 'When' }, { label: 'Change' }, { label: 'By' }] as const;
const NO_NAME = 'No name recorded';
const EMPTY_MESSAGE = 'No changes yet. Key and model changes will appear here.';
const ERR_LOAD = 'Could not load recent changes';

/** Who changed the org's judge and how, newest first. A failed read says so and never shows as an empty list. */
export function JudgeChanges({ events, isTruncated, isError, onRetry }: {
  events: readonly JudgeEvent[] | undefined;
  isTruncated: boolean;
  isError: boolean;
  onRetry: () => void;
}) {
  return (
    <section className="card mt-4" aria-label="Recent changes">
      <h2 className="text-lg mb-3">Recent changes</h2>
      {isError && (
        <div className="text-xs text-critical" role="alert">
          {ERR_LOAD}{' '}
          <button className="btn-sm" type="button" onClick={onRetry}>Try again</button>
        </div>
      )}
      {!isError && !events && <div className="text-xs text-muted" role="status">Loading recent changes</div>}
      {!isError && events?.length === 0 && <EmptyState message={EMPTY_MESSAGE} />}
      {!isError && events && events.length > 0 && (
        <table className="data-table">
          <MonoTableHead variant="plain" columns={COLUMNS} />
          <tbody>
            {events.map((event) => (
              <tr key={`${event.changedAt}-${event.action}-${event.vendor}`}>
                <td><TimestampCell timestamp={event.changedAt} /></td>
                <td>{describeJudgeEvent(event)}</td>
                <td>{actorLabel(event.actor, NO_NAME)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!isError && isTruncated && <div className="text-xs text-muted mt-1">Showing the latest {JUDGE_HISTORY_LIMIT} changes.</div>}
    </section>
  );
}
