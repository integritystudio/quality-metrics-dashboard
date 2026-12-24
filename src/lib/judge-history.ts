import type { JudgeConfigView, JudgeHistoryEntry, JudgeVendorId } from './validation/judge-config-schemas.js';

export const VENDOR_LABELS: Record<JudgeVendorId, string> = { anthropic: 'Anthropic', openai: 'OpenAI', x_ai: 'xAI' };

/** A change as the reader sees it: a removed key that took the active judge with it is one event, not two entries. */
export type JudgeEvent = JudgeHistoryEntry & { clearedJudge: boolean };

function isSameChange(a: JudgeHistoryEntry, b: JudgeHistoryEntry): boolean {
  return a.vendor === b.vendor && a.changedAt === b.changedAt;
}

/** `changes` in the order given, each cascaded `model_cleared` folded into the key removal that caused it. */
export function judgeEvents(changes: readonly JudgeHistoryEntry[]): JudgeEvent[] {
  const removals = changes.filter(({ action }) => action === 'key_removed');
  const clears = changes.filter(({ action }) => action === 'model_cleared');
  return changes
    .filter((change) => change.action !== 'model_cleared' || !removals.some((removal) => isSameChange(removal, change)))
    .map((change) => ({
      ...change,
      clearedJudge: change.action === 'model_cleared' || (change.action === 'key_removed' && clears.some((clear) => isSameChange(clear, change))),
    }));
}

/** The change that stopped judging, from `events` newest first; undefined while a judge is active or when none was ever chosen. */
export function judgingStoppedBy(active: JudgeConfigView['active'], events: readonly JudgeEvent[]): JudgeEvent | undefined {
  if (active) return undefined;
  const latest = events.find(({ action, clearedJudge }) => clearedJudge || action === 'model_set');
  return latest?.clearedJudge ? latest : undefined;
}

export function describeJudgeEvent({ action, vendor, model, clearedJudge }: JudgeEvent): string {
  const label = VENDOR_LABELS[vendor];
  switch (action) {
    case 'key_stored': return `Stored an ${label} key`;
    case 'key_replaced': return `Replaced the ${label} key`;
    case 'key_removed': return `Removed the ${label} key${clearedJudge ? '; active judge cleared' : ''}`;
    case 'model_set': return `Set the active judge to ${model ?? 'an unnamed model'} (${label})`;
    case 'model_cleared': return 'Cleared the active judge';
  }
}

export function actorLabel(actor: JudgeHistoryEntry['actor'], unnamed: string): string {
  return actor ? actor.email ?? actor.id : unnamed;
}
