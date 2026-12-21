import * as fs from 'fs';
import * as path from 'path';
import { checkContainedWorkspacePath } from './gitWorktree.js';

export interface ManagedFilesRecord {
  createdFiles: Set<string>;
  modifiedFiles: Set<string>;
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
