import { createHash } from 'node:crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { withFileLock } from '../memory/fileLock.js';
import {
  canonicalPath,
  checkContainedWorkspacePath,
  isPathContained,
  resolveLocalGitWorktree
} from './gitWorktree.js';
import { decodeStrictUtf8, parseJsonc } from './jsonc.js';

export interface ManagedFilesRecord {
  createdFiles: Set<string>;
  modifiedFiles: Set<string>;
}

export type OwnedEntryStatus = 'pending' | 'committed' | 'removing';

export interface OwnedEntry {
  installId: string;
  relativePath: string;
  locator: string;
  preimageSha256: string | null;
  postimageSha256: string;
  createdByInstall: boolean;
  inverseId?: string;
  inverseSha256?: string;
  mode?: number;
  status: OwnedEntryStatus;
  updatedAt: string;
}

/**
 * Minimal authenticated-by-reference inverse patch.
 * Stores ONLY the differing original byte slice rather than copying whole
 * credential-bearing config files into private backup storage.
 */
export interface InversePatchV2 {
  schemaVersion: 2;
  encoding: 'bytes-diff-v2';
  preimageSha256: string;
  postimageSha256: string;
  offset: number;
  insertedLength: number;
  deletedBytesBase64: string;
}

export class OwnedStateError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OwnedStateError';
    this.code = code;
  }
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const INVERSE_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const MAX_INVERSE_BYTES = 1024 * 1024;
const MAX_STATE_BYTES = 2 * 1024 * 1024;

export function computeBytesSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertPrivateDirMode(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX bits
    }
  }
}

