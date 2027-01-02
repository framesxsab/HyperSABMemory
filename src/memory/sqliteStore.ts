import { requests } from '../harness/requestTrace.js';
/**
 * HyperSABMemory — Local Memory Store (Temporal Memory Base)
 * Fast, lightweight key-value & document memory storage for AI agent state persistence.
 *
 * Crash-consistent persistence invariants:
 * - Unified exclusive lock serialization: ALL authoritative reads and writes acquire
 *   memory_store.json.lock via fail-closed fileLock.ts (with sentinel fsyncSync); locked
 *   writers pass holdingLock=true to avoid recursive acquisition.
 * - Read-only semantics: locked reads never promote, mutate, truncate, or delete records,
 *   pending markers, or tombstones; only the transient lock sentinel is created and released.
 * - Journal-first terminal forgetting (memory_store.json.tombstones.ndjson) with complete
 *   byte-counted writes, post-write size validation, and fsyncSync before acknowledging.
 * - Recoverable supersession protocol for supersede() and setAndSupersede():
 *   1. Persist bounded pending transaction marker (memory_store.json.pending.json) with
 *      beforePrimarySha256, afterPrimarySha256, and required tombstones.
 *   2. Atomically replace authoritative memory_store.json.
 *   3. Append and fsyncSync all required tombstones into memory_store.json.tombstones.ndjson
 *      (any failure after primary replacement reports outcome: 'uncertain' and retains marker).
 *   4. Refresh memory_store.json.bak best-effort (removing stale .bak on copy failure).
 *   5. Clear memory_store.json.pending.json only after verified journal entries are fsyncSync'd
 *      (including explicit fsyncSync during recovery even when no new entries need appending).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  LockAcquireError,
  type LockFailureReason,
  ShortWriteError,
  withFileLock,
  writeAtomicText,
  writeBufferCompletely
} from './fileLock.js';
import {
  assertBackendOwned,
  captureBackendOwnershipId
} from './storageBackend.js';

export type MemoryStatus = 'active' | 'forgotten' | 'superseded' | 'archived';

export type MemoryEvidenceOrigin = 'task_source' | 'task_evidence' | 'workspace_capture' | 'caller_pinned';

export interface MemoryEvidenceRef {
  path: string;
  sha256: string;
  capturedAt: string;
  sourceKind?: MemoryEvidenceOrigin;
}

export interface StructuredMemory {
  intent?: string;
  artifacts?: string[];
  evidence?: MemoryEvidenceRef[];
  errorsAndFixes?: string;
  nextSteps?: string;
  supersedesIds?: string[];
  invalidationReason?: string;
}

export interface ActiveMemorySnapshotToken {
  epoch: number;
  storeSha256: string;
  tombstoneSha256: string | null;
}

export function cloneMemoryRecord(rec: MemoryRecord): MemoryRecord {
  return {
    ...rec,
    ...(rec.tags !== undefined ? { tags: [...rec.tags] } : {}),
    ...(rec.artifacts !== undefined ? { artifacts: [...rec.artifacts] } : {}),
    ...(rec.evidence !== undefined ? { evidence: rec.evidence.map((ref) => ({ ...ref })) } : {}),
    ...(rec.supersedesIds !== undefined ? { supersedesIds: [...rec.supersedesIds] } : {})
  };
}

export interface MemoryRecord extends StructuredMemory {
  id: string;
  category: 'architecture' | 'decision' | 'bug' | 'symbol' | 'general';
  content: string;
  timestamp: string;
  tags?: string[];
  status?: MemoryStatus;
  invalidAt?: string;
  supersedes?: string;
  supersededBy?: string;
  archivedAt?: string;
  archivedReason?: string;
  source?: 'seed' | 'auto' | 'user';
}

export interface DurableTombstone {
  id: string;
  status: 'forgotten' | 'superseded';
  invalidAt: string;
  supersededBy?: string;
}

export interface PendingSupersessionMarker {
  schemaVersion: 1;
  txId: string;
  operation: 'supersede' | 'setAndSupersede';
  createdAt: string;
  beforePrimarySha256: string;
  afterPrimarySha256: string;
  tombstones: DurableTombstone[];
}

export type PersistenceOutcome = 'definite_failure' | 'uncertain';

export type MemoryOperationKind = 'read' | 'forget' | 'supersede' | 'setAndSupersede' | 'recovery';

export type MemoryStoreStateClassification =
  | 'uninitialized'
  | 'valid_primary'
  | 'recoverable_fallback'
  | 'unreadable_or_corrupt'
  | 'pending_transaction';

export type MemoryStoreIntegrityErrorCode =
  | 'MEMORY_STORE_UNREADABLE'
  | 'TOMBSTONE_JOURNAL_UNREADABLE'
  | 'TOMBSTONE_JOURNAL_CORRUPT'
  | 'TOMBSTONE_JOURNAL_WRITE_FAILED'
  | 'TOMBSTONE_JOURNAL_SYNC_UNCERTAIN'
  | 'PENDING_TRANSACTION_UNREADABLE'
  | 'PENDING_TRANSACTION_CORRUPT'
  | 'PENDING_TRANSACTION_WRITE_FAILED'
  | 'PENDING_TRANSACTION_PRIMARY_UNREADABLE'
  | 'PENDING_TRANSACTION_STATE_AMBIGUOUS'
  | 'PENDING_TRANSACTION_CLEAR_UNCERTAIN'
  | 'SUPERSESSION_COMMIT_UNCERTAIN'
  | 'FORGET_PRIMARY_WRITE_UNCERTAIN'
  | 'RECOVERY_LOCK_UNAVAILABLE'
  | 'STORAGE_BACKEND_STALE'
  | 'STORAGE_MIGRATION_IN_PROGRESS';

export interface MemoryStoreIntegrityErrorOptions {
  cause?: unknown;
  outcome?: PersistenceOutcome;
  operation?: MemoryOperationKind;
  txId?: string;
  reason?: LockFailureReason;
  recoveryGuidance?: string;
}

export class MemoryStoreIntegrityError extends Error {
  public readonly code: MemoryStoreIntegrityErrorCode;
  public readonly outcome: PersistenceOutcome;
  public readonly operation?: MemoryOperationKind;
  public readonly txId?: string;
  public readonly reason?: LockFailureReason;
  public readonly recoveryGuidance?: string;

  constructor(
    code: MemoryStoreIntegrityErrorCode,
    message: string,
    options?: MemoryStoreIntegrityErrorOptions
  ) {
    const fullMessage = options?.recoveryGuidance
      ? `${message} Recovery: ${options.recoveryGuidance}`
      : message;
    super(fullMessage, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'MemoryStoreIntegrityError';
    this.code = code;
    this.outcome = options?.outcome ?? 'uncertain';
    this.operation = options?.operation;
    this.txId = options?.txId;
    this.reason = options?.reason;
    this.recoveryGuidance = options?.recoveryGuidance;
  }
}

const MAX_PENDING_MARKER_BYTES = 1024 * 1024; // 1 MiB hard upper bound on bounded transaction marker
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ABSENT_PRIMARY_DIGEST = 'ABSENT';

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isValidDurableTombstone(parsed: unknown): parsed is DurableTombstone {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const candidate = parsed as Partial<DurableTombstone>;
  if (
    typeof candidate.id !== 'string' ||
    candidate.id.length === 0 ||
    (candidate.status !== 'forgotten' && candidate.status !== 'superseded') ||
    typeof candidate.invalidAt !== 'string' ||
    candidate.invalidAt.length === 0
  ) {
    return false;
  }
  if (
    candidate.supersededBy !== undefined &&
    (typeof candidate.supersededBy !== 'string' || candidate.supersededBy.length === 0)
  ) {
    return false;
  }
  return true;
}

function isValidPendingMarker(parsed: unknown): parsed is PendingSupersessionMarker {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const candidate = parsed as Partial<PendingSupersessionMarker>;
  if (candidate.schemaVersion !== 1) return false;
  if (typeof candidate.txId !== 'string' || candidate.txId.length === 0 || candidate.txId.length > 128) return false;
  if (candidate.operation !== 'supersede' && candidate.operation !== 'setAndSupersede') return false;
  if (typeof candidate.createdAt !== 'string' || candidate.createdAt.length === 0) return false;
  if (
    typeof candidate.beforePrimarySha256 !== 'string' ||
    (candidate.beforePrimarySha256 !== ABSENT_PRIMARY_DIGEST && !SHA256_HEX_RE.test(candidate.beforePrimarySha256))
  ) {
    return false;
  }
  if (typeof candidate.afterPrimarySha256 !== 'string' || !SHA256_HEX_RE.test(candidate.afterPrimarySha256)) {
    return false;
  }
  if (candidate.beforePrimarySha256 === candidate.afterPrimarySha256) return false;
  if (!Array.isArray(candidate.tombstones) || candidate.tombstones.length === 0) return false;
  for (const entry of candidate.tombstones) {
    if (!isValidDurableTombstone(entry) || entry.status !== 'superseded') return false;
  }
  return true;
}

const VALID_EVIDENCE_ORIGINS = new Set<MemoryEvidenceOrigin>([
  'task_source',
  'task_evidence',
  'workspace_capture',
  'caller_pinned'
]);

function isValidMemoryEvidenceRef(parsed: unknown): parsed is MemoryEvidenceRef {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const ref = parsed as Partial<MemoryEvidenceRef>;
  if (typeof ref.path !== 'string' || !ref.path.trim() || ref.path.includes('\0')) return false;
  if (typeof ref.sha256 !== 'string' || (ref.sha256 !== '' && !SHA256_HEX_RE.test(ref.sha256))) return false;
  if (typeof ref.capturedAt !== 'string' || !ref.capturedAt.trim() || Number.isNaN(Date.parse(ref.capturedAt))) return false;
  if (ref.sourceKind !== undefined && !VALID_EVIDENCE_ORIGINS.has(ref.sourceKind)) return false;
  return true;
}

function assertValidMemoryRecordWrite(record: Partial<MemoryRecord>): void {
  if (typeof record.id !== 'string' || !record.id.trim()) {
    throw new Error('Memory record id must be a non-empty string');
  }
  if (typeof record.content !== 'string') {
    throw new Error('Memory record content must be a string');
  }
  if (record.evidence !== undefined) {
    if (!Array.isArray(record.evidence)) {
      throw new Error('Memory record evidence must be an array of MemoryEvidenceRef objects');
    }
    for (const ref of record.evidence) {
      if (!isValidMemoryEvidenceRef(ref)) {
        throw new Error(`Invalid MemoryEvidenceRef on record "${record.id}": check path, 64-char hex/empty sha256, capturedAt, and sourceKind`);
      }
    }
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
  if (record.archivedAt !== undefined && (typeof record.archivedAt !== 'string' || !record.archivedAt.trim())) {
    throw new Error(`Invalid archivedAt on record "${record.id}": must be a non-empty string`);
  }
  if (record.archivedReason !== undefined && typeof record.archivedReason !== 'string') {
    throw new Error(`Invalid archivedReason on record "${record.id}": must be a string`);
  }
}

function isValidMemoryRecord(parsed: unknown): parsed is MemoryRecord {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const candidate = parsed as Partial<MemoryRecord>;
  if (typeof candidate.id !== 'string' || candidate.id.length === 0 || typeof candidate.content !== 'string') {
    return false;
  }
  if (candidate.evidence !== undefined) {
    if (!Array.isArray(candidate.evidence) || !candidate.evidence.every(isValidMemoryEvidenceRef)) {
      return false;
    }
  }
  if (candidate.supersedes !== undefined && (typeof candidate.supersedes !== 'string' || !candidate.supersedes.trim())) {
    return false;
  }
  if (candidate.supersedesIds !== undefined) {
    if (!Array.isArray(candidate.supersedesIds) || candidate.supersedesIds.some((id) => typeof id !== 'string' || !id.trim())) {
      return false;
    }
  }
  if (candidate.supersededBy !== undefined && (typeof candidate.supersededBy !== 'string' || !candidate.supersededBy.trim())) {
    return false;
  }
  if (candidate.invalidationReason !== undefined && typeof candidate.invalidationReason !== 'string') {
    return false;
  }
  if (candidate.archivedAt !== undefined && (typeof candidate.archivedAt !== 'string' || !candidate.archivedAt.trim())) {
    return false;
  }
  if (candidate.archivedReason !== undefined && typeof candidate.archivedReason !== 'string') {
    return false;
  }
  return true;
}

type StoreCandidateInspection =
  | { status: 'absent' }
  | { status: 'ignored_failed_tmp' }
  | { status: 'cache_hit' }
  | { status: 'valid'; rawBuf: Buffer; records: MemoryRecord[] }
  | { status: 'unreadable'; file: string; reason: string; cause?: unknown };

function buffersEqual(a: Buffer | undefined, b: Buffer | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.equals(b);
}

interface AuthoritativePrimaryResolution {
  state: 'before' | 'after';
  rawBuf: Buffer | undefined;
  records: MemoryRecord[];
}

interface PostPrimaryCommitContext {
  txId: string;
  operation: 'supersede' | 'setAndSupersede';
}

const MEMORY_STORE_ARTIFACT_FILENAMES = [
  'memory_store.json',
  'memory_store.json.bak',
  'memory_store.json.tmp',
  'memory_store.json.pending.json',
  'memory_store.json.write-intent.json',
  'memory_store.json.rejected-tmp.json',
  'memory_store.json.tombstones.ndjson',
  'memory_store.json.lock'
] as const;

/**
 * Returns true if any authoritative memory persistence artifact (primary, backup,
 * temp, pending transaction marker, durable tombstone journal, or lock sentinel)
 * exists in `baseDir`. Used by callers that must avoid creating `.hypersabmemory/`
 * on uninitialized workspaces while never bypassing integrity/lock checks once any
 * memory artifact exists.
 */
