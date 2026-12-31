import * as fs from 'fs';
import * as path from 'path';
import type { MemoryRecord } from '../memory/sqliteStore.js';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';
import type { TaskRecord } from '../memory/taskLedger.js';

/**
 * Parses the --interval CLI option. Returns null for anything that is not a
 * number >= 1 (floats are floored) so it can never become a 0ms rapid-fire timer.
 */
export function parseIntervalMinutes(raw: string): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) return null;
  return Math.floor(value);
}

/**
 * Authoritative read-only snapshot of the local memory store for CLI callers.
 * Returns [] without creating `.hypersabmemory/` when no memory store artifacts
 * exist; otherwise delegates to the locked TemporalMemoryEngine snapshot API so
 * exclusive locking, pending transactions, and durable tombstones are enforced
 * fail-closed.
 */
export function readStoreRecords(workspaceDir: string): MemoryRecord[] {
  if (!TemporalMemoryEngine.hasStoreArtifacts(workspaceDir)) return [];
  return new TemporalMemoryEngine(workspaceDir).getAll();
}

export type TaskLedgerHealthState =
  | 'EMPTY'
  | 'HEALTHY'
  | 'RECOVERABLE'
  | 'DEGRADED'
  | 'CORRUPT'
  | 'UNCERTAIN';

export interface TaskLedgerStateResult {
  state: TaskLedgerHealthState;
  tasks: TaskRecord[];
  warning?: string;
}

const TASK_STATE_FILES = [
  'tasks.json',
  'tasks.json.bak',
  'tasks-coordinator.sqlite',
  'tasks-journal.sqlite'
] as const;

/**
 * Authoritative read-only inspection of the task ledger state.
 * Distinguishes EMPTY, HEALTHY, RECOVERABLE, CORRUPT, and UNCERTAIN without
 * silently presenting unreadable/corrupt state or missing-primary-with-backup as empty.
 */
export function readTaskLedgerState(workspaceDir: string): TaskLedgerStateResult {
  const stateDir = path.join(workspaceDir, '.hypersabmemory');
  const tasksPath = path.join(stateDir, 'tasks.json');
  const bakPath = path.join(stateDir, 'tasks.json.bak');
  const coordPath = path.join(stateDir, 'tasks-coordinator.sqlite');
  const journalPath = path.join(stateDir, 'tasks-journal.sqlite');

  const hasPrimary = fs.existsSync(tasksPath);
  const hasBackup = fs.existsSync(bakPath);
  const hasOtherArtifacts = TASK_STATE_FILES.slice(1).some((name) => fs.existsSync(path.join(stateDir, name)));

  if (!hasPrimary) {
    if (hasBackup) {
      return {
        state: 'RECOVERABLE',
        tasks: [],
        warning: 'Primary task ledger (.hypersabmemory/tasks.json) is missing, but backup (.hypersabmemory/tasks.json.bak) exists. Restore or inspect before treating workspace as empty.'
      };
    }
    if (hasOtherArtifacts) {
      return {
        state: 'UNCERTAIN',
        tasks: [],
        warning: `Primary task ledger (.hypersabmemory/tasks.json) is missing while coordination/journal artifacts exist (${[fs.existsSync(coordPath) ? 'tasks-coordinator.sqlite' : '', fs.existsSync(journalPath) ? 'tasks-journal.sqlite' : ''].filter(Boolean).join(', ')}).`
      };
    }
    return { state: 'EMPTY', tasks: [] };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(tasksPath, 'utf-8')) as { tasks?: unknown };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tasks)) {
      return {
        state: 'CORRUPT',
        tasks: [],
        warning: 'Task ledger (.hypersabmemory/tasks.json) has an invalid structure (expected a tasks array).'
      };
    }
    const active = (parsed.tasks as TaskRecord[]).filter((task) => task && task.state !== 'reported_complete');
    return { state: 'HEALTHY', tasks: active };
  } catch (err) {
    return {
      state: 'CORRUPT',
      tasks: [],
      warning: `Task ledger (.hypersabmemory/tasks.json) is unreadable or corrupt: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

/**
 * Read-only peek at active tasks in .hypersabmemory/tasks.json.
 * Returns [] when absent or unreadable; never creates files or locks.
 * Prefer readTaskLedgerState() for callers that must distinguish empty from corrupt/recoverable.
 */
export function readActiveTasks(workspaceDir: string): TaskRecord[] {
  return readTaskLedgerState(workspaceDir).tasks;
}
