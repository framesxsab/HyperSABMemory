/**
 * HyperSABMemory — Private Session Ownership Credential Store
 *
 * Separates reusable agent identity (`agentId`, e.g. `codex`, `claude-code`)
 * from per-session ownership identity (`sessionId` + 256-bit `leaseToken`).
 *
 * Storage invariants:
 *   - Lives strictly outside the repository under `resolvePrivateStateRoot()` (`0o700` dir, `0o600` file).
 *   - Keyed by SHA-256 digests of `(canonicalWorkspace, taskId, sessionId)` — NEVER by `agentId` alone.
 *   - Two independent sessions sharing the same `agentId` cannot see, adopt, or overwrite
 *     each other's credentials, `leaseGeneration`, or `revision`.
 *   - Only the SHA-256 digest of `leaseToken` is persisted in `tasks-coordinator.sqlite`;
 *     plaintext tokens are never written to `tasks.json`, `session_recovery.json`, or logs.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalPath } from '../harness/gitWorktree.js';
import { resolvePrivateStateRoot } from '../harness/managedFiles.js';

export const SESSION_ID_ENV = 'HYPERSABMEMORY_SESSION_ID';
export const LEASE_TOKEN_ENV = 'HYPERSABMEMORY_LEASE_TOKEN';

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const LEASE_TOKEN_RE = /^[^\s\0]{16,256}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export interface StoredSessionCredential {
  schemaVersion: 1;
  sessionId: string;
  agentId: string;
  taskId: string;
  leaseToken: string;
  leaseGeneration: number;
  revision: number;
  acquiredAt: string;
  updatedAt: string;
}

export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value);
}

export function isValidLeaseToken(value: unknown): value is string {
  return typeof value === 'string' && LEASE_TOKEN_RE.test(value);
}

export function resolveSessionId(explicit?: string): { sessionId: string | undefined; source: 'arg' | 'env' | 'none' } {
  const fromArg = explicit?.trim();
  if (fromArg) return { sessionId: fromArg, source: 'arg' };
  const fromEnv = process.env[SESSION_ID_ENV]?.trim();
  if (fromEnv) return { sessionId: fromEnv, source: 'env' };
  return { sessionId: undefined, source: 'none' };
}

export function resolveLeaseToken(explicit?: string): string | undefined {
  const fromArg = explicit?.trim();
  if (fromArg) return fromArg;
  const fromEnv = process.env[LEASE_TOKEN_ENV]?.trim();
  if (fromEnv) return fromEnv;
  return undefined;
}

export function mintSessionId(): string {
  return `sess_${randomBytes(12).toString('hex')}`;
}

export function mintLeaseToken(): string {
  return `lt_${randomBytes(32).toString('hex')}`;
}

export function hashLeaseToken(token: string): string {
  return createHash('sha256')
    .update('HSM-LEASE-TOKEN-V1\0', 'utf8')
    .update(token, 'utf8')
    .digest('hex');
}

export function constantTimeLeaseTokenMatch(expectedHash: string | null | undefined, providedToken: string | undefined): boolean {
  if (!expectedHash || !providedToken || !SHA256_HEX_RE.test(expectedHash)) return false;
  const computedHash = hashLeaseToken(providedToken);
  const a = Buffer.from(expectedHash, 'hex');
  const b = Buffer.from(computedHash, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function digestKey(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24);
}

function credentialFilePath(workspaceDir: string, taskId: string, sessionId: string, overrideRoot?: string): string {
  const canon = canonicalPath(workspaceDir);
  const wsKey = process.platform === 'win32' ? canon.toLowerCase() : canon;
  const dir = path.join(resolvePrivateStateRoot(overrideRoot, workspaceDir), 'sessions', digestKey(wsKey));
  return path.join(dir, `${digestKey(taskId)}-${digestKey(sessionId)}.json`);
}

export function saveSessionCredential(
  workspaceDir: string,
  cred: Omit<StoredSessionCredential, 'schemaVersion'>,
  overrideRoot?: string
): void {
  if (!isValidSessionId(cred.sessionId) || !isValidLeaseToken(cred.leaseToken)) return;
  const filePath = credentialFilePath(workspaceDir, cred.taskId, cred.sessionId, overrideRoot);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
  const payload: StoredSessionCredential = {
    schemaVersion: 1,
    sessionId: cred.sessionId,
    agentId: cred.agentId,
    taskId: cred.taskId,
    leaseToken: cred.leaseToken,
    leaseGeneration: cred.leaseGeneration,
    revision: cred.revision,
    acquiredAt: cred.acquiredAt,
    updatedAt: cred.updatedAt
  };
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  if (process.platform !== 'win32') {
    try { fs.chmodSync(filePath, 0o600); } catch {}
  }
}

export function readSessionCredential(
  workspaceDir: string,
  taskId: string,
  sessionId: string | undefined,
  overrideRoot?: string
): StoredSessionCredential | null {
  if (!isValidSessionId(sessionId)) return null;
  try {
    const filePath = credentialFilePath(workspaceDir, taskId, sessionId, overrideRoot);
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<StoredSessionCredential>;
    if (
      parsed.schemaVersion !== 1 ||
      parsed.taskId !== taskId ||
      parsed.sessionId !== sessionId ||
      typeof parsed.agentId !== 'string' || !parsed.agentId ||
      !isValidLeaseToken(parsed.leaseToken) ||
      !Number.isSafeInteger(parsed.leaseGeneration) || (parsed.leaseGeneration as number) < 1 ||
      !Number.isSafeInteger(parsed.revision) || (parsed.revision as number) < 1 ||
      typeof parsed.acquiredAt !== 'string' ||
      typeof parsed.updatedAt !== 'string'
    ) {
      return null;
    }
    return parsed as StoredSessionCredential;
  } catch {
    return null;
  }
}

export function deleteSessionCredential(
  workspaceDir: string,
  taskId: string,
  sessionId: string | undefined,
  overrideRoot?: string
): void {
  if (!isValidSessionId(sessionId)) return;
  try {
    const filePath = credentialFilePath(workspaceDir, taskId, sessionId, overrideRoot);
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) return;
    fs.unlinkSync(filePath);
  } catch {
    // best-effort cleanup
  }
}
