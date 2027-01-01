/**
 * HyperSABMemory — Storage Backend Selection, Ownership Fencing & Migration Marker
 * Keeps JSON (`memory_store.json`) as the default authoritative store while allowing
 * explicit opt-in SQLite FTS5 (`HYPERSABMEMORY_STORAGE=fts5`) with strict cross-instance
 * and cross-process ownership fencing so backends can never silently diverge.
 */

import * as fs from 'fs';
import * as path from 'path';
import { MemoryStoreIntegrityError } from './sqliteStore.js';

export type StorageBackendKind = 'json' | 'fts5';

export const STORAGE_BACKEND_ENV = 'HYPERSABMEMORY_STORAGE';
export const BACKEND_MARKER_FILE = 'storage-backend.json';
export const MIGRATION_MARKER_FILE = 'storage-migration.json';
export const FTS_DB_FILE = 'memories.db';
export const JSON_STORE_FILE = 'memory_store.json';

export interface StorageBackendMarker {
  schemaVersion: 1;
  backend: StorageBackendKind;
  generation?: number;
  ownershipId?: string;
  updatedAt: string;
  sourceJsonSha256?: string;
  sourceTombstonesSha256?: string;
}

export interface StorageMigrationMarker {
  schemaVersion: 1;
  direction: 'json-to-fts5' | 'fts5-to-json';
  phase: 'promoting' | 'marker_installed' | 'cleanup_pending';
  ownershipId: string;
  generation: number;
  sourceSha256?: string;
  sourceTombstonesSha256?: string;
  backupPath?: string;
  startedAt: string;
}

export function getBackendMarkerPath(memoryDir: string): string {
  return path.join(memoryDir, BACKEND_MARKER_FILE);
}

export function getMigrationMarkerPath(memoryDir: string): string {
  return path.join(memoryDir, MIGRATION_MARKER_FILE);
}

export function getFtsDbPath(memoryDir: string): string {
  return path.join(memoryDir, FTS_DB_FILE);
}

