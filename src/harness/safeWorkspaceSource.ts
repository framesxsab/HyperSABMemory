import * as fs from 'fs';
import * as path from 'path';
import { isPathContained } from './gitWorktree.js';
import {
  MEMORY_INDEX_END_MARKER,
  MEMORY_INDEX_NON_AUTH_COMMENT,
  MEMORY_INDEX_START_MARKER,
  sanitizeMemoryLogProjection
} from '../memory/temporalMemory.js';

const MAX_SAFE_SOURCE_BYTES = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 65536;
const ignoredSegments = new Set([
  'node_modules', '.scratch-sprint2-package', '.git', 'dist', '.hypersabmemory',
  'Memory.md', '.venv', 'target', 'build', 'out', 'coverage', 'vendor'
]);

export function defaultIgnoredPath(normalized: string): boolean {
  return normalized.split('/').some(segment => ignoredSegments.has(segment));
}
const LEGACY_GENERATED_ROW_RE =
  /^- \*\*\[(?:ARCHITECTURE|DECISION|BUG|SYMBOL|GENERAL)\]\*\* \([^)\r\n]+\) \[(?:active|forgotten|superseded)\]: /m;

export interface FileIdentity {
  dev: bigint;
  ino: bigint;
  canonicalPath: string;
}

export interface SafeWorkspaceContext {
  lexicalBase: string;
  rootReal: string;
  rootMemory: RootMemoryIdentity;
}

export interface SafeWorkspaceReadOptions {
  allowAbsolute?: boolean;
  maxBytes?: number;
  noFollow?: boolean;
  nonBlock?: boolean;
  context?: SafeWorkspaceContext;
  parentRealCache?: Map<string, string>;
}

export type SafeWorkspaceReadResult =
  | {
      status: 'ok';
      relativePath: string;
      canonicalPath: string;
      rawBytes: Buffer;
      safeText: string;
      isProtectedMemoryFile: boolean;
      identity: FileIdentity;
    }
  | { status: 'missing'; relativePath: string }
  | { status: 'rejected'; relativePath?: string; reason: string };

function sameNormalizedPath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function readExactFromFd(fd: number, maxBytes: number, expectedSize?: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  if (expectedSize !== undefined && expectedSize >= 0 && expectedSize <= maxBytes) {
    const probeLen = Math.min(maxBytes + 1, expectedSize + 1);
    const initial = Buffer.allocUnsafe(probeLen);
    const first = fs.readSync(fd, initial, 0, probeLen, 0);
    if (first > maxBytes) {
      throw new Error(`source exceeds the ${maxBytes} byte inspection limit`);
    }
    if (first < probeLen) {
      return first === 0 ? Buffer.alloc(0) : initial.subarray(0, first);
    }
    chunks.push(initial);
    total = first;
  }
  const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1));
  while (true) {
    const remaining = maxBytes + 1 - total;
    const toRead = Math.min(scratch.length, remaining);
    const bytesRead = fs.readSync(fd, scratch, 0, toRead, total);
    if (bytesRead <= 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new Error(`source exceeds the ${maxBytes} byte inspection limit`);
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

function fstatCanonicalFile(filePath: string, nonBlock?: boolean): fs.BigIntStats {
  let flags = fs.constants.O_RDONLY;
  if (fs.constants.O_NOFOLLOW) flags |= fs.constants.O_NOFOLLOW;
  if (nonBlock && fs.constants.O_NONBLOCK) flags |= fs.constants.O_NONBLOCK;
  const fd = fs.openSync(filePath, flags);
  try {
    return fs.fstatSync(fd, { bigint: true });
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close failure
    }
  }
}

function sameStatIdentity(
  left: Pick<fs.BigIntStats, 'dev' | 'ino'>,
  right: Pick<fs.BigIntStats, 'dev' | 'ino'>
): boolean {
  if (left.ino === 0n || right.ino === 0n || left.ino !== right.ino) {
    return false;
  }
  if (left.dev !== 0n && right.dev !== 0n && left.dev !== right.dev) {
    return false;
  }
  return true;
}

interface RootMemoryIdentity {
  exists: boolean;
  identity?: FileIdentity;
  fallbackPath: string;
}

function inspectRootMemoryIdentity(rootReal: string): RootMemoryIdentity {
  const fallbackPath = path.join(rootReal, 'Memory.md');
  try {
    const stat = fs.statSync(fallbackPath, { bigint: true });
    if (!stat.isFile()) {
      return { exists: true, fallbackPath };
    }
    const realPath = fs.realpathSync.native(fallbackPath);
    if (!isPathContained(rootReal, realPath)) {
      return { exists: true, fallbackPath };
    }
    return {
      exists: true,
      fallbackPath,
      identity: { dev: stat.dev, ino: stat.ino, canonicalPath: realPath }
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, fallbackPath };
    }
    return { exists: true, fallbackPath };
  }
}

