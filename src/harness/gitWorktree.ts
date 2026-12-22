/**
 * HyperSABMemory — Verified Git Worktree Resolution & Path Containment
 * Supports normal `.git` directories and linked `.git` worktree pointer files
 * while rejecting symlinks, malformed pointers, and forged escaping `gitdir:` links.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';

const execFileAsync = promisify(execFile);

const MAX_POINTER_BYTES = 8192;

export interface VerifiedGitWorktree {
  rootDir: string;
  gitDir: string;
  commonDir: string;
  isLinkedWorktree: boolean;
}

export type GitWorktreeResolution =
  | { status: 'valid'; worktree: VerifiedGitWorktree }
  | { status: 'subdir' }
  | { status: 'invalid'; reason: string };

/** Resolve real filesystem path including symlinks and Windows 8.3 short names. */
export function canonicalPath(targetPath: string): string {
  const realpath = (p: string): string =>
    process.platform === 'win32' ? fs.realpathSync.native(p) : fs.realpathSync(p);
  const resolved = path.resolve(targetPath);
  try {
    return realpath(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so non-existent children under
    // symlinked or 8.3 short roots (macOS /var -> /private/var, Windows RUNNER~1)
    // still canonicalize consistently with existing paths.
    const missingSegments: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      missingSegments.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(realpath(current), ...missingSegments);
      } catch {
        // Keep walking up.
      }
    }
  }
}

export function sameCanonicalPath(leftPath: string, rightPath: string): boolean {
  const left = canonicalPath(leftPath);
  const right = canonicalPath(rightPath);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function isPathContained(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath);
  if (relative === '') return true;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export type ContainedWorkspacePathResult =
  | { ok: true; absPath: string; exists: boolean }
  | { ok: false; exists: boolean; reason: string };

/**
 * Verifies that `relativePath` resolves strictly inside `workspaceDir` with zero
 * symlinks or Windows NTFS junctions along any existing path segment.
 */
export function checkContainedWorkspacePath(
  workspaceDir: string,
  relativePath: string,
  expectedLeaf: 'file' | 'dir'
): ContainedWorkspacePathResult {
  if (!relativePath || relativePath.includes('\0') || path.isAbsolute(relativePath)) {
    return { ok: false, exists: false, reason: `unsafe workspace-relative path: ${relativePath}` };
  }

  let root: string;
  try {
    const rootStat = fs.statSync(workspaceDir);
    if (!rootStat.isDirectory()) {
      return { ok: false, exists: false, reason: 'workspace root must be a directory' };
    }
    root = canonicalPath(workspaceDir);
  } catch (err) {
    return { ok: false, exists: false, reason: (err as Error).message };
  }

  const lexicalTarget = path.resolve(root, relativePath);
  if (!isPathContained(root, lexicalTarget) || lexicalTarget === root) {
    return { ok: false, exists: false, reason: `path escapes workspace root: ${relativePath}` };
  }

  const relFromRoot = path.relative(root, lexicalTarget);
  const segments = relFromRoot.split(path.sep).filter(Boolean);
  const displayTarget = path.join(workspaceDir, ...segments);
  let current = root;

  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    const relLabel = segments.slice(0, i + 1).join('/');
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      return { ok: true, absPath: displayTarget, exists: false };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, exists: true, reason: `symbolic link or junction is not allowed: ${relLabel}` };
    }
    if (!isPathContained(root, canonicalPath(current))) {
      return { ok: false, exists: true, reason: `path escapes workspace root: ${relLabel}` };
    }
    const isLeaf = i === segments.length - 1;
    if (!isLeaf) {
      if (!stat.isDirectory()) {
        return { ok: false, exists: true, reason: `expected regular directory: ${relLabel}` };
      }
    } else if (expectedLeaf === 'file' ? !stat.isFile() : !stat.isDirectory()) {
      return { ok: false, exists: true, reason: `expected regular ${expectedLeaf}: ${relLabel}` };
    }
  }

  return { ok: true, absPath: displayTarget, exists: true };
}

function readSingleLineControlFile(filePath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_POINTER_BYTES) {
    return null;
  }
  const raw = fs.readFileSync(filePath, 'utf-8');
  if (raw.includes('\0')) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

