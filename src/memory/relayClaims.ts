/**
 * HyperSABMemory — Narrow Local SQLite WAL Reservation Store (Phase 3 / Pillar 3)
 *
 * Separate, permission-restricted, per-mission coordination database stored
 * OUTSIDE tracked repository trees. Does NOT change taskLedger.ts, sqliteStore.ts,
 * or swarmMesh.ts storage authority.
 *
 * Guarantees & invariants:
 *   - Unopened until a bound collaborative event occurs (0 cost on idle).
 *   - Explicit shared mission membership required (random missionId + verified members).
 *   - Staged publication (ported from donor a208014): initialize -> close -> fsync -> atomic linkSync.
 *   - WAL + synchronous=FULL, local FS only, 5 ms busy_timeout, 1 retry inside 15 ms budget.
 *   - All-or-none sorted path acquisition in a short BEGIN IMMEDIATE transaction.
 *   - Monotone fencing generation across release, expiry, and takeover.
 *   - Compare-and-swap (CAS) renewal/release: expired workers cannot release successor claims.
 *   - Zero raw diffs, secrets, stderr, or prompts stored.
 *   - Fails safe to `unavailable` / `deferred` on corruption, contention, or error.
 */

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalPath, normalizePathKey } from '../harness/gitWorktree.js';
import { resolvePrivateStateRoot } from '../harness/managedFiles.js';
import { redactDiagnosticCode } from '../hooks/relayLifecycle.js';

export const RELAY_CLAIMS_SCHEMA_VERSION = 1;
export const DEFAULT_CLAIM_LEASE_MS = 60_000;
export const CLAIM_BUSY_TIMEOUT_MS = 5;
export const CLAIM_COORDINATION_BUDGET_MS = 15;

export interface MissionMembership {
  repoId: string;
  missionId: string;
  members: string[];
  stateRootOverride?: string;
}

export interface AcquireClaimInput {
  scope?: string;
  paths: string[];
  owner: string;
  worktreeRoot: string;
  baseSha256ByPath?: Record<string, string>;
  taskRevision?: number;
  leaseMs?: number;
  exclusiveCrossWorktree?: boolean;
}

export interface ClaimRecord {
  scope: string;
  pathKey: string;
  owner: string;
  worktreeRoot: string;
  generation: number;
  baseSha256: string;
  taskRevision: number;
  expiresAt: number;
  state: 'active';
}

export type AcquireClaimResult =
  | {
      status: 'acquired';
      claims: ClaimRecord[];
      warnings: string[];
      elapsedMs: number;
    }
  | {
      status: 'conflict' | 'deferred' | 'unavailable';
      reason: string;
      conflictingPath?: string;
      holderOwner?: string;
      holderWorktree?: string;
      holderGeneration?: number;
      elapsedMs: number;
    };

export interface CasClaimResult {
  status: 'ok' | 'stale_generation' | 'unavailable';
  reason?: string;
  claim?: ClaimRecord;
}

export interface RecordedClaimEvent {
  eventId: string;
  missionId: string;
  actor: string;
  seq: number;
  kind: string;
  taskId: string;
  revision: number;
  evidenceDigest: string;
  expiresAt: number;
}

export function isLikelyNetworkFilesystemPath(targetPath: string): boolean {
  if (process.platform === 'win32') {
    if (targetPath.startsWith('\\\\') && !targetPath.startsWith('\\\\?\\')) return true;
  }
  return /^\/\/[^/]+\//.test(targetPath);
}

function validateSafeId(value: string, label: string): void {
  if (!/^[a-zA-Z0-9_-]{4,80}$/.test(value)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
}

function cleanupStaging(staging: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      fs.rmSync(staging + suffix, { force: true });
    } catch {
      // Best-effort staging cleanup
    }
  }
}