export function hasMemoryStoreArtifacts(baseDir: string): boolean {
  if (!fs.existsSync(baseDir)) return false;
  return MEMORY_STORE_ARTIFACT_FILENAMES.some((name) => fs.existsSync(path.join(baseDir, name)));
}

export class SqliteStore {
  private readonly baseDir: string;
  private storagePath: string;
  private memoryMap: Map<string, MemoryRecord> = new Map();
  private loadedFile?: string;
  private loadedBuffer?: Buffer;
  private loadedTombstonesBuffer?: Buffer;
  private loadedPendingBuffer?: Buffer;
  private cachedActive?: MemoryRecord[];
  private failedTemporaryContents?: string;
  private lastStateClassification?: MemoryStoreStateClassification;
  private initialized = false;
  private cacheEpoch = 0;
  private lockedReadSeq = 0;
  private lockedSnapshotToken?: ActiveMemorySnapshotToken;
  private boundOwnershipId: string | null | undefined;
  private readonly skipOwnershipCheck: boolean;

  constructor(
    baseDir: string = '.hypersabmemory',
    deferLoad = false,
    options?: { expectedOwnershipId?: string | null; skipOwnershipCheck?: boolean }
  ) {
    this.baseDir = baseDir;
    this.storagePath = path.join(baseDir, 'memory_store.json');
    this.skipOwnershipCheck = options?.skipOwnershipCheck === true;
    this.boundOwnershipId = options?.expectedOwnershipId !== undefined
      ? options.expectedOwnershipId
      : this.skipOwnershipCheck
        ? undefined
        : captureBackendOwnershipId(baseDir);
    this.ensureStorageDir(baseDir);
    if (!deferLoad) this.loadStore(true, false);
  }

  private assertJsonOwnership(operation: MemoryOperationKind): void {
    if (this.skipOwnershipCheck) return;
    assertBackendOwned(this.baseDir, 'json', this.boundOwnershipId, operation);
  }

