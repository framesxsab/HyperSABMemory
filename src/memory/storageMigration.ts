/**
 * HyperSABMemory — Reversible, Crash-Safe, Authority-Verified JSON <-> SQLite FTS5 Migration
 *
 * Driven strictly by `classifyBackendState()` so missing databases, restored historical
 * backups, contradictory JSON+DB artifacts, corrupt markers, or mismatched ownershipId /
 * generation / retirement metadata ALWAYS fail closed while preserving every file on disk.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import { withFileLock } from './fileLock.js';

const requireFromHere = createRequire(import.meta.url);
function loadBetterSqlite3(): typeof Database {
  return requireFromHere('better-sqlite3') as typeof Database;
}
import {
  SqliteStore,
  MemoryStoreIntegrityError,
  type MemoryRecord,
  type DurableTombstone
} from './sqliteStore.js';
import { initializeFtsSchema, upsertRecordTx } from './ftsStore.js';
import {
  FTS_DB_FILE,
  JSON_STORE_FILE,
  classifyBackendState,
  fsyncDirBestEffort,
  getFtsDbPath,
  isValidOwnershipId,
  parsePositiveIntGeneration,
  readBackendMarker,
  removeMigrationMarker,
  writeBackendMarker,
  writeMigrationMarker,
  type StorageBackendMarker
} from './storageBackend.js';

export interface MigrationReport {
  direction: 'json-to-fts5' | 'fts5-to-json';
  dryRun: boolean;
  alreadyMigrated?: boolean;
  recoveredInterrupted?: boolean;
  totalRecords: number;
  activeRecords: number;
  archivedRecords: number;
  supersededRecords: number;
  forgottenRecords: number;
  tombstonesVerified: number;
  backupPath?: string;
  sourceSha256?: string;
  sourceTombstonesSha256?: string;
  recordsDigest?: string;
  ownershipId?: string;
  generation?: number;
  targetPath: string;
}

function sha256Buf(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath: string): string {
  return sha256Buf(fs.readFileSync(filePath));
}

function writeBufferSynced(dest: string, buf: Buffer): void {
  const fd = fs.openSync(dest, 'w');
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fsyncDirBestEffort(path.dirname(dest));
}

function countByStatus(records: MemoryRecord[]) {
  return {
    totalRecords: records.length,
    activeRecords: records.filter((r) => (r.status ?? 'active') === 'active').length,
    archivedRecords: records.filter((r) => r.status === 'archived').length,
    supersededRecords: records.filter((r) => r.status === 'superseded').length,
    forgottenRecords: records.filter((r) => r.status === 'forgotten').length
  };
}

export function computeRecordsDigest(records: MemoryRecord[]): string {
  const sorted = [...records].sort((a, b) => a.id.localeCompare(b.id));
  const hash = crypto.createHash('sha256');
  for (const r of sorted) {
    hash.update(JSON.stringify(r));
    hash.update('\n');
  }
  return hash.digest('hex');
}

interface VerifiedFtsDb {
  records: MemoryRecord[];
  tombstones: DurableTombstone[];
  ownershipId?: string;
  ownershipGeneration?: number;
  backendRetired?: string;
  sourceJsonSha256?: string;
  sourceTombstonesSha256?: string;
}

function inspectAndVerifyFtsDb(
  dbPath: string,
  expected: {
    ownershipId?: string;
    generation?: number;
    requireCompleteIdentity?: boolean;
    requireUnmarkedLegacy?: boolean;
    mustBeRetiredBy?: string;
    allowRetiredBy?: string;
  }
): VerifiedFtsDb {
  const BetterSqlite3 = loadBetterSqlite3();
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    const check = db.pragma('integrity_check', { simple: true });
    if (check !== 'ok') {
      throw new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `SQLite integrity_check failed on "${dbPath}": ${String(check)}`,
        { outcome: 'definite_failure', operation: 'recovery' }
      );
    }
    const leakCount = (db.prepare(`
      SELECT COUNT(*) AS n FROM memories m
      JOIN tombstones t ON t.id = m.id
      WHERE m.status = 'active'
    `).get() as { n: number }).n;
    if (leakCount !== 0) {
      throw new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `SQLite tombstone integrity check failed on "${dbPath}": ${leakCount} active leak(s).`,
        { outcome: 'definite_failure', operation: 'recovery' }
      );
    }
    const metaOwner = (db.prepare("SELECT value FROM meta WHERE key = 'ownership_id'").get() as { value: string } | undefined)?.value;
    const metaGenRaw = (db.prepare("SELECT value FROM meta WHERE key = 'ownership_generation'").get() as { value: string } | undefined)?.value;
    const metaGen = parsePositiveIntGeneration(metaGenRaw);
    const backendRetired = (db.prepare("SELECT value FROM meta WHERE key = 'backend_retired'").get() as { value: string } | undefined)?.value;

    if (expected.mustBeRetiredBy !== undefined) {
      if (backendRetired !== expected.mustBeRetiredBy) {
        throw new MemoryStoreIntegrityError(
          'MEMORY_STORE_UNREADABLE',
          `SQLite DB "${dbPath}" retirement state (${backendRetired ?? 'not retired'}) does not match migration ownershipId (${expected.mustBeRetiredBy}). Refusing to remove unrecognized database.`,
          { outcome: 'uncertain', operation: 'recovery' }
        );
      }
      if (!isValidOwnershipId(metaOwner) || metaGen === null) {
        throw new MemoryStoreIntegrityError(
          'MEMORY_STORE_UNREADABLE',
          `SQLite DB "${dbPath}" has incomplete ownership identity during cleanup verification. Refusing to remove unrecognized database.`,
          { outcome: 'uncertain', operation: 'recovery' }
        );
      }
    } else if (backendRetired !== undefined && backendRetired !== expected.allowRetiredBy) {
      throw new MemoryStoreIntegrityError(
        'STORAGE_BACKEND_STALE',
        `SQLite DB "${dbPath}" is retired (${backendRetired}); refusing to accept it as an authoritative migration source.`,
        { outcome: 'definite_failure', operation: 'recovery' }
      );
    }

    if (expected.requireUnmarkedLegacy) {
      if (metaOwner !== undefined || metaGenRaw !== undefined || backendRetired !== undefined) {
        throw new MemoryStoreIntegrityError(
          'MEMORY_STORE_UNREADABLE',
          `SQLite DB "${dbPath}" carries ownership/retirement metadata while storage-backend.json is missing. Refusing to treat it as an unmarked legacy DB.`,
          { outcome: 'definite_failure', operation: 'recovery' }
        );
      }
    }

    if (expected.requireCompleteIdentity) {
      if (!isValidOwnershipId(metaOwner) || metaGen === null) {
        throw new MemoryStoreIntegrityError(
          'MEMORY_STORE_UNREADABLE',
          `SQLite DB "${dbPath}" has missing or invalid ownership identity (ownership_id=${metaOwner ?? 'missing'}, ownership_generation=${metaGenRaw ?? 'missing'}). Modern stores require both valid fields.`,
          { outcome: 'definite_failure', operation: 'recovery' }
        );
      }
    }

    if (expected.ownershipId !== undefined && (!isValidOwnershipId(metaOwner) || metaOwner !== expected.ownershipId)) {
      throw new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `SQLite ownership mismatch on "${dbPath}": expected ${expected.ownershipId}, found ${metaOwner ?? 'missing'}.`,
        { outcome: 'definite_failure', operation: 'recovery' }
      );
    }

    if (expected.generation !== undefined && (metaGen === null || metaGen !== expected.generation)) {
      throw new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `SQLite generation mismatch or missing metadata on "${dbPath}": expected gen ${expected.generation}, found ${metaGenRaw ?? 'missing'}.`,
        { outcome: 'definite_failure', operation: 'recovery' }
      );
    }

    const sourceJsonSha256 = (db.prepare("SELECT value FROM meta WHERE key = 'source_json_sha256'").get() as { value: string } | undefined)?.value;
    const sourceTombstonesSha256 = (db.prepare("SELECT value FROM meta WHERE key = 'source_tombstones_sha256'").get() as { value: string } | undefined)?.value;
    const rows = db.prepare('SELECT payload_json FROM memories ORDER BY rowid ASC').all() as Array<{ payload_json: string }>;
    const records = rows.map((r) => JSON.parse(r.payload_json) as MemoryRecord);
    const tRows = db.prepare('SELECT id, status, invalid_at, superseded_by FROM tombstones ORDER BY id ASC').all() as Array<{
      id: string;
      status: 'forgotten' | 'superseded';
      invalid_at: string;
      superseded_by: string | null;
    }>;
    const tombstones: DurableTombstone[] = tRows.map((r) => ({
      id: r.id,
      status: r.status,
      invalidAt: r.invalid_at,
      ...(r.superseded_by ? { supersededBy: r.superseded_by } : {})
    }));
    return { records, tombstones, ownershipId: metaOwner, ownershipGeneration: metaGen ?? undefined, backendRetired, sourceJsonSha256, sourceTombstonesSha256 };
  } finally {
    db.close();
  }
}

function validateMarkerMatchesDbExpectation(marker: StorageBackendMarker): {
  ownershipId: string;
  generation: number;
  requireCompleteIdentity: true;
} {
  if (!isValidOwnershipId(marker.ownershipId) || parsePositiveIntGeneration(marker.generation) === null) {
    throw new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `Storage backend marker has incomplete or invalid ownership identity (both valid ownershipId and positive integer generation are required).`,
      {
        outcome: 'definite_failure',
        operation: 'recovery',
        recoveryGuidance: 'Preserve all files and restore the matching storage-backend.json backup; never adopt an unverified database.'
      }
    );
  }
  return {
    requireCompleteIdentity: true,
    ownershipId: marker.ownershipId,
    generation: marker.generation
  };
}

function removeIfExists(filePath: string): void {
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function cleanupFtsArtifacts(dbPath: string): { allRemoved: boolean; busyError?: unknown } {
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!fs.existsSync(f)) continue;
    try {
      fs.unlinkSync(f);
    } catch (err) {
      return { allRemoved: false, busyError: err };
    }
  }
  return { allRemoved: true };
}

function cleanupJsonMigrationLeftovers(memoryDir: string): void {
  for (const name of [
    `${JSON_STORE_FILE}.write-intent.json`,
    `${JSON_STORE_FILE}.rejected-tmp.json`,
    `${JSON_STORE_FILE}.tmp`
  ]) {
    try { removeIfExists(path.join(memoryDir, name)); } catch { /* ignore */ }
  }
}

