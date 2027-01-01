/**
 * HyperSABMemory — Experimental Opt-In SQLite FTS5 Memory Store
 * Activated ONLY when `HYPERSABMEMORY_STORAGE=fts5` (JSON remains the default).
 *
 * Durability & correctness invariants:
 * - WAL + synchronous = FULL + foreign_keys = ON + busy_timeout = 5000ms.
 * - All mutations run inside `BEGIN IMMEDIATE` transactions (atomic multi-process serialization).
 * - Normalized `search_text` uses shared `buildFtsNormalizedText()` so FTS5 `unicode61`
 *   matches HybridSearchEngine's camelCase/snake_case/stemmed term space 1-to-1.
 * - Exact corpus-level `term_stats` (document frequency per term) + `meta` counters
 *   (`active_doc_count`, `total_token_len`, `mutation_seq`) maintained transactionally
 *   so shortlist candidate scoring uses TRUE corpus IDF (zero 50-doc shortlist distortion).
 * - Immutable `tombstones` table prevents forgotten records from ever resurrecting or
 *   being downgraded to superseded/archived.
 * - Reversible archival (`archived` status) preserves records indefinitely with zero age-based
 *   expiry and zero silent deletion.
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
  type ActiveMemorySnapshotToken,
  type DurableTombstone,
  type MemoryRecord,
  type MemoryStoreStateClassification,
  MemoryStoreIntegrityError,
  cloneMemoryRecord
} from './sqliteStore.js';
import {
  buildFtsNormalizedText,
  recordSearchText,
  tokenizeSearchText
} from './retrievalPrimitives.js';
import {
  FTS_DB_FILE,
  JSON_STORE_FILE,
  assertBackendOwned,
  captureBackendOwnershipId,
  getBackendMarkerPath,
  isValidOwnershipId,
  parsePositiveIntGeneration,
  readBackendMarker,
  writeBackendMarker
} from './storageBackend.js';

export interface FtsCorpusStats {
  totalDocs: number;
  totalLen: number;
  avgLen: number;
  docFreq: Map<string, number>;
}

export interface FtsCandidateResult {
  records: MemoryRecord[];
  stats: FtsCorpusStats;
}

export interface SupersessionCandidateGroup {
  key: string;
  reason: 'shared_artifact' | 'shared_category_intent';
  recordIds: string[];
  records: Array<{ id: string; category: MemoryRecord['category']; timestamp: string; content: string }>;
}

const SCHEMA_VERSION = '1';
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_CACHE_KB = 32768; // 32 MiB page cache for low warm read latency

function mapSqliteError(err: unknown, dbPath: string, operation: 'read' | 'forget' | 'supersede' | 'setAndSupersede' | 'recovery'): MemoryStoreIntegrityError {
  if (err instanceof MemoryStoreIntegrityError) return err;
  const code = (err as { code?: string })?.code ?? '';
  const msg = err instanceof Error ? err.message : String(err);
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') {
    return new MemoryStoreIntegrityError(
      'RECOVERY_LOCK_UNAVAILABLE',
      `SQLite FTS5 store "${dbPath}" is busy: ${msg}`,
      { cause: err, outcome: 'uncertain', operation, reason: 'held' }
    );
  }
  if (code === 'SQLITE_READONLY' || code === 'SQLITE_PERM' || code === 'EACCES' || code === 'EROFS') {
    return new MemoryStoreIntegrityError(
      'MEMORY_STORE_UNREADABLE',
      `SQLite FTS5 store "${dbPath}" is not writable/readable (${code}): ${msg}`,
      { cause: err, outcome: 'definite_failure', operation, reason: 'permission_denied' }
    );
  }
  if (code === 'SQLITE_FULL' || code === 'ENOSPC' || code === 'SQLITE_IOERR' || code === 'EIO') {
    return new MemoryStoreIntegrityError(
      operation === 'forget' ? 'FORGET_PRIMARY_WRITE_UNCERTAIN' : operation === 'setAndSupersede' || operation === 'supersede' ? 'SUPERSESSION_COMMIT_UNCERTAIN' : 'MEMORY_STORE_UNREADABLE',
      `SQLite FTS5 store "${dbPath}" encountered storage failure (${code}): ${msg}`,
      {
        cause: err,
        outcome: operation === 'read' ? 'definite_failure' : 'uncertain',
        operation,
        recoveryGuidance: `Free disk space or resolve I/O errors on "${dbPath}". Do not delete the DB or -wal file; SQLite rolls back uncommitted transactions automatically on reopen.`
      }
    );
  }
  return new MemoryStoreIntegrityError(
    'MEMORY_STORE_UNREADABLE',
    `SQLite FTS5 store "${dbPath}" failed (${code || 'error'}): ${msg}`,
    {
      cause: err,
      outcome: operation === 'read' ? 'definite_failure' : 'uncertain',
      operation,
      recoveryGuidance: `Inspect "${dbPath}" integrity before modifying or deleting any file.`
    }
  );
}

function assertValidWriteRecord(record: Partial<MemoryRecord>): void {
  if (typeof record.id !== 'string' || !record.id.trim()) {
    throw new Error('Memory record id must be a non-empty string');
  }
  if (typeof record.content !== 'string') {
    throw new Error('Memory record content must be a string');
  }
  if (record.supersedes !== undefined && (typeof record.supersedes !== 'string' || !record.supersedes.trim())) {
    throw new Error(`Invalid supersedes on record "${record.id}": must be a non-empty string`);
  }
  if (record.supersedesIds !== undefined) {
    if (!Array.isArray(record.supersedesIds) || record.supersedesIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw new Error(`Invalid supersedesIds on record "${record.id}": must be an array of non-empty strings`);
    }
  }
  if (record.supersededBy !== undefined && (typeof record.supersededBy !== 'string' || !record.supersededBy.trim())) {
    throw new Error(`Invalid supersededBy on record "${record.id}": must be a non-empty string`);
  }
  if (record.invalidationReason !== undefined && typeof record.invalidationReason !== 'string') {
    throw new Error(`Invalid invalidationReason on record "${record.id}": must be a string`);
  }
}

export function initializeFtsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memories (
      rowid INTEGER PRIMARY KEY,
      id TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active','superseded','forgotten','archived')),
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      invalid_at TEXT,
      superseded_by TEXT,
      archived_at TEXT,
      archived_reason TEXT,
      payload_json TEXT NOT NULL,
      search_text TEXT NOT NULL,
      token_len INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
    CREATE INDEX IF NOT EXISTS idx_memories_timestamp ON memories(timestamp);
    CREATE INDEX IF NOT EXISTS idx_memories_dedupe ON memories(status, category, TRIM(content));
    CREATE TABLE IF NOT EXISTS tombstones (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK(status IN ('forgotten','superseded')),
      invalid_at TEXT NOT NULL,
      superseded_by TEXT
    );
    CREATE TABLE IF NOT EXISTS term_stats (
      term TEXT PRIMARY KEY,
      df INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      search_text,
      content='memories',
      content_rowid='rowid',
      tokenize='unicode61'
    );
    INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '${SCHEMA_VERSION}');
    INSERT OR IGNORE INTO meta(key, value) VALUES ('active_doc_count', '0');
    INSERT OR IGNORE INTO meta(key, value) VALUES ('total_token_len', '0');
    INSERT OR IGNORE INTO meta(key, value) VALUES ('mutation_seq', '0');
  `);
}

function uniqueTokensAndLen(rec: MemoryRecord): { searchText: string; tokenLen: number; uniqueTerms: string[] } {
  const toks = tokenizeSearchText(recordSearchText(rec));
  return {
    searchText: toks.join(' '),
    tokenLen: toks.length,
    uniqueTerms: [...new Set(toks)]
  };
}

/**
 * Inserts or updates a record in `memories`, `memories_fts`, `term_stats`, and `meta`.
 * Must be called inside an active transaction.
 */