function initializeSchema(db: Database.Database, repoId: string, missionId: string, nowMs: number): void {
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.exec(`
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE claims (
      scope TEXT NOT NULL,
      pathKey TEXT NOT NULL,
      owner TEXT NOT NULL,
      worktreeRoot TEXT NOT NULL,
      generation INTEGER NOT NULL,
      baseSha256 TEXT NOT NULL,
      taskRevision INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL,
      state TEXT NOT NULL,
      PRIMARY KEY (scope, pathKey)
    );
    CREATE TABLE events (
      eventId TEXT PRIMARY KEY,
      missionId TEXT NOT NULL,
      actor TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      taskId TEXT NOT NULL,
      revision INTEGER NOT NULL,
      evidenceDigest TEXT NOT NULL,
      expiresAt INTEGER NOT NULL
    );
    CREATE TABLE rejections (
      executionDigest TEXT PRIMARY KEY,
      missionId TEXT NOT NULL,
      diagnosticCode TEXT NOT NULL,
      basis TEXT NOT NULL,
      recordedAt INTEGER NOT NULL
    );
    CREATE TABLE sequences (
      name TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );
  `);
  const insMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
  insMeta.run('schemaVersion', String(RELAY_CLAIMS_SCHEMA_VERSION));
  insMeta.run('repoId', repoId);
  insMeta.run('missionId', missionId);
  insMeta.run('createdAt', String(nowMs));
  db.prepare('INSERT INTO sequences (name, value) VALUES (?, ?)').run('generation', 0);
}

function verifyDatabaseMetadata(db: Database.Database, repoId: string, missionId: string): void {
  const rows = db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>;
  const map = new Map(rows.map(r => [r.key, r.value]));
  if (map.get('schemaVersion') !== String(RELAY_CLAIMS_SCHEMA_VERSION)) {
    throw new Error('Incompatible claims schemaVersion');
  }
  if (map.get('repoId') !== repoId || map.get('missionId') !== missionId) {
    throw new Error('Mission identity mismatch in claims database');
  }
  const seq = db.prepare('SELECT value FROM sequences WHERE name = ?').get('generation') as { value?: number } | undefined;
  if (!seq || !Number.isInteger(seq.value)) {
    throw new Error('Missing monotone generation sequence');
  }
}

export function resolveClaimsDbPath(membership: MissionMembership): string {
  validateSafeId(membership.repoId, 'repoId');
  validateSafeId(membership.missionId, 'missionId');
  const root = resolvePrivateStateRoot(membership.stateRootOverride);
  const bucket = createHash('sha256').update(`${membership.repoId}\0${membership.missionId}`).digest('hex').slice(0, 24);
  return path.join(root, 'missions', bucket, 'claims.sqlite');
}

/**
 * Staged publication (donor a208014 pattern):
 * creates and initializes a complete SQLite DB in a same-directory staging file,
 * closes + fsyncs it, then publishes atomically via `fs.linkSync`.
 */
