/**
 * HyperSABMemory — Real-Time File Watcher & Event Hook
 * Automatically triggers state re-synthesis and context harness header update
 * after every file edit or save (automatic Memory.md syncing is retired).
 */

import chokidar, { FSWatcher } from 'chokidar';
import * as path from 'path';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';
import { StructuralGraphEngine } from '../memory/structuralGraph.js';
import { ContextHarness, HarnessState } from '../harness/contextHarness.js';
import { AutoCommitEngine } from './autoCommit.js';
import { defaultIgnoredPath } from '../harness/safeWorkspaceSource.js';
import { markSessionCleanExit, recordSessionSnapshot } from '../harness/sessionRecovery.js';

export interface FileWatcherOptions {
  workspaceDir?: string;
  ignoredPatterns?: Array<string | RegExp>;
  autoCommitIntervalMinutes?: number;
  /** Debounce window (ms) for coalescing header re-synthesis after burst file events. */
  headerDebounceMs?: number;
}

export class FileWatcherHook {
  private workspaceDir: string;
  private options: FileWatcherOptions;
  private watcher: FSWatcher | null = null;
  private memory: TemporalMemoryEngine;
  private graph: StructuralGraphEngine;
  private harness: ContextHarness;
  private autoCommit: AutoCommitEngine;
  public static readonly MAX_TRACKED_FILES = 200;
  public static readonly DEFAULT_HEADER_DEBOUNCE_MS = 150;
  private readonly headerDebounceMs: number;
  private modifiedFiles: Set<string> = new Set();
  private lastStateHeader: string = '';
  private headerTimer: NodeJS.Timeout | null = null;
  private pendingActiveFile: string | undefined;
  private stopped: boolean = false;

  constructor(options: FileWatcherOptions = {}) {
    this.options = options;
    this.workspaceDir = options.workspaceDir || process.cwd();
    const rawDebounce = options.headerDebounceMs ?? FileWatcherHook.DEFAULT_HEADER_DEBOUNCE_MS;
    this.headerDebounceMs = Number.isFinite(rawDebounce) && rawDebounce >= 0
      ? rawDebounce
      : FileWatcherHook.DEFAULT_HEADER_DEBOUNCE_MS;
    this.memory = new TemporalMemoryEngine(this.workspaceDir);
    this.graph = new StructuralGraphEngine(this.workspaceDir);
    this.harness = new ContextHarness(1500);
    this.autoCommit = new AutoCommitEngine({
      workspaceDir: this.workspaceDir,
      intervalMinutes: options.autoCommitIntervalMinutes || parseInt(process.env.HYPERSABMEMORY_COMMIT_INTERVAL || '3', 10)
    });
  }

  /**
   * Starts watching workspace for file changes.
   */
  public start(): void {
    this.stopped = false;
    this.watcher = chokidar.watch(this.workspaceDir, {
      // Function matcher normalizes Windows backslashes so ignore globs actually match.
      ignored: (filePath: string) => {
        const normalized = filePath.split(path.sep).join('/');
        if (defaultIgnoredPath(normalized)) return true;
        return (this.options.ignoredPatterns ?? []).some((pattern) =>
          typeof pattern === 'string' ? normalized.includes(pattern) : pattern.test(normalized)
        );
      },
      awaitWriteFinish: {
        stabilityThreshold: 400,
        pollInterval: 100
      },
      persistent: true,
      ignoreInitial: true
    });

    this.watcher
      .on('change', (filePath: string) => this.onFileEvent('change', filePath))
      .on('add', (filePath: string) => this.onFileEvent('add', filePath))
      .on('unlink', (filePath: string) => this.onFileEvent('unlink', filePath));

    // Start 3-5 min hyperfrequent auto-commit engine
    this.autoCommit.start();

    console.log(`[HyperSABMemory :: FileWatcher] Active on ${this.workspaceDir}`);
  }

  /**
   * Stops the watcher, cancels pending debounced header synthesis, and stops auto-commit.
   * Safe to call multiple times.
   */
  public stop(): void {
    this.stopped = true;
    if (this.headerTimer) {
      clearTimeout(this.headerTimer);
      this.headerTimer = null;
    }
    this.pendingActiveFile = undefined;
    if (this.watcher) {
      const activeWatcher = this.watcher;
      this.watcher = null;
      void activeWatcher.close();
    }
    this.autoCommit.stop();
    markSessionCleanExit(this.workspaceDir, 'watcher');
  }

  /**
   * Triggered after every file edit/create/delete event.
   * Updates bounded tracking state and schedules debounced header synthesis
   * without polluting durable architectural memory.
   */
  private onFileEvent(type: 'change' | 'add' | 'unlink', filePath: string): void {
    if (this.stopped) return;
    const relativePath = path.relative(this.workspaceDir, filePath);
    if (type === 'unlink') {
      this.modifiedFiles.delete(relativePath);
    } else {
      // Refresh insertion order and bound tracked state to prevent unbounded growth in long sessions.
      this.modifiedFiles.delete(relativePath);
      this.modifiedFiles.add(relativePath);
      while (this.modifiedFiles.size > FileWatcherHook.MAX_TRACKED_FILES) {
        const oldest = this.modifiedFiles.values().next().value;
        if (oldest === undefined) break;
        this.modifiedFiles.delete(oldest);
      }
    }

    this.pendingActiveFile = relativePath;
    this.scheduleHeaderRefresh();
  }

  private scheduleHeaderRefresh(): void {
    if (this.stopped) return;
    if (this.headerTimer) {
      clearTimeout(this.headerTimer);
      this.headerTimer = null;
    }
    if (this.headerDebounceMs === 0) {
      this.refreshHeader();
      return;
    }
    this.headerTimer = setTimeout(() => {
      this.headerTimer = null;
      this.refreshHeader();
    }, this.headerDebounceMs);
    this.headerTimer.unref?.();
  }

  private refreshHeader(): void {
    if (this.stopped) return;
    const activeFile = this.pendingActiveFile;
    let memorySummary = 'No stored memories yet.';
    if (TemporalMemoryEngine.hasStoreArtifacts(this.workspaceDir)) {
      try {
        memorySummary = this.memory.getSummary();
      } catch (error) {
        console.error(`[HyperSABMemory :: Hook] Could not read memory summary for ${activeFile ?? ''}:`, error);
        memorySummary = 'Memory summary unavailable';
      }
    }

    const state: HarnessState = {
      workspaceName: path.basename(this.workspaceDir),
      workspaceDir: this.workspaceDir,
      activeFile,
      modifiedFiles: Array.from(this.modifiedFiles),
      memorySummary,
      structuralGraphSummary: this.graph.getGraphSummary()
    };

    this.lastStateHeader = this.harness.generateHeader(state);
    // Incrementally persist bounded relative paths (never file contents or durable memory facts)
    // so unexpected termination can still recover modified files without a manual checkpoint.
    if (this.modifiedFiles.size > 0 || activeFile) {
      recordSessionSnapshot(this.workspaceDir, {
        source: 'watcher',
        cleanExit: false,
        activeFile,
        modifiedFiles: Array.from(this.modifiedFiles)
      });
    }
    console.log(`[HyperSABMemory :: Hook] Re-synthesized state after edit on [${activeFile ?? ''}]`);
  }

  /**
   * Gets the latest context harness header snapshot.
   */
  public getLatestHeader(): string {
    return this.lastStateHeader;
  }
}
