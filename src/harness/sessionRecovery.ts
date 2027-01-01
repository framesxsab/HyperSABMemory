/**
 * HyperSABMemory — Hardened Task-Scoped Session Recovery Engine (schema v2)
 *
 * Architectural guarantees:
 *   1. Task isolation: task-scoped snapshots are keyed strictly by `taskId` inside
 *      `tasks: Record<string, TaskScopedSessionSnapshot>`. Unscoped watcher state
 *      never leaks decisions, blockers, checks, or next actions into any task.
 *   2. Revision-aware reconciliation: authoritative `TaskLedger` state always wins
 *      over older snapshots (`snapshot.taskRevision < task.revision`).
 *   3. Supersession projection: `projectTask()` filters every active task field AND
 *      task-scoped snapshot entry so superseded decisions/paths never reappear.
 *   4. Single current next-action slot: replacing a task's next action retires the
 *      previous one immediately rather than accumulating obsolete instructions.
 *   5. Drift suppression: when pinned sources change, stored next actions are
 *      suppressed completely rather than coexisting with drift warnings.
 *   6. Centralized secret redaction: every exported text field (objectives, goals,
 *      decisions, checks, warnings, git subjects, owners, memory facts) is scrubbed.
 *   7. Concurrency & corruption safety: locked atomic writes (`withFileLock` +
 *      `writeAtomicText`), explicit `snapshotStatus: 'valid' | 'missing' | 'corrupt'`,
 *      exact original path casing preserved, and `not_found` for unknown task IDs.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withFileLock, writeAtomicText } from '../memory/fileLock.js';
import { TaskLedger, type TaskRecord } from '../memory/taskLedger.js';
import { sourceKey } from '../memory/groundedSearch.js';
import { checkContainedWorkspacePath } from './gitWorktree.js';
import { projectTask } from './taskProjection.js';
import { restoreTaskContext, type RestoredTaskContext } from './taskContext.js';
import { defaultIgnoredPath } from './safeWorkspaceSource.js';

export const SESSION_RECOVERY_FILENAME = 'session_recovery.json';
const SESSION_RECOVERY_LOCK = 'session_recovery.json.lock';
const MAX_MODIFIED_FILES = 50;
const MAX_TASKS_RETAINED = 16;
const MAX_LIST_ITEMS = 20;
const MAX_ITEM_LEN = 240;

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 _-]*PRIVATE KEY-----|$)/gi,
  /\b(?:bearer|basic)\s+[a-z0-9+._~=\/-]{6,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:gh[pousr]_|github_pat_|glpat-|sk-|pk_live_|sk_live_|rk_live_|xox[baprs]-|npm_|hf_)[a-z0-9_-]{10,}/gi,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_KEY|PRIVATE_KEY|SECRET|TOKEN|PASSWORD|PASSWD)|api[_-]?key|password|passwd|secret|client_secret|access_token|auth_token|refresh_token|x-api-key|authorization|token)["']?\s*[:=]\s*["']?[^\s"',;)]+/gi,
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

export interface TaskScopedSessionSnapshot {
  taskId: string;
  taskRevision?: number;
  startedAt: string;
  updatedAt: string;
  cleanExit: boolean;
  lastSource: SessionUpdateSource;
  agentId?: string;
  objective?: string;
  activeFile?: string;
  modifiedFiles: string[];
  decisions: string[];
  attemptedSolutions: string[];
  completedWork: string[];
  blockers: string[];
  verificationResults: string[];
  /** Single current next action slot (replaces retired actions cleanly). */
  nextAction?: string;
  lastEvent?: SessionLastEvent;
}

export interface UnscopedSessionSnapshot {
  startedAt: string;
  updatedAt: string;
  cleanExit: boolean;
  lastSource: SessionUpdateSource;
  agentId?: string;
  objective?: string;
  activeFile?: string;
  modifiedFiles: string[];
  decisions: string[];
  attemptedSolutions: string[];
  completedWork: string[];
  blockers: string[];
  verificationResults: string[];
  nextAction?: string;
  lastEvent?: SessionLastEvent;
}

export interface PersistedSessionSnapshotV2 {
  schemaVersion: 2;
  updatedAt: string;
  tasks: Record<string, TaskScopedSessionSnapshot>;
  unscoped?: UnscopedSessionSnapshot;
}

export interface SessionSnapshotUpdate {
  source: SessionUpdateSource;
  cleanExit?: boolean;
  agentId?: string;
  taskId?: string;
  taskRevision?: number;
  objective?: string;
  activeFile?: string;
  modifiedFiles?: string[];
  decisions?: string[];
  attemptedSolutions?: string[];
  completedWork?: string[];
  blockers?: string[];
  verificationResults?: string[];
  /** Single replacement next action; pass `""` to explicitly clear/retire it. */
  nextAction?: string;
  /** @deprecated Prefer single `nextAction`; when provided, last non-empty entry replaces current slot. */
  nextActions?: string[];
  lastEvent?: SessionLastEvent;
  /** Replace modifiedFiles instead of merging. */
  replaceFiles?: boolean;
  /** Replace list fields (decisions, attemptedSolutions, completedWork, blockers, verificationResults) instead of appending. */
  replaceLists?: boolean;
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

export type SnapshotHealthStatus = 'valid' | 'missing' | 'corrupt';

export interface SessionRecoveryReport {
  schemaVersion: 2;
  workspaceDir: string;
  capturedAt: string;
  snapshotStatus: SnapshotHealthStatus;
  recoveryStatus: 'complete' | 'partial' | 'task_only' | 'git_only' | 'empty';
  uncleanTerminationDetected: boolean;
  activeTaskSelection: 'none' | 'unique' | 'ambiguous' | 'explicit' | 'not_found';
  requestedTaskId?: string;
  activeTaskId?: string;
  activeTaskShortId?: string;
  candidateTasks: CandidateTaskSummary[];
  suppressedHistory: {
    supersededDecisionCount: number;
    supersededPathCount: number;
    staleNextActionSuppressed: boolean;
  };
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
      scope: 'task' | 'unscoped';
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
 * Centralized secret redaction applied to every persisted and exported text field
 * across CLI, Markdown handoff, JSON, and dashboard API responses.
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

/** Deep-redacts any string inside structured values (arrays/objects) without dropping keys. */
export function sanitizeStructuredStrings<T>(value: T): T {
  if (typeof value === 'string') return redactSessionText(value, 1024) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeStructuredStrings(item)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeStructuredStrings(v);
    }
    return out as T;
  }
  return value;
}

