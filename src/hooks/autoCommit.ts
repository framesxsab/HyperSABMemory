/**
 * HyperSABMemory — Hyperfrequent Auto-Commit & Checkpoint System
 * Automatically commits uncommitted changes every 3-5 minutes for granular rollback capability.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import { acquireFileLockAsync, releaseFileLock, type FileLockLease } from '../memory/fileLock.js';
import { resolveVerifiedGitWorktree, verifyGitWorktree } from '../harness/gitWorktree.js';

const execFileAsync = promisify(execFile);

export interface AutoCommitOptions {
  intervalMinutes?: number;
  workspaceDir?: string;
  authorName?: string;
  authorEmail?: string;
  onCommit?: (hash: string, message: string) => void;
  onError?: (error: Error) => void;
}

export interface WorkspaceSnapshot {
  gitBranch?: string;
  lastCommitHash?: string;
  lastCommitTime?: string;
  modifiedFiles: string[];
  recentDiff?: string;
}

export type CheckpointStatus = 'committed' | 'clean' | 'not-a-repo' | 'operation-in-progress' | 'subdir-of-repo' | 'failed';

export interface CheckpointResult {
  committed: boolean;
  status: CheckpointStatus;
  hash?: string;
}

export class AutoCommitEngine {
  private intervalMs: number;
  private workspaceDir: string;
  private authorName: string;
  private authorEmail: string;
  private timer: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;
  private checkpointInFlight: Promise<CheckpointResult> | null = null;
  private heldCheckpointLock?: { lockPath: string; lease: FileLockLease };
  private onCommit?: (hash: string, message: string) => void;
  private onError?: (error: Error) => void;

  constructor(options: AutoCommitOptions = {}) {
    const minutes = options.intervalMinutes || parseInt(process.env.HYPERSABMEMORY_COMMIT_INTERVAL || '3', 10);
    this.intervalMs = Math.max(1, minutes) * 60 * 1000;
    this.workspaceDir = options.workspaceDir || process.cwd();
    this.authorName = options.authorName || process.env.HYPERSABMEMORY_AUTHOR_NAME || process.env.GIT_AUTHOR_NAME || 'hypersabmemory-bot';
    this.authorEmail = options.authorEmail || process.env.HYPERSABMEMORY_AUTHOR_EMAIL || process.env.GIT_AUTHOR_EMAIL || 'hypersabmemory@users.noreply.github.com';
    this.onCommit = options.onCommit;
    this.onError = options.onError;
  }

  public start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    console.error(`[HyperSABMemory :: AutoCommit] Engine active (Interval: ${this.intervalMs / 60000}m | Author: ${this.authorName} <${this.authorEmail}>)`);
    this.createCheckpoint();
    this.timer = setInterval(() => {
      this.createCheckpoint();
    }, this.intervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.isRunning = false;
    console.log('[HyperSABMemory :: AutoCommit] Engine paused');
  }

  public async configureGitIdentity(): Promise<void> {
    try {
      await execFileAsync('git', ['config', 'user.name', this.authorName], { cwd: this.workspaceDir });
      await execFileAsync('git', ['config', 'user.email', this.authorEmail], { cwd: this.workspaceDir });
    } catch {
      // Ignore git config errors
    }
  }

  public createCheckpoint(customReason?: string): Promise<CheckpointResult> {
    if (this.checkpointInFlight) return this.checkpointInFlight;

    const operation = this.runCheckpoint(customReason);
    this.checkpointInFlight = operation;
    const clear = (): void => {
      if (this.checkpointInFlight === operation) this.checkpointInFlight = null;
    };
    void operation.then(clear, clear);
    return operation;
  }

  private async execAllSettled(argLists: string[][]): Promise<string[] | null> {
    const settled = await Promise.allSettled(
      argLists.map((args) => execFileAsync('git', args, { cwd: this.workspaceDir }))
    );
    if (settled.some((entry) => entry.status !== 'fulfilled')) {
      return null;
    }
    return settled.map((entry) => (entry as PromiseFulfilledResult<{ stdout: string }>).value.stdout);
  }

  private async runCheckpoint(customReason?: string): Promise<CheckpointResult> {
    let heldLock: string | undefined;
    let heldLease: FileLockLease | undefined;
    try {
      const revParse = await this.execAllSettled([
        ['rev-parse', '--git-dir'],
        ['rev-parse', '--show-toplevel']
      ]);
      if (!revParse) {
        return { committed: false, status: 'not-a-repo' };
      }
      const [gitDirRaw, toplevelRaw] = revParse;
      const verified = verifyGitWorktree(this.workspaceDir, gitDirRaw, toplevelRaw, {
        allowMockedMissingDotGit: true
      });
      if (verified.status === 'subdir') {
        return { committed: false, status: 'subdir-of-repo' };
      }
      if (verified.status !== 'valid') {
        return { committed: false, status: 'not-a-repo' };
      }

      const gitDir = verified.worktree.gitDir;
      const lockPath = path.join(gitDir, 'hypersabmemory-checkpoint.lock');
      const reusingLock = this.heldCheckpointLock?.lockPath === lockPath;
      if (!reusingLock) {
        heldLease = await acquireFileLockAsync(lockPath, 30_000);
        heldLock = lockPath;
      }

      // Safety: staging mid-merge/rebase/cherry-pick/revert concludes the user's operation with conflict markers baked in.
      if (
        fs.existsSync(path.join(gitDir, 'MERGE_HEAD')) ||
        fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
        fs.existsSync(path.join(gitDir, 'rebase-apply')) ||
        fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD')) ||
        fs.existsSync(path.join(gitDir, 'REVERT_HEAD'))
      ) {
        return { committed: false, status: 'operation-in-progress' };
      }

      const { stdout: status } = await execFileAsync('git', ['status', '--porcelain'], { cwd: this.workspaceDir });
      if (!status.trim()) {
        return { committed: false, status: 'clean' };
      }

      // Belt-and-braces: keep the memory store out of checkpoints even if ignore
      // rules are bypassed. An exclude pathspec on add cannot be used here: naming
      // the ignored dir trips advice.addIgnoredFile and git exits 1, aborting every
      // checkpoint in contained workspaces. Instead: stage all, then restore the
      // index to HEAD for store paths ONLY when a legacy tracked store exists
      // (post-untrack stores must keep their deletion staged so setup commits it).
      await execFileAsync('git', ['add', '-A'], { cwd: this.workspaceDir });
      try {
        const { stdout: trackedStore } = await execFileAsync('git', ['ls-files', '--', '.hypersabmemory'], { cwd: this.workspaceDir });
        if (trackedStore.trim()) {
          await execFileAsync('git', ['reset', '-q', 'HEAD', '--', '.hypersabmemory'], { cwd: this.workspaceDir });
        }
      } catch {
        // Index inspection is best-effort; staging itself already succeeded.
      }

      const fileFocus = this.workspaceDir ? path.basename(this.workspaceDir) : 'workspace';
      const commitMessage = customReason
        ? `feat: ${customReason.replace(/[\r\n]/g, ' ').slice(0, 200)}`
        : `checkpoint: auto snapshot (${fileFocus})`;

      const author = `${this.authorName} <${this.authorEmail}>`;
      await execFileAsync(
        'git',
        [
          '-c', `user.name=${this.authorName}`,
          '-c', `user.email=${this.authorEmail}`,
          'commit', `--author=${author}`, '-m', commitMessage, '--allow-empty'
        ],
        { cwd: this.workspaceDir }
      );

      const { stdout: hashRaw } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: this.workspaceDir });
      const hash = hashRaw.trim();

      if (this.onCommit) {
        this.onCommit(hash, commitMessage);
      }

      console.error(`[HyperSABMemory :: AutoCommit] Created checkpoint [${hash}] by ${this.authorName} -> ${commitMessage}`);
      return { committed: true, status: 'committed', hash };
    } catch (err) {
      if (this.onError && err instanceof Error) {
        this.onError(err);
      }
      return { committed: false, status: 'failed' };
    } finally {
      if (heldLock) releaseFileLock(heldLock, heldLease);
    }
  }

  public async getHistory(limit: number = 10): Promise<Array<{ hash: string; message: string; date: string }>> {
    try {
      const n = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 100) : 10;
      const { stdout } = await execFileAsync(
        'git',
        ['log', '-n', String(n), '--pretty=format:%h|%s|%cd', '--date=short'],
        { cwd: this.workspaceDir }
      );
      return stdout.split('\n').filter(Boolean).map(line => {
        const [hash, message, date] = line.split('|');
        return { hash, message, date };
      });
    } catch {
      return [];
    }
  }

  /**
   * Gathers a lightweight live git snapshot for the context harness header.
   * Every call is independent (no shared state) and degrades to placeholders in
   * non-git or failed-git workspaces.
   */
  public async getSnapshot(): Promise<WorkspaceSnapshot> {
    const snapshot: WorkspaceSnapshot = { modifiedFiles: [] };

    const headMeta = await this.execAllSettled([
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      ['rev-parse', '--short', 'HEAD'],
      ['log', '-1', '--format=%cd', '--date=short']
    ]);
    if (headMeta) {
      snapshot.gitBranch = headMeta[0].trim();
      snapshot.lastCommitHash = headMeta[1].trim();
      snapshot.lastCommitTime = headMeta[2].trim();
    }

    try {
      const { stdout: statusRaw } = await execFileAsync('git', ['status', '--porcelain'], { cwd: this.workspaceDir });
      snapshot.modifiedFiles = statusRaw
        .split('\n')
        .filter(Boolean)
        .map(line => line.slice(3).trim());
    } catch {
      snapshot.modifiedFiles = [];
    }

    try {
      const { stdout: diffRaw } = await execFileAsync('git', ['diff', '--stat'], { cwd: this.workspaceDir });
      snapshot.recentDiff = diffRaw.trim().split('\n').slice(0, 10).join('\n') || undefined;
    } catch {
      snapshot.recentDiff = undefined;
    }

    return snapshot;
  }

  public async getDiffBetween(hashA: string, hashB: string = 'HEAD'): Promise<{ nameStatus: string; stat: string } | null> {
    const diffOut = await this.execAllSettled([
      ['diff', '--name-status', hashA, hashB],
      ['diff', '--stat', hashA, hashB]
    ]);
    if (!diffOut) return null;
    return {
      nameStatus: diffOut[0].trim(),
      stat: diffOut[1].trim().split('\n').slice(0, 50).join('\n')
    };
  }

  private hasUnresolvedGitOperation(gitDir: string): boolean {
    return (
      fs.existsSync(path.join(gitDir, 'MERGE_HEAD')) ||
      fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
      fs.existsSync(path.join(gitDir, 'rebase-apply')) ||
      fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD')) ||
      fs.existsSync(path.join(gitDir, 'REVERT_HEAD'))
    );
  }

  public async rollback(hash: string): Promise<boolean> {
    if (!/^[0-9a-f]{4,40}$/i.test(hash)) {
      console.error('[HyperSABMemory :: AutoCommit] Rejected rollback: invalid hash');
      return false;
    }
    const verified = await resolveVerifiedGitWorktree(this.workspaceDir);
    if (verified.status !== 'valid') {
      console.error('[HyperSABMemory :: AutoCommit] Rejected rollback: not a verified git worktree');
      return false;
    }
    const gitDir = verified.worktree.gitDir;
    const lockPath = path.join(gitDir, 'hypersabmemory-checkpoint.lock');
    let heldLease: FileLockLease | undefined;
    try {
      // Hold exclusive checkpoint/rollback lock continuously across validation,
      // safety checkpoint creation, checkpoint verification, and git reset --hard.
      heldLease = await acquireFileLockAsync(lockPath, 30_000);
      this.heldCheckpointLock = { lockPath, lease: heldLease };

      if (this.hasUnresolvedGitOperation(gitDir)) {
        console.error('[HyperSABMemory :: AutoCommit] Rejected rollback: unresolved git operation in progress');
        return false;
      }
      try {
        await execFileAsync('git', ['cat-file', '-e', `${hash}^{commit}`], { cwd: this.workspaceDir });
      } catch {
        console.error(`[HyperSABMemory :: AutoCommit] Rejected rollback: unknown commit ${hash}`);
        return false;
      }

      // Comprehensive NUL-delimited collision detection against ignored files/dirs/symlinks:
      // covers exact paths, target-file vs ignored-directory descendant (e.g. `cache` vs `cache/local.txt`),
      // target-descendant vs ignored-file/symlink (e.g. `cache/a.txt` vs `cache`), unusual filenames,
      // and platform-appropriate case folding. Runs BEFORE creating any checkpoint or modifying refs/index.
      const [{ stdout: ignoredFilesOut }, { stdout: ignoredDirsOut }, { stdout: targetTreeOut }] = await Promise.all([
        execFileAsync('git', ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'], {
          cwd: this.workspaceDir,
          maxBuffer: 16 * 1024 * 1024
        }),
        execFileAsync('git', ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], {
          cwd: this.workspaceDir,
          maxBuffer: 16 * 1024 * 1024
        }),
        execFileAsync('git', ['ls-tree', '-z', '-r', '--name-only', hash], {
          cwd: this.workspaceDir,
          maxBuffer: 16 * 1024 * 1024
        })
      ]);
      const foldCase = process.platform === 'win32' || process.platform === 'darwin';
      const normGitPath = (raw: string): string => {
        const cleaned = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        return foldCase ? cleaned.toLowerCase() : cleaned;
      };
      const addAncestors = (p: string, out: Set<string>): void => {
        let idx = p.indexOf('/');
        while (idx > 0) {
          out.add(p.slice(0, idx));
          idx = p.indexOf('/', idx + 1);
        }
      };

      const targetFiles = new Set<string>();
      const targetAncestors = new Set<string>();
      for (const raw of targetTreeOut.split('\0')) {
        if (!raw) continue;
        const p = normGitPath(raw);
        if (!p) continue;
        targetFiles.add(p);
        addAncestors(p, targetAncestors);
      }

      const ignoredCollisions: string[] = [];
      const seenIgnored = new Set<string>();
      const ignoredAncestors = new Set<string>();
      for (const raw of [...ignoredFilesOut.split('\0'), ...ignoredDirsOut.split('\0')]) {
        if (!raw) continue;
        const p = normGitPath(raw);
        if (!p || seenIgnored.has(p)) continue;
        seenIgnored.add(p);
        addAncestors(p, ignoredAncestors);
        if (targetFiles.has(p) || targetAncestors.has(p)) {
          ignoredCollisions.push(raw.replace(/\/+$/, ''));
        }
      }
      for (const raw of targetTreeOut.split('\0')) {
        if (!raw) continue;
        const p = normGitPath(raw);
        if (p && ignoredAncestors.has(p)) {
          ignoredCollisions.push(raw);
        }
      }
      if (ignoredCollisions.length > 0) {
        console.error(
          `[HyperSABMemory :: AutoCommit] Rejected rollback: ignored path collision(s) with ${hash}: ${ignoredCollisions.slice(0, 5).join(', ')}`
        );
        return false;
      }

      // Preserve exact staged-index distinction before safety checkpoint runs `git add -A`.
      const [{ stdout: stagedNames }, { stdout: unstagedNames }] = await Promise.all([
        execFileAsync('git', ['diff', '--cached', '--name-only'], { cwd: this.workspaceDir }),
        execFileAsync('git', ['diff', '--name-only'], { cwd: this.workspaceDir })
      ]);
      if (stagedNames.trim().length > 0 && unstagedNames.trim().length > 0) {
        const [{ stdout: indexTreeOut }, { stdout: baseHeadOut }] = await Promise.all([
          execFileAsync('git', ['write-tree'], { cwd: this.workspaceDir }),
          execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: this.workspaceDir })
        ]);
        const { stdout: indexCommitOut } = await execFileAsync(
          'git',
          [
            '-c', `user.name=${this.authorName}`,
            '-c', `user.email=${this.authorEmail}`,
            'commit-tree', indexTreeOut.trim(),
            '-p', baseHeadOut.trim(),
            '-m', 'safety: pre-rollback staged index'
          ],
          { cwd: this.workspaceDir }
        );
        await execFileAsync(
          'git',
          ['update-ref', 'refs/hypersabmemory/last-pre-rollback-index', indexCommitOut.trim()],
          { cwd: this.workspaceDir }
        );
      }

      // Safety checkpoint MUST succeed before any destructive reset.
      let safety: CheckpointResult;
      try {
        safety = await this.createCheckpoint('safety: pre-rollback snapshot');
      } catch (safetyErr) {
        console.error('[HyperSABMemory :: AutoCommit] Rejected rollback: safety checkpoint threw an error.', safetyErr);
        return false;
      }
      const isValidClean = safety?.status === 'clean' && safety.committed === false;
      const isValidCommitted =
        safety?.status === 'committed' &&
        safety.committed === true &&
        typeof safety.hash === 'string' &&
        /^[0-9a-f]{4,40}$/i.test(safety.hash.trim());
      if (!isValidClean && !isValidCommitted) {
        console.error(
          `[HyperSABMemory :: AutoCommit] Rejected rollback: safety checkpoint did not succeed (status=${String(safety?.status)})`
        );
        return false;
      }

      // Re-verify unresolved ops, checkpoint object existence/reachability, and clean tree while still locked.
      if (this.hasUnresolvedGitOperation(gitDir)) {
        console.error('[HyperSABMemory :: AutoCommit] Rejected rollback: git operation started during safety checkpoint');
        return false;
      }
      if (isValidCommitted) {
        const safetyHash = safety.hash!.trim();
        await execFileAsync('git', ['cat-file', '-e', `${safetyHash}^{commit}`], { cwd: this.workspaceDir });
        const [{ stdout: safetyFull }, { stdout: headFull }] = await Promise.all([
          execFileAsync('git', ['rev-parse', `${safetyHash}^{commit}`], { cwd: this.workspaceDir }),
          execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: this.workspaceDir })
        ]);
        if (safetyFull.trim() !== headFull.trim()) {
          console.error(
            `[HyperSABMemory :: AutoCommit] Rejected rollback: safety checkpoint ${safetyHash} does not match current HEAD`
          );
          return false;
        }
        await execFileAsync('git', ['update-ref', 'refs/hypersabmemory/last-pre-rollback', safetyFull.trim()], {
          cwd: this.workspaceDir
        });
      }

      const { stdout: postStatus } = await execFileAsync(
        'git',
        ['status', '--porcelain', '--untracked-files=all'],
        { cwd: this.workspaceDir }
      );
      if (postStatus.trim().length > 0) {
        console.error('[HyperSABMemory :: AutoCommit] Rejected rollback: workspace changed after safety checkpoint');
        return false;
      }

      await execFileAsync('git', ['reset', '--hard', hash], { cwd: this.workspaceDir });
      console.error(`[HyperSABMemory :: AutoCommit] Successfully rolled back to ${hash}`);
      return true;
    } catch (err) {
      console.error(`[HyperSABMemory :: AutoCommit] Failed rollback to ${hash}:`, err);
      return false;
    } finally {
      this.heldCheckpointLock = undefined;
      if (heldLease) {
        releaseFileLock(lockPath, heldLease);
      }
    }
  }
}