function isRealDirectory(dirPath: string): boolean {
  try {
    const lstat = fs.lstatSync(dirPath);
    if (lstat.isSymbolicLink()) return false;
    return lstat.isDirectory();
  } catch {
    return false;
  }
}

export function verifyGitWorktree(
  workspaceDir: string,
  gitDirRaw: string,
  toplevelRaw: string,
  options: { allowMockedMissingDotGit?: boolean } = {}
): GitWorktreeResolution {
  const toplevelTrimmed = toplevelRaw.trim();
  if (!toplevelTrimmed || !sameCanonicalPath(workspaceDir, toplevelTrimmed)) {
    return { status: 'subdir' };
  }

  const wsCanonical = canonicalPath(workspaceDir);
  const dotGitPath = path.join(wsCanonical, '.git');
  const gitDirTrimmed = gitDirRaw.trim();
  if (!gitDirTrimmed || gitDirTrimmed.includes('\0')) {
    return { status: 'invalid', reason: 'invalid git-dir value' };
  }
  const gitDirCandidate = path.resolve(wsCanonical, gitDirTrimmed);

  let dotGitStat: fs.Stats;
  try {
    dotGitStat = fs.lstatSync(dotGitPath);
  } catch (err) {
    if (
      (err as NodeJS.ErrnoException).code === 'ENOENT' &&
      options.allowMockedMissingDotGit &&
      !fs.existsSync(wsCanonical) &&
      sameCanonicalPath(gitDirCandidate, dotGitPath)
    ) {
      return {
        status: 'valid',
        worktree: {
          rootDir: wsCanonical,
          gitDir: gitDirCandidate,
          commonDir: gitDirCandidate,
          isLinkedWorktree: false
        }
      };
    }
    return { status: 'invalid', reason: 'missing .git entry at workspace root' };
  }

  if (dotGitStat.isSymbolicLink()) {
    return { status: 'invalid', reason: '.git entry must not be a symbolic link' };
  }

  if (dotGitStat.isDirectory()) {
    if (!sameCanonicalPath(gitDirCandidate, dotGitPath)) {
      return { status: 'invalid', reason: 'git-dir does not match workspace .git directory' };
    }
    if (!fs.existsSync(path.join(gitDirCandidate, 'HEAD'))) {
      return { status: 'invalid', reason: '.git directory is missing HEAD' };
    }
    const gitDir = canonicalPath(gitDirCandidate);
    return {
      status: 'valid',
      worktree: {
        rootDir: wsCanonical,
        gitDir,
        commonDir: gitDir,
        isLinkedWorktree: false
      }
    };
  }

  if (!dotGitStat.isFile()) {
    return { status: 'invalid', reason: '.git entry is neither a directory nor a regular file' };
  }

  if (dotGitStat.size === 0 || dotGitStat.size > MAX_POINTER_BYTES) {
    return { status: 'invalid', reason: 'malformed .git pointer file size' };
  }
  const rawPointer = fs.readFileSync(dotGitPath, 'utf-8');
  if (rawPointer.includes('\0')) {
    return { status: 'invalid', reason: '.git pointer file contains NUL bytes' };
  }
  const pointerMatch = rawPointer.match(/^gitdir:\s*([^\r\n]+)\r?\n?$/);
  if (!pointerMatch) {
    return { status: 'invalid', reason: 'malformed .git gitdir pointer syntax' };
  }
  const pointerTarget = pointerMatch[1].trim();
  if (!pointerTarget) {
    return { status: 'invalid', reason: 'empty .git gitdir pointer target' };
  }

  const pointerResolved = path.resolve(wsCanonical, pointerTarget);
  if (!sameCanonicalPath(pointerResolved, gitDirCandidate)) {
    return { status: 'invalid', reason: '.git pointer disagrees with git rev-parse --git-dir' };
  }
  if (!isRealDirectory(pointerResolved) || !fs.existsSync(path.join(pointerResolved, 'HEAD'))) {
    return { status: 'invalid', reason: 'gitdir target is not a valid git metadata directory' };
  }

  const gitDir = canonicalPath(pointerResolved);
  const backPointerRaw = readSingleLineControlFile(path.join(gitDir, 'gitdir'));
  if (!backPointerRaw) {
    return { status: 'invalid', reason: 'gitdir target lacks a valid worktree gitdir back-pointer' };
  }
  const backPointerResolved = path.resolve(gitDir, backPointerRaw);
  if (!sameCanonicalPath(backPointerResolved, dotGitPath)) {
    return { status: 'invalid', reason: 'worktree gitdir back-pointer does not point back to this workspace' };
  }

  const commonRel = readSingleLineControlFile(path.join(gitDir, 'commondir'));
  if (!commonRel) {
    return { status: 'invalid', reason: 'linked worktree metadata is missing a valid commondir file' };
  }
  const commonResolved = path.resolve(gitDir, commonRel);
  if (!isRealDirectory(commonResolved) || !fs.existsSync(path.join(commonResolved, 'HEAD'))) {
    return { status: 'invalid', reason: 'linked worktree commondir is not a valid git repository directory' };
  }

  return {
    status: 'valid',
    worktree: {
      rootDir: wsCanonical,
      gitDir,
      commonDir: canonicalPath(commonResolved),
      isLinkedWorktree: true
    }
  };
}

