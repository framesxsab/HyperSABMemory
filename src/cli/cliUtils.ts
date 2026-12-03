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

/**
 * Read-only peek at active tasks in .hypersabmemory/tasks.json.
 * Returns [] when absent or unreadable; never creates files or locks.
 */
export function readActiveTasks(workspaceDir: string): TaskRecord[] {
  const tasksPath = path.join(workspaceDir, '.hypersabmemory', 'tasks.json');
  if (!fs.existsSync(tasksPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(tasksPath, 'utf-8')) as { tasks?: unknown };
    if (!parsed || !Array.isArray(parsed.tasks)) return [];
    return (parsed.tasks as TaskRecord[]).filter((task) => task && task.state !== 'reported_complete');
  } catch {
    return [];
  }
}
