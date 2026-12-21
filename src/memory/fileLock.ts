/**
 * HyperSABMemory — Synchronous cross-process file lock (exclusive CAS mutex).
 *
 * Security & correctness invariants:
 * - Exclusive acquisition via O_CREAT | O_EXCL ('wx') with unique { pid, token, acquiredAt } sentinel.
 * - Ownership-verified release: a holder only unlinks a lock whose on-disk sentinel matches its own
 *   { pid, token }. A contender or stale handle never unlinks another live owner's lock.
 * - Fail-closed stale-lock handling: automatic uncoordinated unlink/eviction of dead or corrupt lock
 *   files is disabled because unlink-by-path races with a concurrent contender acquiring a live lock.
 * - Explicit recovery: operators stop all writers and invoke recoverStaleFileLock() with
 *   { allWritersStopped: true } (optionally pinning expectedPid/expectedToken).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const LOCAL_HOSTNAME = os.hostname();

export interface LockSentinel {
  pid: number;
  acquiredAt: number;
  token?: string;
  hostname?: string;
}

export interface FileLockLease {
  lockPath: string;
  pid: number;
  token: string;
  acquiredAt: number;
}

export type LockFailureReason = 'held' | 'stale_dead_owner' | 'stale_corrupt_sentinel' | 'permission_denied';

export type FileLockInspection =
  | { exists: false; status: 'absent' }
  | { exists: true; status: 'corrupt'; raw: string }
  | { exists: true; status: 'live' | 'dead'; sentinel: LockSentinel };

export interface RecoverStaleLockOptions {
  /** Must be explicitly true to confirm all writer processes and MCP servers have been stopped. */
  allWritersStopped: true;
  /** Optional safety pin: refuse recovery if the on-disk lock sentinel PID differs. */
  expectedPid?: number;
  /** Optional safety pin: refuse recovery if the on-disk lock sentinel token differs. */
  expectedToken?: string;
  /** Must be explicitly true to remove an unparseable/corrupt lock sentinel. */
  allowCorrupt?: boolean;
}

export interface LockRecoveryResult {
  recovered: boolean;
  status: 'absent' | 'dead' | 'corrupt';
  sentinel?: LockSentinel;
}

export type LockRecoveryErrorCode =
  | 'WRITERS_NOT_STOPPED'
  | 'LOCK_OWNER_ALIVE'
  | 'LOCK_SENTINEL_CORRUPT'
  | 'LOCK_IDENTITY_MISMATCH'
  | 'LOCK_UNSAFE_EVICTION_DISABLED';

export class LockRecoveryError extends Error {
  public readonly code: LockRecoveryErrorCode;
  public readonly lockPath: string;

  constructor(code: LockRecoveryErrorCode, lockPath: string, message: string) {
    super(message);
    this.name = 'LockRecoveryError';
    this.code = code;
    this.lockPath = lockPath;
  }
}

export class LockAcquireError extends Error {
  public readonly lockPath: string;
  public readonly budgetMs: number;
  public readonly reason: LockFailureReason;
  public readonly observedSentinel?: LockSentinel;
  public readonly recoveryGuidance?: string;

  constructor(
    lockPath: string,
    budgetMs: number,
    details?: {
      reason?: LockFailureReason;
      observedSentinel?: LockSentinel;
      recoveryGuidance?: string;
    }
  ) {
    const reason = details?.reason ?? 'held';
    const base = `Could not acquire lock "${lockPath}" within ${budgetMs}ms budget`;
    const suffix = details?.recoveryGuidance ? ` (${reason}). ${details.recoveryGuidance}` : '';
    super(`${base}${suffix}`);
    this.name = 'LockAcquireError';
    this.lockPath = lockPath;
    this.budgetMs = budgetMs;
    this.reason = reason;
    this.observedSentinel = details?.observedSentinel;
    this.recoveryGuidance = details?.recoveryGuidance;
  }
}

export class ShortWriteError extends Error {
  public readonly bytesWritten: number;
  public readonly expectedBytes: number;

  constructor(message: string, bytesWritten: number, expectedBytes: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ShortWriteError';
    this.bytesWritten = bytesWritten;
    this.expectedBytes = expectedBytes;
  }
}

const START_BACKOFF_MS = 5;
const MAX_BACKOFF_MS = 50;
const BUDGET_MS = 2000;
const MAX_ZERO_WRITE_RETRIES = 3;
const MAX_EINTR_RETRIES = 8;