  private ensureStorageDir(dir: string): void {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private get lockPath(): string {
    return `${this.storagePath}.lock`;
  }

  private get tombstonePath(): string {
    return `${this.storagePath}.tombstones.ndjson`;
  }

  private get pendingPath(): string {
    return `${this.storagePath}.pending.json`;
  }

  private get rejectedTmpPath(): string {
    return `${this.storagePath}.rejected-tmp.json`;
  }

  private get writeIntentPath(): string {
    return `${this.storagePath}.write-intent.json`;
  }

  private writeDirectDurable(filePath: string, payload: string): void {
    const buf = Buffer.from(payload, 'utf-8');
    const fd = fs.openSync(filePath, 'w');
    try {
      writeBufferCompletely(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  private persistWriteIntent(payload: string): void {
    const intent = {
      version: 1,
      state: 'preparing' as const,
      sha256: sha256Hex(Buffer.from(payload, 'utf-8')),
      startedAt: new Date().toISOString()
    };
    // Write-ahead marker persisted BEFORE creating or renaming `.tmp`.
    // Correctness never depends on writing another file after EIO/ENOSPC occurs.
    this.writeDirectDurable(this.writeIntentPath, JSON.stringify(intent));
  }

  private clearWriteIntent(): void {
    try {
      if (fs.existsSync(this.writeIntentPath)) {
        fs.rmSync(this.writeIntentPath, { force: true });
      }
    } catch {
      // Primary is already committed; leftover intent marker still blocks stale `.tmp` adoption.
    }
  }

  private hasWriteIntentMarker(): boolean {
    try {
      fs.lstatSync(this.writeIntentPath);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
    }
  }

  private readRejectedTmpHashes(): Set<string> {
    const rejected = new Set<string>();
    try {
      const raw = fs.readFileSync(this.rejectedTmpPath, 'utf-8');
      const parsed = JSON.parse(raw) as { sha256?: unknown; tmpSha256?: unknown; hashes?: unknown };
      if (typeof parsed?.sha256 === 'string' && parsed.sha256.length > 0) {
        rejected.add(parsed.sha256.toLowerCase());
      }
      if (typeof parsed?.tmpSha256 === 'string' && parsed.tmpSha256.length > 0) {
        rejected.add(parsed.tmpSha256.toLowerCase());
      }
      if (Array.isArray(parsed?.hashes)) {
        for (const h of parsed.hashes) {
          if (typeof h === 'string' && h.length > 0) rejected.add(h.toLowerCase());
        }
      }
    } catch {
      // Absent or unreadable sidecar marker does not override valid primary/backup state.
    }
    return rejected;
  }

  private recordRejectedTmp(payload: string, err: unknown): void {
    try {
      const hashes = new Set<string>([sha256Hex(Buffer.from(payload, 'utf-8'))]);
      let tmpSha256: string | undefined;
      try {
        tmpSha256 = sha256Hex(fs.readFileSync(`${this.storagePath}.tmp`));
        hashes.add(tmpSha256);
      } catch {
        // Temp file may not exist or be unreadable.
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      const marker = {
        version: 1,
        outcome: 'rejected' as const,
        sha256: sha256Hex(Buffer.from(payload, 'utf-8')),
        ...(tmpSha256 ? { tmpSha256 } : {}),
        hashes: Array.from(hashes),
        failedAt: new Date().toISOString(),
        ...(typeof code === 'string' ? { errorCode: code } : {}),
        reason: err instanceof Error ? err.message : String(err)
      };
      // Write directly (no rename) so a failing renameSync does not prevent persisting
      // the rejection marker or skew atomic-rename attempt counts.
      const fd = fs.openSync(this.rejectedTmpPath, 'w');
      try {
        const buf = Buffer.from(JSON.stringify(marker), 'utf-8');
        fs.writeSync(fd, buf, 0, buf.length);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Never mask the original primary write error if the directory is read-only or full.
    }
  }

  private clearRejectedTmp(): void {
    try {
      if (fs.existsSync(this.rejectedTmpPath)) {
        fs.rmSync(this.rejectedTmpPath, { force: true });
      }
    } catch {
      // Best-effort cleanup after primary commit succeeded.
    }
  }

  private buildPendingRecoveryGuidance(txId: string, operation: 'supersede' | 'setAndSupersede'): string {
    return (
      `Authoritative primary "${this.storagePath}" may already reflect ${operation} (tx ${txId}) ` +
      `and "${this.pendingPath}" was retained. Do not delete "${this.pendingPath}" manually. ` +
      `Restore write/sync access to "${this.tombstonePath}" (and resolve any stale "${this.lockPath}" after stopping all writers), ` +
      `then run a locked write so recovery synchronizes the tombstone journal and clears the pending marker.`
    );
  }

  private invalidateCache(): void {
    this.loadedFile = undefined;
    this.loadedBuffer = undefined;
    this.loadedTombstonesBuffer = undefined;
    this.loadedPendingBuffer = undefined;
    this.cachedActive = undefined;
    this.lockedSnapshotToken = undefined;
    this.cacheEpoch += 1;
  }

  public getCacheEpoch(): number {
    return this.cacheEpoch;
  }

  private captureLockedSnapshotToken(): void {
    if (
      this.loadedFile !== this.storagePath ||
      !this.loadedBuffer ||
      this.loadedPendingBuffer !== undefined ||
      this.lastStateClassification !== 'valid_primary'
    ) {
      this.lockedSnapshotToken = undefined;
      return;
    }
    this.lockedReadSeq += 1;
    if (this.lockedSnapshotToken && this.lockedSnapshotToken.epoch === this.cacheEpoch) {
      return;
    }
    this.lockedSnapshotToken = {
      epoch: this.cacheEpoch,
      storeSha256: sha256Hex(this.loadedBuffer),
      tombstoneSha256: this.loadedTombstonesBuffer ? sha256Hex(this.loadedTombstonesBuffer) : null
    };
  }

  private applyLoadedCandidate(
    filePath: string,
    rawBuf: Buffer,
    records: MemoryRecord[],
    tombstones: Iterable<DurableTombstone>,
    tombstoneBuf: Buffer | undefined,
    classification: 'valid_primary' | 'recoverable_fallback'
  ): void {
    this.memoryMap.clear();
    for (const record of records) {
      this.memoryMap.set(record.id, record);
    }
    this.applyTombstonesMap(tombstones);
    this.loadedFile = filePath;
    this.loadedBuffer = rawBuf;
    this.loadedTombstonesBuffer = tombstoneBuf;
    this.loadedPendingBuffer = undefined;
    this.cachedActive = undefined;
    this.lockedSnapshotToken = undefined;
    this.lastStateClassification = classification;
    this.cacheEpoch += 1;
  }

  private inspectStoreCandidate(
    filePath: string,
    allowCacheHit: boolean,
    tombstoneBuf: Buffer | undefined
  ): StoreCandidateInspection {
    const isTempCandidate = filePath === `${this.storagePath}.tmp`;
    let rawBuf: Buffer;
    try {
      rawBuf = fs.readFileSync(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { status: 'absent' };
      }
      // Directory fault-injection on `.tmp` without any primary or backup carries no record bytes.
      if (isTempCandidate && code === 'EISDIR') {
        return { status: 'ignored_failed_tmp' };
      }
      return {
        status: 'unreadable',
        file: filePath,
        reason: err instanceof Error ? err.message : String(err),
        cause: err
      };
    }

    if (
      isTempCandidate &&
      (this.hasWriteIntentMarker() ||
        (this.failedTemporaryContents !== undefined &&
          rawBuf.toString('utf-8') === this.failedTemporaryContents) ||
        this.readRejectedTmpHashes().has(sha256Hex(rawBuf)))
    ) {
      return { status: 'ignored_failed_tmp' };
    }

    if (
      allowCacheHit &&
      filePath === this.storagePath &&
      filePath === this.loadedFile &&
      this.loadedBuffer &&
      rawBuf.equals(this.loadedBuffer) &&
      buffersEqual(tombstoneBuf, this.loadedTombstonesBuffer) &&
      this.loadedPendingBuffer === undefined
    ) {
      return { status: 'cache_hit' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBuf.toString('utf-8'));
    } catch (err) {
      return {
        status: 'unreadable',
        file: filePath,
        reason: `invalid JSON (${err instanceof Error ? err.message : String(err)})`,
        cause: err
      };
    }

    if (!Array.isArray(parsed)) {
      return {
        status: 'unreadable',
        file: filePath,
        reason: 'expected a JSON array of memory records'
      };
    }

    for (let i = 0; i < parsed.length; i++) {
      if (!isValidMemoryRecord(parsed[i])) {
        return {
          status: 'unreadable',
          file: filePath,
          reason: `malformed memory record entry at index ${i}`
        };
      }
    }

    return { status: 'valid', rawBuf, records: parsed as MemoryRecord[] };
  }

  private tryStatSize(filePath: string): number | undefined {
    try {
      return fs.statSync(filePath).size;
    } catch {
      return undefined;
    }
  }

  private readTombstonesRaw(postCommitCtx?: PostPrimaryCommitContext): Buffer | undefined {
    try {
      return fs.readFileSync(this.tombstonePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw new MemoryStoreIntegrityError(
        'TOMBSTONE_JOURNAL_UNREADABLE',
        `Unable to read tombstone journal "${this.tombstonePath}": ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: postCommitCtx ? 'uncertain' : 'definite_failure',
          operation: postCommitCtx?.operation,
          txId: postCommitCtx?.txId,
          ...(postCommitCtx
            ? { recoveryGuidance: this.buildPendingRecoveryGuidance(postCommitCtx.txId, postCommitCtx.operation) }
            : {})
        }
      );
    }
  }

  private readPendingMarkerRaw(): Buffer | undefined {
    try {
      return fs.readFileSync(this.pendingPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_UNREADABLE',
        `Unable to read pending transaction marker "${this.pendingPath}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err, outcome: 'uncertain', operation: 'recovery' }
      );
    }
  }

  private parsePendingMarker(rawBuf: Buffer): PendingSupersessionMarker {
    if (rawBuf.length === 0 || rawBuf.length > MAX_PENDING_MARKER_BYTES) {
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_CORRUPT',
        `Pending transaction marker "${this.pendingPath}" has invalid byte length ${rawBuf.length}.`,
        { outcome: 'uncertain', operation: 'recovery' }
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBuf.toString('utf-8'));
    } catch (err) {
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_CORRUPT',
        `Corrupt JSON in pending transaction marker "${this.pendingPath}".`,
        { cause: err, outcome: 'uncertain', operation: 'recovery' }
      );
    }
    if (!isValidPendingMarker(parsed)) {
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_CORRUPT',
        `Malformed pending transaction marker "${this.pendingPath}".`,
        { outcome: 'uncertain', operation: 'recovery' }
      );
    }
    return {
      schemaVersion: 1,
      txId: parsed.txId,
      operation: parsed.operation,
      createdAt: parsed.createdAt,
      beforePrimarySha256: parsed.beforePrimarySha256,
      afterPrimarySha256: parsed.afterPrimarySha256,
      tombstones: parsed.tombstones.map((entry) => ({
        id: entry.id,
        status: entry.status,
        invalidAt: entry.invalidAt,
        ...(entry.supersededBy !== undefined ? { supersededBy: entry.supersededBy } : {})
      }))
    };
  }

  private writePendingMarker(marker: PendingSupersessionMarker): void {
    const payload = JSON.stringify(marker, null, 2);
    try {
      writeAtomicText(this.pendingPath, payload);
      this.loadedPendingBuffer = undefined;
    } catch (err) {
      try {
        fs.rmSync(`${this.pendingPath}.tmp`, { force: true });
      } catch {
        // best-effort temp cleanup
      }
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_WRITE_FAILED',
        `Failed to persist pending transaction marker "${this.pendingPath}": ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: 'definite_failure',
          operation: marker.operation,
          txId: marker.txId
        }
      );
    }
  }

  private clearPendingMarker(postCommitCtx?: PostPrimaryCommitContext): void {
    try {
      fs.unlinkSync(this.pendingPath);
      this.loadedPendingBuffer = undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.loadedPendingBuffer = undefined;
        return;
      }
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_CLEAR_UNCERTAIN',
        `Committed transaction could not clear pending marker "${this.pendingPath}": ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: 'uncertain',
          operation: postCommitCtx?.operation ?? 'recovery',
          txId: postCommitCtx?.txId,
          ...(postCommitCtx
            ? { recoveryGuidance: this.buildPendingRecoveryGuidance(postCommitCtx.txId, postCommitCtx.operation) }
            : {})
        }
      );
    }
    try {
      fs.rmSync(`${this.pendingPath}.tmp`, { force: true });
    } catch {
      // best-effort temp cleanup
    }
  }

  private readAuthoritativePrimaryForPending(marker: PendingSupersessionMarker): AuthoritativePrimaryResolution {
    let rawBuf: Buffer;
    try {
      rawBuf = fs.readFileSync(this.storagePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && marker.beforePrimarySha256 === ABSENT_PRIMARY_DIGEST) {
        return { state: 'before', rawBuf: undefined, records: [] };
      }
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_PRIMARY_UNREADABLE',
        `Authoritative primary "${this.storagePath}" is unreadable while pending transaction ${marker.txId} (${marker.operation}) is unresolved; failing closed without falling back to stale backups.`,
        {
          cause: err,
          outcome: 'uncertain',
          operation: marker.operation,
          txId: marker.txId,
          recoveryGuidance: this.buildPendingRecoveryGuidance(marker.txId, marker.operation)
        }
      );
    }

    let data: unknown;
    try {
      data = JSON.parse(rawBuf.toString('utf-8'));
    } catch (err) {
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_PRIMARY_UNREADABLE',
        `Authoritative primary "${this.storagePath}" contains unreadable JSON while pending transaction ${marker.txId} (${marker.operation}) is unresolved; failing closed without falling back to stale backups.`,
        {
          cause: err,
          outcome: 'uncertain',
          operation: marker.operation,
          txId: marker.txId,
          recoveryGuidance: this.buildPendingRecoveryGuidance(marker.txId, marker.operation)
        }
      );
    }
    if (!Array.isArray(data)) {
      throw new MemoryStoreIntegrityError(
        'PENDING_TRANSACTION_PRIMARY_UNREADABLE',
        `Authoritative primary "${this.storagePath}" is not a JSON record array while pending transaction ${marker.txId} (${marker.operation}) is unresolved; failing closed.`,
        {
          outcome: 'uncertain',
          operation: marker.operation,
          txId: marker.txId,
          recoveryGuidance: this.buildPendingRecoveryGuidance(marker.txId, marker.operation)
        }
      );
    }

    const digest = sha256Hex(rawBuf);
    if (digest === marker.beforePrimarySha256) {
      return { state: 'before', rawBuf, records: data as MemoryRecord[] };
    }
    if (digest === marker.afterPrimarySha256) {
      return { state: 'after', rawBuf, records: data as MemoryRecord[] };
    }

    throw new MemoryStoreIntegrityError(
      'PENDING_TRANSACTION_STATE_AMBIGUOUS',
      `Authoritative primary "${this.storagePath}" digest ${digest} matches neither pre-operation (${marker.beforePrimarySha256}) nor committed (${marker.afterPrimarySha256}) state for pending transaction ${marker.txId}; failing closed.`,
      {
        outcome: 'uncertain',
        operation: marker.operation,
        txId: marker.txId,
        recoveryGuidance: this.buildPendingRecoveryGuidance(marker.txId, marker.operation)
      }
    );
  }

