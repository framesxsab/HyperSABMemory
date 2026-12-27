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

export interface FileWatcherOptions {
  workspaceDir?: string;
  ignoredPatterns?: Array<string | RegExp>;
  autoCommitIntervalMinutes?: number;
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
  private modifiedFiles: Set<string> = new Set();
  private lastStateHeader: string = '';

  constructor(options: FileWatcherOptions = {}) {
    this.options = options;
    this.workspaceDir = options.workspaceDir || process.cwd();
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
   * Stops the watcher and auto-commit engine.
   */
  public stop(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    this.autoCommit.stop();
  }

  /**
   * Triggered after every file edit/create/delete event.
   * Refreshes the in-memory harness header without polluting durable architectural memory.
   */
  private onFileEvent(type: 'change' | 'add' | 'unlink', filePath: string): void {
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

    let memorySummary = 'No stored memories yet.';
    if (TemporalMemoryEngine.hasStoreArtifacts(this.workspaceDir)) {
      try {
        memorySummary = this.memory.getSummary();
      } catch (error) {
        console.error(`[HyperSABMemory :: Hook] Could not read memory summary for ${relativePath}:`, error);
        memorySummary = 'Memory summary unavailable';
      }
    }

    // Update state header
    const state: HarnessState = {
      workspaceName: path.basename(this.workspaceDir),
      activeFile: relativePath,
      modifiedFiles: Array.from(this.modifiedFiles),
      memorySummary,
      structuralGraphSummary: this.graph.getGraphSummary()
    };

    this.lastStateHeader = this.harness.generateHeader(state);
    console.log(`[HyperSABMemory :: Hook] Re-synthesized state after edit on [${relativePath}]`);
  }

  /**
   * Gets the latest context harness header snapshot.
   */
  public getLatestHeader(): string {
    return this.lastStateHeader;
  }
}
