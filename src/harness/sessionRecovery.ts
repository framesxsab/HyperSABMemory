/**
 * HyperSABMemory — Automatic Session Recovery & Continuity Snapshot Engine
 *
 * Captures bounded, secret-redacted observable session state incrementally
 * (file watcher touches, lifecycle transitions, task checkpoints) so developers
 * can recover after unexpected termination without a final manual checkpoint.
 *
 * Provenance discipline:
 *   - Observed: directly persisted in tasks.json, session_recovery.json, or live git.
 *   - Inferred: deterministic heuristics (explicitly labelled, never presented as fact).
 *   - Unknown: explicitly listed missing fields (never fabricated).
 *
 * Privacy discipline:
 *   - Never stores secrets, credentials, API keys, tokens, or raw transcripts.
 *   - Bounds every string and array size; writes atomically via writeAtomicText.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomicText } from '../memory/fileLock.js';
import { TaskLedger, type TaskRecord } from '../memory/taskLedger.js';
import { checkContainedWorkspacePath } from './gitWorktree.js';
import { restoreTaskContext, type RestoredTaskContext } from './taskContext.js';
import { defaultIgnoredPath } from './safeWorkspaceSource.js';

export const SESSION_RECOVERY_FILENAME = 'session_recovery.json';
const MAX_MODIFIED_FILES = 50;
const MAX_LIST_ITEMS = 20;
const MAX_ITEM_LEN = 240;

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 _-]*PRIVATE KEY-----|$)/gi,
  /\b(?:bearer|basic)\s+[a-z0-9+._~=\/-]{6,}/gi,
  /\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|npm_)[a-z0-9_-]{10,}/gi,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\b(?:api[_-]?key|password|passwd|secret|client_secret|access_token|auth_token|refresh_token|authorization)["']?\s*[:=]\s*["']?[^\s"',;]+/gi,
  /:\/\/[^\/\s:@]+:[^\/\s@]+@/g
];

export type SessionUpdateSource = 'watcher' | 'lifecycle' | 'task' | 'cli' | 'mcp';

export interface SessionLastEvent {
  kind: string;
  actor?: string;
  outcome?: string;
  diagnosticCode?: string;
  at: string;
}

export interface PersistedSessionSnapshot {
  schemaVersion: 1;
  startedAt: string;
  updatedAt: string;
  cleanExit: boolean;
  lastSource: SessionUpdateSource;
  agentId?: string;
  taskId?: string;
  objective?: string;
  activeFile?: string;
  modifiedFiles: string[];
  decisions: string[];
  attemptedSolutions: string[];
  completedWork: string[];
  blockers: string[];
  verificationResults: string[];
  nextActions: string[];
  lastEvent?: SessionLastEvent;
}

export interface SessionSnapshotUpdate {
  source: SessionUpdateSource;
  cleanExit?: boolean;
  agentId?: string;
  taskId?: string;
  objective?: string;
  activeFile?: string;
  modifiedFiles?: string[];
  decisions?: string[];
  attemptedSolutions?: string[];
  completedWork?: string[];
  blockers?: string[];
  verificationResults?: string[];
  nextActions?: string[];
  lastEvent?: SessionLastEvent;
  /** Replace modifiedFiles instead of merging. */
  replaceFiles?: boolean;
  now?: string;
}

export interface CandidateTaskSummary {
  id: string;
  shortId: string;
  state: TaskRecord['state'];
  owner: string | null;
  leaseStatus: RestoredTaskContext['lease']['status'];
  goal: string;
  nextAction: string;
  staleSources: string[];
  revision: number;
  updatedAt: string;
}

export interface SessionRecoveryReport {
  schemaVersion: 1;
  workspaceDir: string;
  capturedAt: string;
  recoveryStatus: 'complete' | 'partial' | 'task_only' | 'git_only' | 'empty';
  uncleanTerminationDetected: boolean;
  activeTaskSelection: 'none' | 'unique' | 'ambiguous' | 'explicit';
  activeTaskId?: string;
  activeTaskShortId?: string;
  candidateTasks: CandidateTaskSummary[];
  observed: {
    objective?: string;
    taskState?: TaskRecord['state'];
    revision?: number;
    owner?: string;
    leaseStatus?: RestoredTaskContext['lease']['status'];
    decisions: string[];
    attemptedSolutions: string[];
    relevantFiles: string[];
    completedWork: string[];
    blockers: string[];
    openIssues: string[];
    verificationResults: string[];
    nextActions: string[];
    git: {
      available: boolean;
      branch?: string;
      head?: string;
      dirtyFiles: string[];
      recentCheckpoints: string[];
    };
    sessionSnapshotPresent: boolean;
    lastSessionActivity?: {
      startedAt: string;
      updatedAt: string;
      source: SessionUpdateSource;
      cleanExit: boolean;
      agentId?: string;
      activeFile?: string;
      modifiedFiles: string[];
      lastEvent?: SessionLastEvent;
    };
  };
  inferred: string[];
  unknown: string[];
  staleSources: string[];
  invalidatedEvidence: string[];
  warnings: string[];
  retainedPolicy: {
    retained: string[];
    excluded: string[];
  };
}

