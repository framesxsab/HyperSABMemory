import { projectTask } from './taskProjection.js';
import { baseline, driftHunk, quarantineState, receipt, type SessionReceipt } from './relay.js';
import { verifyQuotedTextClaim } from '../memory/claimVerification.js';
import type { TaskRecord } from '../memory/taskLedger.js';
import { TASK_CAPSULE_TOKEN_BUDGET, TokenCompressor } from './tokenCompressor.js';
import { adaptiveTaskContext, type TaskContextSelection } from './adaptiveTaskContext.js';
import { sourceKey } from '../memory/groundedSearch.js';
import { inspectTaskSources, inspectTaskSourceContents, type TaskSource, type TaskSourceInspection, type TaskSourceContentInspection } from './taskSources.js';
import { sanitizeWorkspaceMarkdownSource } from '../memory/temporalMemory.js';

export { TASK_CAPSULE_TOKEN_BUDGET } from './tokenCompressor.js';

function formatPinLine(p: TaskSourceInspection): string {
  if (p.classification === 'SUPERSEDED') {
    return `SUPERSEDED · ${p.path}`;
  }
  if (p.classification === 'VERIFIED') {
    return `VERIFIED (bytes match) · ${p.path}`;
  }
  const statusDetail = p.status === 'missing'
    ? 'missing'
    : p.status === 'unavailable'
      ? 'unavailable'
      : 'bytes changed';
  return `DRIFTED (${statusDetail}) · ${p.path}${p.diff ? '\n' + p.diff.trimEnd() : ''}`;
}

function formatDecisionPinLine(
  d: RestoredTaskContext['decisionPins'][number],
  c: RestoredTaskContext
): string {
  if (d.classification === 'SUPERSEDED') {
    return `SUPERSEDED · decision pins for ${d.decision}`;
  }
  if (d.classification === 'VERIFIED') {
    const scope = c.decisionEvidence.some((e) => e.decision === d.decision)
      ? 'linked task file matches'
      : 'task file bytes match';
    return `VERIFIED · ${scope} · decision unassessed · ${d.decision}`;
  }
  if (c.conflicts.length > 0) {
    return `DRIFTED · task conflict unresolved · decision unassessed · ${d.decision}`;
  }
  const activePins = [...c.sources, ...c.evidence].filter(
    (p) => p.classification !== 'SUPERSEDED' && (!d.paths.length || d.paths.includes(p.path))
  );
  if (!activePins.length) {
    return `DRIFTED · no active task pins · decision unassessed · ${d.decision}`;
  }
  const reasons: string[] = [];
  if (activePins.some((p) => p.status === 'modified')) reasons.push('changed');
  if (activePins.some((p) => p.status === 'missing')) reasons.push('missing');
  if (activePins.some((p) => p.status === 'unavailable')) reasons.push('unavailable');
  const reasonText = reasons.length > 0
    ? `task evidence ${reasons.join('/')}`
    : 'task evidence changed, missing, or conflicting';
  return `DRIFTED · ${reasonText} · decision unassessed · ${d.decision}`;
}

export function formatRelay(c: RestoredTaskContext): string {
  const r = c.receipt;
  return [
    ...c.quarantines.map(q => (q.status === 'ACTIVE' ? 'DO NOT RETRY' : q.status) + ' · ' + q.hypothesis + ' — ' + q.reason),
    ...[...c.sources, ...c.evidence].map(formatPinLine),
    ...c.decisionPins.map(d => formatDecisionPinLine(d, c)),
    'Receipt · ' + r.capsuleTokens + ' capsule tokens · ~' + r.estimatedColdReadTokensAvoided +
      ' cold tokens avoided · ' + r.verifiedPins + ' pins match · ' + r.driftedPinsCaught +
      ' drifted · ' + r.deadEndsQuarantined + ' quarantined · ' + r.recoveryMs + ' ms'
  ].join('\n');
}