/** Bypass the Git for Windows launcher for read-only status when its native peer exists. */
export function gitStatusExecutable(workspaceDir = process.cwd()): string {
  if (process.platform !== 'win32' ||
      fs.existsSync(path.join(workspaceDir, 'git.exe')) || fs.existsSync(path.join(process.cwd(), 'git.exe')) ||
      fs.existsSync(path.join(workspaceDir, 'git.com')) || fs.existsSync(path.join(process.cwd(), 'git.com'))) return 'git';
  const architectures = process.arch === 'arm64'
    ? ['clangarm64', 'mingw64', 'mingw32']
    : ['mingw64', 'mingw32', 'clangarm64'];
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const directory = entry.replace(/^"|"$/g, '').trim();
    if (!directory) continue;
    // Relative entries have child-working-directory semantics; UNC shares are untrusted remote lookups. Let Windows resolve them.
    if (!path.isAbsolute(directory) || !/^[a-zA-Z]:[\\/]/.test(directory)) return 'git';
    const dirStat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    const executable = path.join(directory, 'git.exe');
    const exeStat = fs.lstatSync(executable, { throwIfNoEntry: false });
    if (!exeStat) continue;
    if (exeStat.isSymbolicLink() || !exeStat.isFile()) return 'git';
    if (!/^(?:cmd|bin)$/i.test(path.basename(directory))) return 'git';
    const root = path.dirname(directory);
    for (const architecture of architectures) {
      const native = path.join(root, architecture, 'bin', 'git.exe');
      if (fs.existsSync(native) && checkContainedWorkspacePath(root, path.relative(root, native), 'file').ok) return native;
    }
    return 'git';
  }
  return 'git';
}

/** Resolve an explicit workspace root without spawning Git or searching its parent directories. */
export function resolveLocalGitWorktree(workspaceDir: string): GitWorktreeResolution {
  try {
    const root = canonicalPath(workspaceDir);
    const dotGit = path.join(root, '.git');
    if (isRealDirectory(dotGit)) return verifyGitWorktree(root, dotGit, root);
    const target = readSingleLineControlFile(dotGit)?.match(/^gitdir:\s*(.+)$/)?.[1];
    if (target) return verifyGitWorktree(root, target, root);
  } catch {}
  return { status: 'invalid', reason: 'invalid workspace Git metadata' };
}

/** Discover and cryptographically/structurally verify Git worktree metadata without trusting forged .git files. */
export async function resolveVerifiedGitWorktree(workspaceDir: string): Promise<GitWorktreeResolution> {
  try {
    const [gitDirRes, toplevelRes] = await Promise.allSettled([
      execFileAsync('git', ['rev-parse', '--git-dir'], { cwd: workspaceDir }),
      execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: workspaceDir })
    ]);
    if (gitDirRes.status !== 'fulfilled' || toplevelRes.status !== 'fulfilled') {
      return { status: 'invalid', reason: 'not a git repository' };
    }
    return verifyGitWorktree(workspaceDir, gitDirRes.value.stdout, toplevelRes.value.stdout);
  } catch {
    return { status: 'invalid', reason: 'not a git repository' };
  }
}

export interface MissionRepoIdentity {
  repoId: string;
  commonDir: string;
  worktreeRoot: string;
  isLinkedWorktree: boolean;
}

/**
 * Resolves a verified local Git repository identity (never from untrusted `.git` pointers,
 * remotes, basenames, or branch names).
 */