/**
 * Redacts potential secrets, credentials, private keys, and URL passwords from
 * observable session text before persistence or export.
 */
export function redactSessionText(raw: string, maxLen: number = MAX_ITEM_LEN): string {
  let cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    cleaned = cleaned.replace(pattern, '[REDACTED]');
  }
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function normalizeRelFile(workspaceDir: string, filePath: string): string | null {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const rel = path.isAbsolute(trimmed)
    ? path.relative(workspaceDir, trimmed)
    : trimmed;
  const posix = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!posix || posix.startsWith('..') || path.isAbsolute(posix)) return null;
  if (defaultIgnoredPath(posix) || /(?:^|\/)(?:\.env(?:\.[^/]*)?|.*\.(?:pem|key|pfx|p12)|credentials\.json)$/i.test(posix)) {
    return null;
  }
  return posix;
}

function mergeUniqueBounded(existing: string[], incoming: string[] | undefined, max: number, redact = true): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const val = redact ? redactSessionText(raw) : raw.trim();
    if (!val) return;
    const key = val.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(val);
  };
  for (const item of existing) add(item);
  for (const item of incoming ?? []) add(item);
  return out.length > max ? out.slice(out.length - max) : out;
}

function recoveryFilePath(workspaceDir: string): string {
  return path.join(workspaceDir, '.hypersabmemory', SESSION_RECOVERY_FILENAME);
}

function assertSafeRecoveryTarget(workspaceDir: string): string | null {
  const rel = path.posix.join('.hypersabmemory', SESSION_RECOVERY_FILENAME);
  const check = checkContainedWorkspacePath(workspaceDir, rel, 'file');
  if (!check.ok) return null;
  if (check.exists) {
    try {
      const stat = fs.lstatSync(check.absPath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) return null;
    } catch {
      return null;
    }
  }
  return check.absPath;
}

export function readSessionSnapshot(workspaceDir: string): PersistedSessionSnapshot | null {
  const target = assertSafeRecoveryTarget(workspaceDir);
  if (!target) return null;
  try {
    if (!fs.existsSync(target)) return null;
    const raw = fs.readFileSync(target, 'utf8');
    if (raw.length > 256 * 1024) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSessionSnapshot>;
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) return null;
    return {
      schemaVersion: 1,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date(0).toISOString(),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
      cleanExit: parsed.cleanExit === true,
      lastSource: parsed.lastSource ?? 'cli',
      ...(typeof parsed.agentId === 'string' ? { agentId: redactSessionText(parsed.agentId, 64) } : {}),
      ...(typeof parsed.taskId === 'string' ? { taskId: redactSessionText(parsed.taskId, 100) } : {}),
      ...(typeof parsed.objective === 'string' ? { objective: redactSessionText(parsed.objective) } : {}),
      ...(typeof parsed.activeFile === 'string' ? { activeFile: parsed.activeFile } : {}),
      modifiedFiles: Array.isArray(parsed.modifiedFiles) ? parsed.modifiedFiles.filter((f): f is string => typeof f === 'string').slice(-MAX_MODIFIED_FILES) : [],
      decisions: Array.isArray(parsed.decisions) ? parsed.decisions.filter((v): v is string => typeof v === 'string').slice(-MAX_LIST_ITEMS) : [],
      attemptedSolutions: Array.isArray(parsed.attemptedSolutions) ? parsed.attemptedSolutions.filter((v): v is string => typeof v === 'string').slice(-MAX_LIST_ITEMS) : [],
      completedWork: Array.isArray(parsed.completedWork) ? parsed.completedWork.filter((v): v is string => typeof v === 'string').slice(-MAX_LIST_ITEMS) : [],
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers.filter((v): v is string => typeof v === 'string').slice(-MAX_LIST_ITEMS) : [],
      verificationResults: Array.isArray(parsed.verificationResults) ? parsed.verificationResults.filter((v): v is string => typeof v === 'string').slice(-MAX_LIST_ITEMS) : [],
      nextActions: Array.isArray(parsed.nextActions) ? parsed.nextActions.filter((v): v is string => typeof v === 'string').slice(-MAX_LIST_ITEMS) : [],
      ...(parsed.lastEvent && typeof parsed.lastEvent === 'object' ? { lastEvent: parsed.lastEvent } : {})
    };
  } catch {
    return null;
  }
}

