import { createHash } from 'node:crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { canonicalPath, checkContainedWorkspacePath } from './gitWorktree.js';

export interface ManagedFilesRecord {
  createdFiles: Set<string>;
  modifiedFiles: Set<string>;
}

export interface OwnedEntry {
  installId: string;
  relativePath: string;
  locator: string;
  preimageSha256: string | null;
  postimageSha256: string;
  createdByInstall: boolean;
  inverseId?: string;
  mode?: number;
  status: 'pending' | 'committed';
  updatedAt: string;
}

export function computeBytesSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Resolves the private local state root OUTSIDE any tracked repository tree.
 * Never stores whole credential-bearing config files inside the workspace.
 */
export function resolvePrivateStateRoot(overrideRoot?: string): string {
  if (overrideRoot) return path.resolve(overrideRoot);
  if (process.env.HYPERSABMEMORY_STATE_DIR) return path.resolve(process.env.HYPERSABMEMORY_STATE_DIR);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'HyperSABMemory', 'state');
  }
  if (process.env.XDG_STATE_HOME) {
    return path.join(process.env.XDG_STATE_HOME, 'hypersabmemory');
  }
  return path.join(os.homedir(), '.local', 'state', 'hypersabmemory');
}

function workspaceStateBucket(workspaceDir: string, overrideRoot?: string): string {
  const wsHash = createHash('sha256').update(canonicalPath(workspaceDir)).digest('hex').slice(0, 24);
  return path.join(resolvePrivateStateRoot(overrideRoot), 'installs', wsHash);
}

export function savePrivatePreimage(
  workspaceDir: string,
  inverseId: string,
  bytes: Buffer,
  overrideRoot?: string
): string {
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(inverseId)) {
    throw new Error(`Invalid inverseId: ${inverseId}`);
  }
  const dir = path.join(workspaceStateBucket(workspaceDir, overrideRoot), 'inverses');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${inverseId}.bak`);
  if (!fs.existsSync(target)) {
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, target);
  }
  return target;
}

export function readPrivatePreimage(
  workspaceDir: string,
  inverseId: string,
  overrideRoot?: string
): Buffer | null {
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(inverseId)) return null;
  const target = path.join(workspaceStateBucket(workspaceDir, overrideRoot), 'inverses', `${inverseId}.bak`);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return null;
  return fs.readFileSync(target);
}

export function removePrivatePreimage(
  workspaceDir: string,
  inverseId: string,
  overrideRoot?: string
): void {
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(inverseId)) return;
  const target = path.join(workspaceStateBucket(workspaceDir, overrideRoot), 'inverses', `${inverseId}.bak`);
  fs.rmSync(target, { force: true });
}

export function readOwnedEntries(workspaceDir: string, overrideRoot?: string): OwnedEntry[] {
  const file = path.join(workspaceStateBucket(workspaceDir, overrideRoot), 'owned-entries.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { entries?: unknown };
    return Array.isArray(parsed?.entries) ? (parsed.entries as OwnedEntry[]) : [];
  } catch {
    return [];
  }
}

export function writeOwnedEntries(
  workspaceDir: string,
  entries: OwnedEntry[],
  overrideRoot?: string
): void {
  const dir = workspaceStateBucket(workspaceDir, overrideRoot);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'owned-entries.json');
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ schemaVersion: 1, entries }, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600
  });
  fs.renameSync(tmp, file);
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
    const parsed = JSON.parse(fs.readFileSync(check.absPath, 'utf-8')) as {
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
      const parsed = JSON.parse(fs.readFileSync(manifestCheck.absPath, 'utf-8')) as {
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