function normalizeRelFile(workspaceDir: string, filePath: string): string | null {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const rel = path.isAbsolute(trimmed)
    ? path.relative(workspaceDir, trimmed)
    : trimmed;
  // Preserve exact original path casing; normalize separators and leading "./" only.
  const posix = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!posix || posix.startsWith('..') || path.isAbsolute(posix)) return null;
  if (
    defaultIgnoredPath(posix) ||
    /(?:^|\/)(?:\.env(?:\.[^/]*)?|.*\.(?:pem|key|pfx|p12)|credentials\.json|id_rsa|id_ed25519)$/i.test(posix)
  ) {
    return null;
  }
  return posix;
}

function pathKey(relPath: string): string {
  return sourceKey(relPath.replace(/\\/g, '/').replace(/^\.\//, ''));
}

function mergeUniquePaths(existing: string[], incoming: string[] | undefined, max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const clean = raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!clean) return;
    const key = pathKey(clean);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const item of existing) add(item);
  for (const item of incoming ?? []) add(item);
  return out.length > max ? out.slice(out.length - max) : out;
}

function mergeUniqueBounded(existing: string[], incoming: string[] | undefined, max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const val = redactSessionText(raw);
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

function sanitizeEvent(raw: unknown, fallbackAt: string): SessionLastEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const ev = raw as Record<string, unknown>;
  if (typeof ev.kind !== 'string' || !ev.kind.trim()) return undefined;
  return {
    kind: redactSessionText(ev.kind, 40),
    ...(typeof ev.actor === 'string' && ev.actor.trim() ? { actor: redactSessionText(ev.actor, 64) } : {}),
    ...(typeof ev.outcome === 'string' && ev.outcome.trim() ? { outcome: redactSessionText(ev.outcome, 40) } : {}),
    ...(typeof ev.diagnosticCode === 'string' && ev.diagnosticCode.trim()
      ? { diagnosticCode: redactSessionText(ev.diagnosticCode, 80) }
      : {}),
    at: typeof ev.at === 'string' && ev.at.trim() ? ev.at : fallbackAt
  };
}

function sanitizeScopeFields(
  raw: Record<string, unknown>,
  fallbackNow: string
): Omit<UnscopedSessionSnapshot, never> {
  const rawNext = typeof raw.nextAction === 'string'
    ? raw.nextAction
    : Array.isArray(raw.nextActions) && typeof raw.nextActions[raw.nextActions.length - 1] === 'string'
      ? (raw.nextActions[raw.nextActions.length - 1] as string)
      : undefined;
  const nextAction = rawNext !== undefined ? redactSessionText(rawNext) : undefined;
  return {
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : fallbackNow,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : fallbackNow,
    cleanExit: raw.cleanExit === true,
    lastSource: (typeof raw.lastSource === 'string' ? raw.lastSource : 'cli') as SessionUpdateSource,
    ...(typeof raw.agentId === 'string' && raw.agentId.trim() ? { agentId: redactSessionText(raw.agentId, 64) } : {}),
    ...(typeof raw.objective === 'string' && raw.objective.trim() ? { objective: redactSessionText(raw.objective) } : {}),
    ...(typeof raw.activeFile === 'string' && raw.activeFile.trim() ? { activeFile: raw.activeFile } : {}),
    modifiedFiles: Array.isArray(raw.modifiedFiles)
      ? raw.modifiedFiles.filter((f): f is string => typeof f === 'string').slice(-MAX_MODIFIED_FILES)
      : [],
    decisions: Array.isArray(raw.decisions)
      ? raw.decisions.filter((v): v is string => typeof v === 'string').map((v) => redactSessionText(v)).filter(Boolean).slice(-MAX_LIST_ITEMS)
      : [],
    attemptedSolutions: Array.isArray(raw.attemptedSolutions)
      ? raw.attemptedSolutions.filter((v): v is string => typeof v === 'string').map((v) => redactSessionText(v)).filter(Boolean).slice(-MAX_LIST_ITEMS)
      : [],
    completedWork: Array.isArray(raw.completedWork)
      ? raw.completedWork.filter((v): v is string => typeof v === 'string').map((v) => redactSessionText(v)).filter(Boolean).slice(-MAX_LIST_ITEMS)
      : [],
    blockers: Array.isArray(raw.blockers)
      ? raw.blockers.filter((v): v is string => typeof v === 'string').map((v) => redactSessionText(v)).filter(Boolean).slice(-MAX_LIST_ITEMS)
      : [],
    verificationResults: Array.isArray(raw.verificationResults)
      ? raw.verificationResults.filter((v): v is string => typeof v === 'string').map((v) => redactSessionText(v)).filter(Boolean).slice(-MAX_LIST_ITEMS)
      : [],
    ...(nextAction ? { nextAction } : {}),
    ...(sanitizeEvent(raw.lastEvent, fallbackNow) ? { lastEvent: sanitizeEvent(raw.lastEvent, fallbackNow) } : {})
  };
}