function assertRegularSingleLinkFile(filePath: string, label: string, maxBytes: number): fs.Stats {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) {
    throw new OwnedStateError('STATE_FILE_MISSING', `${label} is missing.`);
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    throw new OwnedStateError('UNSAFE_STATE_FILE', `${label} must be a regular single-link file.`);
  }
  if (stat.size > maxBytes) {
    throw new OwnedStateError('STATE_FILE_TOO_LARGE', `${label} exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  return stat;
}

/**
 * Resolves the private local state root OUTSIDE any tracked repository tree.
 * Rejects overrides placed inside the target workspace.
 */
export function resolvePrivateStateRoot(overrideRoot?: string, workspaceDir?: string): string {
  let root: string;
  if (overrideRoot) {
    root = path.resolve(overrideRoot);
  } else if (process.env.HYPERSABMEMORY_STATE_DIR) {
    root = path.resolve(process.env.HYPERSABMEMORY_STATE_DIR);
  } else if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    root = path.join(process.env.LOCALAPPDATA, 'HyperSABMemory', 'state');
  } else if (process.env.XDG_STATE_HOME) {
    root = path.join(process.env.XDG_STATE_HOME, 'hypersabmemory');
  } else {
    root = path.join(os.homedir(), '.local', 'state', 'hypersabmemory');
  }

  if (workspaceDir) {
    const wsCanon = canonicalPath(workspaceDir);
    const rootCanon = canonicalPath(root);
    const wsCmp = process.platform === 'win32' ? wsCanon.toLowerCase() : wsCanon;
    const rootCmp = process.platform === 'win32' ? rootCanon.toLowerCase() : rootCanon;
    if (isPathContained(wsCmp, rootCmp)) {
      throw new OwnedStateError(
        'UNSAFE_STATE_ROOT',
        `Private state root (${root}) must live outside the workspace (${workspaceDir}).`
      );
    }
  }
  return root;
}

function workspaceStateBucket(workspaceDir: string, overrideRoot?: string): string {
  const wsHash = createHash('sha256').update(canonicalPath(workspaceDir)).digest('hex').slice(0, 24);
  return path.join(resolvePrivateStateRoot(overrideRoot, workspaceDir), 'installs', wsHash);
}

/**
 * Resolves a single install/remove lock path shared by both operations.
 * Uses the verified `.git` metadata directory for normal repos AND linked worktrees,
 * falling back to the private local state bucket outside Git repos.
 */
export function resolveInstallLockPath(workspaceDir: string, overrideRoot?: string): string {
  const resolved = resolveLocalGitWorktree(workspaceDir);
  if (resolved.status === 'valid') {
    return path.join(resolved.worktree.gitDir, 'hypersabmemory-install.lock');
  }
  const bucket = workspaceStateBucket(workspaceDir, overrideRoot);
  assertPrivateDirMode(bucket);
  return path.join(bucket, 'install.lock');
}

export function withInstallLock<T>(
  workspaceDir: string,
  overrideRoot: string | undefined,
  fn: () => T
): T {
  const lockPath = resolveInstallLockPath(workspaceDir, overrideRoot);
  return withFileLock(lockPath, fn);
}

/**
 * Computes a minimal byte-diff inverse patch transforming `intendedBytes` back to `originalBytes`.
 */
export function computeMinimalInversePatch(originalBytes: Buffer, intendedBytes: Buffer): InversePatchV2 {
  const minLen = Math.min(originalBytes.length, intendedBytes.length);
  let prefix = 0;
  while (prefix < minLen && originalBytes[prefix] === intendedBytes[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    originalBytes[originalBytes.length - 1 - suffix] === intendedBytes[intendedBytes.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const deletedSlice = originalBytes.subarray(prefix, originalBytes.length - suffix);
  const insertedLength = intendedBytes.length - prefix - suffix;
  const patch: InversePatchV2 = {
    schemaVersion: 2,
    encoding: 'bytes-diff-v2',
    preimageSha256: computeBytesSha256(originalBytes),
    postimageSha256: computeBytesSha256(intendedBytes),
    offset: prefix,
    insertedLength,
    deletedBytesBase64: deletedSlice.toString('base64')
  };
  // Self-verify reconstruction matches original preimage byte-for-byte.
  applyInversePatch(intendedBytes, patch);
  return patch;
}

/**
 * Applies a minimal inverse patch after authenticating the live postimage digest,
 * and verifies the reconstructed bytes match the original preimage digest.
 */
export function applyInversePatch(liveBytes: Buffer, patch: InversePatchV2): Buffer {
  const liveSha = computeBytesSha256(liveBytes);
  if (liveSha !== patch.postimageSha256) {
    throw new OwnedStateError(
      'INVERSE_POSTIMAGE_MISMATCH',
      `Live bytes (${liveSha.slice(0, 12)}) do not match inverse postimage (${patch.postimageSha256.slice(0, 12)}).`
    );
  }
  if (
    !Number.isInteger(patch.offset) ||
    !Number.isInteger(patch.insertedLength) ||
    patch.offset < 0 ||
    patch.insertedLength < 0 ||
    patch.offset + patch.insertedLength > liveBytes.length
  ) {
    throw new OwnedStateError('INVERSE_BOUNDS_INVALID', 'Inverse patch byte offsets are out of bounds.');
  }
  const deleted = Buffer.from(patch.deletedBytesBase64, 'base64');
  const reconstructed = Buffer.concat([
    liveBytes.subarray(0, patch.offset),
    deleted,
    liveBytes.subarray(patch.offset + patch.insertedLength)
  ]);
  const reconstructedSha = computeBytesSha256(reconstructed);
  if (reconstructedSha !== patch.preimageSha256) {
    throw new OwnedStateError(
      'INVERSE_PREIMAGE_MISMATCH',
      `Reconstructed bytes (${reconstructedSha.slice(0, 12)}) do not match inverse preimage (${patch.preimageSha256.slice(0, 12)}).`
    );
  }
  return reconstructed;
}

function validateInversePatch(raw: unknown): InversePatchV2 {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OwnedStateError('MALFORMED_INVERSE', 'Inverse patch must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 2 || obj.encoding !== 'bytes-diff-v2') {
    throw new OwnedStateError('MALFORMED_INVERSE', 'Unsupported inverse patch schema or encoding.');
  }
  if (
    typeof obj.preimageSha256 !== 'string' || !SHA256_HEX_RE.test(obj.preimageSha256) ||
    typeof obj.postimageSha256 !== 'string' || !SHA256_HEX_RE.test(obj.postimageSha256) ||
    typeof obj.offset !== 'number' || !Number.isInteger(obj.offset) || obj.offset < 0 ||
    typeof obj.insertedLength !== 'number' || !Number.isInteger(obj.insertedLength) || obj.insertedLength < 0 ||
    typeof obj.deletedBytesBase64 !== 'string'
  ) {
    throw new OwnedStateError('MALFORMED_INVERSE', 'Inverse patch contains invalid fields.');
  }
  return {
    schemaVersion: 2,
    encoding: 'bytes-diff-v2',
    preimageSha256: obj.preimageSha256,
    postimageSha256: obj.postimageSha256,
    offset: obj.offset,
    insertedLength: obj.insertedLength,
    deletedBytesBase64: obj.deletedBytesBase64
  };
}

export function savePrivateInversePatch(
  workspaceDir: string,
  inverseId: string,
  patch: InversePatchV2,
  overrideRoot?: string
): { path: string; inverseSha256: string } {
  if (!INVERSE_ID_RE.test(inverseId)) {
    throw new OwnedStateError('INVALID_INVERSE_ID', `Invalid inverseId: ${inverseId}`);
  }
  const dir = path.join(workspaceStateBucket(workspaceDir, overrideRoot), 'inverses');
  assertPrivateDirMode(dir);
  const target = path.join(dir, `${inverseId}.inv.json`);
  const payload = Buffer.from(`${JSON.stringify(patch)}\n`, 'utf-8');
  if (payload.length > MAX_INVERSE_BYTES) {
    throw new OwnedStateError('INVERSE_TOO_LARGE', `Minimal inverse patch exceeds ${MAX_INVERSE_BYTES} bytes.`);
  }
  const inverseSha256 = computeBytesSha256(payload);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, payload, { mode: 0o600 });
  fs.renameSync(tmp, target);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // Ignore chmod failures
    }
  }
  return { path: target, inverseSha256 };
}

export function readPrivateInversePatch(
  workspaceDir: string,
  inverseId: string,
  expectedInverseSha256?: string,
  overrideRoot?: string
): InversePatchV2 {
  if (!INVERSE_ID_RE.test(inverseId)) {
    throw new OwnedStateError('INVALID_INVERSE_ID', `Invalid inverseId: ${inverseId}`);
  }
  const target = path.join(workspaceStateBucket(workspaceDir, overrideRoot), 'inverses', `${inverseId}.inv.json`);
  assertRegularSingleLinkFile(target, `inverse patch ${inverseId}`, MAX_INVERSE_BYTES);
  const raw = fs.readFileSync(target);
  if (expectedInverseSha256) {
    const actualSha = computeBytesSha256(raw);
    if (actualSha !== expectedInverseSha256) {
      throw new OwnedStateError(
        'INVERSE_DIGEST_MISMATCH',
        `Inverse patch ${inverseId} digest mismatch (expected ${expectedInverseSha256.slice(0, 12)}, got ${actualSha.slice(0, 12)}).`
      );
    }
  }
  let parsed: unknown;
  try {
    parsed = parseJsonc(decodeStrictUtf8(raw));
  } catch (err) {
    throw new OwnedStateError('MALFORMED_INVERSE', `Corrupt inverse patch ${inverseId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return validateInversePatch(parsed);
}

export function removePrivateInversePatch(
  workspaceDir: string,
  inverseId: string,
  overrideRoot?: string
): void {
  if (!INVERSE_ID_RE.test(inverseId)) return;
  const dir = path.join(workspaceStateBucket(workspaceDir, overrideRoot), 'inverses');
  fs.rmSync(path.join(dir, `${inverseId}.inv.json`), { force: true });
  try {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
    }
  } catch {
    // Ignore non-empty dir cleanup
  }
}

function validateSafeRelativePath(rel: unknown): string {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel)) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', `Owned entry contains unsafe relativePath: ${String(rel)}`);
  }
  const posix = rel.replace(/\\/g, '/');
  if (posix.split('/').some((seg) => seg === '..' || seg === '')) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', `Owned entry contains invalid path segment: ${rel}`);
  }
  return posix;
}

