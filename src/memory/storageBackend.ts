/**
 * HyperSABMemory — Storage Backend Selection & Ownership Guard
 * Keeps JSON (`memory_store.json`) as the default authoritative store while allowing
 * explicit opt-in SQLite FTS5 (`HYPERSABMEMORY_STORAGE=fts5`) without silent divergence.
 */

import * as fs from 'fs';
import * as path from 'path';
import { MemoryStoreIntegrityError } from './sqliteStore.js';

export type StorageBackendKind = 'json' | 'fts5';

export const STORAGE_BACKEND_ENV = 'HYPERSABMEMORY_STORAGE';
export const BACKEND_MARKER_FILE = 'storage-backend.json';
export const FTS_DB_FILE = 'memories.db';
export const JSON_STORE_FILE = 'memory_store.json';

export interface StorageBackendMarker {
  schemaVersion: 1;
  backend: StorageBackendKind;
  updatedAt: string;
  sourceJsonSha256?: string;
}

export function getBackendMarkerPath(memoryDir: string): string {
  return path.join(memoryDir, BACKEND_MARKER_FILE);
}

export function getFtsDbPath(memoryDir: string): string {
  return path.join(memoryDir, FTS_DB_FILE);
}

export function readBackendMarker(memoryDir: string): StorageBackendMarker | null {
  const markerPath = getBackendMarkerPath(memoryDir);
  if (!fs.existsSync(markerPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, 'utf-8')) as unknown;
  } catch (err) {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Storage backend marker "${markerPath}" is unreadable or corrupt: ${err instanceof Error ? err.message : String(err)}`,
      {
        cause: err,
        outcome: 'definite_failure',
        operation: 'read',
        recoveryGuidance: `Inspect "${markerPath}" without deleting data files before retrying.`
      }
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Storage backend marker "${markerPath}" has invalid structure.`,
      { outcome: 'definite_failure', operation: 'read' }
    );
  }
  const m = parsed as Partial<StorageBackendMarker>;
  if (m.schemaVersion !== 1 || (m.backend !== 'json' && m.backend !== 'fts5') || typeof m.updatedAt !== 'string') {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Storage backend marker "${markerPath}" has invalid fields (expected schemaVersion 1, backend json|fts5, updatedAt).`,
      { outcome: 'definite_failure', operation: 'read' }
    );
  }
  return m as StorageBackendMarker;
}

export function writeBackendMarker(memoryDir: string, marker: StorageBackendMarker): void {
  fs.mkdirSync(memoryDir, { recursive: true });
  const markerPath = getBackendMarkerPath(memoryDir);
  const tmpPath = `${markerPath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  const payload = JSON.stringify(marker, null, 2);
  const fd = fs.openSync(tmpPath, 'wx');
  try {
    fs.writeSync(fd, payload, null, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, markerPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function removeBackendMarker(memoryDir: string): void {
  const markerPath = getBackendMarkerPath(memoryDir);
  if (fs.existsSync(markerPath)) {
    fs.unlinkSync(markerPath);
  }
}

export function hasJsonMemoryData(memoryDir: string): boolean {
  return (
    fs.existsSync(path.join(memoryDir, JSON_STORE_FILE)) ||
    fs.existsSync(path.join(memoryDir, `${JSON_STORE_FILE}.bak`)) ||
    fs.existsSync(path.join(memoryDir, `${JSON_STORE_FILE}.tombstones.ndjson`)) ||
    fs.existsSync(path.join(memoryDir, `${JSON_STORE_FILE}.pending.json`))
  );
}

export function hasFtsMemoryData(memoryDir: string): boolean {
  return fs.existsSync(getFtsDbPath(memoryDir));
}

/**
 * Resolves the requested storage backend and fails closed on ownership mismatch
 * so JSON and SQLite FTS5 can never silently diverge on the same workspace.
 */
export function resolveStorageBackend(
  memoryDir: string,
  explicitBackend?: StorageBackendKind
): StorageBackendKind {
  const envRaw = process.env[STORAGE_BACKEND_ENV]?.trim().toLowerCase();
  let requested: StorageBackendKind;
  if (explicitBackend !== undefined) {
    requested = explicitBackend;
  } else if (!envRaw || envRaw === 'json') {
    requested = 'json';
  } else if (envRaw === 'fts5') {
    requested = 'fts5';
  } else {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Invalid ${STORAGE_BACKEND_ENV}="${process.env[STORAGE_BACKEND_ENV]}": expected "json" or "fts5".`,
      {
        outcome: 'definite_failure',
        operation: 'read',
        recoveryGuidance: `Set ${STORAGE_BACKEND_ENV}=json (default) or ${STORAGE_BACKEND_ENV}=fts5.`
      }
    );
  }

  const marker = readBackendMarker(memoryDir);
  const ftsExists = hasFtsMemoryData(memoryDir);
  const jsonExists = hasJsonMemoryData(memoryDir);

  if (requested === 'fts5') {
    // Workspace was already migrated/owned by FTS5 -> OK.
    if (marker?.backend === 'fts5' || ftsExists) {
      if (marker?.backend === 'json') {
        throw new MemoryStoreIntegrityError(
          'MEMORY_STORE_UNREADABLE',
          `Storage backend conflict in "${memoryDir}": marker specifies "json" while "${FTS_DB_FILE}" exists and ${STORAGE_BACKEND_ENV}=fts5 was requested.`,
          {
            outcome: 'definite_failure',
            operation: 'read',
            recoveryGuidance: 'Run `hypersabmemory storage status` and resolve backend ownership explicitly before writing.'
          }
        );
      }
      return 'fts5';
    }
    // Existing JSON records without FTS5 DB -> require explicit migration (no silent split-brain).
    if (jsonExists) {
      throw new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `Workspace "${memoryDir}" already contains JSON memory data (${JSON_STORE_FILE}), but ${STORAGE_BACKEND_ENV}=fts5 was requested without migrating.`,
        {
          outcome: 'definite_failure',
          operation: 'read',
          recoveryGuidance: 'Run `hypersabmemory storage migrate --to-fts5` to migrate reversibly with a verified backup, or unset HYPERSABMEMORY_STORAGE.'
        }
      );
    }
    return 'fts5';
  }

  // Default JSON requested: fail closed if workspace is actively owned by FTS5 or has an orphaned DB!
  if (marker?.backend === 'fts5' || ftsExists) {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      marker?.backend === 'fts5'
        ? `Workspace "${memoryDir}" is owned by the experimental SQLite FTS5 backend (${FTS_DB_FILE}), not JSON.`
        : `Workspace "${memoryDir}" contains "${FTS_DB_FILE}" without a matching JSON backend marker; refusing default JSON access to prevent divergence.`,
      {
        outcome: 'definite_failure',
        operation: 'read',
        recoveryGuidance: `Set ${STORAGE_BACKEND_ENV}=fts5 to inspect/access this workspace, or run \`hypersabmemory storage migrate --to-json\` to switch back safely.`
      }
    );
  }
  return 'json';
}

export function getStorageStatus(memoryDir: string): {
  activeBackend: StorageBackendKind;
  markerBackend: StorageBackendKind | null;
  envRequested: string | null;
  jsonPresent: boolean;
  ftsPresent: boolean;
  jsonBytes: number;
  ftsBytes: number;
  mismatch: boolean;
} {
  const envRequested = process.env[STORAGE_BACKEND_ENV]?.trim() || null;
  let markerBackend: StorageBackendKind | null = null;
  try {
    markerBackend = readBackendMarker(memoryDir)?.backend ?? null;
  } catch {
    markerBackend = null;
  }
  const jsonPresent = hasJsonMemoryData(memoryDir);
  const ftsPresent = hasFtsMemoryData(memoryDir);
  const jsonPath = path.join(memoryDir, JSON_STORE_FILE);
  const ftsPath = getFtsDbPath(memoryDir);
  const jsonBytes = fs.existsSync(jsonPath) ? fs.statSync(jsonPath).size : 0;
  const ftsBytes = fs.existsSync(ftsPath)
    ? fs.statSync(ftsPath).size +
      (fs.existsSync(`${ftsPath}-wal`) ? fs.statSync(`${ftsPath}-wal`).size : 0) +
      (fs.existsSync(`${ftsPath}-shm`) ? fs.statSync(`${ftsPath}-shm`).size : 0)
    : 0;
  const effectiveEnv: StorageBackendKind = envRequested?.toLowerCase() === 'fts5' ? 'fts5' : 'json';
  const activeBackend: StorageBackendKind = markerBackend ?? (ftsPresent && !jsonPresent ? 'fts5' : effectiveEnv);
  const mismatch =
    (markerBackend === 'fts5' && effectiveEnv === 'json') ||
    (effectiveEnv === 'fts5' && jsonPresent && !ftsPresent);
  return {
    activeBackend,
    markerBackend,
    envRequested,
    jsonPresent,
    ftsPresent,
    jsonBytes,
    ftsBytes,
    mismatch
  };
}
