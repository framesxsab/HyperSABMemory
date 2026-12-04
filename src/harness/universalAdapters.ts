/**
 * HyperSABMemory — Universal IDE Rule Adapter Generator
 * Ingests native rule formats already on disk, then safely writes un-tracked or
 * opt-in HyperSABMemory sections (Cursor MDC, AGENTS.md, CLAUDE.md, Copilot, Windsurf, Claude JSON).
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { checkContainedWorkspacePath } from './gitWorktree.js';

export type NativeRuleKind =
  | 'cursor-mdc'
  | 'agents-md'
  | 'claude-md'
  | 'claude-json'
  | 'windsurf'
  | 'copilot'
  | 'antigravity-skill'
  | 'cline';

export interface NativeRuleFile {
  kind: NativeRuleKind;
  relativePath: string;
  body: string;
}

export interface AdapterSyncOptions {
  contextBlock?: string;
  /** Skip modifying Git-tracked instruction files by default unless explicitly opted out (`false`). */
  preserveTrackedFiles?: boolean;
  /** Optional pre-resolved normalized tracked paths (forward slashes, lowercased on win32). */
  trackedPaths?: ReadonlySet<string>;
}

export interface AdapterSyncResult {
  cursor: boolean;
  claude: boolean;
  windsurf: boolean;
  copilot: boolean;
  antigravity: boolean;
  agents: boolean;
  ingested: NativeRuleFile[];
  createdFiles: string[];
  newlyCreatedFiles: string[];
  skippedTrackedFiles: string[];
}

const ADAPTER_TARGET_PATHS = [
  path.posix.join('.cursor', 'rules', 'hypersabmemory.mdc'),
  'AGENTS.md',
  'CLAUDE.md',
  '.windsurfrules',
  path.posix.join('.github', 'copilot-instructions.md'),
  path.posix.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md'),
  '.claude.json',
  '.clinerules'
];

