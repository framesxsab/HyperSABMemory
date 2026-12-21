/**
 * HyperSABMemory — Narrow Local SQLite WAL Reservation Store (Phase 3 / Pillar 3, hardened)
 *
 * Schema v2 separates:
 *   - Physical write reservations keyed on `(missionId, canonicalWorktreeRoot, canonicalPhysicalPath)`
 *   - Cross-worktree logical overlap notices stored in `overlap_notices`
 *
 * Guarantees & invariants (P5):
 *   - Unopened until a bound collaborative event occurs (or explicit `prewarm()`).
 *   - Physical realpath resolution (nearest existing ancestor for new files) on Windows/POSIX.
 *   - Verified Git repo identity enrollment helper (`enrollVerifiedMission`).
 *   - SQLite >= 3.51.3 WAL version guard (per upstream WAL-reset fix).
 *   - Strict end-to-end 15 ms deadline checked both before retry AND after transaction completion.
 *   - Monotone fencing generation + base SHA-256 validation across acquire/renew/release/write.
 *   - Validated event/rejection schemas; never returns empty arrays on read error.
 *   - Production write-fencing remains gated behind opt-in `HSM_EXPERIMENTAL_WRITE_FENCING=1`.
 */

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  canonicalPath,
  isPathContained,
  resolveMissionRepoKey,
  resolvePhysicalTargetKey
} from '../harness/gitWorktree.js';
import { resolvePrivateStateRoot } from '../harness/managedFiles.js';
import { redactDiagnosticCode } from '../hooks/relayLifecycle.js';

export const RELAY_CLAIMS_SCHEMA_VERSION = 2;
export const DEFAULT_CLAIM_LEASE_MS = 60_000;
export const CLAIM_BUSY_TIMEOUT_MS = 5;
export const CLAIM_COORDINATION_BUDGET_MS = 15;
export const MIN_SQLITE_VERSION: readonly [number, number, number] = [3, 51, 3];

export function isExperimentalWriteFencingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HSM_EXPERIMENTAL_WRITE_FENCING === '1';
}

export class ClaimsUnavailableError extends Error {
  public readonly code = 'CLAIMS_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'ClaimsUnavailableError';
  }
}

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
  missionId: string;
  scope: string;
  pathKey: string;
  owner: string;
  worktreeRoot: string;
  generation: number;
  baseSha256: string;
  taskRevision: number;
  expiresAt: number;
  exclusiveCrossWorktree: boolean;
  state: 'active';
}

export interface OverlapNoticeRecord {
  missionId: string;
  pathKey: string;
  owner: string;
  worktreeRoot: string;
  otherOwner: string;
  otherWorktreeRoot: string;
  recordedAt: number;
}

export type AcquireClaimResult =
  | {
      status: 'acquired';
      claims: ClaimRecord[];
      warnings: string[];
      elapsedMs: number;
    }
  | {
      status: 'acquired_over_budget';
      committed: true;
      overBudget: true;
      claims: ClaimRecord[];
      warnings: string[];
      elapsedMs: number;
    }
  | {
      status: 'conflict' | 'deferred' | 'unavailable';
      reason: string;
      committed?: false;
      conflictingPath?: string;
      holderOwner?: string;
      holderWorktree?: string;
      holderGeneration?: number;
      overBudget?: boolean;
      reconcileRequired?: boolean;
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

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{2,80}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ALLOWED_EVENT_KINDS = new Set([
  'start', 'prompt', 'before', 'after', 'compact', 'resume',
  'childStart', 'childStop', 'stop', 'end', 'claim', 'release', 'renew', 'checkpoint'
]);
const ALLOWED_REJECTION_BASES = new Set(['verified_runtime', 'repeated_deterministic', 'advisory']);

export function isLikelyNetworkFilesystemPath(targetPath: string): boolean {
  if (process.platform === 'win32') {
    if (targetPath.startsWith('\\\\') && !targetPath.startsWith('\\\\?\\')) return true;
  }
  return /^\/\/[^/]+\//.test(targetPath);
}

export function isSqliteVersionSupported(versionStr: string, min: readonly [number, number, number] = MIN_SQLITE_VERSION): boolean {
  const m = versionStr.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const cur: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i += 1) {
    if (cur[i] > min[i]) return true;
    if (cur[i] < min[i]) return false;
  }
  return true;
}

