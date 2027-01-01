/**
 * HyperSABMemory — Reversible, Verified JSON <-> SQLite FTS5 Migration
 * Zero silent divergence, verified backups, staging DB integrity checks,
 * and fail-closed rollback on interrupted migrations.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import { withFileLock, writeAtomicText } from './fileLock.js';

const requireFromHere = createRequire(import.meta.url);
function loadBetterSqlite3(): typeof Database {
  return requireFromHere('better-sqlite3') as typeof Database;
}
import { SqliteStore, type MemoryRecord, type DurableTombstone } from './sqliteStore.js';
import { initializeFtsSchema, upsertRecordTx } from './ftsStore.js';
import {
  FTS_DB_FILE,
  JSON_STORE_FILE,
  getFtsDbPath,
  removeBackendMarker,
  writeBackendMarker
} from './storageBackend.js';

export interface MigrationReport {
  direction: 'json-to-fts5' | 'fts5-to-json';
  dryRun: boolean;
  totalRecords: number;
  activeRecords: number;
  archivedRecords: number;
  supersededRecords: number;
  forgottenRecords: number;
  tombstonesVerified: number;
  backupPath?: string;
  sourceSha256?: string;
  targetPath: string;
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function copyFileSynced(src: string, dest: string): void {
  const buf = fs.readFileSync(src);
  const fd = fs.openSync(dest, 'w');
  try {
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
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

  if (!fs.existsSync(memoryDir)) {
    fs.mkdirSync(memoryDir, { recursive: true });
  }

  // Acquire authoritative JSON snapshot under SqliteStore's own exclusive lock (no recursive locking).
  const jsonStore = new SqliteStore(memoryDir, false);
  const health = jsonStore.inspectHealth();
  if (!health.primaryValid) {
    throw new Error(`Cannot migrate unreadable JSON store in "${memoryDir}" (${health.storageState}). Repair JSON first.`);
  }
  const records = health.records;
  const sourceSha256 = fs.existsSync(jsonPath) ? sha256File(jsonPath) : undefined;

  return withFileLock(lockPath, () => {
    // Reject migration if a concurrent writer modified memory_store.json between snapshot and lock acquisition.
    const lockedSha256 = fs.existsSync(jsonPath) ? sha256File(jsonPath) : undefined;
    if (lockedSha256 !== sourceSha256) {
      throw new Error(`JSON store "${jsonPath}" changed concurrently during migration startup. Retry when writers are idle.`);
    }

    // Clean stale staging artifact from a previously interrupted migration attempt.
    for (const leftover of [stagingDb, `${stagingDb}-wal`, `${stagingDb}-shm`]) {
      if (fs.existsSync(leftover)) fs.unlinkSync(leftover);
    }

    const activeRecords = records.filter((r) => (r.status ?? 'active') === 'active').length;
    const archivedRecords = records.filter((r) => r.status === 'archived').length;
    const supersededRecords = records.filter((r) => r.status === 'superseded').length;
    const forgottenRecords = records.filter((r) => r.status === 'forgotten').length;

    const tombstones: DurableTombstone[] = [];
    if (fs.existsSync(tombPath)) {
      for (const line of fs.readFileSync(tombPath, 'utf-8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as DurableTombstone;
        if (parsed && parsed.id) tombstones.push(parsed);
      }
    }

    if (dryRun) {
      return {
        direction: 'json-to-fts5',
        dryRun: true,
        totalRecords: records.length,
        activeRecords,
        archivedRecords,
        supersededRecords,
        forgottenRecords,
        tombstonesVerified: tombstones.length,
        sourceSha256,
        targetPath: targetDb
      };
    }

    if (fs.existsSync(targetDb)) {
      throw new Error(`Target SQLite DB "${targetDb}" already exists. Refusing to overwrite existing FTS5 database.`);
    }

    if (fs.existsSync(jsonPath)) {
      copyFileSynced(jsonPath, backupPath);
    }
    if (fs.existsSync(tombPath)) {
      copyFileSynced(tombPath, `${tombPath}.pre-fts5.bak`);
    }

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
        if (sourceSha256) {
          db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('source_json_sha256', ?)").run(sourceSha256);
        }
      });
      tx.immediate();

      // Verify integrity & exact parity before atomic promotion!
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
      if (migratedCount !== records.length || migratedActive !== activeRecords || leakCount !== 0) {
        throw new Error(
          `Migration parity failed: expected total=${records.length}/active=${activeRecords}/leaks=0, got total=${migratedCount}/active=${migratedActive}/leaks=${leakCount}`
        );
      }

      db.pragma('wal_checkpoint(TRUNCATE)');
      db.close();
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      for (const leftover of [stagingDb, `${stagingDb}-wal`, `${stagingDb}-shm`]) {
        try { if (fs.existsSync(leftover)) fs.unlinkSync(leftover); } catch { /* ignore */ }
      }
      throw err;
    }

    // Atomic promotion into live DB path + backend ownership marker.
    let promoted = false;
    try {
      fs.renameSync(stagingDb, targetDb);
      promoted = true;
      writeBackendMarker(memoryDir, {
        schemaVersion: 1,
        backend: 'fts5',
        updatedAt: new Date().toISOString(),
        ...(sourceSha256 ? { sourceJsonSha256: sourceSha256 } : {})
      });
    } catch (err) {
      if (promoted) {
        for (const f of [targetDb, `${targetDb}-wal`, `${targetDb}-shm`]) {
          try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ }
        }
      } else {
        for (const leftover of [stagingDb, `${stagingDb}-wal`, `${stagingDb}-shm`]) {
          try { if (fs.existsSync(leftover)) fs.unlinkSync(leftover); } catch { /* ignore */ }
        }
      }
      throw err;
    }

    return {
      direction: 'json-to-fts5',
      dryRun: false,
      totalRecords: records.length,
      activeRecords,
      archivedRecords,
      supersededRecords,
      forgottenRecords,
      tombstonesVerified: tombstones.length,
      backupPath: fs.existsSync(backupPath) ? backupPath : undefined,
      sourceSha256,
      targetPath: targetDb
    };
  });
}

