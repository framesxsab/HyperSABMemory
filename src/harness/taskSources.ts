import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { performance } from 'node:perf_hooks';
import {
  createSafeWorkspaceContext,
  readSafeWorkspaceSource,
  type SafeWorkspaceContext
} from './safeWorkspaceSource.js';

export interface TaskSource {
  snapshot?: string;
  path: string;
  sha256: string;
}

export interface TaskSourceInspection extends TaskSource {
  classification?: 'VERIFIED' | 'DRIFTED' | 'SUPERSEDED';
  diff?: string;
  status: 'current' | 'modified' | 'missing' | 'unavailable';
  currentSha256?: string;
  detail?: string;
}

export interface TaskSourceContentInspection extends TaskSourceInspection {
  content?: Buffer;
  safeText?: string;
  isProtectedMemoryFile?: boolean;
}

export class TaskSourceError extends Error {
  readonly code = 'INVALID_SOURCE_PATH';
}

const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_DISCOVERED_SOURCES = 64;
const MAX_DISCOVERY_ENTRIES = 512;
const ROOT_DOCUMENT_GROUPS: ReadonlyArray<readonly string[]> = [
  ['AGENTS.md'],
  ['Rules.md'],
  ['PRD.md'],
  ['Architecture.md'],
  ['README.md', 'Readme.md', 'readme.md'],
  ['Phases.md'],
  ['Memory.md'],
  ['Design.md'],
  ['CONTRIBUTING.md', 'Contributing.md', 'contributing.md']
];
const ROOT_DOCUMENT_RANK = new Map<string, number>();
ROOT_DOCUMENT_GROUPS.forEach((group, groupIndex) => {
  group.forEach((variant, variantIndex) => {
    ROOT_DOCUMENT_RANK.set(variant, groupIndex * 10 + variantIndex);
  });
});