function validateSafeId(value: string, label: string): void {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{4,80}$/.test(value)) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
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
      missionId TEXT NOT NULL,
      worktreeRoot TEXT NOT NULL,
      pathKey TEXT NOT NULL,
      scope TEXT NOT NULL,
      owner TEXT NOT NULL,
      generation INTEGER NOT NULL,
      baseSha256 TEXT NOT NULL,
      taskRevision INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL,
      exclusiveCrossWorktree INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      PRIMARY KEY (missionId, worktreeRoot, pathKey)
    );
    CREATE INDEX idx_claims_mission_path ON claims (missionId, pathKey);
    CREATE TABLE overlap_notices (
      missionId TEXT NOT NULL,
      pathKey TEXT NOT NULL,
      owner TEXT NOT NULL,
      worktreeRoot TEXT NOT NULL,
      otherOwner TEXT NOT NULL,
      otherWorktreeRoot TEXT NOT NULL,
      recordedAt INTEGER NOT NULL,
      PRIMARY KEY (missionId, pathKey, worktreeRoot, otherWorktreeRoot)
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
  const versionRow = db.prepare('SELECT sqlite_version() AS v').get() as { v?: string } | undefined;
  if (!versionRow?.v || !isSqliteVersionSupported(versionRow.v)) {
    throw new Error(`SQLite version ${String(versionRow?.v)} is below required ${MIN_SQLITE_VERSION.join('.')} for safe WAL operation.`);
  }
  const rows = db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));
  if (map.get('schemaVersion') !== String(RELAY_CLAIMS_SCHEMA_VERSION)) {
    throw new Error(`Incompatible claims schemaVersion: ${String(map.get('schemaVersion'))} (expected ${RELAY_CLAIMS_SCHEMA_VERSION})`);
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
 * Derives a verified mission enrollment strictly from authentic Git metadata
 * (never trusting caller-supplied repoId or escaping state roots).
 */
export function enrollVerifiedMission(
  workspaceDir: string,
  missionId: string,
  members: string[],
  stateRootOverride?: string
): { membership: MissionMembership; worktreeRoot: string } | null {
  const identity = resolveMissionRepoKey(workspaceDir);
  if (!identity) return null;
  validateSafeId(missionId, 'missionId');
  const stateRoot = resolvePrivateStateRoot(stateRootOverride, identity.worktreeRoot);
  if (isPathContained(canonicalPath(identity.worktreeRoot), canonicalPath(stateRoot))) {
    throw new Error('Claims state root must reside outside the repository worktree.');
  }
  return {
    membership: {
      repoId: identity.repoId,
      missionId,
      members: [...members],
      stateRootOverride: stateRoot
    },
    worktreeRoot: identity.worktreeRoot
  };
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

function rowToClaimRecord(row: {
  missionId: string;
  scope: string;
  pathKey: string;
  owner: string;
  worktreeRoot: string;
  generation: number;
  baseSha256: string;
  taskRevision: number;
  expiresAt: number;
  exclusiveCrossWorktree: number;
  state: string;
}): ClaimRecord {
  return {
    missionId: row.missionId,
    scope: row.scope,
    pathKey: row.pathKey,
    owner: row.owner,
    worktreeRoot: row.worktreeRoot,
    generation: row.generation,
    baseSha256: row.baseSha256,
    taskRevision: row.taskRevision,
    expiresAt: row.expiresAt,
    exclusiveCrossWorktree: row.exclusiveCrossWorktree === 1,
    state: 'active'
  };
}

export class RelayClaimsStore {
  private readonly membership: MissionMembership;
  private readonly memberSet: Set<string>;
  private readonly dbPath: string;
  private readonly now: () => number;
  private readonly budgetMs: number;
  private db: Database.Database | null = null;

  constructor(membership: MissionMembership, options: { now?: () => number; budgetMs?: number } = {}) {
    validateSafeId(membership.repoId, 'repoId');
    validateSafeId(membership.missionId, 'missionId');
    if (!Array.isArray(membership.members) || membership.members.length === 0) {
      throw new Error('Explicit shared mission membership is required.');
    }
    this.membership = { ...membership, members: [...membership.members] };
    this.memberSet = new Set(membership.members);
    this.dbPath = resolveClaimsDbPath(membership);
    this.now = options.now ?? (() => Date.now());
    this.budgetMs = Math.min(options.budgetMs ?? CLAIM_COORDINATION_BUDGET_MS, CLAIM_COORDINATION_BUDGET_MS);
    // ZERO-TAX IDLE: database stays unopened until prewarm() or a bound collaborative event!
  }

  public isOpen(): boolean {
    return this.db !== null;
  }

  public getDatabasePath(): string {
    return this.dbPath;
  }

  /** Explicitly initializes/opens the WAL database when authorized collaboration begins. */
  public prewarm(): { status: 'ok' | 'unavailable'; reason?: string } {
    try {
      this.ensureOpen();
      return { status: 'ok' };
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }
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
    if (process.platform !== 'win32') {
      try { fs.chmodSync(dir, 0o700); } catch {}
    }

    if (!fs.existsSync(this.dbPath)) {
      const staging = `${this.dbPath}.staging-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        const sdb = new Database(staging, { timeout: CLAIM_BUSY_TIMEOUT_MS });
        try {
          const v = sdb.prepare('SELECT sqlite_version() AS v').get() as { v?: string } | undefined;
          if (!v?.v || !isSqliteVersionSupported(v.v)) {
            throw new Error(`SQLite version ${String(v?.v)} is below required ${MIN_SQLITE_VERSION.join('.')} for safe WAL operation.`);
          }
          initializeSchema(sdb, this.membership.repoId, this.membership.missionId, this.now());
          sdb.pragma('wal_checkpoint(TRUNCATE)');
        } finally {
          sdb.close();
        }
        const fd = fs.openSync(staging, 'r+');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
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

  private runWithBudget<T>(
    fn: (db: Database.Database) => T,
    mutating = false
  ):
    | { ok: true; value: T; overBudget: boolean; elapsedMs: number }
    | { ok: false; reason: string; overBudget?: boolean; reconcileRequired?: boolean; elapsedMs: number } {
    const started = performance.now();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (performance.now() - started >= this.budgetMs) {
        return { ok: false, reason: `coordination budget exhausted before transaction (${this.budgetMs} ms)`, overBudget: true, elapsedMs: performance.now() - started };
      }
      try {
        const db = this.ensureOpen();
        // Re-check budget AFTER lazy open and BEFORE entering BEGIN IMMEDIATE so an expired budget never commits!
        if (performance.now() - started >= this.budgetMs) {
          return {
            ok: false,
            reason: `coordination budget exhausted before commit (${(performance.now() - started).toFixed(2)} ms >= ${this.budgetMs} ms)`,
            overBudget: true,
            elapsedMs: performance.now() - started
          };
        }
        const value = fn(db);
        const elapsedMs = performance.now() - started;
        if (elapsedMs > this.budgetMs) {
          if (mutating) {
            // Never claim 'deferred' after a mutating transaction may have already committed!
            return { ok: true, value, overBudget: true, elapsedMs };
          }
          return {
            ok: false,
            reason: `coordination deadline exceeded (${elapsedMs.toFixed(2)} ms > ${this.budgetMs} ms)`,
            overBudget: true,
            elapsedMs
          };
        }
        return { ok: true, value, overBudget: false, elapsedMs };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = (err as { code?: string })?.code ?? '';
        const isBusy = code === 'SQLITE_BUSY' || /database is locked|SQLITE_BUSY/i.test(msg);
        if (isBusy && attempt === 0 && performance.now() - started < this.budgetMs) {
          continue;
        }
        return { ok: false, reason: msg, elapsedMs: performance.now() - started };
      }
    }
    return { ok: false, reason: 'coordination unavailable', elapsedMs: performance.now() - started };
  }

  private normalizeTargets(worktreeRoot: string, rawPaths: string[]): { ok: true; normWorktree: string; sortedKeys: string[] } | { ok: false; reason: string } {
    const keySet = new Set<string>();
    let normWorktree = '';
    for (const raw of rawPaths) {
      const resolved = resolvePhysicalTargetKey(worktreeRoot, raw);
      if (!resolved.ok) return { ok: false, reason: resolved.reason };
      normWorktree = resolved.canonicalWorktree;
      keySet.add(resolved.canonicalPathKey);
    }
    const sortedKeys = [...keySet].sort();
    if (sortedKeys.length === 0 || !normWorktree) {
      return { ok: false, reason: 'no valid contained target paths provided' };
    }
    return { ok: true, normWorktree, sortedKeys };
  }

  /**
   * Acquires sorted physical reservations keyed on `(missionId, canonicalWorktreeRoot, canonicalPhysicalPath)`.
   * Cross-worktree logical overlaps record an `overlap_notices` entry without overwriting the other worktree's claim!
   */
  public acquire(input: AcquireClaimInput): AcquireClaimResult {
    const started = performance.now();
    try {
      this.assertAuthorizedMember(input.owner);
    } catch (err) {
      return { status: 'unavailable', reason: (err as Error).message, elapsedMs: performance.now() - started };
    }

    const targets = this.normalizeTargets(input.worktreeRoot, input.paths);
    if (!targets.ok) {
      return { status: 'unavailable', reason: targets.reason, elapsedMs: performance.now() - started };
    }
    const { normWorktree, sortedKeys } = targets;
    const scope = input.scope ?? 'default';
    const leaseMs = Math.max(100, Math.min(input.leaseMs ?? DEFAULT_CLAIM_LEASE_MS, 10 * 60_000));
    const reqExclusive = input.exclusiveCrossWorktree === true;
    const baseByKey = new Map<string, string>();
    for (const [rawPath, sha] of Object.entries(input.baseSha256ByPath ?? {})) {
      const resolved = resolvePhysicalTargetKey(input.worktreeRoot, rawPath);
      if (resolved.ok) baseByKey.set(resolved.canonicalPathKey, sha);
    }

    const res = this.runWithBudget((db) => {
      const nowMs = this.now();
      const expiresAt = nowMs + leaseMs;
      const warnings: string[] = [];

      const tx = db.transaction((): AcquireClaimResult => {
        const allForPathStmt = db.prepare(
          'SELECT missionId, worktreeRoot, pathKey, scope, owner, generation, baseSha256, taskRevision, expiresAt, exclusiveCrossWorktree, state FROM claims WHERE missionId = ? AND pathKey = ?'
        );
        const seqRow = db.prepare('SELECT value FROM sequences WHERE name = ?').get('generation') as { value: number };
        let nextGen = seqRow.value;

        const noticesToWrite: OverlapNoticeRecord[] = [];
        const existingInTree = new Map<string, ClaimRecord>();

        for (const pathKey of sortedKeys) {
          const rawRows = allForPathStmt.all(this.membership.missionId, pathKey) as Array<{
            missionId: string; worktreeRoot: string; pathKey: string; scope: string; owner: string;
            generation: number; baseSha256: string; taskRevision: number; expiresAt: number;
            exclusiveCrossWorktree: number; state: string;
          }>;
          const activeRows = rawRows.filter((r) => r.expiresAt > nowMs).map(rowToClaimRecord);

          for (const existing of activeRows) {
            if (existing.worktreeRoot === normWorktree) {
              existingInTree.set(pathKey, existing);
              if (existing.owner !== input.owner) {
                return {
                  status: 'conflict',
                  reason: `Path ${pathKey} is actively reserved by ${existing.owner} (gen ${existing.generation}) in this worktree.`,
                  conflictingPath: pathKey,
                  holderOwner: existing.owner,
                  holderWorktree: existing.worktreeRoot,
                  holderGeneration: existing.generation,
                  elapsedMs: 0
                };
              }
              continue;
            }
            // Different worktree: enforce cross-tree exclusivity symmetrically on BOTH sides!
            if (reqExclusive || existing.exclusiveCrossWorktree) {
              return {
                status: 'conflict',
                reason: `Path ${pathKey} is exclusively reserved by ${existing.owner} (gen ${existing.generation}) in another worktree.`,
                conflictingPath: pathKey,
                holderOwner: existing.owner,
                holderWorktree: existing.worktreeRoot,
                holderGeneration: existing.generation,
                elapsedMs: 0
              };
            }
            warnings.push(`CROSS_WORKTREE_OVERLAP:${pathKey}:${existing.owner}`);
            noticesToWrite.push({
              missionId: this.membership.missionId,
              pathKey,
              owner: input.owner,
              worktreeRoot: normWorktree,
              otherOwner: existing.owner,
              otherWorktreeRoot: existing.worktreeRoot,
              recordedAt: nowMs
            });
          }
        }

        const upsertClaim = db.prepare(`
          INSERT INTO claims (missionId, worktreeRoot, pathKey, scope, owner, generation, baseSha256, taskRevision, expiresAt, exclusiveCrossWorktree, state)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
          ON CONFLICT(missionId, worktreeRoot, pathKey) DO UPDATE SET
            scope = excluded.scope,
            owner = excluded.owner,
            generation = excluded.generation,
            baseSha256 = excluded.baseSha256,
            taskRevision = excluded.taskRevision,
            expiresAt = excluded.expiresAt,
            exclusiveCrossWorktree = excluded.exclusiveCrossWorktree,
            state = excluded.state
        `);
        const upsertNotice = db.prepare(`
          INSERT OR REPLACE INTO overlap_notices (missionId, pathKey, owner, worktreeRoot, otherOwner, otherWorktreeRoot, recordedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        const acquired: ClaimRecord[] = [];
        for (const pathKey of sortedKeys) {
          const sameActive = existingInTree.get(pathKey);
          // Reuse generation ONLY for same owner + same worktree + unexpired lease!
          const gen = sameActive && sameActive.owner === input.owner ? sameActive.generation : ++nextGen;
          const baseSha = baseByKey.get(pathKey) ?? sameActive?.baseSha256 ?? '';
          const rec: ClaimRecord = {
            missionId: this.membership.missionId,
            scope,
            pathKey,
            owner: input.owner,
            worktreeRoot: normWorktree,
            generation: gen,
            baseSha256: baseSha,
            taskRevision: input.taskRevision ?? 1,
            expiresAt,
            exclusiveCrossWorktree: reqExclusive || Boolean(sameActive?.exclusiveCrossWorktree),
            state: 'active'
          };
          upsertClaim.run(
            rec.missionId, rec.worktreeRoot, rec.pathKey, rec.scope, rec.owner,
            rec.generation, rec.baseSha256, rec.taskRevision, rec.expiresAt,
            rec.exclusiveCrossWorktree ? 1 : 0
          );
          acquired.push(rec);
        }
        for (const n of noticesToWrite) {
          upsertNotice.run(n.missionId, n.pathKey, n.owner, n.worktreeRoot, n.otherOwner, n.otherWorktreeRoot, n.recordedAt);
        }
        db.prepare('UPDATE sequences SET value = ? WHERE name = ?').run(nextGen, 'generation');
        return { status: 'acquired', claims: acquired, warnings, elapsedMs: 0 };
      });

      return tx.immediate();
    }, true);

    if (!res.ok) {
      return {
        status: res.overBudget ? 'deferred' : 'unavailable',
        committed: false,
        reason: res.reason,
        ...(res.overBudget ? { overBudget: true } : {}),
        ...(res.reconcileRequired ? { reconcileRequired: true } : {}),
        elapsedMs: res.elapsedMs
      };
    }
    if (res.overBudget && res.value.status === 'acquired') {
      return {
        status: 'acquired_over_budget',
        committed: true,
        overBudget: true,
        claims: res.value.claims,
        warnings: res.value.warnings,
        elapsedMs: res.elapsedMs
      };
    }
    return { ...res.value, elapsedMs: res.elapsedMs };
  }

  private resolveSingleClaimForMutation(
    db: Database.Database,
    pathKey: string,
    owner: string,
    generation: number,
    worktreeRoot?: string
  ): ClaimRecord | undefined {
    if (worktreeRoot) {
      const resolved = resolvePhysicalTargetKey(worktreeRoot, pathKey);
      if (!resolved.ok) return undefined;
      const row = db.prepare(
        'SELECT missionId, worktreeRoot, pathKey, scope, owner, generation, baseSha256, taskRevision, expiresAt, exclusiveCrossWorktree, state FROM claims WHERE missionId = ? AND worktreeRoot = ? AND pathKey = ?'
      ).get(this.membership.missionId, resolved.canonicalWorktree, resolved.canonicalPathKey) as any;
      return row ? rowToClaimRecord(row) : undefined;
    }
    const rows = db.prepare(
      'SELECT missionId, worktreeRoot, pathKey, scope, owner, generation, baseSha256, taskRevision, expiresAt, exclusiveCrossWorktree, state FROM claims WHERE missionId = ? AND pathKey = ? AND owner = ? AND generation = ?'
    ).all(this.membership.missionId, pathKey.replace(/\\/g, '/').toLowerCase(), owner, generation) as any[];
    if (rows.length !== 1) return undefined;
    return rowToClaimRecord(rows[0]);
  }

  /** Compare-and-swap renewal enforcing owner, worktree, generation, expiry, and optional baseSha256. */
  public renew(
    scope: string,
    rawPath: string,
    owner: string,
    generation: number,
    leaseMs = DEFAULT_CLAIM_LEASE_MS,
    options: { worktreeRoot?: string; expectedBaseSha256?: string } = {}
  ): CasClaimResult {
    try { this.assertAuthorizedMember(owner); } catch (err) { return { status: 'unavailable', reason: (err as Error).message }; }
    const res = this.runWithBudget((db) => {
      const tx = db.transaction((): CasClaimResult => {
        const nowMs = this.now();
        const normKey = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
        const existing = this.resolveSingleClaimForMutation(db, normKey, owner, generation, options.worktreeRoot);
        if (!existing || existing.scope !== scope || existing.owner !== owner || existing.generation !== generation || existing.expiresAt <= nowMs) {
          return { status: 'stale_generation', reason: 'Claim expired or superseded by a newer generation.' };
        }
        if (options.expectedBaseSha256 && existing.baseSha256 && existing.baseSha256 !== options.expectedBaseSha256) {
          return { status: 'stale_generation', reason: 'Claim baseSha256 preimage mismatch.' };
        }
        const nextExp = nowMs + Math.max(100, Math.min(leaseMs, 10 * 60_000));
        db.prepare('UPDATE claims SET expiresAt = ? WHERE missionId = ? AND worktreeRoot = ? AND pathKey = ? AND owner = ? AND generation = ?')
          .run(nextExp, existing.missionId, existing.worktreeRoot, existing.pathKey, owner, generation);
        return { status: 'ok', claim: { ...existing, expiresAt: nextExp } };
      });
      return tx.immediate();
    }, true);
    return res.ok ? res.value : { status: 'unavailable', reason: res.reason };
  }

  /** Compare-and-swap release scoped to `(missionId, worktreeRoot, pathKey, owner, generation)`. */
  public release(
    scope: string,
    rawPath: string,
    owner: string,
    generation: number,
    options: { worktreeRoot?: string } = {}
  ): CasClaimResult {
    try { this.assertAuthorizedMember(owner); } catch (err) { return { status: 'unavailable', reason: (err as Error).message }; }
    const res = this.runWithBudget((db) => {
      const tx = db.transaction((): CasClaimResult => {
        const normKey = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
        const existing = this.resolveSingleClaimForMutation(db, normKey, owner, generation, options.worktreeRoot);
        if (!existing || existing.scope !== scope || existing.owner !== owner || existing.generation !== generation) {
          return { status: 'stale_generation', reason: 'Cannot release: owner/worktree/generation mismatch.' };
        }
        db.prepare('DELETE FROM claims WHERE missionId = ? AND worktreeRoot = ? AND pathKey = ? AND owner = ? AND generation = ?')
          .run(existing.missionId, existing.worktreeRoot, existing.pathKey, owner, generation);
        return { status: 'ok' };
      });
      return tx.immediate();
    }, true);
    return res.ok ? res.value : { status: 'unavailable', reason: res.reason };
  }

  /** Verifies that an active monotone write fence permits the caller to write `targetPath`. */
  public validateWriteFence(input: {
    worktreeRoot: string;
    path: string;
    owner: string;
    generation: number;
    expectedBaseSha256?: string;
  }): { allowed: boolean; reason?: string; claim?: ClaimRecord } {
    try { this.assertAuthorizedMember(input.owner); } catch (err) { return { allowed: false, reason: (err as Error).message }; }
    const target = resolvePhysicalTargetKey(input.worktreeRoot, input.path);
    if (!target.ok) return { allowed: false, reason: target.reason };
    const res = this.runWithBudget((db) => {
      const nowMs = this.now();
      const row = db.prepare(
        'SELECT missionId, worktreeRoot, pathKey, scope, owner, generation, baseSha256, taskRevision, expiresAt, exclusiveCrossWorktree, state FROM claims WHERE missionId = ? AND worktreeRoot = ? AND pathKey = ?'
      ).get(this.membership.missionId, target.canonicalWorktree, target.canonicalPathKey) as any;
      if (!row) return { allowed: false, reason: 'No active reservation for target path.' };
      const claim = rowToClaimRecord(row);
      if (claim.expiresAt <= nowMs) return { allowed: false, reason: 'Reservation lease expired.' };
      if (claim.owner !== input.owner || claim.generation !== input.generation) {
        return { allowed: false, reason: `Fencing token mismatch (held by ${claim.owner} gen ${claim.generation}).` };
      }
      if (input.expectedBaseSha256 && claim.baseSha256 && claim.baseSha256 !== input.expectedBaseSha256) {
        return { allowed: false, reason: 'Reservation baseSha256 preimage mismatch.' };
      }
      return { allowed: true, claim };
    });
    if (!res.ok) return { allowed: false, reason: res.reason };
    return res.value;
  }

  public recordEvent(
    ev: Omit<RecordedClaimEvent, 'missionId' | 'expiresAt'> & { ttlMs?: number }
  ): { status: 'ok' | 'duplicate' | 'unavailable'; reason?: string } {
    try { this.assertAuthorizedMember(ev.actor); } catch (err) { return { status: 'unavailable', reason: (err as Error).message }; }
    if (!SAFE_ID_RE.test(ev.eventId) || !SAFE_ID_RE.test(ev.taskId)) {
      return { status: 'unavailable', reason: 'Invalid eventId or taskId format.' };
    }
    if (!ALLOWED_EVENT_KINDS.has(ev.kind)) {
      return { status: 'unavailable', reason: `Invalid event kind: ${ev.kind}` };
    }
    if (!Number.isInteger(ev.seq) || ev.seq < 0 || !Number.isInteger(ev.revision) || ev.revision < 1) {
      return { status: 'unavailable', reason: 'Invalid event seq or revision.' };
    }
    if (!SHA256_HEX_RE.test(ev.evidenceDigest)) {
      return { status: 'unavailable', reason: 'evidenceDigest must be a 64-char lowercase hex SHA-256.' };
    }
    const ttlMs = Math.max(1000, Math.min(ev.ttlMs ?? 24 * 60 * 60_000, 7 * 24 * 60 * 60_000));
    const res = this.runWithBudget((db) => {
      const nowMs = this.now();
      const info = db.prepare(`
        INSERT OR IGNORE INTO events (eventId, missionId, actor, seq, kind, taskId, revision, evidenceDigest, expiresAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ev.eventId, this.membership.missionId, ev.actor, ev.seq, ev.kind, ev.taskId, ev.revision, ev.evidenceDigest, nowMs + ttlMs);
      return info.changes > 0 ? 'ok' : 'duplicate';
    }, true);
    return res.ok ? { status: res.value } : { status: 'unavailable', reason: res.reason };
  }

  public recordRejection(
    executionDigest: string,
    diagnosticCode: string,
    basis: 'verified_runtime' | 'repeated_deterministic' | 'advisory',
    actor: string
  ): { status: 'ok' | 'unavailable'; reason?: string } {
    try { this.assertAuthorizedMember(actor); } catch (err) { return { status: 'unavailable', reason: (err as Error).message }; }
    if (!SHA256_HEX_RE.test(executionDigest)) {
      return { status: 'unavailable', reason: 'executionDigest must be a 64-char lowercase hex SHA-256.' };
    }
    if (!ALLOWED_REJECTION_BASES.has(basis)) {
      return { status: 'unavailable', reason: `Invalid rejection basis: ${String(basis)}` };
    }
    const safeDiag = redactDiagnosticCode(diagnosticCode);
    const res = this.runWithBudget((db) => {
      db.prepare(`
        INSERT OR REPLACE INTO rejections (executionDigest, missionId, diagnosticCode, basis, recordedAt)
        VALUES (?, ?, ?, ?, ?)
      `).run(executionDigest, this.membership.missionId, safeDiag, basis, this.now());
      return 'ok' as const;
    }, true);
    return res.ok ? { status: 'ok' } : { status: 'unavailable', reason: res.reason };
  }

  /**
   * Explicit error-reporting active claim & overlap notice query.
   * Never hides database errors behind empty arrays!
   */
  public queryActiveClaims(scope?: string): { status: 'ok'; claims: ClaimRecord[]; notices: OverlapNoticeRecord[] } | { status: 'unavailable'; reason: string } {
    const res = this.runWithBudget((db) => {
      const nowMs = this.now();
      const rows = (scope
        ? db.prepare('SELECT missionId, worktreeRoot, pathKey, scope, owner, generation, baseSha256, taskRevision, expiresAt, exclusiveCrossWorktree, state FROM claims WHERE missionId = ? AND scope = ? AND expiresAt > ? ORDER BY worktreeRoot, pathKey').all(this.membership.missionId, scope, nowMs)
        : db.prepare('SELECT missionId, worktreeRoot, pathKey, scope, owner, generation, baseSha256, taskRevision, expiresAt, exclusiveCrossWorktree, state FROM claims WHERE missionId = ? AND expiresAt > ? ORDER BY worktreeRoot, pathKey').all(this.membership.missionId, nowMs)
      ) as any[];
      const notices = db.prepare(
        'SELECT missionId, pathKey, owner, worktreeRoot, otherOwner, otherWorktreeRoot, recordedAt FROM overlap_notices WHERE missionId = ? ORDER BY recordedAt DESC LIMIT 64'
      ).all(this.membership.missionId) as OverlapNoticeRecord[];
      return { claims: rows.map(rowToClaimRecord), notices };
    });
    return res.ok ? { status: 'ok', claims: res.value.claims, notices: res.value.notices } : { status: 'unavailable', reason: res.reason };
  }

  /** Convenience reader throwing ClaimsUnavailableError on DB/read failure (never returns [] on error). */
  public listActiveClaims(scope?: string): ClaimRecord[] {
    const res = this.queryActiveClaims(scope);
    if (res.status !== 'ok') {
      throw new ClaimsUnavailableError(res.reason);
    }
    return res.claims;
  }
}
