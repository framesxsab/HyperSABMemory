import { projectTask } from './taskProjection.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import { checkContainedWorkspacePath, gitStatusExecutable, resolveLocalGitWorktree } from './gitWorktree.js';
import { inspectTaskSourceContents, inspectTaskSources, type TaskSource, type TaskSourceContentInspection } from './taskSources.js';

import { TASK_CAPSULE_TOKEN_BUDGET, TokenCompressor } from './tokenCompressor.js';
import { sourceKey } from '../memory/groundedSearch.js';
import { tokenizeSearchQuery, tokenizeSearchText } from '../memory/hybridSearch.js';
import type { TaskRecord } from '../memory/taskLedger.js';

export type TaskContextSelection = 'lightweight' | 'git';

type SelectionOptions = {
  selection?: TaskContextSelection;
  focusPaths?: string[];
};

const roles = [
  ['test', /(^|\/)(tests?|__tests__)(\/|$)|\.(test|spec)\.|(^|\/)test[_.]|_test\.py$/i, /\b(test\w*|regression\w*|verif\w*)\b/i],
  ['constraint', /(^|[/_.-])(constraints?|rules)([/_.-]|$)/i, /\b(constraint\w*|assumption\w*|compatib\w*)\b/i],
  ['configuration', /(^|\/)(\.[^/]+rc|(?:ts|js)config[^/]*|package\.json|Makefile)$|\.(?:toml|ya?ml|ini)$|\.config\./i, /\b(config\w*|setting\w*|setup|build|manifest|migration)\b/i],
  ['decision', /\.(md|rst)$/i, /\b(decision\w*|rationale|why|architectur\w*)\b/i],
  ['implementation', /\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|cs|c|cc|cpp|h)$/i, /\b(implement\w*|debug\w*|fix\w*|defect\w*|handler\w*)\b/i]
] as const;