export function readSessionSnapshotState(workspaceDir: string): {
  status: SnapshotHealthStatus;
  snapshot: PersistedSessionSnapshotV2 | null;
} {
  const target = assertSafeRecoveryTarget(workspaceDir);
  if (!target) return { status: 'corrupt', snapshot: null };
  try {
    if (!fs.existsSync(target)) return { status: 'missing', snapshot: null };
    const raw = fs.readFileSync(target, 'utf8');
    if (raw.length > 512 * 1024) return { status: 'corrupt', snapshot: null };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'corrupt', snapshot: null };
    }
    const epochIso = new Date(0).toISOString();

    if (parsed.schemaVersion === 2) {
      const tasks: Record<string, TaskScopedSessionSnapshot> = {};
      if (parsed.tasks && typeof parsed.tasks === 'object' && !Array.isArray(parsed.tasks)) {
        for (const [id, entry] of Object.entries(parsed.tasks as Record<string, unknown>)) {
          if (!id || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const obj = entry as Record<string, unknown>;
          tasks[id] = {
            taskId: id,
            ...(typeof obj.taskRevision === 'number' && Number.isInteger(obj.taskRevision) ? { taskRevision: obj.taskRevision } : {}),
            ...sanitizeScopeFields(obj, epochIso)
          };
        }
      }
      const unscoped = parsed.unscoped && typeof parsed.unscoped === 'object' && !Array.isArray(parsed.unscoped)
        ? sanitizeScopeFields(parsed.unscoped as Record<string, unknown>, epochIso)
        : undefined;
      return {
        status: 'valid',
        snapshot: {
          schemaVersion: 2,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : epochIso,
          tasks,
          ...(unscoped ? { unscoped } : {})
        }
      };
    }

    // Legacy v1 compatibility: segregate strictly by v1.taskId if present, else treat as unscoped.
    if (parsed.schemaVersion === 1) {
      const base = sanitizeScopeFields(parsed, epochIso);
      const taskId = typeof parsed.taskId === 'string' && parsed.taskId.trim() ? parsed.taskId.trim() : undefined;
      return {
        status: 'valid',
        snapshot: {
          schemaVersion: 2,
          updatedAt: base.updatedAt,
          tasks: taskId ? { [taskId]: { taskId, ...base } } : {},
          ...(taskId ? {} : { unscoped: base })
        }
      };
    }

    return { status: 'corrupt', snapshot: null };
  } catch {
    return { status: 'corrupt', snapshot: null };
  }
}

export function readSessionSnapshot(workspaceDir: string): PersistedSessionSnapshotV2 | null {
  return readSessionSnapshotState(workspaceDir).snapshot;
}

function pruneTasks(tasks: Record<string, TaskScopedSessionSnapshot>): Record<string, TaskScopedSessionSnapshot> {
  const entries = Object.entries(tasks);
  if (entries.length <= MAX_TASKS_RETAINED) return tasks;
  entries.sort((a, b) => (b[1].updatedAt ?? '').localeCompare(a[1].updatedAt ?? '') || a[0].localeCompare(b[0]));
  return Object.fromEntries(entries.slice(0, MAX_TASKS_RETAINED));
}

function resolveNextAction(
  existing: string | undefined,
  update: SessionSnapshotUpdate
): string | undefined {
  if (update.nextAction !== undefined) {
    const cleaned = redactSessionText(update.nextAction);
    return cleaned || undefined;
  }
  if (update.nextActions !== undefined) {
    const last = [...update.nextActions].reverse().find((item) => item && item.trim());
    const cleaned = last ? redactSessionText(last) : '';
    return cleaned || undefined;
  }
  return existing;
}

function applyScopeUpdate<T extends UnscopedSessionSnapshot>(
  workspaceDir: string,
  existing: T | undefined,
  update: SessionSnapshotUpdate,
  nowIso: string
): T {
  const incomingFiles = (update.modifiedFiles ?? [])
    .map((f) => normalizeRelFile(workspaceDir, f))
    .filter((f): f is string => f !== null);
  const activeFile = update.activeFile !== undefined
    ? (normalizeRelFile(workspaceDir, update.activeFile) ?? undefined)
    : existing?.activeFile;
  const modifiedFiles = update.replaceFiles
    ? mergeUniquePaths([], incomingFiles, MAX_MODIFIED_FILES)
    : mergeUniquePaths(existing?.modifiedFiles ?? [], incomingFiles, MAX_MODIFIED_FILES);
  const nextAction = resolveNextAction(existing?.nextAction, update);

  const lists = update.replaceLists
    ? {
        decisions: mergeUniqueBounded([], update.decisions, MAX_LIST_ITEMS),
        attemptedSolutions: mergeUniqueBounded([], update.attemptedSolutions, MAX_LIST_ITEMS),
        completedWork: mergeUniqueBounded([], update.completedWork, MAX_LIST_ITEMS),
        blockers: mergeUniqueBounded([], update.blockers, MAX_LIST_ITEMS),
        verificationResults: mergeUniqueBounded([], update.verificationResults, MAX_LIST_ITEMS)
      }
    : {
        decisions: mergeUniqueBounded(existing?.decisions ?? [], update.decisions, MAX_LIST_ITEMS),
        attemptedSolutions: mergeUniqueBounded(existing?.attemptedSolutions ?? [], update.attemptedSolutions, MAX_LIST_ITEMS),
        completedWork: mergeUniqueBounded(existing?.completedWork ?? [], update.completedWork, MAX_LIST_ITEMS),
        blockers: mergeUniqueBounded(existing?.blockers ?? [], update.blockers, MAX_LIST_ITEMS),
        verificationResults: mergeUniqueBounded(existing?.verificationResults ?? [], update.verificationResults, MAX_LIST_ITEMS)
      };

  const event = update.lastEvent ? sanitizeEvent(update.lastEvent, nowIso) : existing?.lastEvent;
  const objective = update.objective !== undefined
    ? (redactSessionText(update.objective) || undefined)
    : existing?.objective;
  const agentId = update.agentId !== undefined
    ? (redactSessionText(update.agentId, 64) || undefined)
    : existing?.agentId;

  return {
    ...(existing ?? {}),
    startedAt: existing?.startedAt ?? nowIso,
    updatedAt: nowIso,
    cleanExit: update.cleanExit ?? existing?.cleanExit ?? false,
    lastSource: update.source,
    ...(agentId ? { agentId } : {}),
    ...(objective ? { objective } : {}),
    ...(activeFile ? { activeFile } : {}),
    modifiedFiles,
    ...lists,
    ...(nextAction ? { nextAction } : {}),
    ...(event ? { lastEvent: event } : {})
  } as T;
}