function matchesProtectedMemoryIdentity(
  targetStat: Pick<fs.BigIntStats, 'dev' | 'ino'>,
  targetReal: string,
  rootMemory: RootMemoryIdentity
): boolean {
  if (sameNormalizedPath(targetReal, rootMemory.fallbackPath)) {
    return true;
  }
  if (!rootMemory.exists) {
    return false;
  }
  if (!rootMemory.identity) {
    return sameNormalizedPath(targetReal, rootMemory.fallbackPath);
  }
  if (sameNormalizedPath(targetReal, rootMemory.identity.canonicalPath)) {
    return true;
  }
  if (targetStat.ino !== 0n && rootMemory.identity.ino !== 0n) {
    if (targetStat.ino !== rootMemory.identity.ino) {
      return false;
    }
    if (targetStat.dev !== 0n && rootMemory.identity.dev !== 0n) {
      return targetStat.dev === rootMemory.identity.dev;
    }
    try {
      return (
        fstatCanonicalFile(targetReal).dev ===
        fstatCanonicalFile(rootMemory.identity.canonicalPath).dev
      );
    } catch {
      return true;
    }
  }
  // If the underlying filesystem reports zeroed inodes, withhold Markdown siblings conservatively.
  return /\.(?:md|markdown)$/i.test(targetReal);
}

/**
 * Returns true if rawText contains HyperSABMemory generated index markers or formatted legacy rows
 * that warrant conservative withholding even when copied to another filename.
 */
export function hasRecognizedLegacyProjection(rawText: string): boolean {
  if (
    !rawText.includes('HYPERSABMEMORY:MEMORY_INDEX') &&
    !rawText.includes('## Persistent Memory Index') &&
    !rawText.includes(MEMORY_INDEX_NON_AUTH_COMMENT)
  ) {
    return false;
  }
  if (
    rawText.includes(MEMORY_INDEX_START_MARKER) ||
    rawText.includes(MEMORY_INDEX_END_MARKER) ||
    rawText.includes(MEMORY_INDEX_NON_AUTH_COMMENT)
  ) {
    return true;
  }
  return /(?:^|\r?\n)## Persistent Memory Index(?:\r?\n|$)/.test(rawText) && LEGACY_GENERATED_ROW_RE.test(rawText);
}

/** Applies conservative projection withholding to root Memory.md and recognized copied projections. */
export function applyWorkspaceSourcePolicy(rawText: string, isProtectedMemoryFile: boolean): string {
  if (isProtectedMemoryFile || hasRecognizedLegacyProjection(rawText)) {
    return sanitizeMemoryLogProjection(rawText);
  }
  return rawText;
}

/**
 * Resolves whether candidatePath aliases root Memory.md via canonical realpath, case, junction,
 * symbolic link, or hard-link inode identity within the verified workspace root.
 */