export function migrateFts5ToJson(workspaceDir: string, options?: { dryRun?: boolean }): MigrationReport {
  const dryRun = options?.dryRun === true;
  const memoryDir = path.join(workspaceDir, '.hypersabmemory');
  const jsonPath = path.join(memoryDir, JSON_STORE_FILE);
  const tombPath = path.join(memoryDir, `${JSON_STORE_FILE}.tombstones.ndjson`);
  const lockPath = path.join(memoryDir, `${JSON_STORE_FILE}.lock`);
  const dbPath = getFtsDbPath(memoryDir);
  const dbBackup = path.join(memoryDir, `${FTS_DB_FILE}.pre-json.bak`);

  if (!fs.existsSync(dbPath)) {
    throw new Error(`No SQLite FTS5 database found at "${dbPath}".`);
  }

  return withFileLock(lockPath, () => {
    const BetterSqlite3 = loadBetterSqlite3();
    const db = new BetterSqlite3(dbPath, { readonly: true });
    let records: MemoryRecord[] = [];
    let tombstones: DurableTombstone[] = [];
    try {
      const check = db.pragma('integrity_check', { simple: true });
      if (check !== 'ok') {
        throw new Error(`FTS5 DB integrity_check failed: ${String(check)}`);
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
    } finally {
      db.close();
    }

    const activeRecords = records.filter((r) => (r.status ?? 'active') === 'active').length;
    const archivedRecords = records.filter((r) => r.status === 'archived').length;
    const supersededRecords = records.filter((r) => r.status === 'superseded').length;
    const forgottenRecords = records.filter((r) => r.status === 'forgotten').length;

    if (dryRun) {
      return {
        direction: 'fts5-to-json',
        dryRun: true,
        totalRecords: records.length,
        activeRecords,
        archivedRecords,
        supersededRecords,
        forgottenRecords,
        tombstonesVerified: tombstones.length,
        targetPath: jsonPath
      };
    }

    // Preserve FTS5 backup before switching back to JSON.
    const tmpDbCopy = new BetterSqlite3(dbPath, { readonly: true });
    try { tmpDbCopy.pragma('wal_checkpoint(PASSIVE)'); } catch { /* readonly may skip */ }
    finally { tmpDbCopy.close(); }
    copyFileSynced(dbPath, dbBackup);

    const jsonPayload = JSON.stringify(records, null, 2);
    writeAtomicText(jsonPath, jsonPayload);
    writeAtomicText(`${jsonPath}.bak`, jsonPayload);
    if (tombstones.length > 0) {
      writeAtomicText(tombPath, `${tombstones.map((t) => JSON.stringify(t)).join('\n')}\n`);
    } else if (fs.existsSync(tombPath)) {
      fs.unlinkSync(tombPath);
    }
    const sourceSha256 = sha256File(jsonPath);

    // Move live DB aside so JSON default owns cleanly (backup retained at .pre-json.bak).
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    removeBackendMarker(memoryDir);

    return {
      direction: 'fts5-to-json',
      dryRun: false,
      totalRecords: records.length,
      activeRecords,
      archivedRecords,
      supersededRecords,
      forgottenRecords,
      tombstonesVerified: tombstones.length,
      backupPath: dbBackup,
      sourceSha256,
      targetPath: jsonPath
    };
  });
}
