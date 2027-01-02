/**
 * HyperSABMemory — Storage Backend Selection, Authoritative State Matrix & Ownership Fencing
 * Keeps JSON (`memory_store.json`) as the default authoritative store while allowing
 * explicit opt-in SQLite FTS5 (`HYPERSABMEMORY_STORAGE=fts5`) with a single canonical
 * state classifier so contradictory, missing, stale, or ambiguous states always fail closed.
 */

import * as fs from 'fs';
import * as path from 'path';
import { MemoryStoreIntegrityError } from './sqliteStore.js';

export type StorageBackendKind = 'json' | 'fts5';

export type BackendAuthorityState =
  | 'empty'
  | 'json_authoritative'
  | 'fts5_authoritative'
  | 'unmarked_fts5_only'
  | 'migration_active'
  | 'migration_corrupt'
  | 'marker_corrupt'
  | 'conflict_fts5_missing_db'
  | 'conflict_json_with_fts5_artifacts'
  | 'conflict_unmarked_both'
  | 'conflict_unmarked_orphan_wal';

export const STORAGE_BACKEND_ENV = 'HYPERSABMEMORY_STORAGE';
export const BACKEND_MARKER_FILE = 'storage-backend.json';
export const MIGRATION_MARKER_FILE = 'storage-migration.json';
export const FTS_DB_FILE = 'memories.db';
export const JSON_STORE_FILE = 'memory_store.json';

export interface StorageBackendMarker {
  schemaVersion: 1;
  backend: StorageBackendKind;
  generation: number;
  ownershipId: string;
  updatedAt: string;
  sourceJsonSha256?: string;
  sourceTombstonesSha256?: string;
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function isValidOwnershipId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    value.trim() === value &&
    !CONTROL_CHAR_RE.test(value)
  );
}

export function parsePositiveIntGeneration(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === 'string' && POSITIVE_INT_RE.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }
  return null;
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

export interface BackendStateClassification {
  state: BackendAuthorityState;
  marker: StorageBackendMarker | null;
  markerError?: MemoryStoreIntegrityError;
  migration: StorageMigrationMarker | null;
  migrationError?: MemoryStoreIntegrityError;
  jsonPresent: boolean;
  dbPresent: boolean;
  walOrShmPresent: boolean;
  ftsArtifactsPresent: boolean;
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
  if (m.schemaVersion !== 1 || (m.backend !== 'json' && m.backend !== 'fts5') || typeof m.updatedAt !== 'string' || !m.updatedAt.trim()) {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Storage backend marker "${markerPath}" has invalid fields (expected schemaVersion 1, backend json|fts5, updatedAt).`,
      { outcome: 'definite_failure', operation: 'read' }
    );
  }
  if (parsePositiveIntGeneration(m.generation) === null || typeof m.generation !== 'number') {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Storage backend marker "${markerPath}" is missing or has an invalid required generation field (expected positive safe integer).`,
      {
        outcome: 'definite_failure',
        operation: 'read',
        recoveryGuidance: `Preserve all files and restore the matching storage-backend.json backup; never regenerate ownership metadata automatically.`
      }
    );
  }
  if (!isValidOwnershipId(m.ownershipId)) {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Storage backend marker "${markerPath}" is missing or has an invalid required ownershipId field.`,
      {
        outcome: 'definite_failure',
        operation: 'read',
        recoveryGuidance: `Preserve all files and restore the matching storage-backend.json backup; never regenerate ownership metadata automatically.`
      }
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
    !isValidOwnershipId(m.ownershipId) ||
    typeof m.generation !== 'number' ||
    parsePositiveIntGeneration(m.generation) === null ||
    typeof m.startedAt !== 'string' || !m.startedAt.trim()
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

export function hasFtsWalOrShm(memoryDir: string): boolean {
  const dbPath = getFtsDbPath(memoryDir);
  return fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`);
}