// Bounded rename backoff: 5 total attempts with 300ms cumulative sleep (< 2000ms lock budget, PID stays live).
export const ATOMIC_RENAME_RETRY_DELAYS_MS: readonly number[] = [20, 40, 80, 160];
export const ATOMIC_RENAME_MAX_ATTEMPTS = ATOMIC_RENAME_RETRY_DELAYS_MS.length + 1;

// Process-local map of currently held lock leases for callers that call releaseFileLock(lockPath) without passing the lease.
const activeLeases = new Map<string, FileLockLease>();

export interface WriteAtomicOptions {
  sleep?: (ms: number) => void;
}

/**
 * Write every byte of `buffer` to `fd`, retrying EINTR and continuing partial writes.
 * Throws ShortWriteError carrying exact byte counts on zero-byte stall, invalid return, or I/O error.
 */
export function writeBufferCompletely(fd: number, buffer: Buffer): number {
  let offset = 0;
  let zeroWriteRetries = 0;
  let eintrRetries = 0;

  while (offset < buffer.length) {
    const remaining = buffer.length - offset;
    let written: number;
    try {
      written = fs.writeSync(fd, buffer, offset, remaining);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EINTR' && eintrRetries < MAX_EINTR_RETRIES) {
        eintrRetries++;
        continue;
      }
      throw new ShortWriteError(
        `Write interrupted after ${offset}/${buffer.length} bytes: ${err instanceof Error ? err.message : String(err)}`,
        offset,
        buffer.length,
        { cause: err }
      );
    }

    if (!Number.isInteger(written) || written < 0 || written > remaining) {
      throw new ShortWriteError(
        `Invalid write byte count ${String(written)} at offset ${offset}/${buffer.length} (remaining ${remaining})`,
        offset,
        buffer.length
      );
    }

    if (written === 0) {
      zeroWriteRetries++;
      if (zeroWriteRetries > MAX_ZERO_WRITE_RETRIES) {
        throw new ShortWriteError(
          `Short write: fs.writeSync returned 0 bytes repeatedly after ${offset}/${buffer.length} bytes`,
          offset,
          buffer.length
        );
      }
      continue;
    }

    zeroWriteRetries = 0;
    offset += written;
  }

  return offset;
}

// Leave the temporary file after a failed rename for store recovery.
export function writeAtomicText(filePath: string, payload: string, options?: WriteAtomicOptions): void {
  const tmpPath = `${filePath}.tmp`;
  const payloadBuf = Buffer.from(payload, 'utf-8');
  const fd = fs.openSync(tmpPath, 'w');
  try {
    writeBufferCompletely(fd, payloadBuf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  const sleep = options?.sleep ?? sleepSync;
  for (let attempt = 0; attempt < ATOMIC_RENAME_MAX_ATTEMPTS; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const isRetryable = code === 'EPERM' || code === 'EBUSY';
      if (!isRetryable || attempt === ATOMIC_RENAME_MAX_ATTEMPTS - 1) throw err;
      sleep(ATOMIC_RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseSentinel(raw: string): LockSentinel | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const candidate = parsed as Partial<LockSentinel>;
    if (
      typeof candidate.pid !== 'number' ||
      !Number.isInteger(candidate.pid) ||
      candidate.pid <= 0 ||
      typeof candidate.acquiredAt !== 'number' ||
      !Number.isFinite(candidate.acquiredAt)
    ) {
      return undefined;
    }
    if (candidate.token !== undefined && (typeof candidate.token !== 'string' || candidate.token.length === 0)) {
      return undefined;
    }
    if (candidate.hostname !== undefined && typeof candidate.hostname !== 'string') {
      return undefined;
    }
    return {
      pid: candidate.pid,
      acquiredAt: candidate.acquiredAt,
      ...(candidate.token !== undefined ? { token: candidate.token } : {}),
      ...(candidate.hostname !== undefined ? { hostname: candidate.hostname } : {})
    };
  } catch {
    return undefined;
  }
}

function isPidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false; // holder alive
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export function inspectFileLock(lockPath: string): FileLockInspection {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, status: 'absent' };
    }
    return { exists: true, status: 'corrupt', raw: '' };
  }

  const sentinel = parseSentinel(raw);
  if (!sentinel) {
    return { exists: true, status: 'corrupt', raw };
  }
  return {
    exists: true,
    status: isPidDead(sentinel.pid) ? 'dead' : 'live',
    sentinel
  };
}