function rejectConflict(
  state: string,
  memoryDir: string,
  detail: string
): never {
  throw new MemoryStoreIntegrityError(
    'MEMORY_STORE_UNREADABLE',
    `Cannot migrate in state "${state}" (${memoryDir}): ${detail} All existing files were preserved unmodified.`,
    {
      outcome: 'definite_failure',
      operation: 'recovery',
      recoveryGuidance: 'Inspect `hypersabmemory storage status --json` and restore/reconcile authoritative backups before retrying.'
    }
  );
}

export function migrateJsonToFts5(workspaceDir: string, options?: { dryRun?: boolean }): MigrationReport {
  const dryRun = options?.dryRun === true;
  const memoryDir = path.join(workspaceDir, '.hypersabmemory');
  const jsonPath = path.join(memoryDir, JSON_STORE_FILE);
  const tombPath = path.join(memoryDir, `${JSON_STORE_FILE}.tombstones.ndjson`);
  const lockPath = path.join(memoryDir, `${JSON_STORE_FILE}.lock`);
  const targetDb = getFtsDbPath(memoryDir);
  const stagingDb = path.join(memoryDir, `${FTS_DB_FILE}.migrating`);
  const backupPath = path.join(memoryDir, `${JSON_STORE_FILE}.pre-fts5.bak`);
  const tombBackupPath = `${tombPath}.pre-fts5.bak`;

  fs.mkdirSync(memoryDir, { recursive: true });

  return withFileLock(lockPath, () => {
    const cls = classifyBackendState(memoryDir);

    switch (cls.state) {
      case 'migration_corrupt':
        throw cls.migrationError!;
      case 'marker_corrupt':
        throw cls.markerError!;
      case 'conflict_fts5_missing_db':
        rejectConflict(
          cls.state,
          memoryDir,
          `Ownership marker specifies "fts5"${cls.marker?.ownershipId ? ` (ownershipId=${cls.marker.ownershipId}, gen=${cls.marker.generation ?? 'unknown'})` : ''} but "${targetDb}" is missing${cls.walOrShmPresent ? ' (orphaned WAL/SHM present)' : ''}. Refusing to reconstruct SQLite from obsolete JSON.`
        );
      case 'conflict_json_with_fts5_artifacts':
        rejectConflict(
          cls.state,
          memoryDir,
          `Ownership marker specifies "json" while SQLite FTS5 artifact(s) exist on disk.`
        );
      case 'conflict_unmarked_both':
        rejectConflict(
          cls.state,
          memoryDir,
          `Both JSON and SQLite FTS5 artifacts exist without an ownership marker.`
        );
      case 'conflict_unmarked_orphan_wal':
        rejectConflict(
          cls.state,
          memoryDir,
          `Orphaned WAL/SHM sidecar exists without "${targetDb}".`
        );
      case 'unmarked_fts5_only':
        rejectConflict(
          cls.state,
          memoryDir,
          `"${targetDb}" already exists without an ownership marker. Refusing to overwrite existing database.`
        );
      case 'fts5_authoritative': {
        // Idempotency ONLY after full DB integrity + ownershipId + generation + retirement verification.
        const verified = inspectAndVerifyFtsDb(targetDb, validateMarkerMatchesDbExpectation(cls.marker!));
        const counts = countByStatus(verified.records);
        return {
          direction: 'json-to-fts5',
          dryRun,
          alreadyMigrated: true,
          ...counts,
          tombstonesVerified: verified.tombstones.length,
          backupPath: fs.existsSync(backupPath) ? backupPath : undefined,
          sourceSha256: cls.marker?.sourceJsonSha256 ?? verified.sourceJsonSha256,
          sourceTombstonesSha256: cls.marker?.sourceTombstonesSha256 ?? verified.sourceTombstonesSha256,
          recordsDigest: computeRecordsDigest(verified.records),
          ownershipId: cls.marker?.ownershipId,
          generation: cls.marker?.generation,
          targetPath: targetDb
        };
      }
      case 'migration_active': {
        const mig = cls.migration!;
        if (mig.direction !== 'json-to-fts5') {
          throw new MemoryStoreIntegrityError(
            'STORAGE_MIGRATION_IN_PROGRESS',
            `Interrupted reverse migration (${mig.direction}, phase: ${mig.phase}) is active in "${memoryDir}".`,
            {
              outcome: 'uncertain',
              operation: 'recovery',
              recoveryGuidance: 'Re-run `hypersabmemory storage migrate --to-json` first to finish or reconcile the interrupted migration.'
            }
          );
        }
        if (dryRun) {
          throw new MemoryStoreIntegrityError(
            'STORAGE_MIGRATION_IN_PROGRESS',
            `Interrupted json-to-fts5 migration (phase: ${mig.phase}) detected; run without --dry-run to recover cleanly.`,
            { outcome: 'uncertain', operation: 'recovery' }
          );
        }
        if (cls.marker?.generation !== undefined && cls.marker.generation > mig.generation) {
          rejectConflict(
            cls.state,
            memoryDir,
            `Stale migration marker (gen ${mig.generation}) conflicts with newer backend marker (gen ${cls.marker.generation}).`
          );
        }
        if (cls.marker?.backend === 'fts5' && cls.marker.ownershipId !== mig.ownershipId) {
          rejectConflict(
            cls.state,
            memoryDir,
            `Migration marker ownershipId (${mig.ownershipId}) conflicts with backend marker ownershipId (${cls.marker.ownershipId}).`
          );
        }
        // Case A: marker already installed for this migration, only migration marker removal remained.
        if (cls.marker?.backend === 'fts5' && cls.marker.ownershipId === mig.ownershipId) {
          if (!cls.dbPresent) {
            rejectConflict(
              cls.state,
              memoryDir,
              `Migration marker and FTS5 ownership marker exist, but "${targetDb}" is missing. Refusing to rebuild from obsolete JSON.`
            );
          }
          const verified = inspectAndVerifyFtsDb(targetDb, { ownershipId: mig.ownershipId, generation: mig.generation });
          removeMigrationMarker(memoryDir);
          const counts = countByStatus(verified.records);
          return {
            direction: 'json-to-fts5',
            dryRun: false,
            alreadyMigrated: true,
            recoveredInterrupted: true,
            ...counts,
            tombstonesVerified: verified.tombstones.length,
            backupPath: fs.existsSync(backupPath) ? backupPath : undefined,
            sourceSha256: verified.sourceJsonSha256,
            sourceTombstonesSha256: verified.sourceTombstonesSha256,
            recordsDigest: computeRecordsDigest(verified.records),
            ownershipId: mig.ownershipId,
            generation: cls.marker.generation,
            targetPath: targetDb
          };
        }
        // Case B: targetDb was already renamed before crash, marker not yet installed.
        if (cls.dbPresent) {
          const verified = inspectAndVerifyFtsDb(targetDb, { ownershipId: mig.ownershipId, generation: mig.generation });
          writeBackendMarker(memoryDir, {
            schemaVersion: 1,
            backend: 'fts5',
            generation: mig.generation,
            ownershipId: mig.ownershipId,
            updatedAt: new Date().toISOString(),
            ...(verified.sourceJsonSha256 ? { sourceJsonSha256: verified.sourceJsonSha256 } : {}),
            ...(verified.sourceTombstonesSha256 ? { sourceTombstonesSha256: verified.sourceTombstonesSha256 } : {})
          });
          removeMigrationMarker(memoryDir);
          const counts = countByStatus(verified.records);
          return {
            direction: 'json-to-fts5',
            dryRun: false,
            recoveredInterrupted: true,
            ...counts,
            tombstonesVerified: verified.tombstones.length,
            backupPath: fs.existsSync(backupPath) ? backupPath : undefined,
            sourceSha256: verified.sourceJsonSha256,
            sourceTombstonesSha256: verified.sourceTombstonesSha256,
            recordsDigest: computeRecordsDigest(verified.records),
            ownershipId: mig.ownershipId,
            generation: mig.generation,
            targetPath: targetDb
          };
        }
        // Case C: orphaned WAL/SHM without targetDb -> refuse!
        if (cls.walOrShmPresent) {
          rejectConflict(cls.state, memoryDir, `Orphaned WAL/SHM exists without "${targetDb}".`);
        }
        // Case D: crashed before renameSync(stagingDb, targetDb); JSON is still authoritative.
        for (const leftover of [stagingDb, `${stagingDb}-wal`, `${stagingDb}-shm`]) {
          removeIfExists(leftover);
        }
        removeMigrationMarker(memoryDir);
        break;
      }
      case 'empty':
      case 'json_authoritative':
        break;
    }

    const currentMarker = cls.state === 'migration_active' ? readBackendMarker(memoryDir) : cls.marker;

    // Authoritative single-lock snapshot: records, tombstones, raw bytes & SHA-256 come from ONE lock hold!
    const jsonStore = new SqliteStore(memoryDir, true, { skipOwnershipCheck: true });
    const snap = jsonStore.inspectHealthUnderLock();
    if (snap.storageState === 'pending_transaction') {
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_STATE_AMBIGUOUS',
        `JSON store in "${memoryDir}" has an unresolved pending transaction marker. Reconcile it before migrating.`,
        { outcome: 'uncertain', operation: 'recovery' }
      );
    }
    if (!snap.primaryValid || snap.storageState === 'unreadable_or_corrupt' || snap.storageState === 'recoverable_fallback') {
      throw new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `Cannot migrate non-authoritative or unreadable JSON store in "${memoryDir}" (${snap.storageState}). Repair/recover primary JSON first.`,
        { outcome: 'definite_failure', operation: 'recovery' }
      );
    }

    const { records, tombstones, rawPrimaryBuf, rawTombstonesBuf, sourceSha256, tombstonesSha256 } = snap;
    const counts = countByStatus(records);
    const recordsDigest = computeRecordsDigest(records);

    if (dryRun) {
      return {
        direction: 'json-to-fts5',
        dryRun: true,
        ...counts,
        tombstonesVerified: tombstones.length,
        sourceSha256,
        sourceTombstonesSha256: tombstonesSha256,
        recordsDigest,
        targetPath: targetDb
      };
    }

    // Clean stale staging artifact from any prior interrupted run.
    for (const leftover of [stagingDb, `${stagingDb}-wal`, `${stagingDb}-shm`]) {
      removeIfExists(leftover);
    }

    // Persist verified backups directly from the locked snapshot buffers (zero TOCTOU re-read!).
    if (rawPrimaryBuf !== undefined) {
      writeBufferSynced(backupPath, rawPrimaryBuf);
      if (sha256File(backupPath) !== sourceSha256) {
        throw new Error(`Backup verification failed for "${backupPath}": SHA-256 mismatch.`);
      }
    }
    if (rawTombstonesBuf !== undefined) {
      writeBufferSynced(tombBackupPath, rawTombstonesBuf);
      if (sha256File(tombBackupPath) !== tombstonesSha256) {
        throw new Error(`Backup verification failed for "${tombBackupPath}": SHA-256 mismatch.`);
      }
    }

    const nextGeneration = (currentMarker?.generation ?? 0) + 1;
    const nextOwnershipId = crypto.randomUUID();

    const BetterSqlite3 = loadBetterSqlite3();
    const db = new BetterSqlite3(stagingDb);
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = FULL');
      db.pragma('foreign_keys = ON');
      initializeFtsSchema(db);

      const tx = db.transaction(() => {
        for (const rec of records) {
          upsertRecordTx(db, rec, { allowResurrectTombstone: false });
        }
        for (const t of tombstones) {
          if (t.status === 'forgotten') {
            db.prepare(
              "INSERT INTO tombstones(id, status, invalid_at, superseded_by) VALUES (?, 'forgotten', ?, NULL) ON CONFLICT(id) DO UPDATE SET status = 'forgotten', invalid_at = excluded.invalid_at, superseded_by = NULL"
            ).run(t.id, t.invalidAt);
          } else {
            db.prepare(
              "INSERT INTO tombstones(id, status, invalid_at, superseded_by) VALUES (?, 'superseded', ?, ?) ON CONFLICT(id) DO NOTHING"
            ).run(t.id, t.invalidAt, t.supersededBy ?? null);
          }
        }
        db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('ownership_id', ?)").run(nextOwnershipId);
        db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('ownership_generation', ?)").run(String(nextGeneration));
        if (sourceSha256) {
          db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('source_json_sha256', ?)").run(sourceSha256);
        }
        if (tombstonesSha256) {
          db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('source_tombstones_sha256', ?)").run(tombstonesSha256);
        }
      });
      tx.immediate();

      const integrity = db.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') {
        throw new Error(`Staging SQLite integrity_check failed: ${String(integrity)}`);
      }
      const migratedCount = (db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n;
      const migratedActive = (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get() as { n: number }).n;
      const leakCount = (db.prepare(`
        SELECT COUNT(*) AS n FROM memories m
        JOIN tombstones t ON t.id = m.id
        WHERE m.status = 'active'
      `).get() as { n: number }).n;
      const stagedRows = (db.prepare('SELECT payload_json FROM memories ORDER BY rowid ASC').all() as Array<{ payload_json: string }>)
        .map((r) => JSON.parse(r.payload_json) as MemoryRecord);
      const stagedDigest = computeRecordsDigest(stagedRows);

      if (migratedCount !== counts.totalRecords || migratedActive !== counts.activeRecords || leakCount !== 0 || stagedDigest !== recordsDigest) {
        throw new Error(
          `Migration parity failed: expected total=${counts.totalRecords}/active=${counts.activeRecords}/leaks=0/digest=${recordsDigest.slice(0, 12)}, got total=${migratedCount}/active=${migratedActive}/leaks=${leakCount}/digest=${stagedDigest.slice(0, 12)}`
        );
      }

      db.pragma('wal_checkpoint(TRUNCATE)');
      db.close();
      removeIfExists(`${stagingDb}-wal`);
      removeIfExists(`${stagingDb}-shm`);
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      for (const leftover of [stagingDb, `${stagingDb}-wal`, `${stagingDb}-shm`]) {
        try { removeIfExists(leftover); } catch { /* ignore */ }
      }
      throw err;
    }

    // Durable promotion sequence: migration marker -> atomic DB rename -> backend marker -> clear migration marker.
    writeMigrationMarker(memoryDir, {
      schemaVersion: 1,
      direction: 'json-to-fts5',
      phase: 'promoting',
      ownershipId: nextOwnershipId,
      generation: nextGeneration,
      ...(sourceSha256 ? { sourceSha256 } : {}),
      ...(tombstonesSha256 ? { sourceTombstonesSha256: tombstonesSha256 } : {}),
      ...(rawPrimaryBuf !== undefined ? { backupPath } : {}),
      startedAt: new Date().toISOString()
    });

    let promoted = false;
    try {
      fs.renameSync(stagingDb, targetDb);
      fsyncDirBestEffort(memoryDir);
      promoted = true;

      writeBackendMarker(memoryDir, {
        schemaVersion: 1,
        backend: 'fts5',
        generation: nextGeneration,
        ownershipId: nextOwnershipId,
        updatedAt: new Date().toISOString(),
        ...(sourceSha256 ? { sourceJsonSha256: sourceSha256 } : {}),
        ...(tombstonesSha256 ? { sourceTombstonesSha256: tombstonesSha256 } : {})
      });
      removeMigrationMarker(memoryDir);
    } catch (err) {
      let markerCommitted = false;
      try {
        const m = readBackendMarker(memoryDir);
        markerCommitted = m?.backend === 'fts5' && m.ownershipId === nextOwnershipId;
      } catch {
        markerCommitted = false;
      }
      if (!markerCommitted) {
        if (promoted) {
          for (const f of [targetDb, `${targetDb}-wal`, `${targetDb}-shm`]) {
            try { removeIfExists(f); } catch { /* ignore */ }
          }
        } else {
          for (const leftover of [stagingDb, `${stagingDb}-wal`, `${stagingDb}-shm`]) {
            try { removeIfExists(leftover); } catch { /* ignore */ }
          }
        }
        try { removeMigrationMarker(memoryDir); } catch { /* ignore */ }
      }
      throw err;
    }

    return {
      direction: 'json-to-fts5',
      dryRun: false,
      ...counts,
      tombstonesVerified: tombstones.length,
      backupPath: rawPrimaryBuf !== undefined && fs.existsSync(backupPath) ? backupPath : undefined,
      sourceSha256,
      sourceTombstonesSha256: tombstonesSha256,
      recordsDigest,
      ownershipId: nextOwnershipId,
      generation: nextGeneration,
      targetPath: targetDb
    };
  });
}