export function publishClaimsStaging(staging: string, target: string): boolean {
  try {
    fs.linkSync(staging, target);
    if (process.platform !== 'win32') {
      try {
        const fd = fs.openSync(path.dirname(target), 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      } catch {
        // Best-effort dir sync after linkSync
      }
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
    throw err;
  }
}

export class RelayClaimsStore {
  private readonly membership: MissionMembership;
  private readonly memberSet: Set<string>;
  private readonly dbPath: string;
  private readonly now: () => number;
  private db: Database.Database | null = null;

  constructor(membership: MissionMembership, options: { now?: () => number } = {}) {
    validateSafeId(membership.repoId, 'repoId');
    validateSafeId(membership.missionId, 'missionId');
    if (!Array.isArray(membership.members) || membership.members.length === 0) {
      throw new Error('Explicit shared mission membership is required.');
    }
    this.membership = { ...membership, members: [...membership.members] };
    this.memberSet = new Set(membership.members);
    this.dbPath = resolveClaimsDbPath(membership);
    this.now = options.now ?? (() => Date.now());
    // ZERO-TAX IDLE: database stays unopened until a bound collaborative event!
  }

  public isOpen(): boolean {
    return this.db !== null;
  }

  public getDatabasePath(): string {
    return this.dbPath;
  }

  public close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Best-effort close
      }
      this.db = null;
    }
  }

  private assertAuthorizedMember(actor: string): void {
    if (!this.memberSet.has(actor)) {
      throw new Error(`Unauthorized mission member: ${actor}`);
    }
  }

  private ensureOpen(): Database.Database {
    if (this.db) return this.db;
    if (isLikelyNetworkFilesystemPath(this.dbPath)) {
      throw new Error('SQLite WAL claims store requires a local filesystem.');
    }
    const dir = path.dirname(this.dbPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    if (!fs.existsSync(this.dbPath)) {
      const staging = `${this.dbPath}.staging-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        const sdb = new Database(staging, { timeout: CLAIM_BUSY_TIMEOUT_MS });
        try {
          initializeSchema(sdb, this.membership.repoId, this.membership.missionId, this.now());
          sdb.pragma('wal_checkpoint(TRUNCATE)');
        } finally {
          sdb.close();
        }
        const fd = fs.openSync(staging, 'r+');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        // chmod best effort on POSIX
        try { fs.chmodSync(staging, 0o600); } catch {}
        publishClaimsStaging(staging, this.dbPath);
      } finally {
        cleanupStaging(staging);
      }
    }

    const db = new Database(this.dbPath, { timeout: CLAIM_BUSY_TIMEOUT_MS, fileMustExist: true });
    try {
      const mode = String(db.pragma('journal_mode', { simple: true }) ?? '').toLowerCase();
      if (mode !== 'wal') {
        throw new Error(`Expected WAL journal mode, got ${mode}`);
      }
      db.pragma('synchronous = FULL');
      db.pragma(`busy_timeout = ${CLAIM_BUSY_TIMEOUT_MS}`);
      verifyDatabaseMetadata(db, this.membership.repoId, this.membership.missionId);
      this.db = db;
      return db;
    } catch (err) {
      try { db.close(); } catch {}
      throw err;
    }
  }

  private runWithBudget<T>(fn: (db: Database.Database) => T): { ok: true; value: T; elapsedMs: number } | { ok: false; reason: string; elapsedMs: number } {
    const started = performance.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && performance.now() - started >= CLAIM_COORDINATION_BUDGET_MS) {
        return { ok: false, reason: 'coordination budget exhausted (15 ms)', elapsedMs: performance.now() - started };
      }
      try {
        const db = this.ensureOpen();
        const value = fn(db);
        return { ok: true, value, elapsedMs: performance.now() - started };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = (err as { code?: string })?.code ?? '';
        const isBusy = code === 'SQLITE_BUSY' || /database is locked|SQLITE_BUSY/i.test(msg);
        if (isBusy && attempt === 0 && performance.now() - started < CLAIM_COORDINATION_BUDGET_MS) {
          continue;
        }
        return { ok: false, reason: msg, elapsedMs: performance.now() - started };
      }
    }
    return { ok: false, reason: 'coordination unavailable', elapsedMs: performance.now() - started };
  }

  /**
   * Acquires sorted target paths all-or-none inside one short BEGIN IMMEDIATE
   * transaction committed BEFORE model/tool work.
   */
  public acquire(input: AcquireClaimInput): AcquireClaimResult {
    const started = performance.now();
    try {
      this.assertAuthorizedMember(input.owner);
    } catch (err) {
      return { status: 'unavailable', reason: (err as Error).message, elapsedMs: performance.now() - started };
    }

    const scope = input.scope ?? 'default';
    const leaseMs = Math.max(100, Math.min(input.leaseMs ?? DEFAULT_CLAIM_LEASE_MS, 10 * 60_000));
    const normWorktree = process.platform === 'win32'
      ? canonicalPath(input.worktreeRoot).toLowerCase()
      : canonicalPath(input.worktreeRoot);
    const sortedKeys = [...new Set(input.paths.map(normalizePathKey))].filter(Boolean).sort();
    if (sortedKeys.length === 0) {
      return { status: 'unavailable', reason: 'no target paths provided', elapsedMs: performance.now() - started };
    }
    const baseByKey = new Map<string, string>();
    for (const [rawPath, sha] of Object.entries(input.baseSha256ByPath ?? {})) {
      baseByKey.set(normalizePathKey(rawPath), sha);
    }

    const res = this.runWithBudget(db => {
      const nowMs = this.now();
      const expiresAt = nowMs + leaseMs;
      const warnings: string[] = [];

      const tx = db.transaction((): AcquireClaimResult => {
        const selectStmt = db.prepare(
          'SELECT scope, pathKey, owner, worktreeRoot, generation, baseSha256, taskRevision, expiresAt, state FROM claims WHERE scope = ? AND pathKey = ?'
        );
        const seqRow = db.prepare('SELECT value FROM sequences WHERE name = ?').get('generation') as { value: number };
        let nextGen = seqRow.value;

        for (const pathKey of sortedKeys) {
          const existing = selectStmt.get(scope, pathKey) as ClaimRecord | undefined;
          if (!existing || existing.expiresAt <= nowMs) continue;
          if (existing.owner === input.owner) continue;

          const sameTree = existing.worktreeRoot === normWorktree;
          if (sameTree || input.exclusiveCrossWorktree === true) {
            return {
              status: 'conflict',
              reason: sameTree
                ? `Path ${pathKey} is actively reserved by ${existing.owner} (gen ${existing.generation}) in this worktree.`
                : `Path ${pathKey} is exclusively reserved by ${existing.owner} (gen ${existing.generation}) in another worktree.`,
              conflictingPath: pathKey,
              holderOwner: existing.owner,
              holderWorktree: existing.worktreeRoot,
              holderGeneration: existing.generation,
              elapsedMs: 0
            };
          }
          // Cross-worktree logical overlap in shared mission -> warn without blocking independent worktree edit.
          warnings.push(`CROSS_WORKTREE_OVERLAP:${pathKey}:${existing.owner}`);
        }

        const upsertStmt = db.prepare(`
          INSERT INTO claims (scope, pathKey, owner, worktreeRoot, generation, baseSha256, taskRevision, expiresAt, state)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')
          ON CONFLICT(scope, pathKey) DO UPDATE SET
            owner = excluded.owner,
            worktreeRoot = excluded.worktreeRoot,
            generation = excluded.generation,
            baseSha256 = excluded.baseSha256,
            taskRevision = excluded.taskRevision,
            expiresAt = excluded.expiresAt,
            state = excluded.state
        `);

        const acquired: ClaimRecord[] = [];
        for (const pathKey of sortedKeys) {
          const existing = selectStmt.get(scope, pathKey) as ClaimRecord | undefined;
          // Reuse generation only for same unexpired owner; increment monotonically on new/takeover!
          const isSameActive = existing && existing.owner === input.owner && existing.expiresAt > nowMs;
          const gen = isSameActive ? existing.generation : ++nextGen;
          const baseSha = baseByKey.get(pathKey) ?? existing?.baseSha256 ?? '';
          const rec: ClaimRecord = {
            scope,
            pathKey,
            owner: input.owner,
            worktreeRoot: normWorktree,
            generation: gen,
            baseSha256: baseSha,
            taskRevision: input.taskRevision ?? 1,
            expiresAt,
            state: 'active'
          };
          upsertStmt.run(rec.scope, rec.pathKey, rec.owner, rec.worktreeRoot, rec.generation, rec.baseSha256, rec.taskRevision, rec.expiresAt);
          acquired.push(rec);
        }
        db.prepare('UPDATE sequences SET value = ? WHERE name = ?').run(nextGen, 'generation');
        return { status: 'acquired', claims: acquired, warnings, elapsedMs: 0 };
      });

      return tx.immediate();
    });

    if (!res.ok) {
      return { status: 'unavailable', reason: res.reason, elapsedMs: res.elapsedMs };
    }
    return { ...res.value, elapsedMs: res.elapsedMs };
  }

  /** Compare-and-swap renewal: fails closed if owner or generation no longer matches. */
  public renew(scope: string, rawPath: string, owner: string, generation: number, leaseMs = DEFAULT_CLAIM_LEASE_MS): CasClaimResult {
    try { this.assertAuthorizedMember(owner); } catch (err) { return { status: 'unavailable', reason: (err as Error).message }; }
    const pathKey = normalizePathKey(rawPath);
    const res = this.runWithBudget(db => {
      const tx = db.transaction((): CasClaimResult => {
        const nowMs = this.now();
        const existing = db.prepare(
          'SELECT scope, pathKey, owner, worktreeRoot, generation, baseSha256, taskRevision, expiresAt, state FROM claims WHERE scope = ? AND pathKey = ?'
        ).get(scope, pathKey) as ClaimRecord | undefined;
        if (!existing || existing.owner !== owner || existing.generation !== generation || existing.expiresAt <= nowMs) {
          return { status: 'stale_generation', reason: 'Claim expired or superseded by a newer generation.' };
        }
        const nextExp = nowMs + Math.max(100, Math.min(leaseMs, 10 * 60_000));
        db.prepare('UPDATE claims SET expiresAt = ? WHERE scope = ? AND pathKey = ? AND owner = ? AND generation = ?')
          .run(nextExp, scope, pathKey, owner, generation);
        return { status: 'ok', claim: { ...existing, expiresAt: nextExp } };
      });
      return tx.immediate();
    });
    return res.ok ? res.value : { status: 'unavailable', reason: res.reason };
  }

  /** Compare-and-swap release: an expired worker can NEVER release its successor's claim. */
  public release(scope: string, rawPath: string, owner: string, generation: number): CasClaimResult {
    try { this.assertAuthorizedMember(owner); } catch (err) { return { status: 'unavailable', reason: (err as Error).message }; }
    const pathKey = normalizePathKey(rawPath);
    const res = this.runWithBudget(db => {
      const tx = db.transaction((): CasClaimResult => {
        const existing = db.prepare(
          'SELECT scope, pathKey, owner, worktreeRoot, generation, baseSha256, taskRevision, expiresAt, state FROM claims WHERE scope = ? AND pathKey = ?'
        ).get(scope, pathKey) as ClaimRecord | undefined;
        if (!existing || existing.owner !== owner || existing.generation !== generation) {
          return { status: 'stale_generation', reason: 'Cannot release: owner/generation mismatch.' };
        }
        db.prepare('DELETE FROM claims WHERE scope = ? AND pathKey = ? AND owner = ? AND generation = ?')
          .run(scope, pathKey, owner, generation);
        return { status: 'ok' };
      });
      return tx.immediate();
    });
    return res.ok ? res.value : { status: 'unavailable', reason: res.reason };
  }

  public recordEvent(ev: Omit<RecordedClaimEvent, 'missionId' | 'expiresAt'> & { ttlMs?: number }): { status: 'ok' | 'duplicate' | 'unavailable'; reason?: string } {
    try { this.assertAuthorizedMember(ev.actor); } catch (err) { return { status: 'unavailable', reason: (err as Error).message }; }
    const res = this.runWithBudget(db => {
      const nowMs = this.now();
      const stmt = db.prepare(`
        INSERT OR IGNORE INTO events (eventId, missionId, actor, seq, kind, taskId, revision, evidenceDigest, expiresAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const info = stmt.run(
        ev.eventId,
        this.membership.missionId,
        ev.actor,
        ev.seq,
        ev.kind,
        ev.taskId,
        ev.revision,
        ev.evidenceDigest,
        nowMs + (ev.ttlMs ?? 24 * 60 * 60_000)
      );
      return info.changes > 0 ? 'ok' : 'duplicate';
    });
    return res.ok ? { status: res.value } : { status: 'unavailable', reason: res.reason };
  }

  public recordRejection(executionDigest: string, diagnosticCode: string, basis: 'verified_runtime' | 'repeated_deterministic' | 'advisory', actor: string): { status: 'ok' | 'unavailable'; reason?: string } {
    try { this.assertAuthorizedMember(actor); } catch (err) { return { status: 'unavailable', reason: (err as Error).message }; }
    const safeDiag = redactDiagnosticCode(diagnosticCode);
    const res = this.runWithBudget(db => {
      db.prepare(`
        INSERT OR REPLACE INTO rejections (executionDigest, missionId, diagnosticCode, basis, recordedAt)
        VALUES (?, ?, ?, ?, ?)
      `).run(executionDigest, this.membership.missionId, safeDiag, basis, this.now());
      return 'ok' as const;
    });
    return res.ok ? { status: 'ok' } : { status: 'unavailable', reason: res.reason };
  }

  public listActiveClaims(scope?: string): ClaimRecord[] {
    const res = this.runWithBudget(db => {
      const nowMs = this.now();
      if (scope) {
        return db.prepare('SELECT scope, pathKey, owner, worktreeRoot, generation, baseSha256, taskRevision, expiresAt, state FROM claims WHERE scope = ? AND expiresAt > ? ORDER BY pathKey').all(scope, nowMs) as ClaimRecord[];
      }
      return db.prepare('SELECT scope, pathKey, owner, worktreeRoot, generation, baseSha256, taskRevision, expiresAt, state FROM claims WHERE expiresAt > ? ORDER BY scope, pathKey').all(nowMs) as ClaimRecord[];
    });
    return res.ok ? res.value : [];
  }
}