  /**
   * Synchronize an already-populated tombstone journal via fsyncSync before clearing a committed
   * pending marker. Guarantees durability even when recovery finds all required entries already
   * visible in OS page cache after a pre-fsync crash.
   */
  private syncExistingJournalSafely(postCommitCtx: PostPrimaryCommitContext): void {
    const recoveryGuidance = this.buildPendingRecoveryGuidance(postCommitCtx.txId, postCommitCtx.operation);
    let fd: number;
    try {
      // Open writable ('r+') because Windows FlushFileBuffers / fsyncSync requires write access.
      fd = fs.openSync(this.tombstonePath, 'r+');
    } catch (err) {
      this.removeStaleBackup();
      throw new MemoryStoreIntegrityError(
        'TOMBSTONE_JOURNAL_SYNC_UNCERTAIN',
        `Unable to open verified tombstone journal "${this.tombstonePath}" for synchronization before clearing pending marker ${postCommitCtx.txId}: ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: 'uncertain',
          operation: postCommitCtx.operation,
          txId: postCommitCtx.txId,
          recoveryGuidance
        }
      );
    }

    let closed = false;
    try {
      fs.fsyncSync(fd);
    } catch (err) {
      closed = true;
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close on fsync failure
      }
      this.removeStaleBackup();
      throw new MemoryStoreIntegrityError(
        'TOMBSTONE_JOURNAL_SYNC_UNCERTAIN',
        `Failed to synchronize verified tombstone journal "${this.tombstonePath}" before clearing pending marker ${postCommitCtx.txId}: ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: 'uncertain',
          operation: postCommitCtx.operation,
          txId: postCommitCtx.txId,
          recoveryGuidance
        }
      );
    }