export function hasAnyFtsArtifacts(memoryDir: string): boolean {
  return hasFtsMemoryData(memoryDir) || hasFtsWalOrShm(memoryDir);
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
 * Single authoritative backend-state classifier shared by backend resolution,
 * ownership fencing, `storage status`, and both migration directions.
 * Never throws on corrupt markers — surfaces them explicitly via `state`.
 */
export function classifyBackendState(memoryDir: string): BackendStateClassification {
  const jsonPresent = hasJsonMemoryData(memoryDir);
  const dbPresent = hasFtsMemoryData(memoryDir);
  const walOrShmPresent = hasFtsWalOrShm(memoryDir);
  const ftsArtifactsPresent = dbPresent || walOrShmPresent;

  let migration: StorageMigrationMarker | null = null;
  let migrationError: MemoryStoreIntegrityError | undefined;
  try {
    migration = readMigrationMarker(memoryDir);
  } catch (err) {
    migrationError = err as MemoryStoreIntegrityError;
  }

  let marker: StorageBackendMarker | null = null;
  let markerError: MemoryStoreIntegrityError | undefined;
  try {
    marker = readBackendMarker(memoryDir);
  } catch (err) {
    markerError = err as MemoryStoreIntegrityError;
  }

  let state: BackendAuthorityState;
  if (migrationError) {
    state = 'migration_corrupt';
  } else if (migration) {
    state = 'migration_active';
  } else if (markerError) {
    state = 'marker_corrupt';
  } else if (marker?.backend === 'fts5') {
    state = dbPresent ? 'fts5_authoritative' : 'conflict_fts5_missing_db';
  } else if (marker?.backend === 'json') {
    state = ftsArtifactsPresent ? 'conflict_json_with_fts5_artifacts' : 'json_authoritative';
  } else if (dbPresent && jsonPresent) {
    state = 'conflict_unmarked_both';
  } else if (!dbPresent && walOrShmPresent) {
    state = 'conflict_unmarked_orphan_wal';
  } else if (dbPresent) {
    state = 'unmarked_fts5_only';
  } else if (jsonPresent) {
    state = 'json_authoritative';
  } else {
    state = 'empty';
  }

  return {
    state,
    marker,
    ...(markerError ? { markerError } : {}),
    migration,
    ...(migrationError ? { migrationError } : {}),
    jsonPresent,
    dbPresent,
    walOrShmPresent,
    ftsArtifactsPresent
  };
}

function buildStateConflictError(
  cls: BackendStateClassification,
  memoryDir: string,
  operation: 'read' | 'forget' | 'supersede' | 'setAndSupersede' | 'recovery'
): MemoryStoreIntegrityError {
  switch (cls.state) {
    case 'migration_corrupt':
      return cls.migrationError!;
    case 'migration_active': {
      const mig = cls.migration!;
      const cmd = mig.direction === 'json-to-fts5'
        ? 'hypersabmemory storage migrate --to-fts5'
        : 'hypersabmemory storage migrate --to-json';
      return new MemoryStoreIntegrityError(
        'STORAGE_MIGRATION_IN_PROGRESS',
        `Storage migration (${mig.direction}, phase: ${mig.phase}) is incomplete in "${memoryDir}".`,
        {
          outcome: operation === 'read' ? 'definite_failure' : 'uncertain',
          operation,
          recoveryGuidance: `Stop active readers/writers and re-run \`${cmd}\` to finish recovery cleanly before accessing memory.`
        }
      );
    }
    case 'marker_corrupt':
      return cls.markerError!;
    case 'conflict_fts5_missing_db':
      return new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `Authoritative SQLite FTS5 database "${getFtsDbPath(memoryDir)}" is missing while ownership marker specifies "fts5"${cls.walOrShmPresent ? ' (orphaned WAL/SHM sidecar present)' : ''}. Refusing silent fallback or reconstruction from obsolete JSON.`,
        {
          outcome: 'definite_failure',
          operation,
          recoveryGuidance: 'Preserve all files and restore the matching memories.db backup (with matching ownershipId/generation) before retrying. Do not delete storage-backend.json.'
        }
      );
    case 'conflict_json_with_fts5_artifacts':
      return new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `Contradictory storage state in "${memoryDir}": ownership marker specifies "json" while SQLite FTS5 artifact(s) (${FTS_DB_FILE}${cls.walOrShmPresent ? '/-wal/-shm' : ''}) exist on disk. Refusing to read or overwrite authoritative data.`,
        {
          outcome: 'definite_failure',
          operation,
          recoveryGuidance: 'Preserve all files and inspect with `hypersabmemory storage status`. Move any restored/obsolete SQLite backup outside .hypersabmemory/ only after verifying ownershipId and generation.'
        }
      );
    case 'conflict_unmarked_both':
      return new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `Ambiguous unmarked storage state in "${memoryDir}": both JSON (${JSON_STORE_FILE}) and SQLite FTS5 (${FTS_DB_FILE}) artifacts exist without an ownership marker. Refusing to guess the authoritative backend.`,
        {
          outcome: 'definite_failure',
          operation,
          recoveryGuidance: 'Preserve all files and inspect with `hypersabmemory storage status` before explicitly reconciling the authoritative store.'
        }
      );
    case 'conflict_unmarked_orphan_wal':
      return new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `Orphaned SQLite WAL/SHM sidecar found in "${memoryDir}" without "${FTS_DB_FILE}". Refusing to ignore potentially committed data.`,
        {
          outcome: 'definite_failure',
          operation,
          recoveryGuidance: 'Preserve all sidecar files and restore the matching memories.db before retrying.'
        }
      );
    default:
      return new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `Unexpected storage state "${cls.state}" in "${memoryDir}".`,
        { outcome: 'definite_failure', operation }
      );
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
  const cls = classifyBackendState(memoryDir);
  if (
    cls.state === 'migration_corrupt' ||
    cls.state === 'migration_active' ||
    cls.state === 'marker_corrupt' ||
    cls.state === 'conflict_fts5_missing_db' ||
    cls.state === 'conflict_json_with_fts5_artifacts' ||
    cls.state === 'conflict_unmarked_both' ||
    cls.state === 'conflict_unmarked_orphan_wal'
  ) {
    throw buildStateConflictError(cls, memoryDir, operation);
  }

  if (expectedBackend === 'json') {
    if (cls.state === 'fts5_authoritative' || cls.state === 'unmarked_fts5_only') {
      throw new MemoryStoreIntegrityError(
        'STORAGE_BACKEND_STALE',
        `Backend ownership belongs to SQLite FTS5 (${FTS_DB_FILE}) in "${memoryDir}"; refusing stale JSON ${operation}.`,
        {
          outcome: 'definite_failure',
          operation,
          recoveryGuidance: `Reopen with ${STORAGE_BACKEND_ENV}=fts5, or run \`hypersabmemory storage migrate --to-json\` to move ownership back to JSON.`
        }
      );
    }
    if (boundOwnershipId !== undefined && (cls.marker?.ownershipId ?? null) !== boundOwnershipId) {
      throw new MemoryStoreIntegrityError(
        'STORAGE_BACKEND_STALE',
        `JSON backend ownership changed in "${memoryDir}" (expected ${boundOwnershipId ?? 'unmarked'}, found ${cls.marker?.ownershipId ?? 'unmarked'}); reopen the engine before ${operation}.`,
        {
          outcome: 'definite_failure',
          operation,
          recoveryGuidance: 'Create a fresh TemporalMemoryEngine / restart the CLI, MCP server, or dashboard process to bind the current store ownership.'
        }
      );
    }
    return cls.marker;
  }

  // expectedBackend === 'fts5'
  if (cls.state === 'json_authoritative') {
    throw new MemoryStoreIntegrityError(
      'STORAGE_BACKEND_STALE',
      `Backend ownership belongs to JSON (${JSON_STORE_FILE}) in "${memoryDir}"; refusing SQLite FTS5 ${operation}.`,
      {
        outcome: 'definite_failure',
        operation,
        recoveryGuidance: cls.marker?.backend === 'json'
          ? 'Unset HYPERSABMEMORY_STORAGE (or reopen on JSON) to access the authoritative store.'
          : 'Run `hypersabmemory storage migrate --to-fts5` to migrate reversibly with a verified backup.'
      }
    );
  }
  if (
    boundOwnershipId !== undefined &&
    boundOwnershipId !== null &&
    (cls.marker?.ownershipId ?? null) !== boundOwnershipId
  ) {
    throw new MemoryStoreIntegrityError(
      'STORAGE_BACKEND_STALE',
      `SQLite FTS5 ownership changed in "${memoryDir}" (expected ${boundOwnershipId}, found ${cls.marker?.ownershipId ?? 'none'}); reopen the engine before ${operation}.`,
      {
        outcome: 'definite_failure',
        operation,
        recoveryGuidance: 'Create a fresh TemporalMemoryEngine / restart the CLI, MCP server, or dashboard process to bind the current store ownership.'
      }
    );
  }
  return cls.marker;
}