export interface DirectoryEntryLike {
  name: string;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

/** Select allowlisted root documentation files preserving exact on-disk filenames across case-sensitive filesystems. */
export function selectRootDocumentationNames(entries: ReadonlyArray<DirectoryEntryLike>): string[] {
  return entries
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && ROOT_DOCUMENT_RANK.has(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (ROOT_DOCUMENT_RANK.get(a)! - ROOT_DOCUMENT_RANK.get(b)!) || a.localeCompare(b));
}

function isContained(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Validate both lexical paths and the real existing ancestor, including symlinks. */
function resolveSource(
  workspaceDir: string,
  sourcePath: string,
  resolvedRoot?: string,
  parentRealCache?: Map<string, string>
): { absolute: string; relative: string; directStat?: fs.Stats } {
  if (typeof sourcePath !== 'string' || !sourcePath.trim() || sourcePath.length > 2048 || sourcePath.includes('\0')) {
    throw new TaskSourceError('source references must be non-empty workspace-relative file paths');
  }
  const slashPath = sourcePath.replace(/\\/g, '/');
  if (path.posix.isAbsolute(slashPath) || path.win32.isAbsolute(sourcePath)) {
    throw new TaskSourceError('source references must be non-empty workspace-relative file paths');
  }
  const root = resolvedRoot ?? fs.realpathSync.native(workspaceDir);
  const platformRelative = slashPath.split('/').join(path.sep);
  const absolute = path.resolve(root, platformRelative);
  if (!isContained(root, absolute) || absolute === root) throw new TaskSourceError(`source path escapes the workspace: ${sourcePath}`);

  try {
    const directStat = fs.lstatSync(absolute);
    if (directStat.isSymbolicLink()) {
      let real: string;
      try {
        real = fs.realpathSync.native(absolute);
      } catch {
        throw new TaskSourceError(`unresolvable symbolic link in source path: ${sourcePath}`);
      }
      if (!isContained(root, real)) throw new TaskSourceError(`source path escapes the workspace through a symbolic link: ${sourcePath}`);
      return { absolute, relative: path.relative(root, absolute).split(path.sep).join('/') };
    }
    const parent = path.dirname(absolute);
    let realParent = parentRealCache?.get(parent);
    if (realParent === undefined) {
      realParent = fs.realpathSync.native(parent);
      if (!isContained(root, realParent)) throw new TaskSourceError(`source path escapes the workspace through a symbolic link: ${sourcePath}`);
      parentRealCache?.set(parent, realParent);
    }
    return { absolute, relative: path.relative(root, absolute).split(path.sep).join('/'), directStat };
  } catch (error) {
    if (error instanceof TaskSourceError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  let ancestor = path.dirname(absolute);
  while (true) {
    try {
      const stat = fs.lstatSync(ancestor);
      let real: string;
      try {
        real = fs.realpathSync.native(ancestor);
      } catch (error) {
        if (stat.isSymbolicLink()) throw new TaskSourceError(`unresolvable symbolic link in source path: ${sourcePath}`);
        throw error;
      }
      if (!isContained(root, real)) throw new TaskSourceError(`source path escapes the workspace through a symbolic link: ${sourcePath}`);
      break;
    } catch (error) {
      if (error instanceof TaskSourceError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new TaskSourceError(`could not contain source path: ${sourcePath}`);
      ancestor = parent;
    }
  }
  return { absolute, relative: path.relative(root, absolute).split(path.sep).join('/') };
}

/** Validate and normalize a single workspace-relative path without reading file bytes. */
export function normalizeWorkspaceSourcePath(
  workspaceDir: string,
  sourcePath: string,
  parentRealCache?: Map<string, string>
): string {
  const root = fs.realpathSync.native(workspaceDir);
  return resolveSource(workspaceDir, sourcePath, root, parentRealCache).relative;
}

const EXPERIENCE_FILE = /^\.hypersabmemory\/experience\/task_[a-f0-9-]+\.json$/i;
const MAX_EXPERIENCE_BYTES = 4096;

function readSafeSource(
  workspaceDir: string,
  relative: string,
  context?: SafeWorkspaceContext,
  parentRealCache?: Map<string, string>
) {
  const isExperience = EXPERIENCE_FILE.test(relative);
  return readSafeWorkspaceSource(workspaceDir, relative, {
    maxBytes: isExperience ? MAX_EXPERIENCE_BYTES : MAX_SOURCE_BYTES,
    noFollow: isExperience,
    nonBlock: isExperience,
    context,
    parentRealCache
  });
}

export interface CaptureTaskSourcesOptions {
  parentRealCache?: Map<string, string>;
  ignoreErrors?: boolean;
}

/** Capture exact bytes and contents; absent/unreadable files remain explicitly unverified. */
export function captureTaskSourceContents(
  workspaceDir: string,
  sourcePaths: string[],
  options?: CaptureTaskSourcesOptions
): TaskSourceContentInspection[] {
  if (!Array.isArray(sourcePaths)) throw new TaskSourceError('source paths must be an array');
  if (!options?.ignoreErrors && sourcePaths.length > MAX_DISCOVERED_SOURCES) {
    throw new TaskSourceError('at most 64 source references may be captured at once');
  }
  const root = fs.realpathSync.native(workspaceDir);
  const ctxResult = createSafeWorkspaceContext(workspaceDir);
  const safeContext = 'error' in ctxResult ? undefined : ctxResult;
  const parentRealCache = options?.parentRealCache ?? new Map<string, string>();
  if (!parentRealCache.has(root)) parentRealCache.set(root, root);
  const seen = new Set<string>();
  const results: TaskSourceContentInspection[] = [];
  for (const sourcePath of sourcePaths) {
    if (results.length >= MAX_DISCOVERED_SOURCES) break;
    let resolved: { absolute: string; relative: string; directStat?: fs.Stats };
    try {
      resolved = resolveSource(workspaceDir, sourcePath, root, parentRealCache);
    } catch (error) {
      if (options?.ignoreErrors) continue;
      throw error;
    }
    const key = process.platform === 'win32' ? resolved.relative.toLowerCase() : resolved.relative;
    if (seen.has(key)) continue;
    seen.add(key);
    const readResult = readSafeSource(workspaceDir, resolved.relative, safeContext, parentRealCache);
    if (readResult.status === 'ok') {
      const sha256 = createHash('sha256').update(readResult.rawBytes).digest('hex');
      results.push({
        path: resolved.relative,
        sha256,
        status: 'current',
        currentSha256: sha256,
        content: readResult.rawBytes,
        safeText: readResult.safeText,
        isProtectedMemoryFile: readResult.isProtectedMemoryFile
      });
    } else if (readResult.status === 'missing') {
      results.push({ path: resolved.relative, sha256: '', status: 'missing', detail: `ENOENT: ${resolved.relative}` });
    } else {
      results.push({ path: resolved.relative, sha256: '', status: 'unavailable', detail: readResult.reason });
    }
  }
  return results;
}

/** Capture exact bytes; absent/unreadable files remain explicitly unverified. */
export function captureTaskSources(workspaceDir: string, sourcePaths: string[], options?: CaptureTaskSourcesOptions): TaskSource[] {
  return captureTaskSourceContents(workspaceDir, sourcePaths, options).map(({ path: p, sha256 }) => ({ path: p, sha256 }));
}

/** Re-hash each source rather than trusting size or timestamps. */
export function inspectTaskSources(workspaceDir: string, sources: TaskSource[], onContent?: (source: TaskSourceContentInspection) => void, onDrift?: (source: TaskSourceContentInspection) => void): TaskSourceInspection[] {
  const inspect = createTaskSourceContentInspector(workspaceDir);
  return sources.map((source) => {
    const inspected = inspect([source])[0];
    if (inspected.status === 'modified') onDrift?.(inspected);
    if (inspected.status === 'current' && inspected.content) onContent?.(inspected);
    const { content: _content, safeText: _safeText, isProtectedMemoryFile: _protected, ...inspection } = inspected;
    if (!source.sha256 && inspection.currentSha256) inspection.detail = 'no readable source was captured; re-read and checkpoint explicitly';
    return inspection;
  });
}

/** Revalidate references and return the exact hashed bytes for callers that need excerpts. */
export function inspectTaskSourceContents(workspaceDir: string, sources: TaskSource[], timing?: { pathMs: number; readMs: number; hashMs: number }): TaskSourceContentInspection[] {
  return createTaskSourceContentInspector(workspaceDir, timing)(sources);
}

export function createTaskSourceContentInspector(
  workspaceDir: string,
  timing?: { pathMs: number; readMs: number; hashMs: number },
  parentRealCache?: Map<string, string>
): (sources: TaskSource[]) => TaskSourceContentInspection[] {
  let root: string | undefined;
  let safeContext: SafeWorkspaceContext | undefined;
  try {
    const started = timing ? performance.now() : 0;
    const ctxResult = createSafeWorkspaceContext(workspaceDir);
    if (!('error' in ctxResult)) {
      root = ctxResult.rootReal;
      safeContext = ctxResult;
    } else {
      root = fs.realpathSync.native(workspaceDir);
    }
    if (timing) timing.pathMs += performance.now() - started;
  } catch {}
  return sources => inspectSourceContents(workspaceDir, sources, timing, root, parentRealCache, safeContext);
}

function inspectSourceContents(
  workspaceDir: string,
  sources: TaskSource[],
  timing?: { pathMs: number; readMs: number; hashMs: number },
  root?: string,
  sharedParentRealCache?: Map<string, string>,
  safeContext?: SafeWorkspaceContext
): TaskSourceContentInspection[] {
  const parentRealCache = sharedParentRealCache ?? new Map<string, string>();
  if (root && !parentRealCache.has(root)) parentRealCache.set(root, root);
  return sources.map((source) => {
    try {
      let started = timing ? performance.now() : 0;
      const resolved = resolveSource(workspaceDir, source.path, root, parentRealCache);
      if (timing) { timing.pathMs += performance.now() - started; started = performance.now(); }
      const readResult = readSafeSource(workspaceDir, resolved.relative, safeContext, parentRealCache);
      if (timing) { timing.readMs += performance.now() - started; started = performance.now(); }
      if (readResult.status === 'missing') {
        return { ...source, status: 'missing', detail: `ENOENT: ${resolved.relative}` };
      }
      if (readResult.status === 'rejected') {
        return { ...source, status: 'unavailable', detail: readResult.reason };
      }
      const currentSha256 = createHash('sha256').update(readResult.rawBytes).digest('hex');
      if (timing) timing.hashMs += performance.now() - started;
      const status = !source.sha256 ? 'unavailable' : source.sha256 === currentSha256 ? 'current' : 'modified';
      return {
        ...source,
        status,
        currentSha256,
        content: readResult.rawBytes,
        safeText: readResult.safeText,
        isProtectedMemoryFile: readResult.isProtectedMemoryFile
      };
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      return { ...source, status: missing ? 'missing' : 'unavailable', detail: (error as Error).message };
    }
  });
}

/** Discover existing scope documents only, with bounded traversal and safe containment. */
export function discoverProjectSources(workspaceDir: string): TaskSourceInspection[] {
  let rootEntries: fs.Dirent[];
  try {
    rootEntries = fs.readdirSync(workspaceDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates: string[] = selectRootDocumentationNames(rootEntries);
  let visited = 0;
  const walk = (relative: string, depth: number): void => {
    if (depth > 3 || candidates.length >= MAX_DISCOVERED_SOURCES || visited >= MAX_DISCOVERY_ENTRIES) return;
    const absolute = path.join(workspaceDir, relative);
    let entries: fs.Dirent[];
    try {
      resolveSource(workspaceDir, relative);
      if (fs.lstatSync(absolute).isSymbolicLink()) return;
      entries = fs.readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited++ >= MAX_DISCOVERY_ENTRIES || candidates.length >= MAX_DISCOVERED_SOURCES) break;
      if (entry.isSymbolicLink()) continue;
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(child, depth + 1);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) candidates.push(child);
    }
  };
  walk('docs', 0);
  const sources = candidates.slice(0, MAX_DISCOVERED_SOURCES).sort((a, b) => {
    const ar = ROOT_DOCUMENT_RANK.get(a) ?? Number.MAX_SAFE_INTEGER;
    const br = ROOT_DOCUMENT_RANK.get(b) ?? Number.MAX_SAFE_INTEGER;
    return (ar - br) || a.localeCompare(b);
  }).flatMap((candidate) => {
    try {
      return captureTaskSources(workspaceDir, [candidate]).filter((item) => item.sha256.length > 0);
    } catch {
      return [];
    }
  });
  return inspectTaskSources(workspaceDir, sources);
}