/**
 * Atomically merges incremental observable session state into `.hypersabmemory/session_recovery.json`.
 * Never throws on symlink/read-only issues; returns the saved snapshot or null.
 */
export function recordSessionSnapshot(
  workspaceDir: string,
  update: SessionSnapshotUpdate
): PersistedSessionSnapshot | null {
  try {
    if (!fs.existsSync(workspaceDir) || !fs.statSync(workspaceDir).isDirectory()) return null;
    const storeDir = path.join(workspaceDir, '.hypersabmemory');
    const dirCheck = checkContainedWorkspacePath(workspaceDir, '.hypersabmemory', 'dir');
    if (!dirCheck.ok) return null;
    const target = assertSafeRecoveryTarget(workspaceDir);
    if (!target) return null;

    fs.mkdirSync(storeDir, { recursive: true });
    const existing = readSessionSnapshot(workspaceDir);
    const nowIso = update.now ?? new Date().toISOString();

    const incomingFiles = (update.modifiedFiles ?? [])
      .map((f) => normalizeRelFile(workspaceDir, f))
      .filter((f): f is string => f !== null);
    const activeFile = update.activeFile !== undefined
      ? (normalizeRelFile(workspaceDir, update.activeFile) ?? undefined)
      : existing?.activeFile;

    const mergedFiles = update.replaceFiles
      ? mergeUniqueBounded([], incomingFiles, MAX_MODIFIED_FILES, false)
      : mergeUniqueBounded(existing?.modifiedFiles ?? [], incomingFiles, MAX_MODIFIED_FILES, false);

    const next: PersistedSessionSnapshot = {
      schemaVersion: 1,
      startedAt: existing?.startedAt ?? nowIso,
      updatedAt: nowIso,
      cleanExit: update.cleanExit ?? existing?.cleanExit ?? false,
      lastSource: update.source,
      ...(update.agentId !== undefined ? { agentId: redactSessionText(update.agentId, 64) } : existing?.agentId ? { agentId: existing.agentId } : {}),
      ...(update.taskId !== undefined ? { taskId: redactSessionText(update.taskId, 100) } : existing?.taskId ? { taskId: existing.taskId } : {}),
      ...(update.objective !== undefined ? { objective: redactSessionText(update.objective) } : existing?.objective ? { objective: existing.objective } : {}),
      ...(activeFile ? { activeFile } : {}),
      modifiedFiles: mergedFiles,
      decisions: mergeUniqueBounded(existing?.decisions ?? [], update.decisions, MAX_LIST_ITEMS),
      attemptedSolutions: mergeUniqueBounded(existing?.attemptedSolutions ?? [], update.attemptedSolutions, MAX_LIST_ITEMS),
      completedWork: mergeUniqueBounded(existing?.completedWork ?? [], update.completedWork, MAX_LIST_ITEMS),
      blockers: mergeUniqueBounded(existing?.blockers ?? [], update.blockers, MAX_LIST_ITEMS),
      verificationResults: mergeUniqueBounded(existing?.verificationResults ?? [], update.verificationResults, MAX_LIST_ITEMS),
      nextActions: mergeUniqueBounded(existing?.nextActions ?? [], update.nextActions, MAX_LIST_ITEMS),
      ...(update.lastEvent
        ? {
            lastEvent: {
              kind: redactSessionText(update.lastEvent.kind, 40),
              ...(update.lastEvent.actor ? { actor: redactSessionText(update.lastEvent.actor, 64) } : {}),
              ...(update.lastEvent.outcome ? { outcome: redactSessionText(update.lastEvent.outcome, 40) } : {}),
              ...(update.lastEvent.diagnosticCode ? { diagnosticCode: redactSessionText(update.lastEvent.diagnosticCode, 80) } : {}),
              at: update.lastEvent.at || nowIso
            }
          }
        : existing?.lastEvent
          ? { lastEvent: existing.lastEvent }
          : {})
    };

    writeAtomicText(target, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  } catch {
    return null;
  }
}

/**
 * Marks the current session snapshot as cleanly exited — only if a snapshot already exists
 * so stopping an idle watcher never creates unnecessary files.
 */
export function markSessionCleanExit(workspaceDir: string, source: SessionUpdateSource = 'watcher'): void {
  try {
    if (!fs.existsSync(recoveryFilePath(workspaceDir))) return;
    recordSessionSnapshot(workspaceDir, { source, cleanExit: true });
  } catch {
    // Best-effort only
  }
}

function runGit(workspaceDir: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], {
      cwd: workspaceDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 600,
      windowsHide: true
    }).trim();
  } catch {
    return null;
  }
}

