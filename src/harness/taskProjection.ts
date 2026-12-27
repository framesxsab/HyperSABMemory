import type { TaskRecord } from '../memory/taskLedger.js';
import { sourceKey } from '../memory/groundedSearch.js';
import type { TaskSourceInspection } from './taskSources.js';

/** Supersession is independent of file freshness. Keep stale and conflicting captures for validation. */
export function projectTask(task: Readonly<TaskRecord>) {
  const retired = new Set(task.supersededDecisions);
  const paths = new Set(task.supersededPaths?.map(sourceKey));
  const eligible = (path: string) => !paths.has(sourceKey(path));
  const allowsDecision = (value: string) => !retired.has(value);
  // Only suppress exact task statements and structured/numbered decision lines; never rewrite source bytes.
  const allowsStatement = (value: string) => !retired.size || (allowsDecision(value) &&
    value.split(/\r?\n/).every((line) => {
      const stripped = line.trim().replace(/^(?:L?\d+[:|]\s*)/, '');
      return allowsDecision(stripped) && allowsDecision(stripped.replace(/^Decision:\s*/i, ''));
    }));
  const classify = (pin: TaskSourceInspection) => !eligible(pin.path) ? 'SUPERSEDED' as const
    : pin.status === 'current' ? 'VERIFIED' as const : 'DRIFTED' as const;
  const active = {
    ...task,
    decisions: task.decisions.filter(allowsDecision),
    sourceRefs: task.sourceRefs.filter((ref) => eligible(ref.path)),
    evidenceRefs: task.evidenceRefs.filter((ref) => eligible(ref.path))
  };
  return {
    active,
    supersededDecisions: task.decisions.filter((d) => retired.has(d)),
    eligible,
    allowsDecision,
    allowsStatement,
    classify
  };
}