function validateOwnedEntry(raw: unknown): OwnedEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.installId !== 'string' || !obj.installId.trim()) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry missing installId.');
  }
  const relativePath = validateSafeRelativePath(obj.relativePath);
  if (typeof obj.locator !== 'string' || !obj.locator.trim()) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry missing locator.');
  }
  if (obj.preimageSha256 !== null && (typeof obj.preimageSha256 !== 'string' || !SHA256_HEX_RE.test(obj.preimageSha256))) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry has invalid preimageSha256.');
  }
  if (typeof obj.postimageSha256 !== 'string' || !SHA256_HEX_RE.test(obj.postimageSha256)) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry has invalid postimageSha256.');
  }
  if (typeof obj.createdByInstall !== 'boolean') {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry has invalid createdByInstall flag.');
  }
  if (obj.status !== 'pending' && obj.status !== 'committed' && obj.status !== 'removing') {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', `Owned entry has invalid status: ${String(obj.status)}`);
  }
  if (typeof obj.updatedAt !== 'string' || !obj.updatedAt.trim()) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry missing updatedAt.');
  }
  if (obj.inverseId !== undefined && (typeof obj.inverseId !== 'string' || !INVERSE_ID_RE.test(obj.inverseId))) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry has invalid inverseId.');
  }
  if (obj.inverseSha256 !== undefined && (typeof obj.inverseSha256 !== 'string' || !SHA256_HEX_RE.test(obj.inverseSha256))) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry has invalid inverseSha256.');
  }
  if (obj.mode !== undefined && (typeof obj.mode !== 'number' || !Number.isInteger(obj.mode) || obj.mode < 0 || obj.mode > 0o7777)) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'Owned entry has invalid file mode.');
  }
  return {
    installId: obj.installId,
    relativePath,
    locator: obj.locator,
    preimageSha256: obj.preimageSha256,
    postimageSha256: obj.postimageSha256,
    createdByInstall: obj.createdByInstall,
    ...(obj.inverseId !== undefined ? { inverseId: obj.inverseId } : {}),
    ...(obj.inverseSha256 !== undefined ? { inverseSha256: obj.inverseSha256 } : {}),
    ...(obj.mode !== undefined ? { mode: obj.mode } : {}),
    status: obj.status,
    updatedAt: obj.updatedAt
  };
}