export function isProtectedMemoryFilePath(workspaceDir: string, sourcePath: string): boolean {
  if (!sourcePath || sourcePath.includes('\0')) return false;
  let rootReal: string;
  try {
    rootReal = fs.realpathSync.native(workspaceDir);
  } catch {
    rootReal = path.resolve(workspaceDir);
  }

  const rootMemory = inspectRootMemoryIdentity(rootReal);
  const slashPath = sourcePath.replace(/\\/g, '/');
  const isAbs = path.posix.isAbsolute(slashPath) || path.win32.isAbsolute(sourcePath);
  const candidateAbs = isAbs
    ? path.resolve(sourcePath)
    : path.resolve(rootReal, slashPath.split('/').join(path.sep));

  let targetReal = candidateAbs;
  try {
    targetReal = fs.realpathSync.native(candidateAbs);
  } catch {
    if (sameNormalizedPath(candidateAbs, rootMemory.fallbackPath)) {
      return true;
    }
    return false;
  }

  if (!isPathContained(rootReal, targetReal) || sameNormalizedPath(rootReal, targetReal)) {
    return false;
  }
  if (sameNormalizedPath(targetReal, rootMemory.fallbackPath)) {
    return true;
  }
  try {
    const stat = fs.statSync(targetReal, { bigint: true });
    return matchesProtectedMemoryIdentity(stat, targetReal, rootMemory);
  } catch {
    return rootMemory.identity ? sameNormalizedPath(targetReal, rootMemory.identity.canonicalPath) : false;
  }
}

/**
 * Resolves canonical workspace root and root Memory.md identity once for a synchronous batch.
 */