/**
 * Resolves the requested storage backend and fails closed on ownership mismatch,
 * missing authoritative database, contradictory artifacts, or incomplete migration.
 */
export function resolveStorageBackend(
  memoryDir: string,
  explicitBackend?: StorageBackendKind
): StorageBackendKind {
  const cls = classifyBackendState(memoryDir);
  if (
    cls.state === 'migration_corrupt' ||
    cls.state === 'migration_active' ||
    cls.state === 'marker_corrupt' ||
    cls.state === 'conflict_fts5_missing_db' ||
    cls.state === 'conflict_json_with_fts5_artifacts' ||
    cls.state === 'conflict_unmarked_both' ||
    cls.state === 'conflict_unmarked_orphan_wal'
  ) {
    throw buildStateConflictError(cls, memoryDir, 'read');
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

  if (requested === 'fts5') {
    if (cls.state === 'fts5_authoritative' || cls.state === 'unmarked_fts5_only' || cls.state === 'empty') {
      return 'fts5';
    }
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

  // Default JSON requested
  if (cls.state === 'fts5_authoritative' || cls.state === 'unmarked_fts5_only') {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      cls.marker?.backend === 'fts5'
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
  authorityState: BackendAuthorityState;
  activeBackend: StorageBackendKind;
  markerBackend: StorageBackendKind | null;
  markerCorrupt: boolean;
  generation: number | null;
  ownershipId: string | null;
  envRequested: string | null;
  jsonPresent: boolean;
  ftsPresent: boolean;
  walOrShmPresent: boolean;
  jsonBytes: number;
  ftsBytes: number;
  migrationInProgress: boolean;
  migrationDirection: StorageMigrationMarker['direction'] | null;
  migrationPhase: StorageMigrationMarker['phase'] | null;
  mismatch: boolean;
} {
  const envRequested = process.env[STORAGE_BACKEND_ENV]?.trim() || null;
  const cls = classifyBackendState(memoryDir);
  const jsonPath = path.join(memoryDir, JSON_STORE_FILE);
  const ftsPath = getFtsDbPath(memoryDir);
  const jsonBytes = fs.existsSync(jsonPath) ? fs.statSync(jsonPath).size : 0;
  const ftsBytes =
    (fs.existsSync(ftsPath) ? fs.statSync(ftsPath).size : 0) +
    (fs.existsSync(`${ftsPath}-wal`) ? fs.statSync(`${ftsPath}-wal`).size : 0) +
    (fs.existsSync(`${ftsPath}-shm`) ? fs.statSync(`${ftsPath}-shm`).size : 0);
  const effectiveEnv: StorageBackendKind = envRequested?.toLowerCase() === 'fts5' ? 'fts5' : 'json';
  const activeBackend: StorageBackendKind =
    cls.marker?.backend ?? (cls.dbPresent && !cls.jsonPresent ? 'fts5' : effectiveEnv);
  const mismatch =
    cls.state === 'migration_corrupt' ||
    cls.state === 'migration_active' ||
    cls.state === 'marker_corrupt' ||
    cls.state === 'conflict_fts5_missing_db' ||
    cls.state === 'conflict_json_with_fts5_artifacts' ||
    cls.state === 'conflict_unmarked_both' ||
    cls.state === 'conflict_unmarked_orphan_wal' ||
    (cls.state === 'fts5_authoritative' && effectiveEnv === 'json') ||
    (cls.state === 'unmarked_fts5_only' && effectiveEnv === 'json') ||
    (cls.state === 'json_authoritative' && effectiveEnv === 'fts5');
  return {
    authorityState: cls.state,
    activeBackend,
    markerBackend: cls.marker?.backend ?? null,
    markerCorrupt: cls.markerError !== undefined,
    generation: cls.marker?.generation ?? null,
    ownershipId: cls.marker?.ownershipId ?? null,
    envRequested,
    jsonPresent: cls.jsonPresent,
    ftsPresent: cls.dbPresent,
    walOrShmPresent: cls.walOrShmPresent,
    jsonBytes,
    ftsBytes,
    migrationInProgress: cls.migration !== null || cls.migrationError !== undefined,
    migrationDirection: cls.migration?.direction ?? null,
    migrationPhase: cls.migration?.phase ?? null,
    mismatch
  };
}
