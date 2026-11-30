import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { checkContainedWorkspacePath, gitStatusExecutable, resolveLocalGitWorktree } from './gitWorktree.js';
import { inspectTaskSourceContents, inspectTaskSources, type TaskSource, type TaskSourceContentInspection } from './taskSources.js';

import { TASK_CAPSULE_TOKEN_BUDGET, TokenCompressor } from './tokenCompressor.js';
import { sourceKey } from '../memory/groundedSearch.js';
import { tokenizeSearchText } from '../memory/hybridSearch.js';
import type { TaskRecord } from '../memory/taskLedger.js';

const roles = [
  ['test', /(^|\/)(tests?|__tests__)(\/|$)|\.(test|spec)\.|(^|\/)test[_.]|_test\.py$/i, /\b(test\w*|review\w*|regression\w*|verif\w*)\b/i],
  ['constraint', /(^|[/_.-])(constraints?|rules)([/_.-]|$)/i, /\b(constraint\w*|assumption\w*|compatib\w*|review\w*)\b/i],
  ['configuration', /(^|\/)(\.[^/]+rc|(?:ts|js)config[^/]*|package\.json|Makefile)$|\.(?:toml|ya?ml|ini)$|\.config\./i, /\b(config\w*|setting\w*|setup|build)\b/i],
  ['decision', /\.(md|rst)$/i, /\b(decision\w*|rationale|why|architectur\w*|assumption\w*|resum\w*)\b/i],
  ['implementation', /\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|cs|c|cc|cpp|h)$/i, /\b(implement\w*|debug\w*|fix\w*|defect\w*|resum\w*|handler\w*)\b/i]
] as const;

function trackedChanges(workspace: string, refs: TaskSource[]) {
  const changed = new Set<string>();
  if (!refs.length) return { branch: null, status: 'no_candidates', changed };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args: string[]) => execFileSync(gitStatusExecutable(workspace), [
    '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args
  ], { cwd: workspace, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 128 * 1024, timeout: 400, windowsHide: true });
  try {
    const resolved = resolveLocalGitWorktree(workspace);
    if (resolved.status !== 'valid') {
      return { branch: null, status: 'unavailable', changed };
    }
    const { gitDir, rootDir } = resolved.worktree;
    const [header, ...entries] = git('--git-dir=' + gitDir, '--work-tree=' + rootDir,
      'status', '--short', '--branch', '-z', '--untracked-files=no',
      '--no-renames', '--no-ahead-behind', '--ignore-submodules=all', '--', ...refs.map(ref => ref.path)).split('\0');
    const branch = header.match(/^## (?:No commits yet on |Initial commit on )?([^ ]+?)(?:\.\.\.|$)/)?.[1] ?? null;
    for (const entry of entries) if (entry.length > 3) changed.add(sourceKey(entry.slice(3)));
    return { branch, status: 'tracked_changes_only', changed };
  } catch {
    return { branch: null, status: 'unavailable', changed };
  }
}

const experienceVocabulary = {
  intent: ['fix_defect', 'verify_change', 'investigate_failure'],
  approach: ['raw_prefix_match', 'retry_same_check', 'change_configuration', 'replace_implementation'],
  outcome: ['regression_observed', 'check_failed', 'environment_blocked', 'inconclusive'],
  applicability: ['overlapping_identifiers', 'same_environment', 'same_configuration', 'same_input'],
  nextAction: ['check_boundary', 'verify_environment', 'inspect_configuration', 'retest_with_control']
} as const;

/** Bind an experience to the captured path as well as its byte identity. */
export function experienceSourceFingerprint(ref: TaskSource): string {
  return createHash('sha256').update(sourceKey(ref.path)).update('\0').update(ref.sha256).digest('hex');
}

function readExperience(workspace: string, ref: TaskSource, groups: Map<string, TaskSource[]>) {
  const stale = { status: 'stale_or_unavailable', path: ref.path };
  try {
    const file = checkContainedWorkspacePath(workspace, ref.path, 'file');
    if (!file.ok || !file.exists) return stale;
    const [artifact] = inspectTaskSourceContents(workspace, [ref]);
    if (artifact.status !== 'current' || !artifact.content) return stale;
    const data = JSON.parse(artifact.content.toString('utf8')) as Record<string, unknown> | null;
    if (!data || data.version !== 2 || Object.keys(data).length !== 7 ||
        !Array.isArray(data.sourceFingerprints) || !data.sourceFingerprints.length || data.sourceFingerprints.length > 2) return stale;
    const fields = Object.entries(experienceVocabulary);
    if (fields.some(([key, values]) => !(values as readonly unknown[]).includes(data[key]))) return stale;
    const support: TaskSource[] = [];
    for (const hash of data.sourceFingerprints) {
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return stale;
      const matches = [...groups.entries()].filter(([key, group]) => key !== sourceKey(ref.path) &&
        group.some(item => item.sha256 && experienceSourceFingerprint(item) === hash));
      if (matches.length !== 1 || matches[0][1].some(item => experienceSourceFingerprint(item) !== hash)) return stale;
      support.push(matches[0][1][0]);
    }
    if (new Set(support.map(item => sourceKey(item.path))).size !== support.length ||
        inspectTaskSources(workspace, [...support, ref]).some(item => item.status !== 'current')) return stale;
    return {
      status: 'current', attribution: 'agent_reported_unverified', path: ref.path, sha256: ref.sha256,
      ...Object.fromEntries(fields.map(([key]) => [key, data[key]])), support
    };
  } catch {
    return stale;
  }
}