function writeJsonMarkerAtomic(markerPath: string, payloadObj: unknown): void {
  const memoryDir = path.dirname(markerPath);
  fs.mkdirSync(memoryDir, { recursive: true });
  const tmpPath = `${markerPath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  const payload = JSON.stringify(payloadObj, null, 2);
  const fd = fs.openSync(tmpPath, 'wx');
  try {
    fs.writeSync(fd, payload, null, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, markerPath);
    fsyncDirBestEffort(memoryDir);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function fsyncDirBestEffort(dirPath: string): void {
  if (process.platform === 'win32') return;
  let fd: number | undefined;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems disallow directory fsync.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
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
  if (m.generation !== undefined && (typeof m.generation !== 'number' || !Number.isInteger(m.generation) || m.generation < 1)) {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Storage backend marker "${markerPath}" has invalid generation field.`,
      { outcome: 'definite_failure', operation: 'read' }
    );
  }
  if (m.ownershipId !== undefined && (typeof m.ownershipId !== 'string' || !m.ownershipId.trim())) {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Storage backend marker "${markerPath}" has invalid ownershipId field.`,
      { outcome: 'definite_failure', operation: 'read' }
    );
  }
  return m as StorageBackendMarker;
}

export function writeBackendMarker(memoryDir: string, marker: StorageBackendMarker): void {
  writeJsonMarkerAtomic(getBackendMarkerPath(memoryDir), marker);
}

export function removeBackendMarker(memoryDir: string): void {
  const markerPath = getBackendMarkerPath(memoryDir);
  if (fs.existsSync(markerPath)) {
    fs.unlinkSync(markerPath);
    fsyncDirBestEffort(memoryDir);
  }
}

export function readMigrationMarker(memoryDir: string): StorageMigrationMarker | null {
  const markerPath = getMigrationMarkerPath(memoryDir);
  if (!fs.existsSync(markerPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, 'utf-8')) as unknown;
  } catch (err) {
    throw new MemoryStoreIntegrityError(
      'STORAGE_MIGRATION_IN_PROGRESS',
      `Storage migration marker "${markerPath}" is unreadable or corrupt: ${err instanceof Error ? err.message : String(err)}`,
      {
        cause: err,
        outcome: 'uncertain',
        operation: 'recovery',
        recoveryGuidance: `Inspect "${markerPath}" and persistence backups before deleting any files.`
      }
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MemoryStoreIntegrityError(
      'STORAGE_MIGRATION_IN_PROGRESS',
      `Storage migration marker "${markerPath}" has invalid structure.`,
      { outcome: 'uncertain', operation: 'recovery' }
    );
  }
  const m = parsed as Partial<StorageMigrationMarker>;
  if (
    m.schemaVersion !== 1 ||
    (m.direction !== 'json-to-fts5' && m.direction !== 'fts5-to-json') ||
    (m.phase !== 'promoting' && m.phase !== 'marker_installed' && m.phase !== 'cleanup_pending') ||
    typeof m.ownershipId !== 'string' || !m.ownershipId.trim() ||
    typeof m.generation !== 'number' || !Number.isInteger(m.generation) || m.generation < 1 ||
    typeof m.startedAt !== 'string'
  ) {
    throw new MemoryStoreIntegrityError(
      'STORAGE_MIGRATION_IN_PROGRESS',
      `Storage migration marker "${markerPath}" has invalid fields.`,
      { outcome: 'uncertain', operation: 'recovery' }
    );
  }
  return m as StorageMigrationMarker;
}

export function writeMigrationMarker(memoryDir: string, marker: StorageMigrationMarker): void {
  writeJsonMarkerAtomic(getMigrationMarkerPath(memoryDir), marker);
}

export function removeMigrationMarker(memoryDir: string): void {
  const markerPath = getMigrationMarkerPath(memoryDir);
  if (fs.existsSync(markerPath)) {
    fs.unlinkSync(markerPath);
    fsyncDirBestEffort(memoryDir);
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

export function captureBackendOwnershipId(memoryDir: string): string | null | undefined {
  try {
    const marker = readBackendMarker(memoryDir);
    return marker?.ownershipId ?? null;
  } catch {
    return undefined;
  }
}

/**
 * Revalidates that `expectedBackend` (and optional `boundOwnershipId`) still exclusively
 * owns `memoryDir`. Must be invoked under the relevant write/read coordination lock
 * (JSON `withFileLock` or SQLite `BEGIN IMMEDIATE`) before every mutation or authoritative read.
 */
export function assertBackendOwned(
  memoryDir: string,
  expectedBackend: StorageBackendKind,
  boundOwnershipId?: string | null,
  operation: 'read' | 'forget' | 'supersede' | 'setAndSupersede' | 'recovery' = 'read'
): StorageBackendMarker | null {
  const mig = readMigrationMarker(memoryDir);
  if (mig) {
    const cmd = mig.direction === 'json-to-fts5'
      ? 'hypersabmemory storage migrate --to-fts5'
      : 'hypersabmemory storage migrate --to-json';
    throw new MemoryStoreIntegrityError(
      'STORAGE_MIGRATION_IN_PROGRESS',
      `Storage migration (${mig.direction}, phase: ${mig.phase}) is incomplete in "${memoryDir}".`,
      {
        outcome: operation === 'read' ? 'definite_failure' : 'uncertain',
        operation,
        recoveryGuidance: `Stop active readers/writers and re-run \`${cmd}\` to finish recovery cleanly before accessing memory.`
      }
    );
  }

  const marker = readBackendMarker(memoryDir);
  const ftsExists = hasFtsMemoryData(memoryDir);
  const jsonExists = hasJsonMemoryData(memoryDir);

  if (expectedBackend === 'json') {
    if (marker?.backend === 'fts5' || ftsExists) {
      throw new MemoryStoreIntegrityError(
        'STORAGE_BACKEND_STALE',
        marker?.backend === 'fts5'
          ? `Backend ownership shifted to SQLite FTS5 (${FTS_DB_FILE}) in "${memoryDir}"; refusing stale JSON ${operation}.`
          : `Workspace "${memoryDir}" contains "${FTS_DB_FILE}" alongside JSON backend access; refusing stale JSON ${operation} to prevent divergence.`,
        {
          outcome: 'definite_failure',
          operation,
          recoveryGuidance: `Reopen with ${STORAGE_BACKEND_ENV}=fts5, or run \`hypersabmemory storage migrate --to-json\` to move ownership back to JSON.`
        }
      );
    }
    if (boundOwnershipId !== undefined && (marker?.ownershipId ?? null) !== boundOwnershipId) {
      throw new MemoryStoreIntegrityError(
        'STORAGE_BACKEND_STALE',
        `JSON backend ownership changed in "${memoryDir}" (expected ${boundOwnershipId ?? 'unmarked'}, found ${marker?.ownershipId ?? 'unmarked'}); reopen the engine before ${operation}.`,
        {
          outcome: 'definite_failure',
          operation,
          recoveryGuidance: 'Create a fresh TemporalMemoryEngine / restart the CLI, MCP server, or dashboard process to bind the current store ownership.'
        }
      );
    }
    return marker;
  }

  // expectedBackend === 'fts5'
  if (marker && marker.backend !== 'fts5') {
    throw new MemoryStoreIntegrityError(
      'STORAGE_BACKEND_STALE',
      `Backend ownership shifted to "${marker.backend}" in "${memoryDir}"; refusing stale SQLite FTS5 ${operation}.`,
      {
        outcome: 'definite_failure',
        operation,
        recoveryGuidance: 'Unset HYPERSABMEMORY_STORAGE (or reopen on JSON) to access the authoritative store.'
      }
    );
  }
  if (!marker && !ftsExists && jsonExists) {
    throw new MemoryStoreIntegrityError(
      'STORAGE_BACKEND_STALE',
      `Workspace "${memoryDir}" contains JSON memory data (${JSON_STORE_FILE}) without migration to SQLite FTS5; refusing FTS5 ${operation}.`,
      {
        outcome: 'definite_failure',
        operation,
        recoveryGuidance: 'Run `hypersabmemory storage migrate --to-fts5` to migrate reversibly with a verified backup.'
      }
    );
  }
  if (
    boundOwnershipId !== undefined &&
    boundOwnershipId !== null &&
    (marker?.ownershipId ?? null) !== boundOwnershipId
  ) {
    throw new MemoryStoreIntegrityError(
      'STORAGE_BACKEND_STALE',
      `SQLite FTS5 ownership changed in "${memoryDir}" (expected ${boundOwnershipId}, found ${marker?.ownershipId ?? 'none'}); reopen the engine before ${operation}.`,
      {
        outcome: 'definite_failure',
        operation,
        recoveryGuidance: 'Create a fresh TemporalMemoryEngine / restart the CLI, MCP server, or dashboard process to bind the current store ownership.'
      }
    );
  }
  return marker;
}

