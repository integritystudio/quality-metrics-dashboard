import { JUDGE_PRODUCERS } from 'observability-toolkit-judge-provider';
import type { JudgeTrend } from '../api/aggregates/trend.js';

const PRODUCER_LABELS: Readonly<Record<string, string>> = {
  [JUDGE_PRODUCERS.DASHBOARD_CONSOLIDATED]: 'Workflow judge',
  [JUDGE_PRODUCERS.DASHBOARD]: 'Per-criterion judge',
  [JUDGE_PRODUCERS.HOOK]: 'Hooks judge',
};
/** The rows none of our judges wrote: rule metrics and injected evaluations. */
const OTHER_LABEL = 'Rules and other evaluators';

/** Who scored a series, e.g. `Hooks judge (claude-haiku-5-5)`. */
export function judgeSeriesLabel({ producer, judgeModel }: Pick<JudgeTrend, 'producer' | 'judgeModel'>): string {
  if (producer === null) return OTHER_LABEL;
  const label = PRODUCER_LABELS[producer] ?? producer;
  return judgeModel === null ? label : `${label} (${judgeModel})`;
}