export function upsertRecordTx(
  db: Database.Database,
  rec: MemoryRecord,
  options?: { allowResurrectTombstone?: boolean }
): void {
  const status = rec.status ?? 'active';
  const tomb = db.prepare('SELECT status, invalid_at, superseded_by FROM tombstones WHERE id = ?').get(rec.id) as
    | { status: 'forgotten' | 'superseded'; invalid_at: string; superseded_by: string | null }
    | undefined;

  if (tomb && !options?.allowResurrectTombstone) {
    if (tomb.status === 'forgotten' && status !== 'forgotten') {
      throw new Error(`Cannot modify terminally forgotten memory ID "${rec.id}"`);
    }
    if (tomb.status === 'superseded' && status === 'active') {
      throw new Error(`Cannot resurrect superseded memory ID "${rec.id}"`);
    }
  }

  const prev = db.prepare('SELECT rowid, status, search_text, token_len FROM memories WHERE id = ?').get(rec.id) as
    | { rowid: number; status: string; search_text: string; token_len: number }
    | undefined;

  const { searchText, tokenLen, uniqueTerms } = uniqueTokensAndLen(rec);
  const decDf = db.prepare('UPDATE term_stats SET df = df - 1 WHERE term = ?');
  const delDfZero = db.prepare('DELETE FROM term_stats WHERE term = ? AND df <= 0');
  const incDf = db.prepare('INSERT INTO term_stats(term, df) VALUES (?, 1) ON CONFLICT(term) DO UPDATE SET df = df + 1');
  const addMeta = db.prepare('UPDATE meta SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT) WHERE key = ?');

  // Remove old active contribution from FTS & corpus stats if previously active.
  if (prev) {
    if (prev.status === 'active') {
      db.prepare("INSERT INTO memories_fts(memories_fts, rowid, search_text) VALUES ('delete', ?, ?)").run(
        prev.rowid,
        prev.search_text
      );
      const prevUnique = new Set(prev.search_text ? prev.search_text.split(' ') : []);
      for (const term of prevUnique) {
        decDf.run(term);
        delDfZero.run(term);
      }
      addMeta.run(-1, 'active_doc_count');
      addMeta.run(-prev.token_len, 'total_token_len');
    }
    db.prepare(`
      UPDATE memories SET
        status = ?, category = ?, content = ?, timestamp = ?,
        invalid_at = ?, superseded_by = ?, archived_at = ?, archived_reason = ?,
        payload_json = ?, search_text = ?, token_len = ?
      WHERE rowid = ?
    `).run(
      status,
      rec.category,
      rec.content,
      rec.timestamp,
      rec.invalidAt ?? null,
      rec.supersededBy ?? null,
      rec.archivedAt ?? null,
      rec.archivedReason ?? null,
      JSON.stringify(rec),
      searchText,
      tokenLen,
      prev.rowid
    );
    if (status === 'active') {
      db.prepare('INSERT INTO memories_fts(rowid, search_text) VALUES (?, ?)').run(prev.rowid, searchText);
      for (const term of uniqueTerms) incDf.run(term);
      addMeta.run(1, 'active_doc_count');
      addMeta.run(tokenLen, 'total_token_len');
    }
  } else {
    const info = db.prepare(`
      INSERT INTO memories(
        id, status, category, content, timestamp,
        invalid_at, superseded_by, archived_at, archived_reason,
        payload_json, search_text, token_len
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rec.id,
      status,
      rec.category,
      rec.content,
      rec.timestamp,
      rec.invalidAt ?? null,
      rec.supersededBy ?? null,
      rec.archivedAt ?? null,
      rec.archivedReason ?? null,
      JSON.stringify(rec),
      searchText,
      tokenLen
    );
    const rowid = Number(info.lastInsertRowid);
    if (status === 'active') {
      db.prepare('INSERT INTO memories_fts(rowid, search_text) VALUES (?, ?)').run(rowid, searchText);
      for (const term of uniqueTerms) incDf.run(term);
      addMeta.run(1, 'active_doc_count');
      addMeta.run(tokenLen, 'total_token_len');
    }
  }

  if (status === 'forgotten' || status === 'superseded') {
    const invalidAt = rec.invalidAt ?? new Date().toISOString();
    if (status === 'forgotten') {
      db.prepare(
        "INSERT INTO tombstones(id, status, invalid_at, superseded_by) VALUES (?, 'forgotten', ?, NULL) ON CONFLICT(id) DO UPDATE SET status = 'forgotten', invalid_at = excluded.invalid_at, superseded_by = NULL"
      ).run(rec.id, invalidAt);
    } else {
      db.prepare(
        "INSERT INTO tombstones(id, status, invalid_at, superseded_by) VALUES (?, 'superseded', ?, ?) ON CONFLICT(id) DO UPDATE SET status = CASE WHEN tombstones.status = 'forgotten' THEN 'forgotten' ELSE 'superseded' END, invalid_at = excluded.invalid_at, superseded_by = CASE WHEN tombstones.status = 'forgotten' THEN NULL ELSE excluded.superseded_by END"
      ).run(rec.id, invalidAt, rec.supersededBy ?? null);
    }
  }

  addMeta.run(1, 'mutation_seq');
}

export class FtsStore {
  public readonly memoryDir: string;
  public readonly dbPath: string;
  private db: Database.Database | null = null;
  private openedFileId: string | null = null;
  private boundOwnershipId: string | null | undefined;
  private readonly createIfMissing: boolean;

  constructor(memoryDir: string, createIfMissing: boolean = true) {
    this.memoryDir = memoryDir;
    this.dbPath = path.join(memoryDir, FTS_DB_FILE);
    this.createIfMissing = createIfMissing;
    this.boundOwnershipId = captureBackendOwnershipId(memoryDir);
  }

  public getBackendKind(): 'fts5' {
    return 'fts5';
  }

  private fileIdentity(): string | null {
    try {
      const st = fs.statSync(this.dbPath);
      return `${st.dev}:${st.ino}`;
    } catch {
      return null;
    }
  }

  private assertOwnershipAndFile(
    db: Database.Database | null,
    operation: 'read' | 'forget' | 'supersede' | 'setAndSupersede' | 'recovery'
  ): void {
    const marker = assertBackendOwned(this.memoryDir, 'fts5', this.boundOwnershipId, operation);
    if (this.openedFileId !== null) {
      const curId = this.fileIdentity();
      if (curId === null || curId !== this.openedFileId) {
        this.close();
        throw new MemoryStoreIntegrityError(
          'STORAGE_BACKEND_STALE',
          `SQLite FTS5 database file "${this.dbPath}" was replaced or removed while open; refusing stale ${operation}.`,
          {
            outcome: 'definite_failure',
            operation,
            recoveryGuidance: 'Create a fresh TemporalMemoryEngine / restart the process to bind the authoritative store.'
          }
        );
      }
    }
    if (db && db.open) {
      const retired = db.prepare("SELECT value FROM meta WHERE key = 'backend_retired'").get() as { value: string } | undefined;
      if (retired) {
        this.close();
        throw new MemoryStoreIntegrityError(
          'STORAGE_BACKEND_STALE',
          `SQLite FTS5 database "${this.dbPath}" has been retired by migration (${retired.value}); refusing stale ${operation}.`,
          {
            outcome: 'definite_failure',
            operation,
            recoveryGuidance: 'Unset HYPERSABMEMORY_STORAGE and reopen on the authoritative JSON store.'
          }
        );
      }
      const dbOwner = db.prepare("SELECT value FROM meta WHERE key = 'ownership_id'").get() as { value: string } | undefined;
      const dbGenRow = db.prepare("SELECT value FROM meta WHERE key = 'ownership_generation'").get() as { value: string } | undefined;
      if (marker !== null) {
        if (!isValidOwnershipId(marker.ownershipId) || parsePositiveIntGeneration(marker.generation) === null) {
          this.close();
          throw new MemoryStoreIntegrityError(
            'MEMORY_STORE_UNREADABLE',
            `Storage backend marker in "${this.memoryDir}" has incomplete or invalid ownership identity (ownershipId/generation required).`,
            {
              outcome: 'definite_failure',
              operation,
              recoveryGuidance: 'Preserve all files and restore the matching storage-backend.json backup.'
            }
          );
        }
        if (!isValidOwnershipId(dbOwner?.value) || dbOwner.value !== marker.ownershipId) {
          this.close();
          throw new MemoryStoreIntegrityError(
            'MEMORY_STORE_UNREADABLE',
            `SQLite FTS5 ownership mismatch between marker (${marker.ownershipId}) and DB (${dbOwner?.value ?? 'missing'}). Refusing to trust potentially restored or stale database.`,
            {
              outcome: 'definite_failure',
              operation,
              recoveryGuidance: 'Preserve all files and restore the matching memories.db backup for the current storage-backend.json ownershipId/generation.'
            }
          );
        }
        const dbGen = parsePositiveIntGeneration(dbGenRow?.value);
        if (dbGen === null || dbGen !== marker.generation) {
          this.close();
          throw new MemoryStoreIntegrityError(
            'MEMORY_STORE_UNREADABLE',
            `SQLite FTS5 generation mismatch or missing metadata between marker (gen ${marker.generation}) and DB (${dbGenRow?.value ?? 'missing'}). Refusing to trust potentially restored or incomplete database.`,
            {
              outcome: 'definite_failure',
              operation,
              recoveryGuidance: 'Preserve all files and restore the matching memories.db backup for the current generation.'
            }
          );
        }
        if (this.boundOwnershipId === null) {
          this.boundOwnershipId = marker.ownershipId;
        }
      } else if (dbOwner !== undefined || dbGenRow !== undefined) {
        // Modern DB carrying ownership metadata without storage-backend.json must NEVER qualify as legacy.
        this.close();
        throw new MemoryStoreIntegrityError(
          'MEMORY_STORE_UNREADABLE',
          `SQLite FTS5 database "${this.dbPath}" carries partial or unmarked ownership metadata without storage-backend.json. Refusing to treat it as a legacy database or auto-repair ownership.`,
          {
            outcome: 'definite_failure',
            operation,
            recoveryGuidance: 'Preserve all files and restore the matching storage-backend.json backup.'
          }
        );
      }
    }
  }

  private openDb(writeMode: boolean): Database.Database {
    const operation: 'read' | 'setAndSupersede' = writeMode ? 'setAndSupersede' : 'read';
    if (this.db && this.db.open) {
      this.assertOwnershipAndFile(this.db, operation);
      return this.db;
    }

    const doBootstrapOrOpen = (): Database.Database => {
      assertBackendOwned(this.memoryDir, 'fts5', this.boundOwnershipId, operation);
      const existedBeforeOpen = fs.existsSync(this.dbPath);
      if (!existedBeforeOpen) {
        if (!writeMode && !this.createIfMissing) {
          throw new MemoryStoreIntegrityError(
            'MEMORY_STORE_UNREADABLE',
            `SQLite FTS5 store "${this.dbPath}" does not exist.`,
            { outcome: 'definite_failure', operation: 'read' }
          );
        }
        if (!writeMode && !fs.existsSync(this.memoryDir)) {
          throw new MemoryStoreIntegrityError(
            'MEMORY_STORE_UNREADABLE',
            `SQLite FTS5 directory "${this.memoryDir}" does not exist.`,
            { outcome: 'definite_failure', operation: 'read' }
          );
        }
        fs.mkdirSync(this.memoryDir, { recursive: true });
      }
      let db: Database.Database | undefined;
      try {
        const BetterSqlite3 = loadBetterSqlite3();
        // Verify identity on any EXISTING DB strictly read-only BEFORE running journal_mode/DDL,
        // so a refused/foreign/incomplete DB is never mutated by a single byte!
        if (existedBeforeOpen) {
          const probe = new BetterSqlite3(this.dbPath, { readonly: true, timeout: DEFAULT_BUSY_TIMEOUT_MS });
          try {
            const hasMeta = Boolean(probe.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get());
            const existingMarker = readBackendMarker(this.memoryDir);
            const retired = hasMeta
              ? (probe.prepare("SELECT value FROM meta WHERE key = 'backend_retired'").get() as { value: string } | undefined)
              : undefined;
            const dbOwner = hasMeta
              ? (probe.prepare("SELECT value FROM meta WHERE key = 'ownership_id'").get() as { value: string } | undefined)
              : undefined;
            const dbGenRow = hasMeta
              ? (probe.prepare("SELECT value FROM meta WHERE key = 'ownership_generation'").get() as { value: string } | undefined)
              : undefined;
            if (retired) {
              throw new MemoryStoreIntegrityError(
                'STORAGE_BACKEND_STALE',
                `SQLite FTS5 database "${this.dbPath}" has been retired by migration (${retired.value}); refusing stale ${operation}.`,
                { outcome: 'definite_failure', operation }
              );
            }
            if (existingMarker !== null) {
              if (!isValidOwnershipId(existingMarker.ownershipId) || parsePositiveIntGeneration(existingMarker.generation) === null) {
                throw new MemoryStoreIntegrityError(
                  'MEMORY_STORE_UNREADABLE',
                  `Storage backend marker in "${this.memoryDir}" has incomplete or invalid ownership identity.`,
                  { outcome: 'definite_failure', operation }
                );
              }
              if (!isValidOwnershipId(dbOwner?.value) || dbOwner.value !== existingMarker.ownershipId) {
                throw new MemoryStoreIntegrityError(
                  'MEMORY_STORE_UNREADABLE',
                  `SQLite FTS5 ownership mismatch between marker (${existingMarker.ownershipId}) and DB (${dbOwner?.value ?? 'missing'}). Refusing to trust potentially restored or stale database.`,
                  { outcome: 'definite_failure', operation, recoveryGuidance: 'Preserve all files and restore the matching memories.db backup for the current storage-backend.json ownershipId/generation.' }
                );
              }
              const dbGen = parsePositiveIntGeneration(dbGenRow?.value);
              if (dbGen === null || dbGen !== existingMarker.generation) {
                throw new MemoryStoreIntegrityError(
                  'MEMORY_STORE_UNREADABLE',
                  `SQLite FTS5 generation mismatch or missing metadata between marker (gen ${existingMarker.generation}) and DB (${dbGenRow?.value ?? 'missing'}). Refusing to trust potentially restored or incomplete database.`,
                  { outcome: 'definite_failure', operation, recoveryGuidance: 'Preserve all files and restore the matching memories.db backup for the current generation.' }
                );
              }
            } else if (dbOwner !== undefined || dbGenRow !== undefined) {
              throw new MemoryStoreIntegrityError(
                'MEMORY_STORE_UNREADABLE',
                `Existing SQLite FTS5 database "${this.dbPath}" carries partial or unmarked ownership metadata without storage-backend.json; refusing to treat it as a legacy database or auto-repair ownership.`,
                { outcome: 'definite_failure', operation }
              );
            }
          } finally {
            probe.close();
          }
        }

        db = new BetterSqlite3(this.dbPath, { timeout: DEFAULT_BUSY_TIMEOUT_MS });
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = FULL');
        db.pragma('foreign_keys = ON');
        db.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
        db.pragma(`cache_size = -${DEFAULT_CACHE_KB}`);
        db.pragma('temp_store = MEMORY');
        initializeFtsSchema(db);

        if (writeMode) {
          const existingMarker = readBackendMarker(this.memoryDir);
          if (!existingMarker) {
            const dbOwner = db.prepare("SELECT value FROM meta WHERE key = 'ownership_id'").get() as { value: string } | undefined;
            const dbGenRow = db.prepare("SELECT value FROM meta WHERE key = 'ownership_generation'").get() as { value: string } | undefined;
            const retiredRow = db.prepare("SELECT value FROM meta WHERE key = 'backend_retired'").get() as { value: string } | undefined;
            if (retiredRow) {
              throw new MemoryStoreIntegrityError(
                'STORAGE_BACKEND_STALE',
                `SQLite FTS5 database "${this.dbPath}" is retired (${retiredRow.value}) and cannot be re-adopted without a marker.`,
                { outcome: 'definite_failure', operation: 'setAndSupersede' }
              );
            }
            if (existedBeforeOpen) {
              if (dbOwner !== undefined || dbGenRow !== undefined) {
                throw new MemoryStoreIntegrityError(
                  'MEMORY_STORE_UNREADABLE',
                  `Existing SQLite FTS5 database "${this.dbPath}" carries ownership metadata without storage-backend.json; refusing to generate replacement ownership metadata.`,
                  { outcome: 'definite_failure', operation: 'setAndSupersede' }
                );
              }
            } else {
              const ownershipId = crypto.randomUUID();
              db.prepare("INSERT INTO meta(key, value) VALUES ('ownership_id', ?)").run(ownershipId);
              db.prepare("INSERT INTO meta(key, value) VALUES ('ownership_generation', '1')").run();
              writeBackendMarker(this.memoryDir, {
                schemaVersion: 1,
                backend: 'fts5',
                generation: 1,
                ownershipId,
                updatedAt: new Date().toISOString()
              });
              this.boundOwnershipId = ownershipId;
            }
          } else {
            this.boundOwnershipId = existingMarker.ownershipId;
          }
        }
        this.db = db;
        this.openedFileId = this.fileIdentity();
        this.assertOwnershipAndFile(db, operation);
        return db;
      } catch (err) {
        if (db?.open) {
          try { db.close(); } catch { /* ignore cleanup error */ }
        }
        this.db = null;
        this.openedFileId = null;
        throw mapSqliteError(err, this.dbPath, operation);
      }
    };

    // Serialize initial bootstrap (including the window between DB creation and marker write) via shared lock.
    if (writeMode && (!fs.existsSync(this.dbPath) || !fs.existsSync(getBackendMarkerPath(this.memoryDir)))) {
      fs.mkdirSync(this.memoryDir, { recursive: true });
      const lockPath = path.join(this.memoryDir, `${JSON_STORE_FILE}.lock`);
      return withFileLock(lockPath, () => doBootstrapOrOpen());
    }
    return doBootstrapOrOpen();
  }

  public close(): void {
    if (this.db && this.db.open) {
      this.db.close();
    }
    this.db = null;
    this.openedFileId = null;
  }

  private isAbsentOnRead(): boolean {
    assertBackendOwned(this.memoryDir, 'fts5', this.boundOwnershipId, 'read');
    if (this.openedFileId !== null && !fs.existsSync(this.dbPath)) {
      this.close();
      throw new MemoryStoreIntegrityError(
        'STORAGE_BACKEND_STALE',
        `SQLite FTS5 database "${this.dbPath}" was removed while open; refusing stale read.`,
        { outcome: 'definite_failure', operation: 'read' }
      );
    }
    return !fs.existsSync(this.dbPath) && (!this.db || !this.db.open);
  }

  private getMetaInt(db: Database.Database, key: string): number {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? Number(row.value) || 0 : 0;
  }

  private parseRow(payloadJson: string): MemoryRecord {
    return cloneMemoryRecord(JSON.parse(payloadJson) as MemoryRecord);
  }

  public get(id: string): MemoryRecord | undefined {
    if (this.isAbsentOnRead()) return undefined;
    try {
      const db = this.openDb(false);
      const row = db.prepare('SELECT payload_json FROM memories WHERE id = ?').get(id) as { payload_json: string } | undefined;
      return row ? this.parseRow(row.payload_json) : undefined;
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  public getByIds(ids: string[]): MemoryRecord[] {
    if (!ids.length || this.isAbsentOnRead()) return [];
    try {
      const db = this.openDb(false);
      const placeholders = ids.map(() => '?').join(',');
      const rows = db.prepare(`SELECT payload_json FROM memories WHERE id IN (${placeholders})`).all(...ids) as Array<{ payload_json: string }>;
      return rows.map((r) => this.parseRow(r.payload_json));
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  public getAll(): MemoryRecord[] {
    if (this.isAbsentOnRead()) return [];
    try {
      const db = this.openDb(false);
      const rows = db.prepare('SELECT payload_json FROM memories ORDER BY rowid ASC').all() as Array<{ payload_json: string }>;
      return rows.map((r) => this.parseRow(r.payload_json));
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  public getActive(): MemoryRecord[] {
    if (this.isAbsentOnRead()) return [];
    try {
      const db = this.openDb(false);
      const rows = db.prepare("SELECT payload_json FROM memories WHERE status = 'active' ORDER BY rowid ASC").all() as Array<{ payload_json: string }>;
      return rows.map((r) => this.parseRow(r.payload_json));
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  public getArchived(): MemoryRecord[] {
    if (this.isAbsentOnRead()) return [];
    try {
      const db = this.openDb(false);
      const rows = db.prepare("SELECT payload_json FROM memories WHERE status = 'archived' ORDER BY rowid ASC").all() as Array<{ payload_json: string }>;
      return rows.map((r) => this.parseRow(r.payload_json));
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  public getCounts(): { recorded: number; active: number; archived: number; superseded: number; forgotten: number } {
    if (this.isAbsentOnRead()) return { recorded: 0, active: 0, archived: 0, superseded: 0, forgotten: 0 };
    try {
      const db = this.openDb(false);
      const rows = db.prepare('SELECT status, COUNT(*) AS cnt FROM memories GROUP BY status').all() as Array<{ status: string; cnt: number }>;
      const counts = { recorded: 0, active: 0, archived: 0, superseded: 0, forgotten: 0 };
      for (const r of rows) {
        counts.recorded += r.cnt;
        if (r.status === 'active') counts.active = r.cnt;
        else if (r.status === 'archived') counts.archived = r.cnt;
        else if (r.status === 'superseded') counts.superseded = r.cnt;
        else if (r.status === 'forgotten') counts.forgotten = r.cnt;
      }
      return counts;
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  /** Fast O(1) snapshot check via SQLite mutation_seq metadata counter. */
  public getActiveSnapshot(prev?: ActiveMemorySnapshotToken): {
    reused: boolean;
    records: MemoryRecord[];
    token?: ActiveMemorySnapshotToken;
  } {
    if (this.isAbsentOnRead()) {
      const token: ActiveMemorySnapshotToken = { epoch: 0, storeSha256: 'sqlite:empty', tombstoneSha256: null };
      if (prev && prev.storeSha256 === token.storeSha256) {
        return { reused: true, records: [], token };
      }
      return { reused: false, records: [], token };
    }
    try {
      const db = this.openDb(false);
      const seq = this.getMetaInt(db, 'mutation_seq');
      const count = this.getMetaInt(db, 'active_doc_count');
      const totalLen = this.getMetaInt(db, 'total_token_len');
      const token: ActiveMemorySnapshotToken = {
        epoch: seq,
        storeSha256: `sqlite:${seq}:${count}:${totalLen}`,
        tombstoneSha256: null
      };
      if (prev && prev.epoch === token.epoch && prev.storeSha256 === token.storeSha256) {
        return { reused: true, records: [], token };
      }
      return { reused: false, records: this.getActive(), token };
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  /** Literal substring search (preserves CLI `list --query` semantics on active records). */
  public search(query: string): MemoryRecord[] {
    if (this.isAbsentOnRead()) return [];
    const q = query.toLowerCase();
    return this.getActive().filter(
      (record) =>
        record.content.toLowerCase().includes(q) ||
        record.category.toLowerCase().includes(q) ||
        record.tags?.some((t) => t.toLowerCase().includes(q))
    );
  }

  /** Corpus-level BM25 statistics maintained transactionally in SQLite. */
  public getCorpusStats(queryTerms: string[]): FtsCorpusStats {
    if (this.isAbsentOnRead()) {
      return { totalDocs: 0, totalLen: 0, avgLen: 0, docFreq: new Map() };
    }
    try {
      const db = this.openDb(false);
      const totalDocs = this.getMetaInt(db, 'active_doc_count');
      const totalLen = this.getMetaInt(db, 'total_token_len');
      const docFreq = new Map<string, number>();
      const unique = [...new Set(queryTerms.filter(Boolean))];
      if (unique.length > 0) {
        const placeholders = unique.map(() => '?').join(',');
        const rows = db.prepare(`SELECT term, df FROM term_stats WHERE term IN (${placeholders})`).all(...unique) as Array<{ term: string; df: number }>;
        for (const r of rows) docFreq.set(r.term, r.df);
      }
      return {
        totalDocs,
        totalLen,
        avgLen: totalDocs > 0 ? totalLen / totalDocs : 0,
        docFreq
      };
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  /**
   * Efficient partial candidate fetch using normalized FTS5 index + true corpus DF.
   * Always filters `m.status = 'active'` and verifies against `tombstones` so zero
   * forgotten/superseded/archived records can leak.
   */
  public searchCandidates(rawQuery: string, limit: number = 200): FtsCandidateResult {
    const queryTerms = [...new Set(tokenizeSearchText(rawQuery).filter((t) => t.length > 2))];
    if (this.isAbsentOnRead()) {
      return { records: [], stats: { totalDocs: 0, totalLen: 0, avgLen: 0, docFreq: new Map() } };
    }
    try {
      const db = this.openDb(false);
      const stats = this.getCorpusStats(queryTerms);
      if (queryTerms.length === 0) {
        const qLike = `%${rawQuery.trim().toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
        const rows = db.prepare(`
          SELECT m.payload_json FROM memories m
          LEFT JOIN tombstones t ON t.id = m.id
          WHERE m.status = 'active' AND t.id IS NULL AND LOWER(m.content) LIKE ? ESCAPE '\\'
          ORDER BY m.rowid ASC LIMIT ?
        `).all(qLike, Math.max(1, Math.min(limit, 500))) as Array<{ payload_json: string }>;
        return { records: rows.map((r) => this.parseRow(r.payload_json)), stats };
      }

      const ftsExpr = queryTerms
        .slice(0, 40)
        .map((t) => `"${t.replace(/"/g, '""')}"`)
        .join(' OR ');
      const cap = Math.max(1, Math.min(limit, 500));
      const candCap = cap + 40;
      const rows = db.prepare(`
        SELECT m.payload_json
        FROM (
          SELECT rowid, bm25(memories_fts) AS score
          FROM memories_fts
          WHERE memories_fts MATCH ?
          ORDER BY score, rowid ASC
          LIMIT ?
        ) cand
        JOIN memories m ON m.rowid = cand.rowid
        LEFT JOIN tombstones t ON t.id = m.id
        WHERE m.status = 'active' AND t.id IS NULL
        ORDER BY cand.score, cand.rowid ASC
        LIMIT ?
      `).all(ftsExpr, candCap, cap) as Array<{ payload_json: string }>;

      return { records: rows.map((r) => this.parseRow(r.payload_json)), stats };
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  public getNormalizedPreview(text: string): string {
    return buildFtsNormalizedText(text);
  }

  public saveStore(): void {
    // SQLite WAL commits synchronously on every write; explicit checkpoint keeps WAL bounded.
    if (this.isAbsentOnRead()) return;
    try {
      const db = this.openDb(true);
      db.pragma('wal_checkpoint(PASSIVE)');
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  public set(record: Omit<MemoryRecord, 'timestamp'> & { timestamp?: string }): MemoryRecord {
    assertValidWriteRecord(record);
    try {
      const db = this.openDb(true);
      const tx = db.transaction((rec: MemoryRecord) => {
        this.assertOwnershipAndFile(db, 'setAndSupersede');
        upsertRecordTx(db, rec);
        return rec;
      });
      const full: MemoryRecord = cloneMemoryRecord({
        ...record,
        status: record.status ?? 'active',
        timestamp: record.timestamp ?? new Date().toISOString()
      });
      return cloneMemoryRecord(tx.immediate(full));
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'setAndSupersede');
    }
  }

  public setAndSupersede(
    record: Omit<MemoryRecord, 'timestamp'> & { timestamp?: string },
    shouldSupersede: (existing: MemoryRecord, incoming: MemoryRecord) => boolean,
    options?: { explicitSupersedeIds?: string[]; invalidationReason?: string }
  ): MemoryRecord {
    assertValidWriteRecord(record);
    try {
      const db = this.openDb(true);
      const tx = db.transaction(() => {
        this.assertOwnershipAndFile(db, 'setAndSupersede');
        const rawExplicit = options?.explicitSupersedeIds ?? record.supersedesIds;
        const incomingRow = db.prepare('SELECT payload_json, status FROM memories WHERE id = ?').get(record.id) as
          | { payload_json: string; status: string }
          | undefined;
        const incomingTomb = db.prepare('SELECT status FROM tombstones WHERE id = ?').get(record.id) as { status: string } | undefined;
        const incomingIsTerminal =
          record.status === 'forgotten' ||
          record.status === 'superseded' ||
          incomingRow?.status === 'forgotten' ||
          incomingRow?.status === 'superseded' ||
          incomingTomb !== undefined;

        const dedupedExplicitIds: string[] = [];
        if (rawExplicit?.length) {
          if (incomingIsTerminal) {
            throw new Error(`Cannot supersede active memory records with terminal successor "${record.id}"`);
          }
          const seen = new Set<string>();
          for (const rawId of rawExplicit) {
            if (typeof rawId !== 'string' || !rawId.trim()) {
              throw new Error('supersedesIds entries must be non-empty strings');
            }
            const targetId = rawId.trim();
            if (targetId === record.id) {
              throw new Error(`Memory record "${record.id}" cannot supersede itself`);
            }
            if (seen.has(targetId)) continue;
            seen.add(targetId);
            const targetRow = db.prepare('SELECT payload_json, status FROM memories WHERE id = ?').get(targetId) as
              | { payload_json: string; status: string }
              | undefined;
            if (!targetRow) {
              throw new Error(`Cannot supersede non-existent memory ID "${targetId}"`);
            }
            const target = this.parseRow(targetRow.payload_json);
            if (target.status === 'forgotten') {
              throw new Error(`Cannot supersede forgotten memory ID "${targetId}"`);
            }
            if (target.status === 'superseded') {
              const byTag = target.tags?.find((t) => t.startsWith('superseded-by:'))?.slice('superseded-by:'.length);
              const priorBy = target.supersededBy ?? byTag;
              throw new Error(
                `Memory ID "${targetId}" is already superseded${priorBy ? ` by "${priorBy}"` : ''}; supersede the active replacement instead`
              );
            }
            dedupedExplicitIds.push(targetId);
          }
        }

        const explicitSet = new Set(dedupedExplicitIds);
        const explicitMode = explicitSet.size > 0;
        const reason = options?.invalidationReason?.trim() ?? record.invalidationReason?.trim();
        const incoming: MemoryRecord = cloneMemoryRecord({
          ...record,
          ...(dedupedExplicitIds.length > 0
            ? { supersedes: dedupedExplicitIds[0], supersedesIds: dedupedExplicitIds }
            : {}),
          status: record.status ?? 'active',
          timestamp: record.timestamp ?? new Date().toISOString()
        });

        const invalidAt = new Date().toISOString();
        const toSupersede: MemoryRecord[] = [];
        if (!incomingIsTerminal) {
          if (explicitMode) {
            const placeholders = dedupedExplicitIds.map(() => '?').join(',');
            const rows = db.prepare(`SELECT payload_json FROM memories WHERE id IN (${placeholders}) AND status IN ('active','archived')`).all(...dedupedExplicitIds) as Array<{ payload_json: string }>;
            for (const r of rows) toSupersede.push(this.parseRow(r.payload_json));
          } else {
            // Restrict auto-supersession scan to same category & exact trimmed content via SQLite index.
            const rows = db.prepare("SELECT payload_json FROM memories WHERE status = 'active' AND category = ? AND TRIM(content) = TRIM(?) AND id != ?").all(incoming.category, incoming.content, incoming.id) as Array<{ payload_json: string }>;
            for (const r of rows) {
              const existing = this.parseRow(r.payload_json);
              if (shouldSupersede(existing, incoming)) toSupersede.push(existing);
            }
          }
        }

        upsertRecordTx(db, incoming);
        for (const existing of toSupersede) {
          const supersededByTag = `superseded-by:${incoming.id}`;
          const nextTags = existing.tags?.includes(supersededByTag)
            ? [...existing.tags]
            : [...(existing.tags ?? []), supersededByTag];
          upsertRecordTx(db, {
            ...existing,
            status: 'superseded',
            invalidAt,
            supersededBy: incoming.id,
            ...(reason ? { invalidationReason: reason } : {}),
            tags: nextTags
          });
        }
        return incoming;
      });
      return cloneMemoryRecord(tx.immediate());
    } catch (err) {
      if (err instanceof Error && (err.message.startsWith('Cannot supersede') || err.message.startsWith('Memory ID') || err.message.startsWith('Memory record'))) {
        throw err;
      }
      throw mapSqliteError(err, this.dbPath, 'setAndSupersede');
    }
  }

  public forget(id: string): MemoryRecord | undefined {
    if (this.isAbsentOnRead()) return undefined;
    try {
      const db = this.openDb(true);
      const tx = db.transaction(() => {
        this.assertOwnershipAndFile(db, 'forget');
        const row = db.prepare('SELECT payload_json FROM memories WHERE id = ?').get(id) as { payload_json: string } | undefined;
        if (!row) return undefined;
        const existing = this.parseRow(row.payload_json);
        const invalidAt = existing.status === 'forgotten' && existing.invalidAt
          ? existing.invalidAt
          : new Date().toISOString();
        const forgotten: MemoryRecord = { ...existing, status: 'forgotten', invalidAt };
        upsertRecordTx(db, forgotten);
        return forgotten;
      });
      const result = tx.immediate();
      return result ? cloneMemoryRecord(result) : undefined;
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'forget');
    }
  }

  public supersede(id: string, successorId: string, reason?: string): MemoryRecord | undefined {
    if (this.isAbsentOnRead()) return undefined;
    try {
      const db = this.openDb(true);
      const tx = db.transaction(() => {
        this.assertOwnershipAndFile(db, 'supersede');
        const row = db.prepare('SELECT payload_json FROM memories WHERE id = ?').get(id) as { payload_json: string } | undefined;
        if (!row) return undefined;
        const existing = this.parseRow(row.payload_json);
        if (existing.status === 'forgotten') {
          return existing;
        }
        const invalidAt = new Date().toISOString();
        const supersededByTag = `superseded-by:${successorId}`;
        const trimmedReason = reason?.trim();
        const updated: MemoryRecord = {
          ...existing,
          status: 'superseded',
          invalidAt,
          supersededBy: successorId,
          ...(trimmedReason ? { invalidationReason: trimmedReason } : {}),
          tags: existing.tags?.includes(supersededByTag) ? [...existing.tags] : [...(existing.tags ?? []), supersededByTag]
        };
        upsertRecordTx(db, updated);
        return updated;
      });
      const result = tx.immediate();
      return result ? cloneMemoryRecord(result) : undefined;
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'supersede');
    }
  }

  /** Reversibly archives an active record (never deletes; never touches forgotten/superseded). */
  public archive(id: string, reason?: string): MemoryRecord | undefined {
    if (this.isAbsentOnRead()) return undefined;
    try {
      const db = this.openDb(true);
      const tx = db.transaction(() => {
        this.assertOwnershipAndFile(db, 'setAndSupersede');
        const row = db.prepare('SELECT payload_json FROM memories WHERE id = ?').get(id) as { payload_json: string } | undefined;
        if (!row) return undefined;
        const existing = this.parseRow(row.payload_json);
        if (existing.status === 'forgotten' || existing.status === 'superseded') {
          throw new Error(`Cannot archive ${existing.status} memory ID "${id}"`);
        }
        if (existing.status === 'archived') return existing;
        const updated: MemoryRecord = {
          ...existing,
          status: 'archived',
          archivedAt: new Date().toISOString(),
          ...(reason?.trim() ? { archivedReason: reason.trim() } : {})
        };
        upsertRecordTx(db, updated);
        return updated;
      });
      const result = tx.immediate();
      return result ? cloneMemoryRecord(result) : undefined;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Cannot archive')) throw err;
      throw mapSqliteError(err, this.dbPath, 'setAndSupersede');
    }
  }

  /** Restores an archived record back to active (never resurrects forgotten or superseded). */
  public unarchive(id: string): MemoryRecord | undefined {
    if (this.isAbsentOnRead()) return undefined;
    try {
      const db = this.openDb(true);
      const tx = db.transaction(() => {
        this.assertOwnershipAndFile(db, 'setAndSupersede');
        const row = db.prepare('SELECT payload_json FROM memories WHERE id = ?').get(id) as { payload_json: string } | undefined;
        if (!row) return undefined;
        const existing = this.parseRow(row.payload_json);
        if (existing.status === 'forgotten' || existing.status === 'superseded') {
          throw new Error(`Cannot unarchive ${existing.status} memory ID "${id}"`);
        }
        if ((existing.status ?? 'active') === 'active') return existing;
        const { archivedAt: _a, archivedReason: _r, ...rest } = existing;
        const restored: MemoryRecord = { ...rest, status: 'active' };
        upsertRecordTx(db, restored);
        return restored;
      });
      const result = tx.immediate();
      return result ? cloneMemoryRecord(result) : undefined;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Cannot unarchive')) throw err;
      throw mapSqliteError(err, this.dbPath, 'setAndSupersede');
    }
  }

  public getTombstones(): DurableTombstone[] {
    if (this.isAbsentOnRead()) return [];
    try {
      const db = this.openDb(false);
      const rows = db.prepare('SELECT id, status, invalid_at, superseded_by FROM tombstones ORDER BY id ASC').all() as Array<{
        id: string;
        status: 'forgotten' | 'superseded';
        invalid_at: string;
        superseded_by: string | null;
      }>;
      return rows.map((r) => ({
        id: r.id,
        status: r.status,
        invalidAt: r.invalid_at,
        ...(r.superseded_by ? { supersededBy: r.superseded_by } : {})
      }));
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  public inspectHealth(): {
    records: MemoryRecord[];
    primaryPresent: boolean;
    primaryValid: boolean;
    storageState: MemoryStoreStateClassification;
    recoveredFrom?: string;
  } {
    if (this.isAbsentOnRead()) {
      return {
        records: [],
        primaryPresent: false,
        primaryValid: true,
        storageState: 'uninitialized'
      };
    }
    try {
      const db = this.openDb(false);
      const check = db.pragma('integrity_check', { simple: true });
      if (check !== 'ok') {
        throw new MemoryStoreIntegrityError(
          'MEMORY_STORE_UNREADABLE',
          `SQLite FTS5 integrity check failed on "${this.dbPath}": ${String(check)}`,
          { outcome: 'definite_failure', operation: 'read' }
        );
      }
      return {
        records: this.getAll(),
        primaryPresent: true,
        primaryValid: true,
        storageState: 'valid_primary'
      };
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }

  public clear(): void {
    if (this.isAbsentOnRead()) return;
    try {
      const db = this.openDb(true);
      db.transaction(() => {
        this.assertOwnershipAndFile(db, 'recovery');
        db.exec(`
          DELETE FROM memories;
          DELETE FROM term_stats;
          DELETE FROM tombstones;
          INSERT INTO memories_fts(memories_fts) VALUES ('delete-all');
          UPDATE meta SET value = '0' WHERE key IN ('active_doc_count', 'total_token_len');
          UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'mutation_seq';
        `);
      }).immediate();
    } catch (err) {
      throw mapSqliteError(err, this.dbPath, 'read');
    }
  }
}

export function hasFtsStoreArtifacts(memoryDir: string): boolean {
  return (
    fs.existsSync(path.join(memoryDir, FTS_DB_FILE)) ||
    fs.existsSync(path.join(memoryDir, `${FTS_DB_FILE}-wal`)) ||
    fs.existsSync(path.join(memoryDir, `${FTS_DB_FILE}-shm`))
  );
}