function readGitState(workspaceDir: string): SessionRecoveryReport['observed']['git'] {
  const branch = runGit(workspaceDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch) {
    return { available: false, dirtyFiles: [], recentCheckpoints: [] };
  }
  const head = runGit(workspaceDir, ['rev-parse', '--short', 'HEAD']) ?? undefined;
  const statusOut = runGit(workspaceDir, ['status', '--porcelain']) ?? '';
  const dirtyFiles = statusOut
    ? statusOut
        .split(/\r?\n/)
        .map((line) => line.replace(/\r$/, '').slice(3).trim())
        .filter((f) => Boolean(f) && !defaultIgnoredPath(f))
        .slice(0, 25)
    : [];
  const cpOut = runGit(workspaceDir, ['log', '-n5', '--grep=^checkpoint:', '--pretty=format:%h %s']) ?? '';
  const recentCheckpoints = cpOut
    ? cpOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    : [];
  return {
    available: true,
    branch,
    ...(head ? { head } : {}),
    dirtyFiles,
    recentCheckpoints
  };
}

function shortIdOf(id: string): string {
  return id.length > 13 ? id.slice(0, 13) : id;
}

function summarizeCandidate(workspaceDir: string, task: TaskRecord): CandidateTaskSummary {
  const ctx = restoreTaskContext(workspaceDir, task, { includeDiff: false });
  const staleSources = [...new Set(
    [...ctx.sources, ...ctx.evidence]
      .filter((s) => s.status !== 'current')
      .map((s) => s.path)
  )];
  return {
    id: task.id,
    shortId: shortIdOf(task.id),
    state: task.state,
    owner: task.owner ?? null,
    leaseStatus: ctx.lease.status,
    goal: task.goal,
    nextAction: task.nextAction,
    staleSources,
    revision: task.revision,
    updatedAt: task.updatedAt
  };
}

/**
 * Produces a read-only, non-fabricating session recovery report combining:
 *   - Observed TaskLedger state + source/evidence SHA-256 verification
 *   - Observed incremental session_recovery.json snapshot
 *   - Observed live Git branch/HEAD/dirty files/checkpoints
 *   - Explicitly labelled inferred leads and unknown missing fields
 */