function rankTaskReferences(task: TaskRecord, refs: TaskSource[], focus: string, focusPaths: string[], changed: Set<string>) {
  const inputs = [[task.goal, 1], [task.nextAction, 2], [focus, 2]] as const;
  const weights = new Map<string, number>();
  for (const [value, weight] of inputs) {
    for (const term of tokenizeSearchQuery(value)) weights.set(term, Math.max(weight, weights.get(term) ?? 0));
  }
  const intent = inputs.map(([value]) => value).join(' ');
  const selectedPaths = new Set(focusPaths.map(sourceKey));
  const mentioned = (text: string, filename: string) =>
    text.replace(/\\/g, '/').split(/[\s"'(),;]+/).some(word => sourceKey(word.replace(/^[^/\w.]+|[.:!?]+$/g, '')) === sourceKey(filename));
  const frequency = new Map<string, number>();
  const rows = refs.map((ref, order) => {
    const filename = posix.basename(ref.path);
    const nameTerms = new Set(tokenizeSearchText(filename.replace(/\.[^.]+$/, '')));
    const pathTerms = new Set([...nameTerms, ...tokenizeSearchText(posix.dirname(ref.path))]);
    for (const term of pathTerms) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    const role = roles.find(([, pattern]) => pattern.test(ref.path));
    const exact = selectedPaths.has(sourceKey(ref.path)) || mentioned(intent, ref.path);
    const recorded = mentioned(task.summary, ref.path);
    const stem = filename.replace(/^(?:test_|spec_)|(?:[._-](?:test|spec))?\.[^.]+$/gi, '').toLowerCase();
    return { ref, order, filename, role, exact, recorded, stem, nameTerms, pathTerms };
  });
  const entryIntent = /\b(?:barrel|exports?|re-exports?|entry[ -]?point|public API)\b/i.test(intent);
  const pointedImplementations = new Set(rows.filter(row => row.role?.[0] === 'implementation' &&
    (row.recorded || row.exact)).map(row => row.stem));
  const review = /\breview\w*\b/i.test(intent);
  return rows.map(row => {
    let matched = 0;
    for (const [term, weight] of weights) {
      if (!row.pathTerms.has(term)) continue;
      const fraction = frequency.get(term)! / refs.length;
      if (row.nameTerms.has(term)) matched += weight * (1 - fraction / 2);
      else if (fraction < 0.6) matched += weight * (1 - fraction) / 4;
    }
    const role = row.role?.[0] ?? 'other';
    const requested = Boolean(row.role?.[2].test(intent)) || (review && role === 'test');
    const companion = requested && role === 'test' && pointedImplementations.has(row.stem);
    const entry = entryIntent && /^(?:index|__init__)\.[^.]+$/i.test(row.filename);
    const dirty = changed.has(sourceKey(row.ref.path));
    return {
      ref: row.ref, role, order: row.order, requested,
      score: Math.min(matched, 6) + Number(requested) * 2 + Number(dirty) * 3 +
        Number(row.exact) * 9 + Number(row.recorded) * 4 + Number(companion) * 3 + Number(entry) * 3,
      reasons: [...(requested ? ['intent_role'] : []), ...(matched ? ['path_terms'] : []),
        ...(row.exact ? ['explicit_path'] : []), ...(row.recorded ? ['reported_progress_path'] : []),
        ...(companion ? ['matching_implementation_stem'] : []), ...(entry ? ['entry_point_intent'] : []),
        ...(dirty ? ['tracked_change'] : [])]
    };
  }).sort((a, b) => b.score - a.score || a.order - b.order);
}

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


/** A leading ./ denotes a sourceRoot-relative path only when the response supplies sourceRoot. */
function compactPaths<T extends { path: string }>(sources: T[]): { sources: T[]; sourceRoot?: string } {
  if (sources.some(source => source.path.startsWith('./'))) return { sources };
  let best: { sources: T[]; sourceRoot?: string } = { sources };
  for (const sourceRoot of new Set(sources.map(source => posix.dirname(source.path) + '/'))) {
    if (sourceRoot === './') continue;
    const projected = { sourceRoot, sources: sources.map(source => source.path.startsWith(sourceRoot)
      ? { ...source, path: './' + source.path.slice(sourceRoot.length) } : source) };
    if (JSON.stringify(projected).length < JSON.stringify(best).length) best = projected;
  }
  return best;
}

export function adaptiveTaskContext(
  workspace: string, task: TaskRecord, focus: string,
  memories: (current: TaskSource[]) => Array<{
    id: string; category: string; statement: string; matchedSources: string[]; attribution: string;
  }>,
  includeExperience = false,
  onContent?: (source: TaskSourceContentInspection) => void,
  options: SelectionOptions = {}
) {
  const projection = projectTask(task);
  task = projection.active;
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
  const progressive = options.selection !== undefined;
  const { changed, ...git } = options.selection === 'lightweight'
    ? { branch: null, status: 'not_requested', changed: new Set<string>() }
    : trackedChanges(workspace, refs);
  const ranked = rankTaskReferences(task, refs, focus, options.focusPaths ?? [], changed);
  const intent = [task.goal, task.nextAction, focus].join(' ');
  const requestedRoles = roles.filter(([, , matches]) => matches.test(intent)).map(([role]) => role);
  const candidates = ranked.slice(0, progressive ? 12 : 6);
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
  const warnings = sources.filter(source => source.freshness !== 'current')
    .map(({ path, freshness }) => ({ path, freshness }));
  const uncheckedSources = refs.length - candidates.length;
  const output = {
    adaptive: true,
    taskId: task.id,
    revision: task.revision,
    state: task.state,
    goal: task.goal,
    constraints: task.constraints,
    acceptanceCriteria: task.acceptanceCriteria,
    nextAction: task.nextAction || null,
    attribution: progressive ? 'agent_reported' : 'agent_reported_task; freshness identifies captured bytes',
    ...(progressive ? { selection: options.selection, warnings,
      ...(uncheckedSources ? { uncheckedSources } : {}),
      sourceRoot: undefined as string | undefined, followUp: 'compact' as 'compact' | 'git' | 'none' } : {}),
    ...(options.selection === 'lightweight' ? {} : { git: { ...git, branch: git.branch?.slice(0, 120) ?? null } }),
    sources: [] as typeof sources,
    omittedSources: refs.length,
    more: true
  };
  const fits = (extra: object = {}) => TokenCompressor.estimateTokens(JSON.stringify({ ...output, ...extra })) <= TASK_CAPSULE_TOKEN_BUDGET;
  const fallback = { adaptive: true, taskId: task.id, revision: task.revision, status: 'use_standard_context_for_full_task',
    ...(progressive ? { selection: options.selection, warningCount: warnings.length, uncheckedSources, followUp: 'compact' } : {}) };
  for (const [field, value] of Object.entries({
    blockers: task.blockers, openIssues: task.openIssues, decisions: task.decisions
  })) {
    if (value.length && (progressive || fits({ [field]: value }))) Object.assign(output, { [field]: value });
  }
  if (!fits()) return fallback;
  if (!progressive && task.summary && fits({ summary: task.summary })) Object.assign(output, { summary: task.summary });
  if (experience && fits({ experience })) Object.assign(output, { experience });
  else if (experience && fits({ experience: { status: 'details_omitted', path: experiencePath } })) {
    Object.assign(output, { experience: { status: 'details_omitted', path: experiencePath } });
  }
  const uncertain = sources.find(source => source.freshness !== 'current');
  const ordered = progressive ? sources.filter(source => source.freshness === 'current')
    : [...new Set([...(uncertain ? [uncertain] : []), ...sources])];
  let fullSources: typeof sources = [];

  for (const source of ordered) {
    if (fullSources.length >= 4) break;
    const selection = [...fullSources, source];
    const projected = progressive ? compactPaths(selection) : { sources: selection, sourceRoot: undefined };
    if (fits({ ...projected, sourceRoot: projected.sourceRoot, omittedSources: output.omittedSources - 1 })) {
      fullSources = selection;
      output.sources = projected.sources;
      if (progressive) output.sourceRoot = projected.sourceRoot;
      output.omittedSources--;
    }
  }
  if (progressive) {
    const missingRole = [...requestedRoles].some(role => !fullSources.some(source => source.role === role));
    const hasSignals = fullSources.some(source => source.reasons.some(reason => reason !== 'captured_task_reference'));
    const hasPathSignal = fullSources.some(source => source.reasons.some(reason =>
      reason !== 'intent_role' && reason !== 'captured_task_reference'));
    const tieAtCutoff = fullSources.length > 0 &&
      ranked[fullSources.length - 1]?.score === ranked[fullSources.length]?.score;
    output.followUp = warnings.length || uncheckedSources || missingRole || !hasSignals ? 'compact'
      : options.selection === 'lightweight' && !hasPathSignal && tieAtCutoff &&
          /\b(?:diff|changes?|review)\b/i.test(focus + ' ' + task.nextAction) ? 'git' : 'none';
    output.more = output.omittedSources > 0 || output.followUp !== 'none';
  }
  const terms = new Set(tokenizeSearchQuery([task.goal, task.nextAction, focus].join(' ')));
  const overlap = (value: string) => new Set(tokenizeSearchText(value).filter(term => terms.has(term))).size;
  const lesson = memories(current)
    .map(item => ({ ...item, statement: projection.filterStatementLines(item.statement) }))
    .filter(item => Boolean(item.statement))
    .filter(item => item.category === 'decision' || item.category === 'bug')
    .sort((a, b) => overlap(b.statement) - overlap(a.statement))[0];
  if (lesson) {
    const relatedMemory = { ...lesson, reason: 'active_memory_linked_to_current_task_source', freshness: 'statement_unverified' };
    if (fits({ relatedMemory })) Object.assign(output, { relatedMemory });
  }
  return fits() ? output : fallback;
}
