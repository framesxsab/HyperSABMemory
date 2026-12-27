import type { TaskRecord } from '../memory/taskLedger.js';
import { sourceKey } from '../memory/groundedSearch.js';
import type { TaskSourceInspection } from './taskSources.js';

/** Deterministic exact-statement match with word boundaries when the needle starts/ends with \w. */
function hasExactStatement(haystack: string, needle: string): boolean {
  if (!needle) return false;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    const before = idx > 0 ? haystack[idx - 1] : '';
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length] : '';
    const leftOk = !/\w/.test(needle[0]) || !/\w/.test(before);
    const rightOk = !/\w/.test(needle[needle.length - 1]) || !/\w/.test(after);
    if (leftOk && rightOk) return true;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

/** Supersession is independent of file freshness. Keep stale and conflicting captures for validation. */
export function projectTask(task: Readonly<TaskRecord>) {
  const retired = new Set(task.supersededDecisions);
  const retiredList = [...retired].filter(Boolean);
  const paths = new Set(task.supersededPaths?.map(sourceKey));
  const eligible = (path: string) => !paths.has(sourceKey(path));
  const allowsDecision = (value: string) => !retired.has(value);
  // Suppress exact superseded statements deterministically (including inside Decision/Rationale/numbered lines,
  // guidance, and excerpts) without semantic inference or rewriting source bytes.
  const allowsStatement = (value: string) =>
    !retiredList.length || retiredList.every((statement) => !hasExactStatement(value, statement));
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