/**
 * Resolves the requested storage backend and fails closed on ownership mismatch
 * or incomplete migration so JSON and SQLite FTS5 can never silently diverge.
 */
export function resolveStorageBackend(
  memoryDir: string,
  explicitBackend?: StorageBackendKind
): StorageBackendKind {
  const mig = readMigrationMarker(memoryDir);
  if (mig) {
    const cmd = mig.direction === 'json-to-fts5'
      ? 'hypersabmemory storage migrate --to-fts5'
      : 'hypersabmemory storage migrate --to-json';
    throw new MemoryStoreIntegrityError(
      'STORAGE_MIGRATION_IN_PROGRESS',
      `Storage migration (${mig.direction}, phase: ${mig.phase}) is incomplete in "${memoryDir}".`,
      {
        outcome: 'definite_failure',
        operation: 'read',
        recoveryGuidance: `Stop active readers/writers and re-run \`${cmd}\` to finish recovery cleanly before accessing memory.`
      }
    );
  }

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
  markerCorrupt: boolean;
  generation: number | null;
  ownershipId: string | null;
  envRequested: string | null;
  jsonPresent: boolean;
  ftsPresent: boolean;
  jsonBytes: number;
  ftsBytes: number;
  migrationInProgress: boolean;
  migrationDirection: StorageMigrationMarker['direction'] | null;
  migrationPhase: StorageMigrationMarker['phase'] | null;
  mismatch: boolean;
} {
  const envRequested = process.env[STORAGE_BACKEND_ENV]?.trim() || null;
  let marker: StorageBackendMarker | null = null;
  let markerCorrupt = false;
  try {
    marker = readBackendMarker(memoryDir);
  } catch {
    markerCorrupt = true;
  }
  let mig: StorageMigrationMarker | null = null;
  let migCorrupt = false;
  try {
    mig = readMigrationMarker(memoryDir);
  } catch {
    migCorrupt = true;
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
  const activeBackend: StorageBackendKind = marker?.backend ?? (ftsPresent && !jsonPresent ? 'fts5' : effectiveEnv);
  const mismatch =
    markerCorrupt ||
    migCorrupt ||
    mig !== null ||
    (marker?.backend === 'fts5' && effectiveEnv === 'json') ||
    (marker?.backend === 'json' && ftsPresent) ||
    (effectiveEnv === 'fts5' && jsonPresent && !ftsPresent) ||
    (effectiveEnv === 'json' && ftsPresent && !marker);
  return {
    activeBackend,
    markerBackend: marker?.backend ?? null,
    markerCorrupt,
    generation: marker?.generation ?? null,
    ownershipId: marker?.ownershipId ?? null,
    envRequested,
    jsonPresent,
    ftsPresent,
    jsonBytes,
    ftsBytes,
    migrationInProgress: mig !== null || migCorrupt,
    migrationDirection: mig?.direction ?? null,
    migrationPhase: mig?.phase ?? null,
    mismatch
  };
}