function normalizeTrackedKey(relativePath: string): string {
  const posix = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

const START = '<!-- HYPERSABMEMORY:START -->';
const END = '<!-- HYPERSABMEMORY:END -->';

const PROTOCOL = `# HyperSABMemory AI Agent Harness Protocol
- **Selective Use**: Only create tasks for interrupted engineering work, multi-session migrations, cross-agent handoffs, non-obvious decisions/constraints, or prior unsuccessful approaches — skip task creation for trivial single-turn edits.
- **State Harness**: Keep context headers under 1500 tokens. Query \`hypersabmemory://context-block\` or \`hypersabmemory_get_context\` as the authoritative source of current memory. Automatic \`Memory.md\` projection is retired; \`Memory.md\` contains historical or potentially outdated material (never trust cached Markdown as current memory), and any auto-injected Context Block in instruction files is a non-authoritative point-in-time snapshot.
- **Structural Knowledge**: Query the structural knowledge graph (graph.json) before writing new modules. Re-use existing components.
- **Minimal-Change Rules**: Default to NO for unnecessary features. Use standard libraries. Write minimal code.
- **Checkpoint Safety**: Periodic auto-checkpoints are off by default; run \`hypersabmemory watch\` to enable them or \`hypersabmemory checkpoint\` for manual checkpoints.
- **MCP-First Task Lifecycle** (preferred when MCP tools are available):
  1. Restore: \`hypersabmemory_task_context({ compact: true })\` (or \`{ adaptive: true, selection: "lightweight", focus, includeExperience }\`; use \`selection: "git"\` when tracked changes matter).
  2. Start+claim atomically: \`hypersabmemory_task_create({ goal, acceptanceCriteria, sourceRefs, agentId, rejectDuplicateGoal: true })\`.
  3. Checkpoint/handoff/complete atomically: \`hypersabmemory_task_checkpoint({ taskId, agentId, expectedRevision, leaseGeneration, release: true | state: "reported_complete", ... })\`.
- **CLI Fallback** (terminal-only agents): \`task start "<goal>" --source <path> --agent <id>\`, \`task show --adaptive --selection lightweight [--focus "..."] [--include-experience]\`, \`task resume --adaptive --selection lightweight --agent <id>\`, \`task checkpoint --input <file|-> --agent <id>\`.
`;

const DEFAULT_CURSOR_MDC_HEADER = `---
description: HyperSABMemory agent rules
globs: "*"
alwaysApply: true
---
`;

function describeKind(kind: NativeRuleKind): string {
  switch (kind) {
    case 'cursor-mdc':
      return 'Cursor MDC';
    case 'agents-md':
      return 'AGENTS.md';
    case 'claude-md':
      return 'CLAUDE.md';
    case 'claude-json':
      return '.claude.json';
    case 'windsurf':
      return 'Windsurf';
    case 'copilot':
      return 'Copilot';
    case 'antigravity-skill':
      return 'Antigravity skill';
    case 'cline':
      return 'Cline';
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function injectHypersabmemorySection(existing: string, inner: string): string {
  const block = `${START}\n${inner.trim()}\n${END}`;
  if (existing.includes(START) && existing.includes(END)) {
    return existing.replace(new RegExp(`${START}[\\s\\S]*?${END}`), block);
  }
  if (!existing.trim()) return `${block}\n`;
  return `${existing.trimEnd()}\n\n${block}\n`;
}

export class UniversalAdaptersEngine {
  private workspaceDir: string;

  constructor(workspaceDir: string = process.cwd()) {
    this.workspaceDir = workspaceDir;
  }

  public ingestNativeRules(): NativeRuleFile[] {
    const found: NativeRuleFile[] = [];
    const cursorRulesCheck = checkContainedWorkspacePath(this.workspaceDir, path.join('.cursor', 'rules'), 'dir');
    if (cursorRulesCheck.ok && cursorRulesCheck.exists) {
      for (const name of fs.readdirSync(cursorRulesCheck.absPath)) {
        if (!name.endsWith('.mdc')) continue;
        const relativePath = path.join('.cursor', 'rules', name);
        const fileCheck = checkContainedWorkspacePath(this.workspaceDir, relativePath, 'file');
        if (!fileCheck.ok || !fileCheck.exists) continue;
        found.push({
          kind: 'cursor-mdc',
          relativePath,
          body: fs.readFileSync(fileCheck.absPath, 'utf-8')
        });
      }
    }

    const singles: Array<{ kind: NativeRuleKind; relativePath: string }> = [
      { kind: 'agents-md', relativePath: 'AGENTS.md' },
      { kind: 'claude-md', relativePath: 'CLAUDE.md' },
      { kind: 'claude-json', relativePath: '.claude.json' },
      { kind: 'windsurf', relativePath: '.windsurfrules' },
      { kind: 'copilot', relativePath: path.join('.github', 'copilot-instructions.md') },
      { kind: 'antigravity-skill', relativePath: path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md') },
      { kind: 'cline', relativePath: '.clinerules' }
    ];

    for (const entry of singles) {
      const check = checkContainedWorkspacePath(this.workspaceDir, entry.relativePath, 'file');
      if (!check.ok || !check.exists) continue;
      found.push({
        kind: entry.kind,
        relativePath: entry.relativePath,
        body: fs.readFileSync(check.absPath, 'utf-8')
      });
    }

    return found;
  }

  /**
   * Returns normalized Git-tracked paths among candidate adapter files, or empty set outside Git repos.
   */
  public getTrackedRelativePaths(candidates: string[] = ADAPTER_TARGET_PATHS): Set<string> {
    try {
      const stdout = execFileSync('git', ['ls-files', '--', ...candidates], {
        cwd: this.workspaceDir,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const out = new Set<string>();
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) out.add(normalizeTrackedKey(trimmed));
      }
      return out;
    } catch {
      return new Set<string>();
    }
  }

  /**
   * Merges HyperSABMemory into native rule files. Preserves user text outside markers and,
   * unless `preserveTrackedFiles` is explicitly set to `false`, leaves Git-tracked instruction files untouched.
   */
  public syncAllAdapters(options: AdapterSyncOptions = {}): AdapterSyncResult {
    const ingested = this.ingestNativeRules();
    const createdFiles: string[] = [];
    const newlyCreatedFiles: string[] = [];
    const skippedTrackedFiles: string[] = [];
    const inner = this.buildInjectBody(options.contextBlock);

    const preserveTracked = options.preserveTrackedFiles ?? true;
    const tracked = preserveTracked
      ? (options.trackedPaths ?? this.getTrackedRelativePaths(ADAPTER_TARGET_PATHS))
      : new Set<string>();
    const isTracked = (relPath: string): boolean => tracked.has(normalizeTrackedKey(relPath));

    const cursorRel = path.posix.join('.cursor', 'rules', 'hypersabmemory.mdc');
    const copilotRel = path.posix.join('.github', 'copilot-instructions.md');
    const skillRel = path.posix.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md');

    const applyOrSkip = (relPath: string, writer: () => string): boolean => {
      if (isTracked(relPath)) {
        skippedTrackedFiles.push(relPath.replace(/\\/g, '/'));
        return false;
      }
      const { exists } = this.requireContainedFile(relPath);
      createdFiles.push(writer());
      if (!exists) {
        newlyCreatedFiles.push(relPath.replace(/\\/g, '/'));
      }
      return true;
    };

    const cursor = applyOrSkip(cursorRel, () => this.writeCursorHypersabmemoryMdc(inner));
    const agents = applyOrSkip('AGENTS.md', () => this.mergeMarkdown('AGENTS.md', inner));
    const claudeMd = applyOrSkip('CLAUDE.md', () => this.mergeMarkdown('CLAUDE.md', inner));
    const windsurf = applyOrSkip('.windsurfrules', () => this.mergeMarkdown('.windsurfrules', inner));
    const copilot = applyOrSkip(copilotRel, () => this.mergeMarkdown(path.join('.github', 'copilot-instructions.md'), inner, true));
    const antigravity = applyOrSkip(skillRel, () => this.mergeSkill(inner));
    const claudeJson = applyOrSkip('.claude.json', () => this.mergeClaudeJson(inner));

    const clineCheck = checkContainedWorkspacePath(this.workspaceDir, '.clinerules', 'file');
    if (clineCheck.ok && clineCheck.exists) {
      applyOrSkip('.clinerules', () => this.mergeMarkdown('.clinerules', inner));
    }

    this.recordManagedCreatedFiles(newlyCreatedFiles);

    return {
      cursor,
      claude: claudeMd || claudeJson,
      windsurf,
      copilot,
      antigravity,
      agents,
      ingested,
      createdFiles,
      newlyCreatedFiles,
      skippedTrackedFiles
    };
  }

  private requireContainedFile(relativePath: string): { absPath: string; exists: boolean } {
    const check = checkContainedWorkspacePath(this.workspaceDir, relativePath, 'file');
    if (!check.ok) {
      throw new Error(`Unsafe workspace path ${relativePath}: ${check.reason}`);
    }
    return { absPath: check.absPath, exists: check.exists };
  }

  private recordManagedCreatedFiles(newlyCreated: string[]): void {
    if (newlyCreated.length === 0) return;
    const storeCheck = checkContainedWorkspacePath(this.workspaceDir, '.hypersabmemory', 'dir');
    if (!storeCheck.ok) {
      throw new Error(`Unsafe store directory .hypersabmemory: ${storeCheck.reason}`);
    }
    if (!storeCheck.exists) {
      return;
    }

    const manifestRel = path.join('.hypersabmemory', 'managed_files.json');
    const manifestCheck = checkContainedWorkspacePath(this.workspaceDir, manifestRel, 'file');
    if (!manifestCheck.ok) {
      throw new Error(`Unsafe store manifest path: ${manifestCheck.reason}`);
    }

    const existing = new Set<string>();
    if (manifestCheck.exists) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestCheck.absPath, 'utf-8')) as { createdFiles?: unknown };
        if (Array.isArray(parsed?.createdFiles)) {
          for (const item of parsed.createdFiles) {
            if (typeof item === 'string' && item.trim()) {
              existing.add(item.replace(/\\/g, '/'));
            }
          }
        }
      } catch {
        // Recompute cleanly if previous manifest was corrupt
      }
    }

    for (const rel of newlyCreated) {
      existing.add(rel.replace(/\\/g, '/'));
    }

    const payload = `${JSON.stringify({ version: 1, createdFiles: Array.from(existing).sort() }, null, 2)}\n`;
    const tmp = path.join(storeCheck.absPath, `managed_files.json.tmp-${process.pid}-${Date.now()}`);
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

  private buildInjectBody(contextBlock?: string): string {
    const extra = contextBlock?.trim()
      ? `\n## Auto-injected Context Block (Point-in-Time Snapshot — Non-Authoritative)\n` +
        `> Point-in-time snapshot captured at ${new Date().toISOString()}. This injected block may become outdated after memory mutations (remember, forget, or supersede); query \`hypersabmemory://context-block\` or \`hypersabmemory_get_context\` for authoritative current memory.\n\n` +
        `${contextBlock.trim()}\n`
      : '';
    return `${PROTOCOL}${extra}`;
  }

  private writeCursorHypersabmemoryMdc(inner: string): string {
    const relativePath = path.join('.cursor', 'rules', 'hypersabmemory.mdc');
    const { absPath, exists } = this.requireContainedFile(relativePath);
    const existing = exists ? fs.readFileSync(absPath, 'utf-8') : DEFAULT_CURSOR_MDC_HEADER;
    this.writeWorkspaceFile(relativePath, injectHypersabmemorySection(existing, inner));
    return absPath;
  }

  private mergeMarkdown(relativePath: string, inner: string, ensureParent = false): string {
    const { absPath, exists } = this.requireContainedFile(relativePath);
    if (ensureParent) fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const existing = exists ? fs.readFileSync(absPath, 'utf-8') : '';
    this.writeWorkspaceFile(relativePath, injectHypersabmemorySection(existing, inner));
    return absPath;
  }

  private mergeSkill(inner: string): string {
    const relativePath = path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md');
    const { absPath, exists } = this.requireContainedFile(relativePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const existing = exists
      ? fs.readFileSync(absPath, 'utf-8')
      : `---\nname: hypersabmemory\ndescription: Universal IDE Context Harness & Memory Engine\n---\n`;
    this.writeWorkspaceFile(relativePath, injectHypersabmemorySection(existing, inner));
    return absPath;
  }

  private mergeClaudeJson(inner: string): string {
    const relativePath = '.claude.json';
    const { absPath, exists } = this.requireContainedFile(relativePath);
    let payload: { instructions?: string; [key: string]: unknown } = {};
    if (exists) {
      try {
        payload = JSON.parse(fs.readFileSync(absPath, 'utf-8')) as typeof payload;
      } catch {
        payload = {};
      }
    }
    const current = typeof payload.instructions === 'string' ? payload.instructions : '';
    payload.instructions = injectHypersabmemorySection(current, inner);
    this.writeWorkspaceFile(relativePath, `${JSON.stringify(payload, null, 2)}\n`);
    return absPath;
  }

  private writeWorkspaceFile(relativePath: string, content: string): void {
    const { absPath } = this.requireContainedFile(relativePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf-8');
  }
}

export { describeKind };