export function migrateFts5ToJson(workspaceDir: string, options?: { dryRun?: boolean }): MigrationReport {
  const dryRun = options?.dryRun === true;
  const memoryDir = path.join(workspaceDir, '.hypersabmemory');
  const jsonPath = path.join(memoryDir, JSON_STORE_FILE);
  const bakPath = `${jsonPath}.bak`;
  const tombPath = path.join(memoryDir, `${JSON_STORE_FILE}.tombstones.ndjson`);
  const lockPath = path.join(memoryDir, `${JSON_STORE_FILE}.lock`);
  const dbPath = getFtsDbPath(memoryDir);
  const dbBackup = path.join(memoryDir, `${FTS_DB_FILE}.pre-json.bak`);
  const dbBackupTmp = `${dbBackup}.tmp`;

  const stageJson = `${jsonPath}.migrating`;
  const stageBak = `${bakPath}.migrating`;
  const stageTomb = `${tombPath}.migrating`;

  fs.mkdirSync(memoryDir, { recursive: true });

  return withFileLock(lockPath, () => {
    const cls = classifyBackendState(memoryDir);

    switch (cls.state) {
      case 'migration_corrupt':
        throw cls.migrationError!;
      case 'marker_corrupt':
        throw cls.markerError!;
      case 'conflict_fts5_missing_db':
        rejectConflict(
          cls.state,
          memoryDir,
          `Ownership marker specifies "fts5" but "${dbPath}" is missing${cls.walOrShmPresent ? ' (orphaned WAL/SHM present)' : ''}. Refusing fallback to obsolete JSON.`
        );
      case 'conflict_json_with_fts5_artifacts':
        // Exact Codex P0-2 closure: NEVER accept an obsolete/restored DB over authoritative JSON!
        rejectConflict(
          cls.state,
          memoryDir,
          `Ownership marker specifies "json"${cls.marker?.ownershipId ? ` (ownershipId=${cls.marker.ownershipId}, gen=${cls.marker.generation ?? 'unknown'})` : ''} while SQLite FTS5 artifact(s) exist on disk. Refusing to overwrite authoritative JSON with an obsolete, restored, or conflicting database.`
        );
      case 'conflict_unmarked_both':
        rejectConflict(
          cls.state,
          memoryDir,
          `Both JSON and SQLite FTS5 artifacts exist without an ownership marker. Refusing to overwrite JSON.`
        );
      case 'conflict_unmarked_orphan_wal':
        rejectConflict(
          cls.state,
          memoryDir,
          `Orphaned WAL/SHM sidecar exists without "${dbPath}".`
        );
      case 'empty':
      case 'json_authoritative': {
        // Idempotency: cleanly owned by JSON (or empty) with zero SQLite artifacts present.
        const jsonStore = new SqliteStore(memoryDir, true, { skipOwnershipCheck: true });
        const snap = jsonStore.inspectHealthUnderLock();
        const counts = countByStatus(snap.records);
        return {
          direction: 'fts5-to-json',
          dryRun,
          alreadyMigrated: true,
          ...counts,
          tombstonesVerified: snap.tombstones.length,
          sourceSha256: snap.sourceSha256,
          recordsDigest: computeRecordsDigest(snap.records),
          ownershipId: cls.marker?.ownershipId,
          generation: cls.marker?.generation,
          targetPath: jsonPath
        };
      }
      case 'unmarked_fts5_only': {
        // Permit ONLY truly unmarked legacy DBs (no ownership_id, no ownership_generation, no backend_retired).
        inspectAndVerifyFtsDb(dbPath, { requireUnmarkedLegacy: true });
        break;
      }
      case 'fts5_authoritative': {
        // Validate ownershipId + generation + unretired state BEFORE accepting DB as migration source.
        inspectAndVerifyFtsDb(dbPath, validateMarkerMatchesDbExpectation(cls.marker!));
        break;
      }
      case 'migration_active': {
        const mig = cls.migration!;
        if (mig.direction !== 'fts5-to-json') {
          throw new MemoryStoreIntegrityError(
            'STORAGE_MIGRATION_IN_PROGRESS',
            `Interrupted forward migration (${mig.direction}, phase: ${mig.phase}) is active in "${memoryDir}".`,
            {
              outcome: 'uncertain',
              operation: 'recovery',
              recoveryGuidance: 'Re-run `hypersabmemory storage migrate --to-fts5` first to finish or reconcile the interrupted migration.'
            }
          );
        }
        if (cls.marker?.generation !== undefined && cls.marker.generation > mig.generation) {
          rejectConflict(
            cls.state,
            memoryDir,
            `Stale reverse migration marker (gen ${mig.generation}) conflicts with newer backend marker (gen ${cls.marker.generation}).`
          );
        }
        const markerAlreadySwitched =
          cls.marker?.backend === 'json' &&
          cls.marker.ownershipId === mig.ownershipId &&
          fs.existsSync(jsonPath);
        if (mig.phase === 'cleanup_pending' || mig.phase === 'marker_installed' || markerAlreadySwitched) {
          if (dryRun) {
            throw new MemoryStoreIntegrityError(
              'STORAGE_MIGRATION_IN_PROGRESS',
              `Interrupted fts5-to-json migration (phase: ${mig.phase}) detected; run without --dry-run to finish cleanup.`,
              { outcome: 'uncertain', operation: 'recovery' }
            );
          }
          if (!markerAlreadySwitched) {
            rejectConflict(
              cls.state,
              memoryDir,
              `Reverse migration marker is in phase "${mig.phase}" but matching JSON ownership marker/store is missing.`
            );
          }
          const jsonBuf = fs.readFileSync(jsonPath);
          if (mig.sourceSha256 && sha256Buf(jsonBuf) !== mig.sourceSha256) {
            rejectConflict(cls.state, memoryDir, `JSON store SHA-256 mismatch during interrupted reverse-migration cleanup.`);
          }
          // Verify any remaining memories.db was retired by THIS exact migration before deleting it!
          if (cls.dbPresent) {
            inspectAndVerifyFtsDb(dbPath, { mustBeRetiredBy: mig.ownershipId });
          }
          const cleaned = cleanupFtsArtifacts(dbPath);
          if (!cleaned.allRemoved) {
            throw new MemoryStoreIntegrityError(
              'RECOVERY_LOCK_UNAVAILABLE',
              `JSON store is authoritative, but "${dbPath}" is still open by another process; close active connections and re-run \`hypersabmemory storage migrate --to-json\`.`,
              { cause: cleaned.busyError, outcome: 'uncertain', operation: 'recovery', reason: 'held' }
            );
          }
          removeMigrationMarker(memoryDir);
          const records = JSON.parse(jsonBuf.toString('utf-8')) as MemoryRecord[];
          const tombCount = fs.existsSync(tombPath)
            ? fs.readFileSync(tombPath, 'utf-8').split('\n').filter((l) => l.trim().length > 0).length
            : 0;
          const counts = countByStatus(records);
          return {
            direction: 'fts5-to-json',
            dryRun: false,
            alreadyMigrated: true,
            recoveredInterrupted: true,
            ...counts,
            tombstonesVerified: tombCount,
            backupPath: fs.existsSync(dbBackup) ? dbBackup : undefined,
            sourceSha256: mig.sourceSha256,
            recordsDigest: computeRecordsDigest(records),
            ownershipId: mig.ownershipId,
            generation: mig.generation,
            targetPath: jsonPath
          };
        }
        // Phase === 'promoting' and marker still points at FTS5 (or absent): validate DB before resuming.
        if (!cls.dbPresent) {
          rejectConflict(cls.state, memoryDir, `Reverse migration is promoting but "${dbPath}" is missing.`);
        }
        if (cls.marker?.backend === 'fts5') {
          inspectAndVerifyFtsDb(dbPath, {
            ...validateMarkerMatchesDbExpectation(cls.marker),
            allowRetiredBy: mig.ownershipId
          });
        } else if (!cls.marker) {
          inspectAndVerifyFtsDb(dbPath, { requireUnmarkedLegacy: true, allowRetiredBy: mig.ownershipId });
        } else {
          rejectConflict(cls.state, memoryDir, `Reverse migration marker is in phase "promoting" while backend marker specifies "${cls.marker.backend}".`);
        }
        break;
      }
    }

    const existingMig = cls.state === 'migration_active' ? cls.migration : null;
    const currentMarker = cls.marker;
    const nextGeneration = existingMig ? existingMig.generation : (currentMarker?.generation ?? 0) + 1;
    const nextOwnershipId = existingMig ? existingMig.ownershipId : crypto.randomUUID();
    const BetterSqlite3 = loadBetterSqlite3();
    const db = new BetterSqlite3(dbPath, { timeout: 5000 });
    let records: MemoryRecord[] = [];
    let tombstones: DurableTombstone[] = [];
    let jsonBuf: Buffer;
    let tombBuf: Buffer | undefined;
    let jsonSha256: string;
    let tombSha256: string | undefined;
    let retiredAlreadyByUs = false;

    try {
      db.pragma('busy_timeout = 5000');
      db.pragma('synchronous = FULL');
      db.pragma('foreign_keys = ON');

      // Hold BEGIN IMMEDIATE so concurrent FTS5 writers block while validating, reading & retiring DB!
      db.exec('BEGIN IMMEDIATE');
      const retiredRow = db.prepare("SELECT value FROM meta WHERE key = 'backend_retired'").get() as { value: string } | undefined;
      if (retiredRow) {
        if (existingMig && retiredRow.value === existingMig.ownershipId) {
          retiredAlreadyByUs = true;
        } else {
          db.exec('ROLLBACK');
          throw new MemoryStoreIntegrityError(
            'STORAGE_BACKEND_STALE',
            `SQLite FTS5 database "${dbPath}" is already retired (${retiredRow.value}) by another migration.`,
            { outcome: 'uncertain', operation: 'recovery' }
          );
        }
      }

      // Re-verify complete ownershipId and generation INSIDE BEGIN IMMEDIATE against marker (no TOCTOU or partial identity bypass!).
      const dbOwner = (db.prepare("SELECT value FROM meta WHERE key = 'ownership_id'").get() as { value: string } | undefined)?.value;
      const dbGenRaw = (db.prepare("SELECT value FROM meta WHERE key = 'ownership_generation'").get() as { value: string } | undefined)?.value;
      const dbGen = parsePositiveIntGeneration(dbGenRaw);
      if (currentMarker !== null) {
        if (!isValidOwnershipId(currentMarker.ownershipId) || parsePositiveIntGeneration(currentMarker.generation) === null) {
          db.exec('ROLLBACK');
          rejectConflict('fts5_authoritative', memoryDir, `Backend marker has incomplete or invalid ownership identity (ownershipId/generation required).`);
        }
        if (!isValidOwnershipId(dbOwner) || dbOwner !== currentMarker.ownershipId) {
          db.exec('ROLLBACK');
          rejectConflict('fts5_authoritative', memoryDir, `DB ownership_id (${dbOwner ?? 'missing'}) does not match marker (${currentMarker.ownershipId}).`);
        }
        if (dbGen === null || dbGen !== currentMarker.generation) {
          db.exec('ROLLBACK');
          rejectConflict('fts5_authoritative', memoryDir, `DB ownership_generation (${dbGenRaw ?? 'missing'}) does not match marker (${currentMarker.generation}).`);
        }
      } else if (dbOwner !== undefined || dbGenRaw !== undefined) {
        db.exec('ROLLBACK');
        rejectConflict('unmarked_fts5_only', memoryDir, `DB carries ownership metadata without storage-backend.json; refusing to treat it as an unmarked legacy DB.`);
      }

      const check = db.pragma('integrity_check', { simple: true });
      if (check !== 'ok') {
        db.exec('ROLLBACK');
        throw new MemoryStoreIntegrityError(
          'MEMORY_STORE_UNREADABLE',
          `FTS5 DB integrity_check failed: ${String(check)}`,
          { outcome: 'definite_failure', operation: 'recovery' }
        );
      }

      const leakCount = (db.prepare(`
        SELECT COUNT(*) AS n FROM memories m
        JOIN tombstones t ON t.id = m.id
        WHERE m.status = 'active'
      `).get() as { n: number }).n;
      if (leakCount !== 0) {
        db.exec('ROLLBACK');
        throw new MemoryStoreIntegrityError(
          'MEMORY_STORE_UNREADABLE',
          `FTS5 DB has ${leakCount} active record(s) colliding with tombstones; refusing migration.`,
          { outcome: 'definite_failure', operation: 'recovery' }
        );
      }

      const rows = db.prepare('SELECT payload_json FROM memories ORDER BY rowid ASC').all() as Array<{ payload_json: string }>;
      records = rows.map((r) => JSON.parse(r.payload_json) as MemoryRecord);
      const tRows = db.prepare('SELECT id, status, invalid_at, superseded_by FROM tombstones ORDER BY id ASC').all() as Array<{
        id: string;
        status: 'forgotten' | 'superseded';
        invalid_at: string;
        superseded_by: string | null;
      }>;
      tombstones = tRows.map((r) => ({
        id: r.id,
        status: r.status,
        invalidAt: r.invalid_at,
        ...(r.superseded_by ? { supersededBy: r.superseded_by } : {})
      }));

      jsonBuf = Buffer.from(JSON.stringify(records, null, 2), 'utf-8');
      jsonSha256 = sha256Buf(jsonBuf);
      if (tombstones.length > 0) {
        tombBuf = Buffer.from(`${tombstones.map((t) => JSON.stringify(t)).join('\n')}\n`, 'utf-8');
        tombSha256 = sha256Buf(tombBuf);
      }

      if (dryRun) {
        db.exec('ROLLBACK');
        const counts = countByStatus(records);
        return {
          direction: 'fts5-to-json',
          dryRun: true,
          ...counts,
          tombstonesVerified: tombstones.length,
          sourceSha256: jsonSha256,
          sourceTombstonesSha256: tombSha256,
          recordsDigest: computeRecordsDigest(records),
          targetPath: jsonPath
        };
      }

      // Stage migration marker + JSON/bak/tombstone payloads BEFORE retiring SQLite!
      writeMigrationMarker(memoryDir, {
        schemaVersion: 1,
        direction: 'fts5-to-json',
        phase: 'promoting',
        ownershipId: nextOwnershipId,
        generation: nextGeneration,
        sourceSha256: jsonSha256,
        ...(tombSha256 ? { sourceTombstonesSha256: tombSha256 } : {}),
        backupPath: dbBackup,
        startedAt: new Date().toISOString()
      });

      writeBufferSynced(stageJson, jsonBuf);
      writeBufferSynced(stageBak, jsonBuf);
      if (sha256File(stageJson) !== jsonSha256 || sha256File(stageBak) !== jsonSha256) {
        throw new Error('Staged JSON backup SHA-256 verification failed.');
      }
      if (tombBuf !== undefined) {
        writeBufferSynced(stageTomb, tombBuf);
        if (sha256File(stageTomb) !== tombSha256) {
          throw new Error('Staged tombstone journal SHA-256 verification failed.');
        }
      }

      // Permanently fence stale FTS5 writers (even open ghost inodes on POSIX or Windows) BEFORE COMMIT!
      if (!retiredAlreadyByUs) {
        db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('backend_retired', ?)").run(nextOwnershipId);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { if (db.inTransaction) db.exec('ROLLBACK'); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
      if (!retiredAlreadyByUs && !existingMig) {
        for (const f of [stageJson, stageBak, stageTomb]) {
          try { removeIfExists(f); } catch { /* ignore */ }
        }
        try { removeMigrationMarker(memoryDir); } catch { /* ignore */ }
      }
      throw err;
    }

    // Create self-contained WAL-consistent backup via VACUUM INTO.
    try {
      removeIfExists(dbBackupTmp);
      db.prepare('VACUUM INTO ?').run(dbBackupTmp);
      const bCheckDb = new BetterSqlite3(dbBackupTmp, { readonly: true });
      try {
        const bIntegrity = bCheckDb.pragma('integrity_check', { simple: true });
        if (bIntegrity !== 'ok') {
          throw new Error(`Backup SQLite integrity_check failed: ${String(bIntegrity)}`);
        }
      } finally {
        bCheckDb.close();
      }
      fs.renameSync(dbBackupTmp, dbBackup);
      fsyncDirBestEffort(memoryDir);
    } finally {
      try { db.close(); } catch { /* ignore */ }
      try { removeIfExists(dbBackupTmp); } catch { /* ignore */ }
    }

    // Atomically promote staged JSON store, backup, and tombstone journal.
    fs.renameSync(stageJson, jsonPath);
    fs.renameSync(stageBak, bakPath);
    if (tombBuf !== undefined) {
      fs.renameSync(stageTomb, tombPath);
    } else if (fs.existsSync(tombPath)) {
      fs.unlinkSync(tombPath);
    }
    cleanupJsonMigrationLeftovers(memoryDir);
    fsyncDirBestEffort(memoryDir);

    // Install JSON ownership marker with incremented generation + fresh ownershipId.
    writeBackendMarker(memoryDir, {
      schemaVersion: 1,
      backend: 'json',
      generation: nextGeneration,
      ownershipId: nextOwnershipId,
      updatedAt: new Date().toISOString(),
      sourceJsonSha256: jsonSha256,
      ...(tombSha256 ? { sourceTombstonesSha256: tombSha256 } : {})
    });

    const cleaned = cleanupFtsArtifacts(dbPath);
    if (!cleaned.allRemoved) {
      writeMigrationMarker(memoryDir, {
        schemaVersion: 1,
        direction: 'fts5-to-json',
        phase: 'cleanup_pending',
        ownershipId: nextOwnershipId,
        generation: nextGeneration,
        sourceSha256: jsonSha256,
        ...(tombSha256 ? { sourceTombstonesSha256: tombSha256 } : {}),
        backupPath: dbBackup,
        startedAt: new Date().toISOString()
      });
      throw new MemoryStoreIntegrityError(
        'RECOVERY_LOCK_UNAVAILABLE',
        `Migrated data to JSON safely and retired "${dbPath}", but active SQLite handle(s) prevented removing the old DB file. Close active FTS5 connections and re-run \`hypersabmemory storage migrate --to-json\` to finish cleanup.`,
        { cause: cleaned.busyError, outcome: 'uncertain', operation: 'recovery', reason: 'held' }
      );
    }
    removeMigrationMarker(memoryDir);

    const counts = countByStatus(records);
    return {
      direction: 'fts5-to-json',
      dryRun: false,
      ...(existingMig ? { recoveredInterrupted: true } : {}),
      ...counts,
      tombstonesVerified: tombstones.length,
      backupPath: dbBackup,
      sourceSha256: jsonSha256,
      sourceTombstonesSha256: tombSha256,
      recordsDigest: computeRecordsDigest(records),
      ownershipId: nextOwnershipId,
      generation: nextGeneration,
      targetPath: jsonPath
    };
  });
}