export function createSafeWorkspaceContext(workspaceDir: string): SafeWorkspaceContext | { error: string } {
  try {
    const lexicalBase = path.resolve(workspaceDir);
    const rootStat = fs.statSync(lexicalBase);
    if (!rootStat.isDirectory()) {
      return { error: 'workspace root must be a directory' };
    }
    const rootReal = fs.realpathSync.native(lexicalBase);
    return { lexicalBase, rootReal, rootMemory: inspectRootMemoryIdentity(rootReal) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/**
 * Shared single-open-descriptor source reader enforcing canonical workspace containment,
 * TOCTOU-checked file identity, protected Memory.md alias resolution, and uniform sanitization.
 */
export function readSafeWorkspaceSource(
  workspaceDir: string,
  candidatePath: string,
  options?: SafeWorkspaceReadOptions
): SafeWorkspaceReadResult {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || candidatePath.length > 2048 || candidatePath.includes('\0')) {
    return { status: 'rejected', reason: 'source references must be non-empty safe file paths' };
  }
  const slashCandidate = candidatePath.replace(/\\/g, '/');
  const isAbs = path.posix.isAbsolute(slashCandidate) || path.win32.isAbsolute(candidatePath);
  if (!options?.allowAbsolute && isAbs) {
    return { status: 'rejected', reason: 'source references must be non-empty workspace-relative file paths' };
  }

  const maxBytes = options?.maxBytes ?? MAX_SAFE_SOURCE_BYTES;
  const ctx = options?.context ?? createSafeWorkspaceContext(workspaceDir);
  if ('error' in ctx) {
    return { status: 'rejected', reason: ctx.error };
  }
  const { lexicalBase, rootReal, rootMemory } = ctx;

  const targetPath = isAbs
    ? path.resolve(candidatePath)
    : path.resolve(rootReal, slashCandidate.split('/').join(path.sep));
  const containedLexical =
    (isPathContained(rootReal, targetPath) && !sameNormalizedPath(rootReal, targetPath)) ||
    (options?.allowAbsolute === true &&
      isPathContained(lexicalBase, targetPath) &&
      !sameNormalizedPath(lexicalBase, targetPath));
  if (!containedLexical) {
    return { status: 'rejected', reason: `source path escapes the workspace: ${candidatePath}` };
  }

  const lexicalRel = path.relative(
    isPathContained(rootReal, targetPath) ? rootReal : lexicalBase,
    targetPath
  ).split(path.sep).join('/');

  let targetReal: string;
  let preLstat: fs.BigIntStats | undefined;
  if (options?.parentRealCache) {
    try {
      preLstat = fs.lstatSync(targetPath, { bigint: true });
      if (preLstat.isSymbolicLink()) {
        if (options.noFollow) {
          return { status: 'rejected', relativePath: lexicalRel, reason: `symbolic link not permitted: ${candidatePath}` };
        }
        targetReal = fs.realpathSync.native(targetPath);
        preLstat = undefined;
      } else {
        const parentDir = path.dirname(targetPath);
        let parentReal = options.parentRealCache.get(parentDir);
        if (!parentReal) {
          parentReal = fs.realpathSync.native(parentDir);
          options.parentRealCache.set(parentDir, parentReal);
        }
        targetReal = path.join(parentReal, path.basename(targetPath));
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return { status: 'missing', relativePath: lexicalRel };
      }
      return { status: 'rejected', relativePath: lexicalRel, reason: `unresolvable source path: ${(err as Error).message}` };
    }
  } else {
    if (options?.noFollow) {
      try {
        const lstat = fs.lstatSync(targetPath);
        if (lstat.isSymbolicLink()) {
          return { status: 'rejected', relativePath: lexicalRel, reason: `symbolic link not permitted: ${candidatePath}` };
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          return { status: 'missing', relativePath: lexicalRel };
        }
        return { status: 'rejected', relativePath: lexicalRel, reason: (err as Error).message };
      }
    }

    try {
      targetReal = fs.realpathSync.native(targetPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return { status: 'missing', relativePath: lexicalRel };
      }
      return { status: 'rejected', relativePath: lexicalRel, reason: `unresolvable source path: ${(err as Error).message}` };
    }
  }
  if (!isPathContained(rootReal, targetReal) || sameNormalizedPath(rootReal, targetReal)) {
    return { status: 'rejected', relativePath: lexicalRel, reason: `source path escapes the workspace: ${candidatePath}` };
  }

  let flags = fs.constants.O_RDONLY;
  if (fs.constants.O_NOFOLLOW) flags |= fs.constants.O_NOFOLLOW;
  if (options?.nonBlock && fs.constants.O_NONBLOCK) flags |= fs.constants.O_NONBLOCK;

  let fd: number | undefined;
  try {
    fd = fs.openSync(targetReal, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { status: 'missing', relativePath: lexicalRel };
    }
    return { status: 'rejected', relativePath: lexicalRel, reason: (err as Error).message };
  }

  try {
    const fdStat = fs.fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) {
      return { status: 'rejected', relativePath: lexicalRel, reason: 'source is not a regular file' };
    }
    if (fdStat.size > BigInt(maxBytes)) {
      return { status: 'rejected', relativePath: lexicalRel, reason: `source exceeds the ${maxBytes} byte limit` };
    }

    const realLstat =
      preLstat && sameNormalizedPath(targetPath, targetReal)
        ? preLstat
        : fs.lstatSync(targetReal, { bigint: true });
    if (
      realLstat.isSymbolicLink() ||
      !sameStatIdentity(realLstat, fdStat) ||
      (realLstat.dev === 0n &&
        fdStat.dev !== 0n &&
        !sameNormalizedPath(path.parse(targetReal).root, path.parse(rootReal).root))
    ) {
      return {
        status: 'rejected',
        relativePath: lexicalRel,
        reason: `source identity changed during verification: ${candidatePath}`
      };
    }

    const rawBytes = readExactFromFd(fd, maxBytes, Number(fdStat.size));
    const isProtectedMemoryFile = matchesProtectedMemoryIdentity(fdStat, targetReal, rootMemory);
    const rawText = rawBytes.toString('utf8');
    const safeText = applyWorkspaceSourcePolicy(rawText, isProtectedMemoryFile);

    return {
      status: 'ok',
      relativePath: lexicalRel,
      canonicalPath: targetReal,
      rawBytes,
      safeText,
      isProtectedMemoryFile,
      identity: { dev: fdStat.dev, ino: fdStat.ino, canonicalPath: targetReal }
    };
  } catch (err) {
    return { status: 'rejected', relativePath: lexicalRel, reason: (err as Error).message };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close failure
    }
  }
}