    if (!closed) {
      try {
        fs.closeSync(fd);
      } catch (err) {
        this.removeStaleBackup();
        throw new MemoryStoreIntegrityError(
          'TOMBSTONE_JOURNAL_SYNC_UNCERTAIN',
          `Synchronized tombstone journal "${this.tombstonePath}" but failed to close descriptor before clearing pending marker ${postCommitCtx.txId}: ${err instanceof Error ? err.message : String(err)}`,
          {
            cause: err,
            outcome: 'uncertain',
            operation: postCommitCtx.operation,
            txId: postCommitCtx.txId,
            recoveryGuidance
          }
        );
      }
    }
  }

  private resolvePendingTransactionUnderLock(): void {
    // Under exclusive lock, any leftover .pending.json.tmp is from an earlier interrupted marker write.
    try {
      fs.rmSync(`${this.pendingPath}.tmp`, { force: true });
    } catch {
      // best-effort temp cleanup
    }

    const pendingBuf = this.readPendingMarkerRaw();
    if (pendingBuf === undefined) return;

    const marker = this.parsePendingMarker(pendingBuf);
    const postCommitCtx: PostPrimaryCommitContext = {
      txId: marker.txId,
      operation: marker.operation
    };
    const existingJournalBuf = this.readTombstonesRaw(postCommitCtx);
    const existingTombstones = this.parseTombstones(existingJournalBuf, postCommitCtx);
    const authoritative = this.readAuthoritativePrimaryForPending(marker);

    if (authoritative.state === 'before') {
      // Primary replacement did not commit: resolve without invalidating the old record.
      try {
        fs.rmSync(`${this.storagePath}.tmp`, { force: true });
      } catch {
        // best-effort cleanup of uncommitted primary temp payload
      }
      this.clearPendingMarker();
      this.invalidateCache();
      return;
    }

    // Primary replacement committed: reconcile missing entries or explicitly fsync existing journal
    // before clearing the pending marker.
    const missing: DurableTombstone[] = [];
    for (const required of marker.tombstones) {
      const recorded = existingTombstones.get(required.id);
      if (recorded?.status === 'forgotten') continue;
      if (
        recorded?.status === 'superseded' &&
        (required.supersededBy === undefined || recorded.supersededBy === required.supersededBy)
      ) {
        continue;
      }
      missing.push(required);
    }

    if (missing.length > 0) {
      this.appendTombstonesSafely(missing, true, postCommitCtx);
    } else {
      // All required entries are already present in existingTombstones; still synchronize the journal
      // explicitly before clearing the marker in case the prior writer crashed before fsyncSync().
      this.syncExistingJournalSafely(postCommitCtx);
    }

    this.updateBackup();
    this.clearPendingMarker(postCommitCtx);
    this.invalidateCache();
  }

  private parseTombstones(
    rawBuf: Buffer | undefined,
    postCommitCtx?: PostPrimaryCommitContext
  ): Map<string, DurableTombstone> {
    const tombstones = new Map<string, DurableTombstone>();
    if (!rawBuf) return tombstones;
    const lines = rawBuf.toString('utf-8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].replace(/\r$/, '').trim();
      if (!trimmed) continue;
      const isFinalUnterminatedLine = i === lines.length - 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        if (isFinalUnterminatedLine) {
          if (!requests.getStore()) console.warn(
            `[HyperSABMemory :: SqliteStore] Ignoring incomplete trailing tombstone line in ${this.tombstonePath}.`
          );
          continue;
        }
        throw new MemoryStoreIntegrityError(
          'TOMBSTONE_JOURNAL_CORRUPT',
          `Corrupt interior tombstone entry at line ${i + 1} in "${this.tombstonePath}".`,
          {
            cause: err,
            outcome: postCommitCtx ? 'uncertain' : 'definite_failure',
            operation: postCommitCtx?.operation,
            txId: postCommitCtx?.txId,
            ...(postCommitCtx
              ? { recoveryGuidance: this.buildPendingRecoveryGuidance(postCommitCtx.txId, postCommitCtx.operation) }
              : {})
          }
        );
      }
      if (!isValidDurableTombstone(parsed)) {
        if (isFinalUnterminatedLine) {
          if (!requests.getStore()) console.warn(
            `[HyperSABMemory :: SqliteStore] Ignoring invalid trailing tombstone entry in ${this.tombstonePath}.`
          );
          continue;
        }
        throw new MemoryStoreIntegrityError(
          'TOMBSTONE_JOURNAL_CORRUPT',
          `Malformed interior tombstone entry at line ${i + 1} in "${this.tombstonePath}".`,
          {
            outcome: postCommitCtx ? 'uncertain' : 'definite_failure',
            operation: postCommitCtx?.operation,
            txId: postCommitCtx?.txId,
            ...(postCommitCtx
              ? { recoveryGuidance: this.buildPendingRecoveryGuidance(postCommitCtx.txId, postCommitCtx.operation) }
              : {})
          }
        );
      }
      const existing = tombstones.get(parsed.id);
      if (existing?.status === 'forgotten' && parsed.status !== 'forgotten') {
        continue;
      }
      tombstones.set(parsed.id, {
        id: parsed.id,
        status: parsed.status,
        invalidAt: parsed.invalidAt,
        ...(typeof parsed.supersededBy === 'string' && parsed.supersededBy.length > 0
          ? { supersededBy: parsed.supersededBy }
          : {})
      });
    }
    return tombstones;
  }

  private applyTombstonesMap(tombstones: Iterable<DurableTombstone>): void {
    for (const tomb of tombstones) {
      const rec = this.memoryMap.get(tomb.id);
      if (!rec) continue;
      if (rec.status === 'forgotten') continue;
      if (rec.status !== tomb.status || (tomb.supersededBy && !(rec.tags ?? []).includes(`superseded-by:${tomb.supersededBy}`))) {
        const tags = tomb.supersededBy && !(rec.tags ?? []).includes(`superseded-by:${tomb.supersededBy}`)
          ? [...(rec.tags ?? []), `superseded-by:${tomb.supersededBy}`]
          : rec.tags;
        this.memoryMap.set(tomb.id, {
          ...rec,
          status: tomb.status,
          invalidAt: rec.invalidAt ?? tomb.invalidAt,
          ...(tags !== undefined ? { tags } : {})
        });
      }
    }
    this.cachedActive = Array.from(this.memoryMap.values()).filter(
      (record) => (record.status ?? 'active') === 'active'
    );
  }

  private truncateJournalTailTo(byteLength: number): void {
    const fd = fs.openSync(this.tombstonePath, 'r+');
    try {
      fs.ftruncateSync(fd, byteLength);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  private appendTombstones(
    entries: DurableTombstone[],
    postCommitCtx?: PostPrimaryCommitContext,
    operationHint?: MemoryOperationKind
  ): void {
    if (entries.length === 0) return;

    const effectiveOp: MemoryOperationKind | undefined = postCommitCtx?.operation ?? operationHint;
    const recoveryGuidance = postCommitCtx
      ? this.buildPendingRecoveryGuidance(postCommitCtx.txId, postCommitCtx.operation)
      : undefined;

    const existingBuf = this.readTombstonesRaw(postCommitCtx);
    // Validate interior entries before appending so we never write onto a corrupt journal.
    this.parseTombstones(existingBuf, postCommitCtx);

    let prefix = '';
    let baseByteLength = existingBuf ? existingBuf.length : 0;

    if (existingBuf && existingBuf.length > 0 && existingBuf[existingBuf.length - 1] !== 0x0a) {
      const lastNl = existingBuf.lastIndexOf(0x0a);
      const tail = existingBuf.subarray(lastNl + 1).toString('utf-8').trim();
      if (tail.length === 0) {
        const cleanLength = lastNl + 1;
        this.truncateJournalTailTo(cleanLength);
        baseByteLength = cleanLength;
      } else {
        let validTail = false;
        try {
          validTail = isValidDurableTombstone(JSON.parse(tail));
        } catch {
          validTail = false;
        }
        if (validTail) {
          prefix = '\n';
        } else {
          // Discard only the uncommitted truncated trailing fragment, preserving all earlier acknowledged entries.
          const cleanLength = lastNl + 1;
          this.truncateJournalTailTo(cleanLength);
          baseByteLength = cleanLength;
        }
      }
    }

    const payloadText = prefix + entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    const payloadBuf = Buffer.from(payloadText, 'utf-8');

    let fd: number;
    try {
      fd = fs.openSync(this.tombstonePath, 'a');
    } catch (err) {
      throw new MemoryStoreIntegrityError(
        'TOMBSTONE_JOURNAL_WRITE_FAILED',
        `Failed to open durable invalidation journal "${this.tombstonePath}" for append: ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: postCommitCtx ? 'uncertain' : 'definite_failure',
          operation: effectiveOp,
          txId: postCommitCtx?.txId,
          recoveryGuidance
        }
      );
    }

    let closed = false;
    let writeStarted = false;
    let allBytesWritten = false;
    const expectedFinalSize = baseByteLength + payloadBuf.length;

    const closeBestEffort = (): void => {
      if (closed) return;
      closed = true;
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close on error path
      }
    };

    try {
      const openSize = fs.fstatSync(fd).size;
      if (openSize !== baseByteLength) {
        throw new MemoryStoreIntegrityError(
          'TOMBSTONE_JOURNAL_WRITE_FAILED',
          `Journal size changed unexpectedly before append (expected ${baseByteLength} bytes, observed ${openSize} bytes).`,
          {
            outcome: postCommitCtx ? 'uncertain' : 'definite_failure',
            operation: effectiveOp,
            txId: postCommitCtx?.txId,
            recoveryGuidance
          }
        );
      }

      writeStarted = true;
      const writtenBytes = writeBufferCompletely(fd, payloadBuf);
      if (writtenBytes !== payloadBuf.length) {
        throw new ShortWriteError(
          `Short write on tombstone journal: wrote ${writtenBytes}/${payloadBuf.length} bytes.`,
          writtenBytes,
          payloadBuf.length
        );
      }

      const afterWriteSize = fs.fstatSync(fd).size;
      if (afterWriteSize < expectedFinalSize) {
        throw new ShortWriteError(
          `Incomplete tombstone journal write on disk: expected >= ${expectedFinalSize} bytes, observed ${afterWriteSize} bytes.`,
          Math.max(0, afterWriteSize - baseByteLength),
          payloadBuf.length
        );
      }

      allBytesWritten = true;
      fs.fsyncSync(fd);
    } catch (err) {
      let sizeBeforeRollback: number | undefined;
      try {
        sizeBeforeRollback = fs.fstatSync(fd).size;
      } catch {
        sizeBeforeRollback = undefined;
      }

      if (allBytesWritten) {
        // All entry bytes were already written; fsyncSync failed -> persistence state is uncertain.
        // Never truncate away a completely written tombstone entry.
        closeBestEffort();
        if (err instanceof MemoryStoreIntegrityError && (!postCommitCtx || err.outcome === 'uncertain')) {
          throw err;
        }
        throw new MemoryStoreIntegrityError(
          'TOMBSTONE_JOURNAL_SYNC_UNCERTAIN',
          `Durable invalidation journal "${this.tombstonePath}" wrote all ${payloadBuf.length} bytes but fsync failed (persistence outcome uncertain): ${err instanceof Error ? err.message : String(err)}`,
          {
            cause: err,
            outcome: 'uncertain',
            operation: effectiveOp,
            txId: postCommitCtx?.txId,
            recoveryGuidance
          }
        );
      }

      closeBestEffort();

      if (writeStarted) {
        try {
          this.truncateJournalTailTo(baseByteLength);
        } catch {
          // Best-effort cleanup of incomplete partial tail; earlier acknowledged lines stay intact.
        }
      }

      const finalSize = this.tryStatSize(this.tombstonePath);
      const definitelyIncompleteJournal =
        !writeStarted ||
        (finalSize !== undefined && finalSize < expectedFinalSize) ||
        (sizeBeforeRollback !== undefined && sizeBeforeRollback < expectedFinalSize);

      // Once primary has already been replaced, the overall transaction outcome is ALWAYS uncertain
      // even when the journal itself definitely failed to open/write.
      const effectiveOutcome: PersistenceOutcome = postCommitCtx
        ? 'uncertain'
        : definitelyIncompleteJournal
          ? 'definite_failure'
          : 'uncertain';

      const effectiveCode: MemoryStoreIntegrityErrorCode =
        definitelyIncompleteJournal ? 'TOMBSTONE_JOURNAL_WRITE_FAILED' : 'TOMBSTONE_JOURNAL_SYNC_UNCERTAIN';

      if (
        err instanceof MemoryStoreIntegrityError &&
        err.outcome === effectiveOutcome &&
        (!postCommitCtx || (err.txId === postCommitCtx.txId && err.operation === postCommitCtx.operation))
      ) {
        throw err;
      }

      throw new MemoryStoreIntegrityError(
        effectiveCode,
        `Failed to write complete durable invalidation entry (${payloadBuf.length} bytes) to "${this.tombstonePath}": ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err instanceof MemoryStoreIntegrityError ? err.cause ?? err : err,
          outcome: effectiveOutcome,
          operation: effectiveOp,
          txId: postCommitCtx?.txId,
          recoveryGuidance
        }
      );
    }

    // All bytes written and synchronized; close fd and report uncertain if close itself fails.
    closed = true;
    try {
      fs.closeSync(fd);
    } catch (err) {
      throw new MemoryStoreIntegrityError(
        'TOMBSTONE_JOURNAL_SYNC_UNCERTAIN',
        `Durable invalidation journal "${this.tombstonePath}" synced ${payloadBuf.length} bytes but close failed (persistence outcome uncertain): ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: 'uncertain',
          operation: effectiveOp,
          txId: postCommitCtx?.txId,
          recoveryGuidance
        }
      );
    }

    this.loadedTombstonesBuffer = undefined;
  }

  private appendTombstonesSafely(
    entries: DurableTombstone[],
    removeBackupOnFail: boolean,
    postCommitCtx?: PostPrimaryCommitContext,
    operationHint?: MemoryOperationKind
  ): void {
    try {
      this.appendTombstones(entries, postCommitCtx, operationHint);
    } catch (err) {
      if (removeBackupOnFail) {
        this.removeStaleBackup();
      }
      if (err instanceof MemoryStoreIntegrityError) {
        if (postCommitCtx && (err.outcome !== 'uncertain' || !err.txId || !err.recoveryGuidance)) {
          throw new MemoryStoreIntegrityError(err.code, err.message, {
            cause: err.cause ?? err,
            outcome: 'uncertain',
            operation: postCommitCtx.operation,
            txId: postCommitCtx.txId,
            recoveryGuidance: this.buildPendingRecoveryGuidance(postCommitCtx.txId, postCommitCtx.operation)
          });
        }
        throw err;
      }
      throw new MemoryStoreIntegrityError(
        'TOMBSTONE_JOURNAL_WRITE_FAILED',
        `Failed to append durable invalidation journal "${this.tombstonePath}": ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: postCommitCtx ? 'uncertain' : 'definite_failure',
          operation: postCommitCtx?.operation ?? operationHint,
          txId: postCommitCtx?.txId,
          ...(postCommitCtx
            ? { recoveryGuidance: this.buildPendingRecoveryGuidance(postCommitCtx.txId, postCommitCtx.operation) }
            : {})
        }
      );
    }
  }

  private reconcileTombstonesUnderLock(): void {
    const tombstones = this.parseTombstones(this.readTombstonesRaw());
    const missing: DurableTombstone[] = [];
    for (const rec of this.memoryMap.values()) {
      if (rec.status !== 'forgotten' && rec.status !== 'superseded') continue;
      const recorded = tombstones.get(rec.id);
      if (recorded?.status === 'forgotten') continue;
      if (recorded?.status === 'superseded' && rec.status === 'superseded') continue;
      const supersededByTag = rec.tags?.find((t) => t.startsWith('superseded-by:'));
      missing.push({
        id: rec.id,
        status: rec.status,
        invalidAt: rec.invalidAt ?? rec.timestamp,
        ...(supersededByTag ? { supersededBy: supersededByTag.slice('superseded-by:'.length) } : {})
      });
    }
    if (missing.length > 0) {
      this.appendTombstonesSafely(missing, false, undefined, 'recovery');
    }
  }

  private loadFromPendingState(pendingBuf: Buffer): void {
    this.lastStateClassification = 'pending_transaction';
    const marker = this.parsePendingMarker(pendingBuf);
    const tombstoneBuf = this.readTombstonesRaw();
    const tombstones = this.parseTombstones(tombstoneBuf);
    const authoritative = this.readAuthoritativePrimaryForPending(marker);

    if (
      this.loadedFile === this.storagePath &&
      buffersEqual(authoritative.rawBuf, this.loadedBuffer) &&
      buffersEqual(tombstoneBuf, this.loadedTombstonesBuffer) &&
      buffersEqual(pendingBuf, this.loadedPendingBuffer)
    ) {
      return;
    }

    this.memoryMap.clear();
    for (const record of authoritative.records) {
      this.memoryMap.set(record.id, record);
    }
    this.applyTombstonesMap(tombstones.values());
    if (authoritative.state === 'after') {
      this.applyTombstonesMap(marker.tombstones);
    }
    this.loadedFile = this.storagePath;
    this.loadedBuffer = authoritative.rawBuf;
    this.loadedTombstonesBuffer = tombstoneBuf;
    this.loadedPendingBuffer = pendingBuf;
    this.cachedActive = undefined;
    this.lockedSnapshotToken = undefined;
    this.cacheEpoch += 1;
  }

  private loadStoreLocked(warnWhenMissing: boolean): void {
    this.assertJsonOwnership('read');
    // 1) Check pending transaction marker under the exclusive lock.
    const pendingBuf = this.readPendingMarkerRaw();
    if (pendingBuf !== undefined) {
      this.loadFromPendingState(pendingBuf);
      return;
    }

    // 2) Always validate durable tombstone journal under the exclusive lock
    //    (covers populated, fallback, and valid journal-only stores uniformly).
    const tombstoneBuf = this.readTombstonesRaw();
    const tombstones = this.parseTombstones(tombstoneBuf);

    // 3) Authoritative primary store (warm-cache reuse only under exclusive lock after
    //    verifying pending-marker absence and identical primary + tombstone bytes).
    const primary = this.inspectStoreCandidate(this.storagePath, true, tombstoneBuf);
    if (primary.status === 'cache_hit') {
      this.lastStateClassification = 'valid_primary';
      this.captureLockedSnapshotToken();
      return;
    }
    if (primary.status === 'valid') {
      this.applyLoadedCandidate(
        this.storagePath,
        primary.rawBuf,
        primary.records,
        tombstones.values(),
        tombstoneBuf,
        'valid_primary'
      );
      this.captureLockedSnapshotToken();
      return;
    }

    const tmpPath = `${this.storagePath}.tmp`;
    const bakPath = `${this.storagePath}.bak`;

    // 4) Interrupted atomic write (.tmp) — read-only recovery under exclusive lock with
    //    confirmed absence of pending transaction marker and unreadable/absent primary.
    const tmpCandidate = this.inspectStoreCandidate(tmpPath, false, tombstoneBuf);
    if (tmpCandidate.status === 'valid') {
      this.applyLoadedCandidate(
        tmpPath,
        tmpCandidate.rawBuf,
        tmpCandidate.records,
        tombstones.values(),
        tombstoneBuf,
        'recoverable_fallback'
      );
      if (!requests.getStore()) console.warn(`[HyperSABMemory :: SqliteStore] Primary store unreadable — recovered from ${tmpPath}`);
      return;
    }

    // 5) Post-save mirror (.bak) — protected by exclusive lock + marker absence + journal.
    const bakCandidate = this.inspectStoreCandidate(bakPath, false, tombstoneBuf);
    if (bakCandidate.status === 'valid') {
      this.applyLoadedCandidate(
        bakPath,
        bakCandidate.rawBuf,
        bakCandidate.records,
        tombstones.values(),
        tombstoneBuf,
        'recoverable_fallback'
      );
      if (!requests.getStore()) console.warn(`[HyperSABMemory :: SqliteStore] Primary store unreadable — recovered from ${bakPath}`);
      return;
    }

    // 6) Unreadable or corrupt record-bearing persistence artifacts with no valid fallback:
    //    FAIL CLOSED without mutating, initializing, or reporting an empty store.
    const unreadable = [primary, tmpCandidate, bakCandidate].filter(
      (candidate): candidate is Extract<StoreCandidateInspection, { status: 'unreadable' }> =>
        candidate.status === 'unreadable'
    );
    if (unreadable.length > 0) {
      this.invalidateCache();
      this.lastStateClassification = 'unreadable_or_corrupt';
      const details = unreadable.map((entry) => `${entry.file} (${entry.reason})`).join('; ');
      throw new MemoryStoreIntegrityError(
        'MEMORY_STORE_UNREADABLE',
        `Memory store is unreadable or corrupt with no valid fallback (${details}).`,
        {
          cause: unreadable[0].cause,
          outcome: 'definite_failure',
          operation: 'read',
          recoveryGuidance:
            `Existing persistence files in "${path.dirname(this.storagePath)}" were preserved unmodified. ` +
            `Do not overwrite or delete "${this.storagePath}", "${bakPath}", or "${this.tombstonePath}"; inspect and repair or restore from a known-good backup before retrying.`
        }
      );
    }

    // 7) Truly uninitialized storage (or valid journal-only / lock-only state after clean lock acquisition):
    //    primary absent, .bak absent, .tmp absent (or this instance's ignored failed temp write), no pending tx.
    this.memoryMap.clear();
    this.loadedFile = undefined;
    this.loadedBuffer = undefined;
    this.loadedTombstonesBuffer = tombstoneBuf;
    this.loadedPendingBuffer = undefined;
    this.cachedActive = [];
    this.lockedSnapshotToken = undefined;
    this.lastStateClassification = 'uninitialized';
    this.cacheEpoch += 1;
    if (warnWhenMissing) {
      if (!requests.getStore()) console.warn('[HyperSABMemory :: SqliteStore] No readable memory store found — starting clean.');
    }
  }

  private loadStore(warnWhenMissing: boolean = true, holdingLock: boolean = false): void {
    warnWhenMissing ||= !this.initialized;
    this.initialized = true;

    if (holdingLock) {
      this.loadStoreLocked(warnWhenMissing);
      return;
    }

    try {
      withFileLock(this.lockPath, () => {
        this.loadStoreLocked(warnWhenMissing);
      });
    } catch (err) {
      if (err instanceof MemoryStoreIntegrityError) {
        throw err;
      }
      if (err instanceof LockAcquireError) {
        throw new MemoryStoreIntegrityError(
          'RECOVERY_LOCK_UNAVAILABLE',
          `Exclusive store lock "${this.lockPath}" could not be acquired for consistent read of "${this.storagePath}": ${err.message}`,
          {
            cause: err,
            outcome: 'uncertain',
            operation: 'read',
            reason: err.reason,
            recoveryGuidance:
              err.recoveryGuidance ??
              `Memory reads require permission to create "${this.lockPath}". Wait for active processes to finish, or stop all writers and readers and run "hypersabmemory recover-lock --all-writers-and-readers-stopped" if the lock is stale.`
          }
        );
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      const isPerm = code === 'EACCES' || code === 'EROFS' || code === 'EPERM';
      throw new MemoryStoreIntegrityError(
        'RECOVERY_LOCK_UNAVAILABLE',
        `Exclusive store lock "${this.lockPath}" failed during read of "${this.storagePath}": ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: 'uncertain',
          operation: 'read',
          ...(isPerm ? { reason: 'permission_denied' as const } : {}),
          recoveryGuidance: isPerm
            ? `Memory reads require write permission to create the lock sentinel "${this.lockPath}". Ensure the store directory is writable; do not delete persistence files.`
            : `Inspect "${this.lockPath}" and ensure no writer or reader is mid-transaction before retrying.`
        }
      );
    }
  }

  private writePrimaryPayload(payload: string): void {
    // Step 1: persist write-ahead intent BEFORE writing or renaming `.tmp`.
    // If this fails (e.g. ENOSPC), abort before touching `.tmp` so nothing can resurrect.
    this.persistWriteIntent(payload);
    try {
      writeAtomicText(this.storagePath, payload);
      this.failedTemporaryContents = undefined;
      this.clearWriteIntent();
      this.clearRejectedTmp();
      this.invalidateCache();
    } catch (err) {
      // Keep `.write-intent.json` on disk so even if recording `.rejected-tmp.json`
      // fails with ENOSPC, no fresh reader can ever adopt the uncommitted `.tmp` file.
      this.failedTemporaryContents = payload;
      this.recordRejectedTmp(payload, err);
      if (!requests.getStore()) console.error('[HyperSABMemory :: SqliteStore] Failed to write memory store:', err);
      throw err;
    }
  }

  private writePrimary(records: Iterable<MemoryRecord>): void {
    const arrayData = Array.from(records);
    const payload = JSON.stringify(arrayData, null, 2);
    this.writePrimaryPayload(payload);
  }

  private readCurrentPrimaryDigestUnderLock(): string {
    try {
      return sha256Hex(fs.readFileSync(this.storagePath));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return ABSENT_PRIMARY_DIGEST;
      }
      throw err;
    }
  }

  private removeStaleBackup(): void {
    try {
      fs.rmSync(`${this.storagePath}.bak`, { force: true });
    } catch (err) {
      if (!requests.getStore()) console.warn(
        `[HyperSABMemory :: SqliteStore] Unable to remove stale backup "${this.storagePath}.bak": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private updateBackup(): void {
    try {
      fs.copyFileSync(this.storagePath, `${this.storagePath}.bak`);
    } catch (err) {
      if (!requests.getStore()) console.warn(
        `[HyperSABMemory :: SqliteStore] Unable to refresh backup "${this.storagePath}.bak" (${err instanceof Error ? err.message : String(err)}); removing stale backup.`
      );
      this.removeStaleBackup();
    }
  }

  private writeRecords(records: Iterable<MemoryRecord>): void {
    this.writePrimary(records);
    this.updateBackup();
  }

  private commitSupersessionUnderLock(
    operation: 'supersede' | 'setAndSupersede',
    nextRecords: Map<string, MemoryRecord>,
    supersededEntries: DurableTombstone[],
    invalidAt: string
  ): void {
    this.reconcileTombstonesUnderLock();

    // Ensure authoritative primary reflects current valid pre-operation state before recording its digest.
    if (this.loadedFile !== undefined && this.loadedFile !== this.storagePath) {
      this.writePrimary(this.memoryMap.values());
    }

    const beforePrimarySha256 = this.readCurrentPrimaryDigestUnderLock();
    const nextPayload = JSON.stringify(Array.from(nextRecords.values()), null, 2);
    const afterPrimarySha256 = sha256Hex(Buffer.from(nextPayload, 'utf-8'));
    const txId = crypto.randomUUID();
    const postCommitCtx: PostPrimaryCommitContext = { txId, operation };

    if (beforePrimarySha256 === afterPrimarySha256) {
      this.appendTombstonesSafely(supersededEntries, true, postCommitCtx);
      this.updateBackup();
      this.invalidateCache();
      this.memoryMap = nextRecords;
      return;
    }

    const marker: PendingSupersessionMarker = {
      schemaVersion: 1,
      txId,
      operation,
      createdAt: invalidAt,
      beforePrimarySha256,
      afterPrimarySha256,
      tombstones: supersededEntries
    };

    // 1. Persist bounded pending transaction marker before mutating primary.
    this.writePendingMarker(marker);

    // 2. Replace authoritative primary atomically.
    try {
      this.writePrimaryPayload(nextPayload);
    } catch (err) {
      let confirmedUncommitted = false;
      try {
        const authoritative = this.readAuthoritativePrimaryForPending(marker);
        if (authoritative.state === 'before') {
          this.clearPendingMarker();
          confirmedUncommitted = true;
        }
      } catch {
        confirmedUncommitted = false;
      }
      if (confirmedUncommitted) {
        throw err;
      }
      // Primary may already reflect the replacement (or is unreadable/ambiguous): retain marker and report uncertain.
      throw new MemoryStoreIntegrityError(
        'SUPERSESSION_COMMIT_UNCERTAIN',
        `Primary replacement for ${operation} (tx ${txId}) failed with uncertain commit state: ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: 'uncertain',
          operation,
          txId,
          recoveryGuidance: this.buildPendingRecoveryGuidance(txId, operation)
        }
      );
    }

    // 3. Append and synchronize all required tombstones. Primary is ALREADY replaced, so every
    //    error here retains pending.json and reports outcome: 'uncertain'.
    this.appendTombstonesSafely(supersededEntries, true, postCommitCtx);

    // 4. Refresh backup best-effort (tombstones are already synced in journal).
    this.updateBackup();

    // 5. Clear marker only after transaction state is resolved and complete journal entries are synced.
    this.clearPendingMarker(postCommitCtx);
    this.memoryMap = nextRecords;
  }

  /**
   * Compatibility persistence/reconciliation checkpoint under the exclusive lock.
   * Always reloads authoritative on-disk state, pending transactions, and durable
   * tombstones under lock before rewriting primary and `.bak`, so stale instances
   * never overwrite newer acknowledged writes or resurrect forgotten/superseded records.
   */
  public saveStore(): void {
    withFileLock(this.lockPath, () => {
      this.assertJsonOwnership('recovery');
      this.resolvePendingTransactionUnderLock();
      this.loadStore(false, true);
      this.reconcileTombstonesUnderLock();
      this.writeRecords(this.memoryMap.values());
    });
  }

  public set(record: Omit<MemoryRecord, 'timestamp'> & { timestamp?: string }): MemoryRecord {
    assertValidMemoryRecordWrite(record);
    return withFileLock(this.lockPath, () => {
      this.assertJsonOwnership(record.status === 'forgotten' ? 'forget' : 'setAndSupersede');
      this.resolvePendingTransactionUnderLock();
      this.loadStore(false, true);
      this.reconcileTombstonesUnderLock();
      if (record.status === 'forgotten') {
        const invalidAt = record.invalidAt ?? new Date().toISOString();
        this.appendTombstonesSafely([{ id: record.id, status: 'forgotten', invalidAt }], false, undefined, 'forget');
        return this.applyForgetPrimaryUnderLock({ ...record, status: 'forgotten', invalidAt });
      }
      return this.applySetUnderLock(record);
    });
  }

  private applySetUnderLock(record: Omit<MemoryRecord, 'timestamp'> & { timestamp?: string }): MemoryRecord {
    assertValidMemoryRecordWrite(record);
    const fullRecord: MemoryRecord = this.cloneRecord({
      ...record,
      status: record.status ?? 'active',
      timestamp: record.timestamp ?? new Date().toISOString()
    });
    const nextRecords = new Map(this.memoryMap);
    nextRecords.set(fullRecord.id, fullRecord);
    this.writeRecords(nextRecords.values());
    this.memoryMap = nextRecords;
    return this.cloneRecord(fullRecord);
  }

  private applyForgetPrimaryUnderLock(record: Omit<MemoryRecord, 'timestamp'> & { timestamp?: string }): MemoryRecord {
    try {
      return this.applySetUnderLock(record);
    } catch (err) {
      throw new MemoryStoreIntegrityError(
        'FORGET_PRIMARY_WRITE_UNCERTAIN',
        `Durable tombstone for "${record.id}" was synchronized to "${this.tombstonePath}", but rewriting primary "${this.storagePath}" failed: ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: 'uncertain',
          operation: 'forget',
          recoveryGuidance:
            `Record "${record.id}" is already durably forgotten in "${this.tombstonePath}" and suppressed on read. ` +
            `Resolve the primary write error on "${this.storagePath}" and retry a locked write to rewrite primary cleanly.`
        }
      );
    }
  }

  /** Persist a new fact and all matching supersedes as one locked, crash-recoverable update. */
  public setAndSupersede(
    record: Omit<MemoryRecord, 'timestamp'> & { timestamp?: string },
    shouldSupersede: (existing: MemoryRecord, incoming: MemoryRecord) => boolean,
    options?: { explicitSupersedeIds?: string[]; invalidationReason?: string }
  ): MemoryRecord {
    assertValidMemoryRecordWrite(record);
    return withFileLock(this.lockPath, () => {
      this.assertJsonOwnership('setAndSupersede');
      this.resolvePendingTransactionUnderLock();
      this.loadStore(false, true);

      const rawExplicit = options?.explicitSupersedeIds ?? record.supersedesIds;
      const incomingExisting = this.memoryMap.get(record.id);
      const tombstones = this.parseTombstones(this.loadedTombstonesBuffer);
      const incomingIsTerminal =
        record.status === 'forgotten' ||
        record.status === 'superseded' ||
        incomingExisting?.status === 'forgotten' ||
        incomingExisting?.status === 'superseded' ||
        tombstones.has(record.id);

      const dedupedExplicitIds: string[] = [];
      if (rawExplicit?.length) {
        if (incomingIsTerminal) {
          throw new Error(`Cannot supersede active memory records with terminal successor "${record.id}"`);
        }
        const seenExplicit = new Set<string>();
        for (const rawId of rawExplicit) {
          if (typeof rawId !== 'string' || !rawId.trim()) {
            throw new Error('supersedesIds entries must be non-empty strings');
          }
          const targetId = rawId.trim();
          if (targetId === record.id) {
            throw new Error(`Memory record "${record.id}" cannot supersede itself`);
          }
          if (seenExplicit.has(targetId)) continue;
          seenExplicit.add(targetId);

          const target = this.memoryMap.get(targetId);
          if (!target) {
            throw new Error(`Cannot supersede non-existent memory ID "${targetId}"`);
          }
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
      const explicitTargetSet = new Set(dedupedExplicitIds);
      const explicitMode = explicitTargetSet.size > 0;
      const reason = options?.invalidationReason?.trim() ?? record.invalidationReason?.trim();

      const incoming: MemoryRecord = this.cloneRecord({
        ...record,
        ...(dedupedExplicitIds.length > 0
          ? {
              supersedes: dedupedExplicitIds[0],
              supersedesIds: dedupedExplicitIds
            }
          : {}),
        status: record.status ?? 'active',
        timestamp: record.timestamp ?? new Date().toISOString()
      });
      const nextRecords = new Map(this.memoryMap);
      nextRecords.set(incoming.id, incoming);
      const invalidAt = new Date().toISOString();
      const supersededEntries: DurableTombstone[] = [];

      if (!incomingIsTerminal) {
        for (const existing of this.memoryMap.values()) {
          if (
            existing.id === incoming.id ||
            (existing.status ?? 'active') !== 'active' ||
            (explicitMode ? !explicitTargetSet.has(existing.id) : !shouldSupersede(existing, incoming))
          ) continue;

          const supersededByTag = `superseded-by:${incoming.id}`;
          const nextTags = existing.tags?.includes(supersededByTag)
            ? [...existing.tags]
            : [...(existing.tags ?? []), supersededByTag];
          nextRecords.set(existing.id, {
            ...existing,
            status: 'superseded',
            invalidAt,
            supersededBy: incoming.id,
            ...(reason ? { invalidationReason: reason } : {}),
            tags: nextTags
          });
          supersededEntries.push({
            id: existing.id,
            status: 'superseded',
            invalidAt,
            supersededBy: incoming.id
          });
        }
      }

      if (supersededEntries.length === 0) {
        this.reconcileTombstonesUnderLock();
        this.writePrimary(nextRecords.values());
        this.updateBackup();
        this.memoryMap = nextRecords;
        return this.cloneRecord(incoming);
      }

      this.commitSupersessionUnderLock('setAndSupersede', nextRecords, supersededEntries, invalidAt);
      return this.cloneRecord(incoming);
    });
  }

  private cloneRecord(rec: MemoryRecord): MemoryRecord {
    return cloneMemoryRecord(rec);
  }

  public get(id: string): MemoryRecord | undefined {
    this.loadStore(false, false);
    const rec = this.memoryMap.get(id);
    return rec ? this.cloneRecord(rec) : undefined;
  }

  public search(query: string): MemoryRecord[] {
    const q = query.toLowerCase();
    return this.getAll().filter(record =>
      record.content.toLowerCase().includes(q) ||
      record.category.toLowerCase().includes(q) ||
      record.tags?.some(t => t.toLowerCase().includes(q))
    );
  }

  public getAll(): MemoryRecord[] {
    this.loadStore(false, false);
    return Array.from(this.memoryMap.values(), (rec) => this.cloneRecord(rec));
  }

  /**
   * Authoritative read-only health inspection under the exclusive store lock.
   * Validates pending transactions, primary JSON, fallback state, and durable
   * tombstones in one lock acquisition without mutating any persistence file.
   */
  /**
   * Authoritative read-only health and byte-exact snapshot inspection for callers that
   * ALREADY hold `memory_store.json.lock` (e.g., `migrateJsonToFts5`). Guarantees records,
   * tombstones, raw bytes, and SHA-256 digests come from one single lock acquisition.
   */
  public inspectHealthUnderLock(): {
    records: MemoryRecord[];
    tombstones: DurableTombstone[];
    rawPrimaryBuf: Buffer | undefined;
    rawTombstonesBuf: Buffer | undefined;
    sourceSha256: string | undefined;
    tombstonesSha256: string | undefined;
    primaryPresent: boolean;
    primaryValid: boolean;
    storageState: MemoryStoreStateClassification;
    recoveredFrom?: string;
  } {
    this.loadStoreLocked(false);
    const primaryPresent = fs.existsSync(this.storagePath);
    const primaryValid = !primaryPresent || this.loadedFile === this.storagePath;
    const recoveredFrom =
      this.loadedFile && this.loadedFile !== this.storagePath ? path.basename(this.loadedFile) : undefined;
    const rawPrimaryBuf = primaryPresent && this.loadedFile === this.storagePath ? this.loadedBuffer : undefined;
    const rawTombstonesBuf = this.loadedTombstonesBuffer;
    const tombstones = Array.from(this.parseTombstones(rawTombstonesBuf).values());
    return {
      records: Array.from(this.memoryMap.values(), (rec) => this.cloneRecord(rec)),
      tombstones,
      rawPrimaryBuf,
      rawTombstonesBuf,
      sourceSha256: rawPrimaryBuf ? sha256Hex(rawPrimaryBuf) : undefined,
      tombstonesSha256: rawTombstonesBuf ? sha256Hex(rawTombstonesBuf) : undefined,
      primaryPresent,
      primaryValid,
      storageState: this.lastStateClassification ?? 'uninitialized',
      ...(recoveredFrom ? { recoveredFrom } : {})
    };
  }

  public inspectHealth(): {
    records: MemoryRecord[];
    primaryPresent: boolean;
    primaryValid: boolean;
    storageState: MemoryStoreStateClassification;
    recoveredFrom?: string;
  } {
    try {
      return withFileLock(this.lockPath, () => {
        const res = this.inspectHealthUnderLock();
        return {
          records: res.records,
          primaryPresent: res.primaryPresent,
          primaryValid: res.primaryValid,
          storageState: res.storageState,
          ...(res.recoveredFrom ? { recoveredFrom: res.recoveredFrom } : {})
        };
      });
    } catch (err) {
      if (err instanceof MemoryStoreIntegrityError) {
        throw err;
      }
      if (err instanceof LockAcquireError) {
        throw new MemoryStoreIntegrityError(
          'RECOVERY_LOCK_UNAVAILABLE',
          `Exclusive store lock "${this.lockPath}" could not be acquired for store health check of "${this.storagePath}": ${err.message}`,
          {
            cause: err,
            outcome: 'uncertain',
            operation: 'read',
            reason: err.reason,
            recoveryGuidance: err.recoveryGuidance
          }
        );
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      const isPerm = code === 'EACCES' || code === 'EROFS' || code === 'EPERM';
      throw new MemoryStoreIntegrityError(
        'RECOVERY_LOCK_UNAVAILABLE',
        `Exclusive store lock "${this.lockPath}" failed during store health check of "${this.storagePath}": ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          outcome: 'uncertain',
          operation: 'read',
          ...(isPerm ? { reason: 'permission_denied' as const } : {})
        }
      );
    }
  }

  public getActiveSnapshot(prev?: ActiveMemorySnapshotToken): {
    reused: boolean;
    records: MemoryRecord[];
    token?: ActiveMemorySnapshotToken;
  } {
    this.assertJsonOwnership('read');
    if (
      prev !== undefined &&
      prev.epoch === this.cacheEpoch &&
      this.cachedActive !== undefined &&
      this.lastStateClassification === 'valid_primary' &&
      this.loadedFile === this.storagePath &&
      this.loadedBuffer !== undefined &&
      this.loadedPendingBuffer === undefined &&
      this.lockedSnapshotToken !== undefined &&
      this.lockedSnapshotToken.epoch === this.cacheEpoch &&
      this.lockedSnapshotToken.storeSha256 === prev.storeSha256 &&
      this.lockedSnapshotToken.tombstoneSha256 === prev.tombstoneSha256 &&
      !fs.existsSync(this.lockPath) &&
      !fs.existsSync(this.pendingPath)
    ) {
      try {
        const rawBuf = fs.readFileSync(this.storagePath);
        if (rawBuf.equals(this.loadedBuffer)) {
          let tombBuf: Buffer | undefined;
          try {
            tombBuf = fs.readFileSync(this.tombstonePath);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw err;
            }
          }
          if (
            buffersEqual(tombBuf, this.loadedTombstonesBuffer) &&
            prev.epoch === this.cacheEpoch &&
            !fs.existsSync(this.lockPath) &&
            !fs.existsSync(this.pendingPath)
          ) {
            return { reused: true, records: [], token: prev };
          }
        }
      } catch {
        // Fall through to full locked read on any read error or concurrent change.
      }
    }

    const seqBefore = this.lockedReadSeq;
    const records = this.getActive();
    const token =
      this.lockedReadSeq !== seqBefore &&
      this.lastStateClassification === 'valid_primary' &&
      this.lockedSnapshotToken !== undefined &&
      this.lockedSnapshotToken.epoch === this.cacheEpoch
        ? { ...this.lockedSnapshotToken }
        : undefined;
    return { reused: false, records, ...(token ? { token } : {}) };
  }

  public getActive(): MemoryRecord[] {
    this.loadStore(false, false);
    if (!this.cachedActive) {
      this.cachedActive = Array.from(this.memoryMap.values()).filter((record) => (record.status ?? 'active') === 'active');
    }
    return this.cachedActive.map((rec) => this.cloneRecord(rec));
  }

  public getArchived(): MemoryRecord[] {
    this.loadStore(false, false);
    return Array.from(this.memoryMap.values())
      .filter((record) => record.status === 'archived')
      .map((rec) => this.cloneRecord(rec));
  }

  public getCounts(): { recorded: number; active: number; archived: number; superseded: number; forgotten: number } {
    this.loadStore(false, false);
    const counts = { recorded: 0, active: 0, archived: 0, superseded: 0, forgotten: 0 };
    for (const rec of this.memoryMap.values()) {
      counts.recorded += 1;
      const st = rec.status ?? 'active';
      if (st === 'active') counts.active += 1;
      else if (st === 'archived') counts.archived += 1;
      else if (st === 'superseded') counts.superseded += 1;
      else if (st === 'forgotten') counts.forgotten += 1;
    }
    return counts;
  }

  /** Reversibly archives an active memory without deletion (never touches forgotten/superseded). */
  public archive(id: string, reason?: string): MemoryRecord | undefined {
    return withFileLock(this.lockPath, () => {
      this.assertJsonOwnership('setAndSupersede');
      this.resolvePendingTransactionUnderLock();
      this.loadStore(false, true);
      const existing = this.memoryMap.get(id);
      if (!existing) return undefined;
      if (existing.status === 'forgotten' || existing.status === 'superseded') {
        throw new Error(`Cannot archive ${existing.status} memory ID "${id}"`);
      }
      if (existing.status === 'archived') return this.cloneRecord(existing);
      const trimmedReason = reason?.trim();
      const updated: MemoryRecord = {
        ...existing,
        status: 'archived',
        archivedAt: new Date().toISOString(),
        ...(trimmedReason ? { archivedReason: trimmedReason } : {})
      };
      const nextRecords = new Map(this.memoryMap);
      nextRecords.set(updated.id, updated);
      this.writeRecords(nextRecords.values());
      this.memoryMap = nextRecords;
      return this.cloneRecord(updated);
    });
  }

  /** Restores a reversibly archived memory back to active (never resurrects forgotten/superseded). */
  public unarchive(id: string): MemoryRecord | undefined {
    return withFileLock(this.lockPath, () => {
      this.assertJsonOwnership('setAndSupersede');
      this.resolvePendingTransactionUnderLock();
      this.loadStore(false, true);
      const existing = this.memoryMap.get(id);
      if (!existing) return undefined;
      if (existing.status === 'forgotten' || existing.status === 'superseded') {
        throw new Error(`Cannot unarchive ${existing.status} memory ID "${id}"`);
      }
      if ((existing.status ?? 'active') === 'active') return this.cloneRecord(existing);
      const { archivedAt: _a, archivedReason: _r, ...rest } = existing;
      const restored: MemoryRecord = { ...rest, status: 'active' };
      const nextRecords = new Map(this.memoryMap);
      nextRecords.set(restored.id, restored);
      this.writeRecords(nextRecords.values());
      this.memoryMap = nextRecords;
      return this.cloneRecord(restored);
    });
  }

  public forget(id: string): MemoryRecord | undefined {
    return withFileLock(this.lockPath, () => {
      this.assertJsonOwnership('forget');
      this.resolvePendingTransactionUnderLock();
      this.loadStore(false, true);
      const existing = this.memoryMap.get(id);
      if (!existing) return undefined;
      this.reconcileTombstonesUnderLock();
      const invalidAt = existing.status === 'forgotten' && existing.invalidAt
        ? existing.invalidAt
        : new Date().toISOString();
      // Journal-first terminal forgetting: complete write + fsyncSync MUST succeed before primary update or acknowledgement.
      this.appendTombstonesSafely([{ id: existing.id, status: 'forgotten', invalidAt }], false, undefined, 'forget');
      return this.applyForgetPrimaryUnderLock({
        ...existing,
        status: 'forgotten',
        invalidAt
      });
    });
  }

  public supersede(id: string, successorId: string, reason?: string): MemoryRecord | undefined {
    return withFileLock(this.lockPath, () => {
      this.assertJsonOwnership('supersede');
      this.resolvePendingTransactionUnderLock();
      this.loadStore(false, true);
      const existing = this.memoryMap.get(id);
      if (!existing) return undefined;
      if (existing.status === 'forgotten') {
        // Terminal forgetting invariant: never downgrade a forgotten record to superseded.
        this.reconcileTombstonesUnderLock();
        return this.cloneRecord(existing);
      }
      const invalidAt = new Date().toISOString();
      const nextRecords = new Map(this.memoryMap);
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
      nextRecords.set(existing.id, updated);
      this.commitSupersessionUnderLock(
        'supersede',
        nextRecords,
        [{ id: existing.id, status: 'superseded', invalidAt, supersededBy: successorId }],
        invalidAt
      );
      return this.cloneRecord(updated);
    });
  }

  public clear(): void {
    withFileLock(this.lockPath, () => {
      this.assertJsonOwnership('recovery');
      this.resolvePendingTransactionUnderLock();
      this.loadStore(false, true);
      this.writeRecords([]);
      this.memoryMap = new Map();
    });
  }
}