export function adaptiveTaskContext(
  workspace: string, task: TaskRecord, focus: string,
  memories: (current: TaskSource[]) => Array<{
    id: string; category: string; statement: string; matchedSources: string[]; attribution: string;
  }>,
  includeExperience = false,
  onContent?: (source: TaskSourceContentInspection) => void
) {
  const groups = new Map<string, TaskSource[]>();
  for (const ref of [...task.sourceRefs, ...task.evidenceRefs]) {
    const key = sourceKey(ref.path);
    const group = groups.get(key) ?? [];
    group.push(ref);
    groups.set(key, group);
  }
  const experiencePath = '.hypersabmemory/experience/' + task.id + '.json';
  const experienceKey = sourceKey(experiencePath);
  const refs = [...groups.entries()].filter(([key]) => key !== experienceKey).map(([, group]) => group[0]);
  const { changed, ...git } = trackedChanges(workspace, refs);
  const intent = focus || [task.goal, task.nextAction].join(' ');
  const terms = new Set(tokenizeSearchText(intent));
  const overlap = (value: string) => new Set(tokenizeSearchText(value).filter(term => terms.has(term))).size;
  const ranked = refs.map(ref => {
    const role = roles.find(([, pattern]) => pattern.test(ref.path));
    const requested = Boolean(role?.[2].test(intent));
    const matched = overlap(ref.path);
    const dirty = changed.has(sourceKey(ref.path));
    return {
      ref, role: role?.[0] ?? 'other',
      score: Number(requested) * 4 + Math.min(matched, 4) * 3 + Number(dirty) * 5,
      reasons: [...(requested ? ['intent_role'] : []), ...(matched ? ['path_terms'] : []),
        ...(dirty ? ['tracked_change'] : [])]
    };
  }).sort((a, b) => b.score - a.score || a.ref.path.localeCompare(b.ref.path, 'en'));
  const candidates = ranked.slice(0, 6);
  const unambiguous = candidates.filter(row => new Set(groups.get(sourceKey(row.ref.path))!.map(ref => ref.sha256)).size === 1);
  const checked = new Map(inspectTaskSources(workspace, unambiguous.map(row => row.ref), onContent)
    .map(ref => [sourceKey(ref.path), ref]));
  const current = [...checked.values()].filter(ref => ref.status === 'current');
  const sources = candidates.map(row => {
    const freshness = checked.get(sourceKey(row.ref.path))?.status ?? 'conflicting_capture';
    return {
      path: row.ref.path, role: row.role, freshness,
      ...(freshness === 'current' ? { sha256: row.ref.sha256 } : {}),
      reasons: row.reasons.length ? row.reasons : ['captured_task_reference']
    };
  });
  const experienceRefs = includeExperience && task.state !== 'reported_complete'
    ? task.evidenceRefs.filter(ref => sourceKey(ref.path) === experienceKey)
    : [];
  const experience = experienceRefs.length
    ? new Set(groups.get(experienceKey)!.map(ref => ref.sha256)).size === 1
      ? readExperience(workspace, experienceRefs[0], groups)
      : { status: 'conflicting_capture', path: experiencePath }
    : undefined;
  const output = {
    adaptive: true,
    taskId: task.id,
    revision: task.revision,
    state: task.state,
    goal: task.goal,
    constraints: task.constraints,
    acceptanceCriteria: task.acceptanceCriteria,
    nextAction: task.nextAction || null,
    attribution: 'agent_reported_task; freshness identifies captured bytes',
    git: { ...git, branch: git.branch?.slice(0, 120) ?? null },
    sources: [] as typeof sources,
    omittedSources: refs.length,
    more: true
  };
  const fits = (extra: object = {}) => TokenCompressor.estimateTokens(JSON.stringify({ ...output, ...extra })) <= TASK_CAPSULE_TOKEN_BUDGET;
  if (!fits()) return { adaptive: true, taskId: task.id, revision: task.revision, status: 'use_standard_context_for_full_task' };
  for (const [field, value] of Object.entries({
    blockers: task.blockers, openIssues: task.openIssues, decisions: task.decisions, summary: task.summary
  })) {
    if (value.length && fits({ [field]: value })) Object.assign(output, { [field]: value });
  }
  if (experience && fits({ experience })) Object.assign(output, { experience });
  else if (experience && fits({ experience: { status: 'details_omitted', path: experiencePath } })) {
    Object.assign(output, { experience: { status: 'details_omitted', path: experiencePath } });
  }
  const uncertain = sources.find(source => source.freshness !== 'current');
  for (const source of [...new Set([...(uncertain ? [uncertain] : []), ...sources])]) {
    const selection = [...output.sources, source];
    if (selection.length <= 4 && fits({ sources: selection })) {
      output.sources = selection;
      output.omittedSources--;
    }
  }
  const lesson = memories(current).filter(item => item.category === 'decision' || item.category === 'bug')
    .sort((a, b) => overlap(b.statement) - overlap(a.statement))[0];
  if (lesson) {
    const relatedMemory = { ...lesson, reason: 'active_memory_linked_to_current_task_source', freshness: 'statement_unverified' };
    if (fits({ relatedMemory })) Object.assign(output, { relatedMemory });
  }
  return output;
}