function buildLockAcquireError(lockPath: string, budgetMs: number, lastErrorCode?: string): LockAcquireError {
  const inspection = inspectFileLock(lockPath);
  if (inspection.status === 'dead') {
    const tokenInfo = inspection.sentinel.token ? `, token=${inspection.sentinel.token}` : '';
    const tokenFlag = inspection.sentinel.token ? ` --expected-token ${inspection.sentinel.token}` : '';
    return new LockAcquireError(lockPath, budgetMs, {
      reason: 'stale_dead_owner',
      observedSentinel: inspection.sentinel,
      recoveryGuidance:
        `Observed stale lock owned by dead PID ${inspection.sentinel.pid}${tokenInfo}. ` +
        `Automatic eviction is disabled to preserve exclusive ownership. ` +
        `Stop all HyperSABMemory writers, readers, CLI processes, and MCP servers, then run ` +
        `"hypersabmemory recover-lock --all-writers-and-readers-stopped --expected-pid ${inspection.sentinel.pid}${tokenFlag}" ` +
        `(or recoverStaleFileLock("${lockPath}", { allWritersStopped: true, expectedPid: ${inspection.sentinel.pid} })). ` +
        `Do not delete memory_store.json, .tombstones.ndjson, or .pending.json.`
    });
  }
  if (inspection.status === 'corrupt') {
    return new LockAcquireError(lockPath, budgetMs, {
      reason: 'stale_corrupt_sentinel',
      recoveryGuidance:
        `Observed unreadable or corrupt lock sentinel at "${lockPath}". ` +
        `Automatic eviction is disabled to preserve exclusive ownership. ` +
        `Stop all HyperSABMemory writers, readers, CLI processes, and MCP servers, then run ` +
        `"hypersabmemory recover-lock --all-writers-and-readers-stopped --allow-corrupt" ` +
        `(or recoverStaleFileLock("${lockPath}", { allWritersStopped: true, allowCorrupt: true })). ` +
        `Do not delete memory_store.json, .tombstones.ndjson, or .pending.json.`
    });
  }
  if (inspection.status === 'live') {
    return new LockAcquireError(lockPath, budgetMs, {
      reason: 'held',
      observedSentinel: inspection.sentinel
    });
  }
  if (lastErrorCode === 'EPERM' || lastErrorCode === 'EACCES' || lastErrorCode === 'EROFS') {
    return new LockAcquireError(lockPath, budgetMs, {
      reason: 'permission_denied',
      recoveryGuidance:
        `Unable to create lock sentinel "${lockPath}" (${lastErrorCode}). ` +
        `Memory reads and writes require write permission to create the lock sentinel in the store directory.`
    });
  }
  return new LockAcquireError(lockPath, budgetMs, { reason: 'held' });
}

interface TryAcquireResult {
  lease?: FileLockLease;
  errorCode?: string;
}

function tryAcquire(lockPath: string): TryAcquireResult {
  const resolvedPath = path.resolve(lockPath);
  const lease: FileLockLease = {
    lockPath: resolvedPath,
    pid: process.pid,
    token: crypto.randomUUID(),
    acquiredAt: Date.now()
  };
  const sentinel: LockSentinel = {
    pid: lease.pid,
    token: lease.token,
    acquiredAt: lease.acquiredAt,
    hostname: LOCAL_HOSTNAME
  };
  const payloadBuf = Buffer.from(JSON.stringify(sentinel), 'utf-8');

  let fd: number;
  try {
    fd = fs.openSync(lockPath, 'wx');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY') {
      return { errorCode: code };
    }
    throw err;
  }

  try {
    writeBufferCompletely(fd, payloadBuf);
    fs.closeSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore double-close
    }
    try {
      // Safe cleanup: we just exclusively created lockPath via 'wx' and no contender auto-evicts.
      fs.unlinkSync(lockPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }

  activeLeases.set(resolvedPath, lease);
  return { lease };
}

export function acquireFileLock(
  lockPath: string,
  budgetMs: number = BUDGET_MS,
  allowUnsafeEviction: false = false
): FileLockLease {
  if (allowUnsafeEviction as boolean) {
    throw new LockRecoveryError(
      'LOCK_UNSAFE_EVICTION_DISABLED',
      lockPath,
      'Automatic stale-lock eviction is disabled because uncoordinated unlink races with live contenders. Stop all writers and readers and use recoverStaleFileLock().'
    );
  }

  const deadline = Date.now() + budgetMs;
  let backoffMs = START_BACKOFF_MS;
  let lastErrorCode: string | undefined;

  while (true) {
    const attempt = tryAcquire(lockPath);
    if (attempt.lease) return attempt.lease;
    lastErrorCode = attempt.errorCode;
    if (Date.now() >= deadline) throw buildLockAcquireError(lockPath, budgetMs, lastErrorCode);
    sleepSync(Math.min(backoffMs, MAX_BACKOFF_MS));
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  }
}