export interface RestoreTaskContextOptions {
  includeDiff?: boolean;
  onContent?: (source: TaskSourceContentInspection) => void;
  agentRole?: string;
  focusPaths?: string[];
  mode?: 'resume' | 'show' | 'review';
  adaptiveContext?: boolean;
  focus?: string;
  selection?: TaskContextSelection;
}

export class TaskContextError extends Error {
  readonly code = 'CAPSULE_BUDGET_EXCEEDED';
  readonly details: { estimatedTokens: number; limit: number };

  constructor(estimatedTokens: number) {
    super(`task capsule needs ${estimatedTokens} estimated tokens; shorten its supplied state or use evidence references (limit ${TASK_CAPSULE_TOKEN_BUDGET})`);
    this.details = { estimatedTokens, limit: TASK_CAPSULE_TOKEN_BUDGET };
  }
}

function text(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function items(values: string[]): string {
  return values.map(text).join('; ') || '(none recorded)';
}

function references(values: Array<TaskSource & Partial<TaskSourceInspection>>, anchors?: Map<string, Anchor>): string {
  return values.map(source => {
    const status = source.classification ? source.classification + ' ' : '';
    const line = source.classification === 'VERIFIED' ? anchors?.get(source.path)?.line :
      Number(source.diff?.match(/^@@ -[0-9,]+ \+(\d+)/)?.[1]);
    const hash = source.sha256 ? source.sha256.slice(0, 8) : 'unverified';
    return status + text(source.path) + (line ? ':' + line : '') + '#' + hash;
  }).join('; ') || '(none recorded)';
}

interface Anchor { line: number; excerpt?: string }

function recordedLine(source: TaskSourceContentInspection, notes: string, root: string, quote: boolean): Anchor | undefined {
  if (!source.snapshot || !source.safeText || source.isProtectedMemoryFile) return;
  const lines = source.safeText.split(/\r?\n/);
  const marker = source.path + ':';
  const position = notes.indexOf(marker);
  const recorded = position >= 0 && (position === 0 || !/[\w./-]/.test(notes[position - 1]))
    ? Number(notes.slice(position + marker.length).match(/^(\d+)\b/)?.[1]) : 0;
  const declaration = lines.findIndex(line => /^(?:export |module\.exports|exports\.|function |class |def )/.test(line));
  const line = recorded > 0 && recorded <= lines.length ? recorded : declaration + 1;
  if (!line) return;
  if (!quote || !lines[line - 1].trim() || lines[line - 1].length > 160 || !baseline(root, source)) return { line };
  // Keep the focused line even when a neighbour is too large. Never splice partial lines.
  let start = line - 1, end = line;
  for (let radius = 1; radius <= 3; radius++) {
    if (start > 0 && lines.slice(start - 1, end).join('\n').length <= 360) start--;
    if (end < lines.length && lines.slice(start, end + 1).join('\n').length <= 360) end++;
  }
  return { line, excerpt: lines.slice(start, end).map((value, i) => (start + i + 1) + '| ' + value).join('\n') };
}

/** Render all accepted state without clipping facts. The ledger enforces the 600-token bound before saving. */
export function renderTaskCapsule(task: TaskRecord, active = task.quarantines ?? [],
  pins?: { sources: TaskSourceInspection[]; evidence: TaskSourceInspection[]; anchors: Map<string, Anchor> },
  driftedOverride?: boolean): string {
  const { active: view } = projectTask(task);
  const drifted = Boolean(driftedOverride || (pins && [...pins.sources, ...pins.evidence].some(s => s.classification === 'DRIFTED')));
  const lines = [
    `Task ${task.id} r${task.revision} [${task.state}]${task.owner ? ` owner:${text(task.owner)}` : ''}`,
    `Goal: ${text(task.goal)}`,
    ...(task.constraints.length ? [`Constraints: ${items(task.constraints)}`] : []),
    `Acceptance: ${items(task.acceptanceCriteria)}`,
    `Source refs: ${references(pins?.sources ?? view.sourceRefs, pins?.anchors)}`
  ];
  for (const q of active) lines.push('DO NOT RETRY: ' + text(q.hypothesis) + ' [' + text(q.failureSignature) + ']');
  if (task.summary) lines.push(`Progress (reported): ${text(task.summary)}`);
  const decisions = view.decisions;
  if (decisions.length) lines.push(`Decisions (reported/unverified): ${items(decisions)}`);
  if (task.completedWork.length) lines.push(`Done (reported): ${items(task.completedWork)}`);
  if (view.evidenceRefs.length) lines.push(`Evidence refs: ${references(pins?.evidence ?? view.evidenceRefs, pins?.anchors)}`);
  if (task.checks.length) lines.push(`Checks (agent-reported): ${items(task.checks)}`);
  if (task.openIssues.length) lines.push(`Open issues: ${items(task.openIssues)}`);
  if (task.blockers.length) lines.push(`Blockers: ${items(task.blockers)}`);
  if (drifted && !pins) lines.push('Warning: DRIFTED (evidence changed, missing, or unavailable — recheck before acting)');
  lines.push((drifted ? 'Prior plan (recheck): ' : 'Next action: ') + (text(view.nextAction) || '(not recorded)'));
  const base = lines.join('\n');
  if (!pins) return base;
  // Never evict required facts or DRIFTED classification to make room for hunks/excerpts.
  if (TokenCompressor.estimateTokens(base) > TASK_CAPSULE_TOKEN_BUDGET) return renderTaskCapsule(task, active, undefined, drifted);
  for (const pin of [...pins.sources, ...pins.evidence]) {
    if (pin.classification !== 'DRIFTED' || !pin.diff) continue;
    const hunk = text(pin.path) + '\n' + pin.diff;
    if (TokenCompressor.estimateTokens([...lines, hunk].join('\n')) <= TASK_CAPSULE_TOKEN_BUDGET) lines.push(hunk);
  }
  const instruction = 'Trust VERIFIED excerpts as matching file bytes only (decisions unassessed). Inspect only DRIFTED hunks, honor DO NOT RETRY, patch directly, then ' +
    (task.checks.length ? 'run the recorded verification command.' : 'verify the fix.');
  let included = false;
  for (const pin of pins.sources) {
    const anchor = pins.anchors.get(pin.path);
    if (pin.classification !== 'VERIFIED' || !anchor?.excerpt) continue;
    const excerpt = text(pin.path) + ':' + anchor.line + '\n' + anchor.excerpt;
    if (TokenCompressor.estimateTokens([...lines, excerpt, instruction].join('\n')) <= TASK_CAPSULE_TOKEN_BUDGET) {
      lines.push(excerpt);
      included = true;
    }
  }
  if (included) lines.push(instruction);
  return lines.join('\n');
}

export interface RestoredTaskContext {
  receipt: SessionReceipt;
  quarantines: ReturnType<typeof quarantineState>;
  decisionPins: Array<{ decision: string; classification: 'SUPERSEDED' | 'VERIFIED' | 'DRIFTED'; paths: string[] }>;
  taskId: string;
  revision: number;
  state: TaskRecord['state'];
  lease: {
    status: 'unclaimed' | 'active' | 'expired';
    generation: number;
    snapshotRevision: number;
    evaluatedAt: string;
    recordedOwner?: string;
    expiresAt?: string;
  };
  capsule: string;
  estimatedTokens: number;
  sources: TaskSourceInspection[];
  evidence: TaskSourceInspection[];
  warnings: string[];
  reread: string[];
  conflicts: string[];
  unsupportedAssumptions: string[];
  decisionsStatus: 'reported_unverified' | 'historical_unverified';
  decisionEvidence: Array<{ decision: string; sourcePath: string; sha256: string; line: number; excerpt: string; rationale?: { text: string; line: number; excerpt: string } }>;
}

export function* markdownProseLineIndices(lines: string[]): Iterable<number> {
  let fence = '';
  let comment = false;
  for (const [index, line] of lines.entries()) {
    if (fence) {
      if (new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(line)) fence = '';
      continue;
    }
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (opening) { fence = opening[1]; continue; }
    if (comment) { if (line.includes('-->')) comment = false; continue; }
    const commentStart = line.indexOf('<!--');
    if (commentStart >= 0) { comment = !line.includes('-->', commentStart + 4); continue; }
    yield index;
  }
}

/** Restore only the compact task capsule and freshness metadata; it never updates recorded hashes. */
export function restoreTaskContext(workspaceDir: string, task: TaskRecord,
  options: RestoreTaskContextOptions & { adaptiveContext: true }): ReturnType<typeof adaptiveTaskContext>;
export function restoreTaskContext(workspaceDir: string, task: TaskRecord,
  onContent?: RestoreTaskContextOptions['onContent'] | (RestoreTaskContextOptions & { adaptiveContext?: false })): RestoredTaskContext;
export function restoreTaskContext(workspaceDir: string, task: TaskRecord,
  options: RestoreTaskContextOptions): RestoredTaskContext | ReturnType<typeof adaptiveTaskContext>;
export function restoreTaskContext(workspaceDir: string, task: TaskRecord,
  options?: RestoreTaskContextOptions | RestoreTaskContextOptions['onContent']) {
  const onContent = typeof options === 'function' ? options : options?.onContent;
  if (typeof options === 'object' && options.adaptiveContext) {
    const requested = new Set((options.focusPaths ?? []).map(sourceKey));
    const paths = [...task.sourceRefs, ...task.evidenceRefs].map(ref => ref.path).filter(item => requested.has(sourceKey(item)));
    const focus = [options.focus, options.mode, options.agentRole].filter(Boolean).join(' ').slice(0, 512);
    return adaptiveTaskContext(workspaceDir, task, focus, () => [], false, onContent,
      { selection: options.selection, focusPaths: paths });
  }
  const started = performance.now();
  const quarantines = quarantineState(workspaceDir, task);
  const active = quarantines.filter(q => q.status === 'ACTIVE');
  const anchors = new Map<string, Anchor>();
  const showDetails = typeof options !== 'object' || options.includeDiff !== false;
  const projection = projectTask(task);
  const view = projection.active;
  const notes = [view.nextAction, task.summary, ...view.decisions, ...task.checks].join('\n');
  const cold = new Map<string, number>();
  const current = (s: TaskSourceContentInspection) => {
    if (!projection.eligible(s.path)) return;
    if (!s.isProtectedMemoryFile) cold.set(s.path, TokenCompressor.estimateTokens(s.safeText ?? ''));
    const anchor = recordedLine(s, notes, workspaceDir, showDetails && anchors.size < 2);
    if (anchor) {
      if (anchor.excerpt) {
        const filteredExcerpt = projection.filterStatementLines(anchor.excerpt);
        anchors.set(s.path, filteredExcerpt ? { line: anchor.line, excerpt: filteredExcerpt } : { line: anchor.line });
      } else {
        anchors.set(s.path, anchor);
      }
    }
    onContent?.(s);
  };
  const historicalLinks = new Map<string, string>();
  const drift = (s: TaskSourceContentInspection) => {
    if (!projection.eligible(s.path)) return;
    const showDiff = showDetails;
    const checkLinks = view.decisions.length && /\.md$/i.test(s.path);
    if (!showDiff && !checkLinks) return;
    const raw = baseline(workspaceDir, s);
    if (!raw) return;
    if (showDiff) s.diff = driftHunk(raw, s);
    if (checkLinks) {
      const lines = raw.toString('utf8').split(/\r?\n/);
      for (const index of markdownProseLineIndices(lines)) {
        if (lines[index].startsWith('Decision: ')) historicalLinks.set(lines[index].slice(10), s.path);
      }
    }
  };
  const sources = inspectTaskSources(workspaceDir, task.sourceRefs, current, drift);
  const evidence = inspectTaskSources(workspaceDir, task.evidenceRefs, current, drift);
  const reportedIssues = [...task.openIssues, ...task.blockers];
  const conflicts = reportedIssues.filter((issue) => /\b(conflict\w*|contradict\w*|inconsistent|disagree\w*)\b/i.test(issue));
  const inspections = [...sources, ...evidence];
  const decisionEvidence: RestoredTaskContext['decisionEvidence'] = [];
  if (view.decisions.length && !conflicts.length) {
    const refs = [...view.sourceRefs, ...view.evidenceRefs];
    const statements = new Map(view.decisions.map(decision => [`Decision: ${decision}`, decision]));
    const key = (filename: string) => process.platform === 'win32' ? filename.replace(/\\/g, '/').toLowerCase() : filename;
    const hashes = new Map<string, Set<string>>();
    for (const ref of refs) {
      const name = key(ref.path);
      if (!hashes.has(name)) hashes.set(name, new Set());
      hashes.get(name)!.add(ref.sha256);
    }
    const examined = new Set<string>();
    for (const ref of refs) {
      if (!/\.md$/i.test(ref.path) || hashes.get(key(ref.path))!.size !== 1 || examined.has(key(ref.path))) continue;
      examined.add(key(ref.path));
      const initial = inspectTaskSourceContents(workspaceDir, [ref])[0];
      if (initial.status !== 'current' || !initial.content) {
        const { content: _content, safeText: _safe, isProtectedMemoryFile: _protected, ...inspection } = initial;
        for (const existing of inspections) if (key(existing.path) === key(ref.path) && existing.sha256 === ref.sha256) Object.assign(existing, inspection);
        continue;
      }
      const lines = (initial.safeText ?? sanitizeWorkspaceMarkdownSource(workspaceDir, ref.path, initial.content.toString('utf8'))).split(/\r?\n/);
      for (const index of markdownProseLineIndices(lines)) {
        const line = lines[index];
        const excerpt = line.trim();
        if (line !== excerpt) continue;
        const decision = excerpt.length <= 320 ? statements.get(excerpt) : undefined;
        if (!decision || decisionEvidence.some(item => item.decision === decision)) continue;
        if (verifyQuotedTextClaim({ ...ref, status: 'current', content: lines.join('\n') }, excerpt).status !== 'supported') continue;
        const rationaleLine = lines[index + 1];
        const rationaleMatch = rationaleLine?.length <= 320 && !rationaleLine.includes('<!--') && !rationaleLine.includes('-->') ? rationaleLine.match(/^Rationale: (\S(?:.*\S)?)$/) : null;
        const filteredRationale = rationaleMatch ? projection.filterStatementLines(rationaleMatch[1]) : '';
        const rationale = rationaleMatch && filteredRationale ? filteredRationale : null;
        decisionEvidence.push({ decision, sourcePath: ref.path, sha256: ref.sha256, line: index + 1, excerpt, ...(rationale ? { rationale: { text: rationale, line: index + 2, excerpt: `Rationale: ${rationale}` } } : {}) });
      }
    }
    const checked = new Map<string, TaskSourceInspection>();
    for (const item of decisionEvidence) {
      const name = key(item.sourcePath);
      if (checked.has(name)) continue;
      const { content: _content, safeText: _safe, isProtectedMemoryFile: _protected, ...inspection } = inspectTaskSourceContents(workspaceDir, [{ path: item.sourcePath, sha256: item.sha256 }])[0];
      checked.set(name, inspection);
      if (inspection.status !== 'current') for (const existing of inspections) if (key(existing.path) === name && existing.sha256 === item.sha256) Object.assign(existing, inspection);
    }
    for (let index = decisionEvidence.length - 1; index >= 0; index--) if (checked.get(key(decisionEvidence[index].sourcePath))?.status !== 'current') decisionEvidence.splice(index, 1);
  }
  for (const pin of inspections) {
    pin.classification = projection.classify(pin);
    if (pin.classification !== 'VERIFIED') cold.delete(pin.path);
  }
  const capsule = renderTaskCapsule(view, active, {
    sources: sources.filter(s => projection.eligible(s.path)),
    evidence: evidence.filter(s => projection.eligible(s.path)),
    anchors
  });
  const estimatedTokens = TokenCompressor.estimateTokens(capsule);
  if (estimatedTokens > TASK_CAPSULE_TOKEN_BUDGET) throw new TaskContextError(estimatedTokens);
  const decisionPins = task.decisions.map(decision => {
    const link = decisionEvidence.find(e => e.decision === decision);
    const linkedPath = historicalLinks.get(decision) ?? link?.sourcePath;
    const pins = linkedPath ? inspections.filter(p => p.path === linkedPath) : inspections;
    if (!projection.allowsDecision(decision) || (pins.length && pins.every(p => p.classification === 'SUPERSEDED'))) {
      return { decision, classification: 'SUPERSEDED' as const, paths: pins.map(p => p.path) };
    }
    // Contradictory/conflicting decisions MUST NEVER be classified VERIFIED even when source bytes match.
    const activePins = pins.filter(p => p.classification !== 'SUPERSEDED');
    if (conflicts.length > 0 || !activePins.length || activePins.some(p => p.classification === 'DRIFTED')) {
      return { decision, classification: 'DRIFTED' as const, paths: activePins.map(p => p.path) };
    }
    return { decision, classification: 'VERIFIED' as const, paths: activePins.map(p => p.path) };
  });
  const changed = inspections.filter(pin => pin.classification === 'DRIFTED');
  const warnings = changed.map(({ path, status, detail }) =>
    `${path}: ${status}${detail ? ` (${detail})` : ''}; re-read before relying on its recorded conclusions`);
  if (view.sourceRefs.length === 0) warnings.push('No source references are recorded; the task scope and decisions are unverified.');
  if (task.state === 'reported_complete') warnings.push('Completion and check results are agent-reported, not independently verified.');
  const unsupportedAssumptions = reportedIssues.filter((issue) => /\b(assum\w*|unsupported|unverified|unknown)\b/i.test(issue));
  if (changed.length || view.sourceRefs.length === 0) {
    unsupportedAssumptions.push('Recorded decisions have no guarantee of current source support; treat them as historical/unverified until sources are re-read.');
  }
  if (conflicts.length) warnings.push('Recorded conflicts remain unresolved; do not choose a source silently.');

  const evaluatedAt = new Date();
  const leaseStatus = !task.owner ? 'unclaimed' : Date.parse(task.leaseExpiresAt!) > evaluatedAt.getTime() ? 'active' : 'expired';
  if (leaseStatus === 'expired') warnings.push('The recorded task lease has expired; reacquire it before checkpointing.');

  return {
    quarantines, decisionPins,
    receipt: receipt(capsule, [...cold.values()].reduce((a,b) => a+b, 0), inspections, active.length, performance.now() - started),
    taskId: task.id,
    revision: task.revision,
    state: task.state,
    lease: {
      status: leaseStatus,
      generation: task.leaseGeneration,
      snapshotRevision: task.revision,
      evaluatedAt: evaluatedAt.toISOString(),
      ...(task.owner ? { recordedOwner: task.owner, expiresAt: task.leaseExpiresAt } : {})
    },
    capsule,
    estimatedTokens,
    sources,
    evidence,
    warnings,
    reread: [...new Set(inspections.filter(pin => projection.eligible(pin.path)).map(({ path }) => path))],
    conflicts,
    unsupportedAssumptions,
    decisionsStatus: changed.length || view.sourceRefs.length === 0 ? 'historical_unverified' : 'reported_unverified',
    decisionEvidence
  };
}