/**
 * Reads owned entries strictly: returns [] when absent, throws OwnedStateError
 * on malformed JSON, duplicate keys, invalid UTF-8, unsafe symlinks, or schema errors.
 */
export function readOwnedEntries(workspaceDir: string, overrideRoot?: string): OwnedEntry[] {
  const file = path.join(workspaceStateBucket(workspaceDir, overrideRoot), 'owned-entries.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  assertRegularSingleLinkFile(file, 'owned-entries.json', MAX_STATE_BYTES);
  let parsed: unknown;
  try {
    parsed = parseJsonc(decodeStrictUtf8(fs.readFileSync(file)));
  } catch (err) {
    throw new OwnedStateError(
      'MALFORMED_OWNED_STATE',
      `Malformed owned-entries.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'owned-entries.json must be a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1 && obj.schemaVersion !== 2) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', `Unsupported owned-entries.json schemaVersion: ${String(obj.schemaVersion)}`);
  }
  if (!Array.isArray(obj.entries)) {
    throw new OwnedStateError('MALFORMED_OWNED_STATE', 'owned-entries.json entries must be an array.');
  }
  return obj.entries.map(validateOwnedEntry);
}

export function writeOwnedEntries(
  workspaceDir: string,
  entries: OwnedEntry[],
  overrideRoot?: string
): void {
  const dir = workspaceStateBucket(workspaceDir, overrideRoot);
  const file = path.join(dir, 'owned-entries.json');
  if (entries.length === 0) {
    fs.rmSync(file, { force: true });
    try {
      const invDir = path.join(dir, 'inverses');
      if (fs.existsSync(invDir) && fs.readdirSync(invDir).length === 0) {
        fs.rmdirSync(invDir);
      }
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {
      // Ignore cleanup errors
    }
    return;
  }
  assertPrivateDirMode(dir);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ schemaVersion: 2, entries }, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600
  });
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Ignore chmod failures
    }
  }
}

export interface RecordManagedFilesInput {
  created?: string[];
  modified?: string[];
}

export interface RecordManagedFilesOptions {
  createStoreDir?: boolean;
}

export function normalizeManagedKey(relativePath: string): string {
  const posix = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function normalizeStoredRelPath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

function readJsonList(
  rawList: unknown,
  outNormalized: Set<string>,
  outStored: Map<string, string>
): void {
  if (!Array.isArray(rawList)) return;
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const rel = normalizeStoredRelPath(item);
    if (!rel) continue;
    const key = normalizeManagedKey(rel);
    outNormalized.add(key);
    if (!outStored.has(key)) {
      outStored.set(key, rel);
    }
  }
}

/**
 * Reads `.hypersabmemory/managed_files.json` using containment checks.
 * Supports both v1 (`createdFiles`) and v2 (`createdFiles` + `modifiedFiles`).
 */
export function readManagedFiles(workspaceDir: string): ManagedFilesRecord {
  const check = checkContainedWorkspacePath(workspaceDir, path.join('.hypersabmemory', 'managed_files.json'), 'file');
  const createdFiles = new Set<string>();
  const modifiedFiles = new Set<string>();
  if (!check.ok || !check.exists) {
    return { createdFiles, modifiedFiles };
  }
  try {
    const parsed = JSON.parse(decodeStrictUtf8(fs.readFileSync(check.absPath))) as {
      createdFiles?: unknown;
      modifiedFiles?: unknown;
    };
    const dummyMap = new Map<string, string>();
    readJsonList(parsed?.createdFiles, createdFiles, dummyMap);
    readJsonList(parsed?.modifiedFiles, modifiedFiles, dummyMap);
  } catch {
    return { createdFiles: new Set<string>(), modifiedFiles: new Set<string>() };
  }
  return { createdFiles, modifiedFiles };
}

/**
 * Records workspace-relative paths created or modified by HyperSABMemory setup/connect/adapters.
 * Never downgrades an entry already listed in `createdFiles` into `modifiedFiles`.
 */
export function recordManagedFiles(
  workspaceDir: string,
  entries: RecordManagedFilesInput,
  options: RecordManagedFilesOptions = {}
): void {
  const createdInput = (entries.created ?? []).map(normalizeStoredRelPath).filter(Boolean);
  const modifiedInput = (entries.modified ?? []).map(normalizeStoredRelPath).filter(Boolean);
  if (createdInput.length === 0 && modifiedInput.length === 0) return;

  const storeCheck = checkContainedWorkspacePath(workspaceDir, '.hypersabmemory', 'dir');
  if (!storeCheck.ok) {
    throw new Error(`Unsafe store directory .hypersabmemory: ${storeCheck.reason}`);
  }
  if (!storeCheck.exists) {
    if (!options.createStoreDir) return;
    fs.mkdirSync(storeCheck.absPath, { recursive: true });
  }

  const manifestRel = path.join('.hypersabmemory', 'managed_files.json');
  const manifestCheck = checkContainedWorkspacePath(workspaceDir, manifestRel, 'file');
  if (!manifestCheck.ok) {
    throw new Error(`Unsafe store manifest path: ${manifestCheck.reason}`);
  }

  const createdKeys = new Set<string>();
  const modifiedKeys = new Set<string>();
  const createdStored = new Map<string, string>();
  const modifiedStored = new Map<string, string>();

  if (manifestCheck.exists) {
    try {
      const parsed = JSON.parse(decodeStrictUtf8(fs.readFileSync(manifestCheck.absPath))) as {
        createdFiles?: unknown;
        modifiedFiles?: unknown;
      };
      readJsonList(parsed?.createdFiles, createdKeys, createdStored);
      readJsonList(parsed?.modifiedFiles, modifiedKeys, modifiedStored);
    } catch {
      // Recompute cleanly if previous manifest was corrupt
    }
  }

  for (const rel of createdInput) {
    const key = normalizeManagedKey(rel);
    createdKeys.add(key);
    createdStored.set(key, rel);
    modifiedKeys.delete(key);
    modifiedStored.delete(key);
  }

  for (const rel of modifiedInput) {
    const key = normalizeManagedKey(rel);
    if (createdKeys.has(key)) continue;
    modifiedKeys.add(key);
    modifiedStored.set(key, rel);
  }

  const payload = `${JSON.stringify(
    {
      version: 2,
      createdFiles: Array.from(createdStored.values()).sort(),
      modifiedFiles: Array.from(modifiedStored.values()).sort()
    },
    null,
    2
  )}\n`;

  const tmp = path.join(
    storeCheck.absPath,
    `managed_files.json.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmp, payload, 'utf-8');
    fs.renameSync(tmp, manifestCheck.absPath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Removes setup-only `.hypersabmemory/managed_files.json` on a pristine roundtrip,
 * pruning `.hypersabmemory/` only if completely empty.
 */
export function removeManagedFilesManifest(workspaceDir: string): boolean {
  const manifestCheck = checkContainedWorkspacePath(workspaceDir, path.join('.hypersabmemory', 'managed_files.json'), 'file');
  if (!manifestCheck.ok || !manifestCheck.exists) return false;
  fs.rmSync(manifestCheck.absPath, { force: true });
  const storeCheck = checkContainedWorkspacePath(workspaceDir, '.hypersabmemory', 'dir');
  if (storeCheck.ok && storeCheck.exists) {
    try {
      if (fs.readdirSync(storeCheck.absPath).length === 0) {
        fs.rmdirSync(storeCheck.absPath);
      }
    } catch {
      // Leave store dir if non-empty or busy
    }
  }
  return true;
}