/**
 * Release a held lock only when the on-disk sentinel still matches this process and lease token.
 * Never unlinks a lock file owned by another PID or a newer ownership token.
 */
export function releaseFileLock(lockPath: string, leaseOrToken?: FileLockLease | string): boolean {
  const resolvedPath = path.resolve(lockPath);
  const storedLease = activeLeases.get(resolvedPath);
  const expectedToken =
    typeof leaseOrToken === 'string'
      ? leaseOrToken
      : leaseOrToken?.token ?? storedLease?.token;

  if (storedLease && (!expectedToken || storedLease.token === expectedToken)) {
    activeLeases.delete(resolvedPath);
  }

  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    return false;
  }

  const sentinel = parseSentinel(raw);
  if (!sentinel) {
    return false;
  }
  if (sentinel.pid !== process.pid) {
    return false;
  }
  if (expectedToken !== undefined && sentinel.token !== expectedToken) {
    return false;
  }

  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Explicit operator-initiated stale-lock recovery.
 * Requires confirming all writers are stopped and refuses to remove a live owner's lock.
 */
export function recoverStaleFileLock(lockPath: string, options: RecoverStaleLockOptions): LockRecoveryResult {
  if (!options || options.allWritersStopped !== true) {
    throw new LockRecoveryError(
      'WRITERS_NOT_STOPPED',
      lockPath,
      `Refusing stale-lock recovery for "${lockPath}": stop all HyperSABMemory writers and pass { allWritersStopped: true }.`
    );
  }

  const inspection = inspectFileLock(lockPath);
  if (!inspection.exists) {
    return { recovered: false, status: 'absent' };
  }

  if (inspection.status === 'live') {
    throw new LockRecoveryError(
      'LOCK_OWNER_ALIVE',
      lockPath,
      `Refusing to remove lock "${lockPath}": owner PID ${inspection.sentinel.pid} is still alive. Stop all writers before recovery.`
    );
  }

  if (inspection.status === 'corrupt') {
    if (options.expectedPid !== undefined || options.expectedToken !== undefined) {
      throw new LockRecoveryError(
        'LOCK_IDENTITY_MISMATCH',
        lockPath,
        `Refusing to remove corrupt lock "${lockPath}" when expectedPid/expectedToken identity pinning was requested.`
      );
    }
    if (!options.allowCorrupt) {
      throw new LockRecoveryError(
        'LOCK_SENTINEL_CORRUPT',
        lockPath,
        `Lock sentinel at "${lockPath}" is unreadable/corrupt. Verify all writers are stopped and pass { allWritersStopped: true, allowCorrupt: true }.`
      );
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { recovered: false, status: 'absent' };
      }
      throw err;
    }
    return { recovered: true, status: 'corrupt' };
  }

  // status === 'dead'
  if (options.expectedPid !== undefined && inspection.sentinel.pid !== options.expectedPid) {
    throw new LockRecoveryError(
      'LOCK_IDENTITY_MISMATCH',
      lockPath,
      `Refusing recovery for "${lockPath}": expected PID ${options.expectedPid}, observed PID ${inspection.sentinel.pid}.`
    );
  }
  if (options.expectedToken !== undefined && inspection.sentinel.token !== options.expectedToken) {
    throw new LockRecoveryError(
      'LOCK_IDENTITY_MISMATCH',
      lockPath,
      `Refusing recovery for "${lockPath}": expected lock token "${options.expectedToken}", observed "${inspection.sentinel.token ?? '<none>'}".`
    );
  }

  try {
    fs.unlinkSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { recovered: false, status: 'absent' };
    }
    throw err;
  }
  return { recovered: true, status: 'dead', sentinel: inspection.sentinel };
}

/** Wait without blocking the event loop while an asynchronous operation owns the lock. */
export async function acquireFileLockAsync(lockPath: string, budgetMs: number = BUDGET_MS): Promise<FileLockLease> {
  const deadline = Date.now() + budgetMs;
  let lastErrorCode: string | undefined;
  while (true) {
    const attempt = tryAcquire(lockPath);
    if (attempt.lease) return attempt.lease;
    lastErrorCode = attempt.errorCode;
    if (Date.now() >= deadline) throw buildLockAcquireError(lockPath, budgetMs, lastErrorCode);
    await new Promise<void>((resolve) => setTimeout(resolve, MAX_BACKOFF_MS));
  }
}

export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  allowUnsafeEviction: false = false
): T {
  const lease = acquireFileLock(lockPath, BUDGET_MS, allowUnsafeEviction);
  try {
    return fn();
  } finally {
    releaseFileLock(lockPath, lease);
  }
}