/**
 * Atomically merges incremental observable session state into `.hypersabmemory/session_recovery.json`
 * under an exclusive lock (`withFileLock`), keeping task scopes strictly isolated.
 */
export function recordSessionSnapshot(
  workspaceDir: string,
  update: SessionSnapshotUpdate
): PersistedSessionSnapshotV2 | null {
  try {
    if (!fs.existsSync(workspaceDir) || !fs.statSync(workspaceDir).isDirectory()) return null;
    const storeDir = path.join(workspaceDir, '.hypersabmemory');
    const dirCheck = checkContainedWorkspacePath(workspaceDir, '.hypersabmemory', 'dir');
    if (!dirCheck.ok) return null;
    const target = assertSafeRecoveryTarget(workspaceDir);
    if (!target) return null;

    fs.mkdirSync(storeDir, { recursive: true });
    const lockPath = path.join(storeDir, SESSION_RECOVERY_LOCK);
    return withFileLock(lockPath, () => {
      const state = readSessionSnapshotState(workspaceDir);
      // Do not silently destroy a corrupt snapshot file — preserve a single backup copy first.
      if (state.status === 'corrupt' && fs.existsSync(target)) {
        try {
          fs.copyFileSync(target, `${target}.corrupt.bak`);
        } catch {
          // best-effort forensic preservation
        }
      }
      const nowIso = update.now ?? new Date().toISOString();
      const base: PersistedSessionSnapshotV2 = state.snapshot ?? {
        schemaVersion: 2,
        updatedAt: nowIso,
        tasks: {}
      };
      const next: PersistedSessionSnapshotV2 = {
        schemaVersion: 2,
        updatedAt: nowIso,
        tasks: { ...base.tasks },
        ...(base.unscoped ? { unscoped: base.unscoped } : {})
      };

      const taskId = update.taskId?.trim();
      if (taskId) {
        const existingTask = base.tasks[taskId];
        const updatedTask = applyScopeUpdate<TaskScopedSessionSnapshot>(
          workspaceDir,
          existingTask,
          update,
          nowIso
        );
        updatedTask.taskId = taskId;
        if (update.taskRevision !== undefined) {
          updatedTask.taskRevision = update.taskRevision;
        } else if (existingTask?.taskRevision !== undefined) {
          updatedTask.taskRevision = existingTask.taskRevision;
        }
        next.tasks[taskId] = updatedTask;
        next.tasks = pruneTasks(next.tasks);
      } else {
        next.unscoped = applyScopeUpdate<UnscopedSessionSnapshot>(
          workspaceDir,
          base.unscoped,
          update,
          nowIso
        );
      }

      writeAtomicText(target, `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
  } catch {
    return null;
  }
}

/**
 * Marks a session cleanly exited — only if a snapshot already exists so stopping
 * an idle watcher never creates unnecessary files.
 */
export function markSessionCleanExit(
  workspaceDir: string,
  source: SessionUpdateSource = 'watcher',
  taskId?: string
): void {
  try {
    if (!fs.existsSync(recoveryFilePath(workspaceDir))) return;
    recordSessionSnapshot(workspaceDir, { source, taskId, cleanExit: true });
  } catch {
    // Best-effort only
  }
}

function runGit(workspaceDir: string, args: string[], options: { trim?: boolean } = {}): string | null {
  try {
    const out = execFileSync('git', ['--no-optional-locks', ...args], {
      cwd: workspaceDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 600,
      windowsHide: true
    });
    return options.trim === false ? out : out.trim();
  } catch {
    return null;
  }
}

function parsePorcelainZ(output: string): string[] {
  const entries = output.split('\0');
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath && !defaultIgnoredPath(filePath)) {
      files.push(filePath);
    }
    // Renames/copies emit an extra NUL-separated source path entry.
    if (status[0] === 'R' || status[0] === 'C') {
      i += 1;
    }
  }
  return files;
}

function readGitState(workspaceDir: string): SessionRecoveryReport['observed']['git'] {
  const branch = runGit(workspaceDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch) {
    return { available: false, dirtyFiles: [], recentCheckpoints: [] };
  }
  const head = runGit(workspaceDir, ['rev-parse', '--short', 'HEAD']) ?? undefined;
  const statusOut = runGit(workspaceDir, ['status', '--porcelain', '-z', '-uno'], { trim: false }) ?? '';
  const untrackedOut = runGit(workspaceDir, ['ls-files', '--others', '--exclude-standard', '-z'], { trim: false }) ?? '';
  const trackedDirty = statusOut ? parsePorcelainZ(statusOut) : [];
  const untrackedDirty = untrackedOut
    ? untrackedOut.split('\0').filter((f) => Boolean(f) && !defaultIgnoredPath(f))
    : [];
  const dirtyFiles = mergeUniquePaths(trackedDirty, untrackedDirty, 25);
  const cpOut = runGit(workspaceDir, ['log', '-n5', '--grep=^checkpoint:', '--pretty=format:%h %s']) ?? '';
  const recentCheckpoints = cpOut
    ? cpOut.split(/\r?\n/).map((line) => redactSessionText(line, 160)).filter(Boolean)
    : [];
  return {
    available: true,
    branch: redactSessionText(branch, 120),
    ...(head ? { head } : {}),
    dirtyFiles,
    recentCheckpoints
  };
}

function shortIdOf(id: string): string {
  return id.length > 13 ? id.slice(0, 13) : id;
}

function summarizeCandidate(workspaceDir: string, task: TaskRecord): CandidateTaskSummary {
  const projection = projectTask(task);
  let staleSources: string[] = [];
  let leaseStatus: RestoredTaskContext['lease']['status'] = 'unclaimed';
  try {
    const ctx = restoreTaskContext(workspaceDir, task, { includeDiff: false });
    leaseStatus = ctx.lease.status;
    staleSources = [...new Set(
      [...ctx.sources, ...ctx.evidence]
        .filter((s) => s.classification !== 'SUPERSEDED' && s.status !== 'current')
        .map((s) => s.path)
    )];
  } catch {
    // Degrade gracefully when capsule budget or filesystem fails
  }
  const safeNext = staleSources.length > 0
    ? `Re-read changed file(s): ${staleSources.slice(0, 3).join(', ')}`
    : redactSessionText(projection.active.nextAction);
  return {
    id: task.id,
    shortId: shortIdOf(task.id),
    state: task.state,
    owner: task.owner ? redactSessionText(task.owner, 64) : null,
    leaseStatus,
    goal: redactSessionText(task.goal),
    nextAction: safeNext,
    staleSources,
    revision: task.revision,
    updatedAt: task.updatedAt
  };
}

function emptyReport(
  workspaceDir: string,
  capturedAt: string,
  snapshotStatus: SnapshotHealthStatus,
  git: SessionRecoveryReport['observed']['git'],
  activeTaskSelection: SessionRecoveryReport['activeTaskSelection'],
  extras: Partial<SessionRecoveryReport> = {}
): SessionRecoveryReport {
  return {
    schemaVersion: 2,
    workspaceDir,
    capturedAt,
    snapshotStatus,
    recoveryStatus: 'empty',
    uncleanTerminationDetected: false,
    activeTaskSelection,
    candidateTasks: [],
    suppressedHistory: {
      supersededDecisionCount: 0,
      supersededPathCount: 0,
      staleNextActionSuppressed: false
    },
    observed: {
      decisions: [],
      attemptedSolutions: [],
      relevantFiles: [],
      completedWork: [],
      blockers: [],
      openIssues: [],
      verificationResults: [],
      nextActions: [],
      git,
      sessionSnapshotPresent: snapshotStatus === 'valid'
    },
    inferred: [],
    unknown: [
      'objective',
      'decisions',
      'attempted_solutions',
      'completed_work',
      'blockers',
      'verification_results',
      'next_action',
      ...(snapshotStatus !== 'valid' ? ['session_snapshot'] : []),
      ...(!git.available ? ['git_state'] : [])
    ],
    staleSources: [],
    invalidatedEvidence: [],
    warnings: [
      ...(snapshotStatus === 'corrupt'
        ? ['Session recovery snapshot (.hypersabmemory/session_recovery.json) is unreadable or corrupt; ignoring it safely.']
        : []),
      ...(extras.warnings ?? [])
    ],
    retainedPolicy: {
      retained: [
        'task-scoped goal, revision, lease state, projected active decisions, blockers, checks, single current next action',
        'bounded relative file paths touched by watcher/lifecycle (original casing preserved; no file contents)',
        'SHA-256 source/evidence pin hashes for drift detection',
        'git branch, HEAD hash, dirty file list, redacted checkpoint subjects',
        'redacted lifecycle outcome metadata'
      ],
      excluded: [
        'API keys, tokens, JWTs, passwords, private keys, .env/.key/.pem paths',
        'full conversation transcripts or raw tool outputs',
        'superseded decisions/paths and retired next actions from active guidance',
        'unverified fabricated goals or guessed next steps'
      ]
    },
    ...extras
  };
}

/**
 * Produces a read-only, task-scoped, revision-aware, secret-redacted recovery report.
 */
export function captureSessionRecovery(
  workspaceDir: string,
  options: { taskId?: string } = {}
): SessionRecoveryReport {
  const capturedAt = new Date().toISOString();
  const snapState = readSessionSnapshotState(workspaceDir);
  const snapV2 = snapState.snapshot;
  const git = readGitState(workspaceDir);

  let allTasks: TaskRecord[] = [];
  let ledgerUnreadable = false;
  let ledgerErrorMessage: string | undefined;
  const warnings: string[] = [];
  if (snapState.status === 'corrupt') {
    warnings.push('Session recovery snapshot (.hypersabmemory/session_recovery.json) is corrupt or unreadable; continuing from authoritative task ledger and git.');
  }

  const stateDir = path.join(workspaceDir, '.hypersabmemory');
  const hasPrimaryTasks = fs.existsSync(path.join(stateDir, 'tasks.json'));
  const hasBackupTasks = fs.existsSync(path.join(stateDir, 'tasks.json.bak'));
  const hasCoordOrJournal =
    fs.existsSync(path.join(stateDir, 'tasks-coordinator.sqlite')) ||
    fs.existsSync(path.join(stateDir, 'tasks-journal.sqlite'));

  if (!hasPrimaryTasks && (hasBackupTasks || hasCoordOrJournal)) {
    ledgerUnreadable = true;
    ledgerErrorMessage = hasBackupTasks
      ? 'Primary task ledger (.hypersabmemory/tasks.json) is missing while backup (.hypersabmemory/tasks.json.bak) exists.'
      : 'Primary task ledger (.hypersabmemory/tasks.json) is missing while SQLite coordination/journal artifacts exist.';
    warnings.push(ledgerErrorMessage);
  } else {
    try {
      allTasks = new TaskLedger(workspaceDir).list();
    } catch (err) {
      ledgerUnreadable = true;
      ledgerErrorMessage = `Task ledger unreadable: ${redactSessionText(err instanceof Error ? err.message : String(err), 120)}`;
      warnings.push(ledgerErrorMessage);
      allTasks = [];
    }
  }

  const activeTasks = allTasks
    .filter((t) => t.state !== 'reported_complete')
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id));

  let selectedTask: TaskRecord | undefined;
  let activeTaskSelection: SessionRecoveryReport['activeTaskSelection'] = 'none';
  const candidateTasks: CandidateTaskSummary[] = [];

  if (options.taskId !== undefined && options.taskId.trim()) {
    const needle = options.taskId.trim();
    const exact = allTasks.find((t) => t.id === needle);
    const matches = exact
      ? [exact]
      : allTasks.filter((t) => t.id.startsWith(needle) || (t.id.startsWith('task_') && t.id.slice(5).startsWith(needle)));
    if (matches.length === 1) {
      selectedTask = matches[0];
      activeTaskSelection = 'explicit';
    } else if (matches.length > 1) {
      activeTaskSelection = 'ambiguous';
      candidateTasks.push(...matches.map((t) => summarizeCandidate(workspaceDir, t)));
      return emptyReport(workspaceDir, capturedAt, snapState.status, git, 'ambiguous', {
        requestedTaskId: needle,
        candidateTasks,
        warnings: [...warnings, `Task prefix "${redactSessionText(needle, 40)}" matches ${matches.length} tasks; specify a longer ID.`],
        recoveryStatus: 'partial'
      });
    } else if (ledgerUnreadable) {
      return emptyReport(workspaceDir, capturedAt, snapState.status, git, 'none', {
        requestedTaskId: needle,
        warnings: [...warnings, `Could not check whether task "${redactSessionText(needle, 64)}" exists because the authoritative task ledger is unreadable or incomplete.`],
        recoveryStatus: 'partial'
      });
    } else {
      // NEVER fall back to unrelated snapshot data for an unknown task ID.
      return emptyReport(workspaceDir, capturedAt, snapState.status, git, 'not_found', {
        requestedTaskId: needle,
        warnings: [...warnings, `Task "${redactSessionText(needle, 64)}" was not found; refusing to fall back to unrelated session state.`],
        recoveryStatus: 'empty'
      });
    }
  } else if (activeTasks.length === 1) {
    selectedTask = activeTasks[0];
    activeTaskSelection = 'unique';
  } else if (activeTasks.length > 1) {
    activeTaskSelection = 'ambiguous';
    candidateTasks.push(...activeTasks.map((t) => summarizeCandidate(workspaceDir, t)));
    return emptyReport(workspaceDir, capturedAt, snapState.status, git, 'ambiguous', {
      candidateTasks,
      warnings: [...warnings, `${candidateTasks.length} unfinished tasks exist; specify --task <id> before inspecting details or claiming.`],
      recoveryStatus: 'partial'
    });
  }

  // Case A: A specific task is selected (explicitly or unambiguously).
  // Use ONLY that task's authoritative projection + ONLY that task's own snapshot entry.
  if (selectedTask) {
    const projection = projectTask(selectedTask);
    const view = projection.active;
    const taskSnap = snapV2?.tasks[selectedTask.id];
    const snapMatchesRevision = Boolean(
      taskSnap && (taskSnap.taskRevision === undefined || taskSnap.taskRevision >= selectedTask.revision)
    );

    let taskCtx: RestoredTaskContext | undefined;
    try {
      taskCtx = restoreTaskContext(workspaceDir, selectedTask, { includeDiff: false });
    } catch {
      taskCtx = undefined;
    }

    const activeSources = taskCtx ? taskCtx.sources.filter((s) => projection.eligible(s.path)) : [];
    const activeEvidence = taskCtx ? taskCtx.evidence.filter((e) => projection.eligible(e.path)) : [];

    const staleSources = [...new Set(
      [...activeSources, ...activeEvidence]
        .filter((s) => s.status !== 'current')
        .map((s) => s.path)
    )];
    const invalidatedEvidence = [...new Set(
      activeEvidence
        .filter((e) => e.status !== 'current')
        .map((e) => e.path)
    )];

    const filterTextList = (values: string[]): string[] =>
      values
        .filter((val) => projection.allowsDecision(val))
        .map((val) => projection.filterStatementLines(val))
        .filter((val) => Boolean(val.trim()));

    // Authoritative projected task fields ALWAYS win; snapshot only supplements when revision matches/exceeds.
    const snapDecisions = snapMatchesRevision ? filterTextList(taskSnap?.decisions ?? []) : [];
    const snapCompleted = snapMatchesRevision ? filterTextList(taskSnap?.completedWork ?? []) : [];
    const snapBlockers = snapMatchesRevision ? filterTextList(taskSnap?.blockers ?? []) : [];
    const snapChecks = snapMatchesRevision ? filterTextList(taskSnap?.verificationResults ?? []) : [];
    const snapAttempts = snapMatchesRevision ? filterTextList(taskSnap?.attemptedSolutions ?? []) : [];

    const decisions = mergeUniqueBounded(filterTextList(view.decisions), snapDecisions, MAX_LIST_ITEMS);
    const completedWork = mergeUniqueBounded(filterTextList(selectedTask.completedWork), snapCompleted, MAX_LIST_ITEMS);
    const blockers = mergeUniqueBounded(filterTextList(selectedTask.blockers), snapBlockers, MAX_LIST_ITEMS);
    const openIssues = filterTextList(selectedTask.openIssues).map((v) => redactSessionText(v)).filter(Boolean);
    const verificationResults = mergeUniqueBounded(filterTextList(selectedTask.checks), snapChecks, MAX_LIST_ITEMS);
    const attemptedSolutions = mergeUniqueBounded(
      taskCtx
        ? filterTextList(
            taskCtx.quarantines
              .filter((q) => !q.targetFiles || q.targetFiles.every((f) => projection.eligible(f)))
              .map((q) => `[${q.status}] ${q.hypothesis} — ${q.reason}`)
          )
        : [],
      snapAttempts,
      MAX_LIST_ITEMS
    );

    const taskFiles = [
      ...view.sourceRefs.map((r) => r.path),
      ...view.evidenceRefs.map((r) => r.path),
      ...(taskSnap?.modifiedFiles ?? []).filter((f) => projection.eligible(f)),
      ...(taskSnap?.activeFile && projection.eligible(taskSnap.activeFile) ? [taskSnap.activeFile] : [])
    ];
    const relevantFiles = mergeUniquePaths(taskFiles, [], MAX_MODIFIED_FILES);

    // Single next-action slot + strict drift suppression (NEVER leak obsolete snapshot instructions!).
    let staleNextActionSuppressed = false;
    const nextActions: string[] = [];
    const rawAuthoritativeNext = projection.active.nextAction.trim()
      ? redactSessionText(projection.active.nextAction)
      : undefined;
    const projectedSnapNext = snapMatchesRevision ? projection.projectNextAction(taskSnap?.nextAction) : '';
    const rawSnapNext = projectedSnapNext.trim() ? redactSessionText(projectedSnapNext) : undefined;

    if (staleSources.length > 0) {
      if (rawAuthoritativeNext || rawSnapNext) staleNextActionSuppressed = true;
      nextActions.push(`Re-read changed file(s) before relying on old conclusions: ${staleSources.slice(0, 4).join(', ')}`);
    } else if (rawAuthoritativeNext) {
      nextActions.push(rawAuthoritativeNext);
    } else if (rawSnapNext) {
      nextActions.push(rawSnapNext);
    }

    const objective = redactSessionText(selectedTask.goal);
    const supersededDecisionCount = projection.supersededDecisions.length;
    const supersededPathCount = (selectedTask.supersededPaths ?? []).length;

    const unknown: string[] = [];
    if (!objective) unknown.push('objective');
    if (decisions.length === 0) unknown.push('decisions');
    if (attemptedSolutions.length === 0) unknown.push('attempted_solutions');
    if (completedWork.length === 0) unknown.push('completed_work');
    if (blockers.length === 0 && openIssues.length === 0) unknown.push('blockers');
    if (verificationResults.length === 0) unknown.push('verification_results');
    if (nextActions.length === 0) unknown.push('next_action');
    if (!taskSnap) unknown.push('session_snapshot');
    if (!git.available) unknown.push('git_state');

    const inferred: string[] = [];
    if (activeTaskSelection === 'unique') {
      inferred.push(`Auto-selected sole active task ${shortIdOf(selectedTask.id)} (${selectedTask.state}).`);
    }
    if (taskSnap && taskSnap.taskRevision !== undefined && taskSnap.taskRevision < selectedTask.revision) {
      inferred.push(`Task snapshot (r${taskSnap.taskRevision}) is older than authoritative ledger (r${selectedTask.revision}); ledger fields used.`);
    }
    if (staleNextActionSuppressed) {
      inferred.push('Suppressed stored next action because pinned source(s) changed since last checkpoint.');
    }

    const uncleanTaskSnap = Boolean(taskSnap && !taskSnap.cleanExit && selectedTask.state !== 'reported_complete');
    const expiredWithDirty = Boolean(
      taskCtx &&
      taskCtx.lease.status === 'expired' &&
      selectedTask.state !== 'reported_complete' &&
      (git.dirtyFiles.length > 0 || staleSources.length > 0)
    );
    const uncleanTerminationDetected = uncleanTaskSnap || expiredWithDirty;

    if (uncleanTaskSnap) {
      inferred.push(`Task session snapshot (${taskSnap!.lastSource}) did not record a clean exit; unexpected termination is likely.`);
      warnings.push('Previous session ended without a clean exit — review changed files and stale evidence before continuing.');
    }
    if (expiredWithDirty) {
      inferred.push(`Task ${shortIdOf(selectedTask.id)} lease expired while workspace files changed; previous agent may have stopped mid-edit.`);
    }
    if (staleSources.length > 0) {
      warnings.push(`Outdated evidence detected: ${staleSources.join(', ')} changed since last hash pin.`);
    }
    if (git.dirtyFiles.length > 0 && view.sourceRefs.length > 0) {
      const pinnedKeys = new Set([...view.sourceRefs, ...view.evidenceRefs].map((r) => pathKey(r.path)));
      const overlap = git.dirtyFiles.filter((f) => pinnedKeys.has(pathKey(f)));
      if (overlap.length > 0) {
        inferred.push(`Modified git file(s) overlap active task pins: ${overlap.join(', ')}.`);
      }
    }
    if (selectedTask.state === 'reported_complete') {
      inferred.push('Selected task is reported_complete (historical inspection; cannot be reclaimed).');
    } else if (nextActions.length === 0) {
      warnings.push('No next action was recorded; inspect git diff and blockers to decide the next step.');
    }

    const recoveryStatus: SessionRecoveryReport['recoveryStatus'] =
      objective && nextActions.length > 0 && staleSources.length === 0
        ? 'complete'
        : taskSnap
          ? 'partial'
          : 'task_only';

    return {
      schemaVersion: 2,
      workspaceDir,
      capturedAt,
      snapshotStatus: snapState.status,
      recoveryStatus,
      uncleanTerminationDetected,
      activeTaskSelection,
      activeTaskId: selectedTask.id,
      activeTaskShortId: shortIdOf(selectedTask.id),
      candidateTasks: [],
      suppressedHistory: {
        supersededDecisionCount,
        supersededPathCount,
        staleNextActionSuppressed
      },
      observed: {
        ...(objective ? { objective } : {}),
        taskState: selectedTask.state,
        revision: selectedTask.revision,
        ...(selectedTask.owner ? { owner: redactSessionText(selectedTask.owner, 64) } : {}),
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
        sessionSnapshotPresent: taskSnap !== undefined,
        ...(taskSnap
          ? {
              lastSessionActivity: {
                startedAt: taskSnap.startedAt,
                updatedAt: taskSnap.updatedAt,
                source: taskSnap.lastSource,
                cleanExit: taskSnap.cleanExit,
                scope: 'task' as const,
                ...(taskSnap.agentId ? { agentId: taskSnap.agentId } : {}),
                ...(taskSnap.activeFile && projection.eligible(taskSnap.activeFile) ? { activeFile: taskSnap.activeFile } : {}),
                modifiedFiles: taskSnap.modifiedFiles.filter((f) => projection.eligible(f)),
                ...(taskSnap.lastEvent ? { lastEvent: taskSnap.lastEvent } : {})
              }
            }
          : {})
      },
      inferred,
      unknown,
      staleSources,
      invalidatedEvidence,
      warnings,
      retainedPolicy: emptyReport(workspaceDir, capturedAt, snapState.status, git, activeTaskSelection).retainedPolicy
    };
  }

  // Case B: No active tasks exist — use strictly unscoped watcher/session snapshot + live git.
  const unscoped = snapV2?.unscoped;
  if (!unscoped) {
    const status: SessionRecoveryReport['recoveryStatus'] =
      ledgerUnreadable
        ? 'partial'
        : git.available && (git.dirtyFiles.length > 0 || git.recentCheckpoints.length > 0)
          ? 'git_only'
          : 'empty';
    return emptyReport(workspaceDir, capturedAt, snapState.status, git, 'none', {
      recoveryStatus: status,
      warnings,
      observed: {
        decisions: [],
        attemptedSolutions: [],
        relevantFiles: git.dirtyFiles,
        completedWork: [],
        blockers: [],
        openIssues: [],
        verificationResults: [],
        nextActions: [],
        git,
        sessionSnapshotPresent: false
      }
    });
  }

  const relevantFiles = mergeUniquePaths(
    [...unscoped.modifiedFiles, ...(unscoped.activeFile ? [unscoped.activeFile] : []), ...git.dirtyFiles],
    [],
    MAX_MODIFIED_FILES
  );
  const nextActions = unscoped.nextAction ? [redactSessionText(unscoped.nextAction)] : [];
  const unknown: string[] = [];
  if (!unscoped.objective) unknown.push('objective');
  if (unscoped.decisions.length === 0) unknown.push('decisions');
  if (unscoped.attemptedSolutions.length === 0) unknown.push('attempted_solutions');
  if (unscoped.completedWork.length === 0) unknown.push('completed_work');
  if (unscoped.blockers.length === 0) unknown.push('blockers');
  if (unscoped.verificationResults.length === 0) unknown.push('verification_results');
  if (nextActions.length === 0) unknown.push('next_action');
  if (!git.available) unknown.push('git_state');

  const inferred: string[] = [];
  const uncleanTerminationDetected = Boolean(
    !unscoped.cleanExit && (unscoped.modifiedFiles.length > 0 || unscoped.activeFile || unscoped.objective || unscoped.lastEvent)
  );
  if (uncleanTerminationDetected) {
    inferred.push(`Session snapshot (${unscoped.lastSource}) did not record a clean exit; unexpected termination is likely.`);
    warnings.push('Previous session ended without a clean exit — review dirty files before continuing.');
  }

  return {
    schemaVersion: 2,
    workspaceDir,
    capturedAt,
    snapshotStatus: snapState.status,
    recoveryStatus: 'partial',
    uncleanTerminationDetected,
    activeTaskSelection: 'none',
    candidateTasks: [],
    suppressedHistory: {
      supersededDecisionCount: 0,
      supersededPathCount: 0,
      staleNextActionSuppressed: false
    },
    observed: {
      ...(unscoped.objective ? { objective: redactSessionText(unscoped.objective) } : {}),
      decisions: unscoped.decisions,
      attemptedSolutions: unscoped.attemptedSolutions,
      relevantFiles,
      completedWork: unscoped.completedWork,
      blockers: unscoped.blockers,
      openIssues: [],
      verificationResults: unscoped.verificationResults,
      nextActions,
      git,
      sessionSnapshotPresent: true,
      lastSessionActivity: {
        startedAt: unscoped.startedAt,
        updatedAt: unscoped.updatedAt,
        source: unscoped.lastSource,
        cleanExit: unscoped.cleanExit,
        scope: 'unscoped',
        ...(unscoped.agentId ? { agentId: unscoped.agentId } : {}),
        ...(unscoped.activeFile ? { activeFile: unscoped.activeFile } : {}),
        modifiedFiles: unscoped.modifiedFiles,
        ...(unscoped.lastEvent ? { lastEvent: unscoped.lastEvent } : {})
      }
    },
    inferred,
    unknown,
    staleSources: [],
    invalidatedEvidence: [],
    warnings,
    retainedPolicy: emptyReport(workspaceDir, capturedAt, snapState.status, git, 'none').retainedPolicy
  };
}