export function resolveMissionRepoKey(workspaceDir: string): MissionRepoIdentity | null {
  const resolved = resolveLocalGitWorktree(workspaceDir);
  if (resolved.status !== 'valid') return null;
  const commonCanonical = canonicalPath(resolved.worktree.commonDir);
  const worktreeCanonical = canonicalPath(resolved.worktree.rootDir);
  const repoId = createHash('sha256')
    .update(process.platform === 'win32' ? commonCanonical.toLowerCase() : commonCanonical, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return {
    repoId,
    commonDir: commonCanonical,
    worktreeRoot: worktreeCanonical,
    isLinkedWorktree: resolved.worktree.isLinkedWorktree
  };
}

/**
 * Normalizes a workspace-relative file path using local filesystem case semantics
 * so aliases (slashes, `./`, Windows casing) map to one physical path key.
 */
export function normalizePathKey(relativePath: string): string {
  const posix = path.posix.normalize(relativePath.replace(/\\/g, '/')).replace(/^\.\//, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

export type PhysicalTargetKeyResult =
  | {
      ok: true;
      canonicalWorktree: string;
      canonicalPathKey: string;
      logicalPathKey: string;
    }
  | { ok: false; reason: string };

/**
 * Resolves a physical target key strictly contained inside `worktreeRoot`.
 * Resolves realpaths for existing targets and walks up to the nearest existing
 * ancestor for new files (blocking symlinks/junctions that escape the worktree).
 */
export function resolvePhysicalTargetKey(
  worktreeRoot: string,
  relativePath: string
): PhysicalTargetKeyResult {
  if (!relativePath || relativePath.includes('\0') || path.isAbsolute(relativePath)) {
    return { ok: false, reason: `unsafe target path: ${relativePath}` };
  }
  let rootReal: string;
  try {
    const stat = fs.statSync(worktreeRoot);
    if (!stat.isDirectory()) {
      return { ok: false, reason: 'worktreeRoot must be a directory' };
    }
    rootReal = canonicalPath(worktreeRoot);
  } catch (err) {
    return { ok: false, reason: `invalid worktreeRoot: ${err instanceof Error ? err.message : String(err)}` };
  }

  const rootCmp = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const lexicalTarget = path.resolve(rootReal, relativePath);
  const lexicalCmp = process.platform === 'win32' ? lexicalTarget.toLowerCase() : lexicalTarget;
  if (!isPathContained(rootCmp, lexicalCmp) || lexicalCmp === rootCmp) {
    return { ok: false, reason: `target path escapes worktreeRoot: ${relativePath}` };
  }

  // Walk upward to nearest existing ancestor to resolve symlinks/junctions even for new files.
  const tailSegments: string[] = [];
  let probe = lexicalTarget;
  let ancestorReal: string | undefined;
  while (true) {
    const lstat = fs.lstatSync(probe, { throwIfNoEntry: false });
    if (lstat) {
      try {
        ancestorReal = canonicalPath(probe);
      } catch (err) {
        return { ok: false, reason: `cannot resolve realpath for ${probe}: ${err instanceof Error ? err.message : String(err)}` };
      }
      const ancCmp = process.platform === 'win32' ? ancestorReal.toLowerCase() : ancestorReal;
      if (!isPathContained(rootCmp, ancCmp)) {
        return { ok: false, reason: `target path resolves outside worktreeRoot: ${relativePath}` };
      }
      break;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tailSegments.unshift(path.basename(probe));
    probe = parent;
  }

  if (!ancestorReal) {
    return { ok: false, reason: `cannot resolve any existing ancestor for ${relativePath}` };
  }
  const physicalTarget = tailSegments.length > 0 ? path.join(ancestorReal, ...tailSegments) : ancestorReal;
  const physRel = path.relative(rootReal, physicalTarget).replace(/\\/g, '/');
  if (!physRel || physRel.startsWith('..') || path.isAbsolute(physRel)) {
    return { ok: false, reason: `physical target escapes worktreeRoot: ${relativePath}` };
  }
  const logicalPathKey = normalizePathKey(physRel);
  return {
    ok: true,
    canonicalWorktree: process.platform === 'win32' ? rootReal.toLowerCase() : rootReal,
    canonicalPathKey: logicalPathKey,
    logicalPathKey
  };
}