export function captureSessionRecovery(
  workspaceDir: string,
  options: { taskId?: string } = {}
): SessionRecoveryReport {
  const capturedAt = new Date().toISOString();
  const snapshot = readSessionSnapshot(workspaceDir);
  const git = readGitState(workspaceDir);

  let allTasks: TaskRecord[] = [];
  try {
    allTasks = new TaskLedger(workspaceDir).list();
  } catch {
    allTasks = [];
  }
  const activeTasks = allTasks
    .filter((t) => t.state !== 'reported_complete')
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id));

  let selectedTask: TaskRecord | undefined;
  let activeTaskSelection: SessionRecoveryReport['activeTaskSelection'] = 'none';
  const candidateTasks: CandidateTaskSummary[] = [];

  if (options.taskId && options.taskId.trim()) {
    const needle = options.taskId.trim();
    const exact = allTasks.find((t) => t.id === needle);
    const prefixMatches = exact
      ? [exact]
      : allTasks.filter((t) => t.id.startsWith(needle) || (t.id.startsWith('task_') && t.id.slice(5).startsWith(needle)));
    if (prefixMatches.length === 1) {
      selectedTask = prefixMatches[0];
      activeTaskSelection = 'explicit';
    } else if (prefixMatches.length > 1) {
      activeTaskSelection = 'ambiguous';
      candidateTasks.push(...prefixMatches.map((t) => summarizeCandidate(workspaceDir, t)));
    }
  } else if (activeTasks.length === 1) {
    selectedTask = activeTasks[0];
    activeTaskSelection = 'unique';
  } else if (activeTasks.length > 1) {
    activeTaskSelection = 'ambiguous';
    candidateTasks.push(...activeTasks.map((t) => summarizeCandidate(workspaceDir, t)));
  }

  let taskCtx: RestoredTaskContext | undefined;
  if (selectedTask) {
    try {
      taskCtx = restoreTaskContext(workspaceDir, selectedTask, { includeDiff: false });
    } catch {
      taskCtx = undefined;
    }
  }

  const staleSources = taskCtx
    ? [...new Set([...taskCtx.sources, ...taskCtx.evidence].filter((s) => s.status !== 'current').map((s) => s.path))]
    : [];
  const invalidatedEvidence = taskCtx
    ? [...new Set(taskCtx.evidence.filter((e) => e.status !== 'current').map((e) => e.path))]
    : [];

  const relevantFiles = mergeUniqueBounded(
    [
      ...(taskCtx ? [...taskCtx.sources, ...taskCtx.evidence].map((s) => s.path) : []),
      ...(snapshot?.modifiedFiles ?? []),
      ...(snapshot?.activeFile ? [snapshot.activeFile] : []),
      ...git.dirtyFiles
    ],
    [],
    MAX_MODIFIED_FILES,
    false
  );

  const decisions = mergeUniqueBounded(
    selectedTask?.decisions ?? [],
    snapshot?.decisions,
    MAX_LIST_ITEMS
  );
  const attemptedSolutions = mergeUniqueBounded(
    taskCtx ? taskCtx.quarantines.map((q) => `[${q.status}] ${q.hypothesis} — ${q.reason}`) : [],
    snapshot?.attemptedSolutions,
    MAX_LIST_ITEMS
  );
  const completedWork = mergeUniqueBounded(
    selectedTask?.completedWork ?? [],
    snapshot?.completedWork,
    MAX_LIST_ITEMS
  );
  const blockers = mergeUniqueBounded(
    selectedTask?.blockers ?? [],
    snapshot?.blockers,
    MAX_LIST_ITEMS
  );
  const openIssues = selectedTask?.openIssues ?? [];
  const verificationResults = mergeUniqueBounded(
    selectedTask?.checks ?? [],
    snapshot?.verificationResults,
    MAX_LIST_ITEMS
  );

  // If pinned task sources drifted, warn and avoid presenting stale nextAction as blindly valid.
  const nextActions: string[] = [];
  if (staleSources.length > 0 && selectedTask) {
    nextActions.push(`Re-read changed file(s) before relying on old conclusions: ${staleSources.slice(0, 4).join(', ')}`);
  } else if (selectedTask?.nextAction?.trim()) {
    nextActions.push(redactSessionText(selectedTask.nextAction));
  }
  for (const act of snapshot?.nextActions ?? []) {
    if (!nextActions.includes(act)) nextActions.push(act);
  }

  const objective = selectedTask?.goal ?? snapshot?.objective;

  // Explicit unknowns — NEVER fabricate missing state.
  const unknown: string[] = [];
  if (!objective) unknown.push('objective');
  if (decisions.length === 0) unknown.push('decisions');
  if (attemptedSolutions.length === 0) unknown.push('attempted_solutions');
  if (completedWork.length === 0) unknown.push('completed_work');
  if (blockers.length === 0 && openIssues.length === 0) unknown.push('blockers');
  if (verificationResults.length === 0) unknown.push('verification_results');
  if (nextActions.length === 0) unknown.push('next_action');
  if (!snapshot) unknown.push('session_snapshot');
  if (!git.available) unknown.push('git_state');

  const inferred: string[] = [];
  const warnings: string[] = [];

  if (activeTaskSelection === 'unique' && selectedTask) {
    inferred.push(`Auto-selected sole active task ${shortIdOf(selectedTask.id)} (${selectedTask.state}).`);
  } else if (activeTaskSelection === 'ambiguous') {
    warnings.push(`${candidateTasks.length} unfinished tasks exist; specify --task <id> before mutating or claiming.`);
  }

  const uncleanSnapshot = Boolean(snapshot && !snapshot.cleanExit && (snapshot.modifiedFiles.length > 0 || snapshot.activeFile || snapshot.taskId || snapshot.lastEvent));
  const expiredWithDirty = Boolean(taskCtx && taskCtx.lease.status === 'expired' && (git.dirtyFiles.length > 0 || staleSources.length > 0));
  const uncleanTerminationDetected = uncleanSnapshot || expiredWithDirty;

  if (uncleanSnapshot) {
    inferred.push(`Session snapshot (${snapshot!.lastSource}) did not record a clean exit; unexpected termination is likely.`);
    warnings.push('Previous session ended without a clean exit — review dirty files and stale evidence before continuing.');
  }
  if (expiredWithDirty && selectedTask) {
    inferred.push(`Task ${shortIdOf(selectedTask.id)} lease expired while workspace files changed; previous agent may have stopped mid-edit.`);
  }
  if (staleSources.length > 0) {
    warnings.push(`Outdated evidence detected: ${staleSources.join(', ')} changed since last hash pin.`);
  }
  if (selectedTask && git.dirtyFiles.length > 0) {
    const pinnedSet = new Set([...selectedTask.sourceRefs, ...selectedTask.evidenceRefs].map((r) => r.path));
    const overlap = git.dirtyFiles.filter((f) => pinnedSet.has(f));
    if (overlap.length > 0) {
      inferred.push(`Modified git file(s) overlap active task pins: ${overlap.join(', ')}.`);
    }
  }
  if (selectedTask && !selectedTask.nextAction?.trim() && snapshot?.nextActions.length === 0) {
    warnings.push('No next action was recorded; inspect git diff and blockers to decide the next step.');
  }

  let recoveryStatus: SessionRecoveryReport['recoveryStatus'];
  if (selectedTask && objective && nextActions.length > 0 && staleSources.length === 0) {
    recoveryStatus = 'complete';
  } else if (selectedTask || snapshot) {
    recoveryStatus = selectedTask && !snapshot ? 'task_only' : 'partial';
  } else if (git.available && (git.dirtyFiles.length > 0 || git.recentCheckpoints.length > 0)) {
    recoveryStatus = 'git_only';
  } else {
    recoveryStatus = 'empty';
  }

  return {
    schemaVersion: 1,
    workspaceDir,
    capturedAt,
    recoveryStatus,
    uncleanTerminationDetected,
    activeTaskSelection,
    ...(selectedTask ? { activeTaskId: selectedTask.id, activeTaskShortId: shortIdOf(selectedTask.id) } : {}),
    candidateTasks,
    observed: {
      ...(objective ? { objective } : {}),
      ...(selectedTask ? { taskState: selectedTask.state, revision: selectedTask.revision } : {}),
      ...(selectedTask?.owner ? { owner: selectedTask.owner } : {}),
      ...(taskCtx ? { leaseStatus: taskCtx.lease.status } : {}),
      decisions,
      attemptedSolutions,
      relevantFiles,
      completedWork,
      blockers,
      openIssues,
      verificationResults,
      nextActions,
      git,
      sessionSnapshotPresent: snapshot !== null,
      ...(snapshot
        ? {
            lastSessionActivity: {
              startedAt: snapshot.startedAt,
              updatedAt: snapshot.updatedAt,
              source: snapshot.lastSource,
              cleanExit: snapshot.cleanExit,
              ...(snapshot.agentId ? { agentId: snapshot.agentId } : {}),
              ...(snapshot.activeFile ? { activeFile: snapshot.activeFile } : {}),
              modifiedFiles: snapshot.modifiedFiles,
              ...(snapshot.lastEvent ? { lastEvent: snapshot.lastEvent } : {})
            }
          }
        : {})
    },
    inferred,
    unknown,
    staleSources,
    invalidatedEvidence,
    warnings,
    retainedPolicy: {
      retained: [
        'active task goal, revision, lease state, decisions, blockers, checks, next action',
        'bounded relative file paths touched by watcher/lifecycle (no file contents)',
        'SHA-256 source/evidence pin hashes for drift detection',
        'git branch, HEAD hash, dirty file list, checkpoint commits',
        'redacted lifecycle outcome metadata'
      ],
      excluded: [
        'API keys, tokens, passwords, private keys, .env/.key/.pem paths',
        'full conversation transcripts or raw tool outputs',
        'unverified fabricated goals or guessed next steps'
      ]
    }
  };
}
