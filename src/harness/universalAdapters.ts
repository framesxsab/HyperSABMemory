/**
 * HyperSABMemory -- Universal IDE Rule Adapter Generator
 * Ingests native rule formats already on disk, then safely writes un-tracked or
 * opt-in HyperSABMemory sections (Cursor MDC, AGENTS.md, CLAUDE.md, Copilot, Windsurf, Claude JSON, Codex hooks).
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { formatCliInvocation, formatNpxPackageSpec } from '../version.js';
import type { ConfigEdit } from '../hooks/relayLifecycle.js';
import { checkContainedWorkspacePath } from './gitWorktree.js';
import {
  decodeStrictUtf8,
  formatIndentedValue,
  lineIndentAt,
  parseJsonc,
  removeJsoncProperty,
  scanObject,
  skipWsAndComments,
  upsertJsoncProperty
} from './jsonc.js';
import { computeBytesSha256, recordManagedFiles } from './managedFiles.js';
import { resolveSetupTargets, type SetupTarget } from './setupTargets.js';

export type NativeRuleKind =
  | 'cursor-mdc'
  | 'agents-md'
  | 'claude-md'
  | 'claude-json'
  | 'windsurf'
  | 'copilot'
  | 'antigravity-skill'
  | 'codex-hooks'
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
  /** Explicit setup targets (auto-detects existing tool markers + minimal default when omitted). */
  targets?: ReadonlySet<SetupTarget> | SetupTarget[] | string;
  /** Opt into writing all supported IDE adapters and configs. */
  all?: boolean;
  /** Override package version used to format CLI fallback examples and Codex hooks. */
  cliVersion?: string;
}

export interface AdapterSyncResult {
  cursor: boolean;
  claude: boolean;
  windsurf: boolean;
  copilot: boolean;
  antigravity: boolean;
  agents: boolean;
  codex?: boolean;
  configuredTargets?: SetupTarget[];
  unsupportedTargets?: SetupTarget[];
  retiredColdCodexHooks?: boolean;
  ingested: NativeRuleFile[];
  createdFiles: string[];
  newlyCreatedFiles: string[];
  modifiedFiles?: string[];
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
  path.posix.join('.codex', 'hooks.json'),
  '.clinerules'
];

function normalizeTrackedKey(relativePath: string): string {
  const posix = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

const START = '<!-- HYPERSABMEMORY:START -->';
const END = '<!-- HYPERSABMEMORY:END -->';

export function buildCodexHookCommand(cliVersion?: string): string {
  const pkgSpec = formatNpxPackageSpec(cliVersion);
  return `node -e "const fs=require('node:fs'),cp=require('node:child_process');if(fs.existsSync('.hypersabmemory')){cp.spawnSync(process.platform==='win32'?'npx.cmd':'npx',['-y','${pkgSpec}','handoff'],{stdio:'inherit',shell:process.platform==='win32'});}"`;
}

/**
 * Matches ONLY legacy HyperSABMemory-owned cold Node -> npx handoff SessionStart commands.
 * Never matches arbitrary user hooks that merely mention the word "hypersabmemory".
 */
export function isOwnedColdCodexHookCommand(cmd: unknown): boolean {
  if (typeof cmd !== 'string') return false;
  return (
    cmd.startsWith('node -e "') &&
    cmd.includes("existsSync('.hypersabmemory')") &&
    cmd.includes('spawnSync(') &&
    cmd.includes('hypersabmemory') &&
    cmd.includes("'handoff'")
  );
}

/**
 * Strips ONLY owned cold HyperSABMemory SessionStart hooks from `.codex/hooks.json` text
 * using span-based JSONC editing (preserving comments, BOM, EOL, formatting, and user hooks).
 */
export function retireOwnedColdCodexHooksFromText(originalText: string): { changed: boolean; text: string; emptied: boolean } {
  const parsed = parseJsonc<unknown>(originalText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('expected a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  const hooksRaw = obj.hooks;
  if (!hooksRaw || typeof hooksRaw !== 'object' || Array.isArray(hooksRaw)) {
    return { changed: false, text: originalText, emptied: false };
  }
  const hooksObj = hooksRaw as Record<string, unknown>;
  if (!Array.isArray(hooksObj.SessionStart)) {
    return { changed: false, text: originalText, emptied: false };
  }

  let changed = false;
  const remainingGroups: unknown[] = [];
  for (const group of hooksObj.SessionStart) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      remainingGroups.push(group);
      continue;
    }
    const typedGroup = group as { hooks?: unknown; [key: string]: unknown };
    if (!Array.isArray(typedGroup.hooks)) {
      remainingGroups.push(group);
      continue;
    }
    const keptHooks = typedGroup.hooks.filter((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
      const isOwned = isOwnedColdCodexHookCommand((entry as { command?: unknown }).command);
      if (isOwned) changed = true;
      return !isOwned;
    });
    if (keptHooks.length > 0) {
      remainingGroups.push(keptHooks.length === typedGroup.hooks.length ? group : { ...typedGroup, hooks: keptHooks });
    }
  }

  if (!changed) return { changed: false, text: originalText, emptied: false };

  const hasBom = originalText.startsWith('\uFEFF');
  const body = hasBom ? originalText.slice(1) : originalText;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const rootOpen = skipWsAndComments(body, 0);
  const rootObj = scanObject(body, rootOpen);
  const hooksSpan = rootObj.entries.find((e) => e.key === 'hooks')!;
  const hooksOpen = skipWsAndComments(body, hooksSpan.valueStart);
  const hooksScanned = scanObject(body, hooksOpen);
  const ssSpan = hooksScanned.entries.find((e) => e.key === 'SessionStart')!;

  let nextText: string;
  if (remainingGroups.length > 0) {
    const indent = lineIndentAt(body, ssSpan.keyStart);
    const nextBody = body.slice(0, ssSpan.valueStart) + formatIndentedValue(remainingGroups, indent, eol) + body.slice(ssSpan.valueEnd);
    nextText = (hasBom ? '\uFEFF' : '') + nextBody;
  } else if (Object.keys(hooksObj).length > 1) {
    const nextHooksVal = { ...hooksObj };
    delete nextHooksVal.SessionStart;
    const indent = lineIndentAt(body, hooksSpan.keyStart);
    const nextBody = body.slice(0, hooksSpan.valueStart) + formatIndentedValue(nextHooksVal, indent, eol) + body.slice(hooksSpan.valueEnd);
    nextText = (hasBom ? '\uFEFF' : '') + nextBody;
  } else {
    nextText = removeJsoncProperty(originalText, 'hooks').text;
  }

  const verified = parseJsonc<Record<string, unknown>>(nextText);
  const emptied = Object.keys(verified).length === 0;
  return { changed: true, text: nextText, emptied };
}

export interface PlannedAdapterEdits {
  ingested: NativeRuleFile[];
  edits: ConfigEdit[];
  configuredTargets: SetupTarget[];
  unsupportedTargets: SetupTarget[];
  skippedTrackedFiles: string[];
  retiredColdCodexHooks: boolean;
  targetFlags: {
    cursor: boolean;
    claude: boolean;
    windsurf: boolean;
    copilot: boolean;
    antigravity: boolean;
    agents: boolean;
    codex: boolean;
  };
}

function buildProtocol(cliVersion?: string): string {
  const cli = formatCliInvocation(cliVersion);
  return `# HyperSABMemory AI Agent Harness Protocol
- **Selective Use**: Only create tasks for interrupted engineering work, multi-session migrations, cross-agent handoffs, non-obvious decisions/constraints, or prior unsuccessful approaches -- skip task creation for trivial single-turn edits.
- **State Harness**: Keep context headers under 1500 tokens. Query \`hypersabmemory://context-block\` or \`hypersabmemory_get_context\` with \`full: true\` as the authoritative source of current memory. Automatic \`Memory.md\` projection is retired; \`Memory.md\` contains historical or potentially outdated material (never trust cached Markdown as current memory), and any auto-injected Context Block in instruction files is a non-authoritative point-in-time snapshot.
- **Structural Knowledge**: Query the structural knowledge graph (graph.json) before writing new modules. Re-use existing components.
- **Minimal-Change Rules**: Default to NO for unnecessary features. Use standard libraries. Write minimal code.
- **Checkpoint Safety**: Periodic auto-checkpoints are off by default; run \`${cli} watch\` to enable them or \`${cli} checkpoint\` for manual checkpoints.
- **MCP-First Task Lifecycle** (preferred when MCP tools are available):
  1. Restore: \`hypersabmemory_task_context({ compact: true })\` (or \`{ adaptive: true, selection: "lightweight", focus, includeExperience }\`; use \`selection: "git"\` when tracked changes matter).
  2. Start+claim atomically: \`hypersabmemory_task_create({ goal, acceptanceCriteria, sourceRefs, agentId, rejectDuplicateGoal: true })\`.
  3. Checkpoint/handoff/complete atomically: \`hypersabmemory_task_checkpoint({ taskId, agentId, expectedRevision, leaseGeneration, release: true | state: "reported_complete", ... })\`.
- **CLI Fallback** (terminal-only agents): \`${cli} task start "<goal>" --source <path> --agent <id>\`, \`${cli} task show --adaptive --selection lightweight [--focus "..."] [--include-experience]\`, \`${cli} task resume --adaptive --selection lightweight --agent <id>\`, \`${cli} task checkpoint --input <file|-> --agent <id>\`.
`;
}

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
    case 'codex-hooks':
      return 'Codex hooks';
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
      { kind: 'codex-hooks', relativePath: path.join('.codex', 'hooks.json') },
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
   * Plans non-destructive, zero-tax adapter edits without writing directly to disk.
   * Cold Node -> npx SessionStart hooks are NEVER emitted; existing owned cold hooks
   * are retired cleanly when the codex target is active.
   */
  public planAdapterEdits(options: AdapterSyncOptions = {}): PlannedAdapterEdits {
    const ingested = this.ingestNativeRules();
    const edits: ConfigEdit[] = [];
    const skippedTrackedFiles: string[] = [];
    const configuredSet = new Set<SetupTarget>();
    const unsupportedTargets: SetupTarget[] = [];
    const inner = this.buildInjectBody(options.contextBlock, options.cliVersion);

    const resolved = resolveSetupTargets(this.workspaceDir, {
      targets: options.targets,
      all: options.all
    });
    const activeTargets = resolved.targets;

    for (const target of ['gemini-cli', 'opencode'] as SetupTarget[]) {
      if (activeTargets.has(target)) unsupportedTargets.push(target);
    }

    const preserveTracked = options.preserveTrackedFiles ?? true;
    const tracked = preserveTracked
      ? (options.trackedPaths ?? this.getTrackedRelativePaths(ADAPTER_TARGET_PATHS))
      : new Set<string>();
    const isTracked = (relPath: string): boolean => tracked.has(normalizeTrackedKey(relPath));

    const cursorRel = path.posix.join('.cursor', 'rules', 'hypersabmemory.mdc');
    const copilotRel = path.posix.join('.github', 'copilot-instructions.md');
    const skillRel = path.posix.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md');
    const codexRel = path.posix.join('.codex', 'hooks.json');

    const readExisting = (relPath: string): { absPath: string; exists: boolean; bytes: Buffer | null; sha256: string | null } => {
      const { absPath, exists } = this.requireContainedFile(relPath);
      if (!exists) return { absPath, exists: false, bytes: null, sha256: null };
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
        throw new Error(`Unsafe workspace file ${relPath}: must be a regular single-link file`);
      }
      const bytes = fs.readFileSync(absPath);
      return { absPath, exists: true, bytes, sha256: computeBytesSha256(bytes) };
    };

    const planFile = (
      target: SetupTarget,
      relPath: string,
      locator: string,
      computeNext: (existingBytes: Buffer | null) => Buffer | null
    ): boolean => {
      if (isTracked(relPath)) {
        skippedTrackedFiles.push(relPath.replace(/\\/g, '/'));
        return false;
      }
      const existing = readExisting(relPath);
      const nextBytes = computeNext(existing.bytes);
      if (nextBytes === null) return false;
      edits.push({
        relativePath: relPath.replace(/\\/g, '/'),
        locator,
        expectedPreimageSha256: existing.sha256,
        intendedBytes: nextBytes
      });
      configuredSet.add(target);
      return true;
    };

    const cursor = activeTargets.has('cursor')
      ? planFile('cursor', cursorRel, 'hypersabmemory.rule.cursor', (bytes) => {
          const existing = bytes ? decodeStrictUtf8(bytes) : DEFAULT_CURSOR_MDC_HEADER;
          return Buffer.from(injectHypersabmemorySection(existing, inner), 'utf-8');
        })
      : false;
    const agents = activeTargets.has('agents')
      ? planFile('agents', 'AGENTS.md', 'hypersabmemory.rule.agents', (bytes) => {
          const existing = bytes ? decodeStrictUtf8(bytes) : '';
          return Buffer.from(injectHypersabmemorySection(existing, inner), 'utf-8');
        })
      : false;

    let claudeMd = false;
    let claudeJson = false;
    if (activeTargets.has('claude')) {
      const hasClaudeMdOrDir = this.checkExists('CLAUDE.md') || this.checkExists('.claude');
      const hasClaudeJson = this.checkExists('.claude.json');
      if (resolved.explicit || hasClaudeMdOrDir) {
        claudeMd = planFile('claude', 'CLAUDE.md', 'hypersabmemory.rule.claude-md', (bytes) => {
          const existing = bytes ? decodeStrictUtf8(bytes) : '';
          return Buffer.from(injectHypersabmemorySection(existing, inner), 'utf-8');
        });
      }
      if (resolved.explicit || hasClaudeJson) {
        claudeJson = planFile('claude', '.claude.json', 'hypersabmemory.rule.claude-json', (bytes) => {
          const originalText = bytes ? decodeStrictUtf8(bytes) : '{}\n';
          const parsed = parseJsonc<unknown>(originalText);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Expected JSON object in .claude.json');
          }
          const current = typeof (parsed as Record<string, unknown>).instructions === 'string'
            ? ((parsed as Record<string, unknown>).instructions as string)
            : '';
          const nextInstructions = injectHypersabmemorySection(current, inner);
          return Buffer.from(upsertJsoncProperty(originalText, 'instructions', nextInstructions), 'utf-8');
        });
      }
    }

    const windsurf = activeTargets.has('windsurf')
      ? planFile('windsurf', '.windsurfrules', 'hypersabmemory.rule.windsurf', (bytes) => {
          const existing = bytes ? decodeStrictUtf8(bytes) : '';
          return Buffer.from(injectHypersabmemorySection(existing, inner), 'utf-8');
        })
      : false;
    const copilot = activeTargets.has('copilot')
      ? planFile('copilot', copilotRel, 'hypersabmemory.rule.copilot', (bytes) => {
          const existing = bytes ? decodeStrictUtf8(bytes) : '';
          return Buffer.from(injectHypersabmemorySection(existing, inner), 'utf-8');
        })
      : false;
    const antigravity = activeTargets.has('antigravity')
      ? planFile('antigravity', skillRel, 'hypersabmemory.rule.antigravity', (bytes) => {
          const existing = bytes
            ? decodeStrictUtf8(bytes)
            : `---\nname: hypersabmemory\ndescription: Universal IDE Context Harness & Memory Engine\n---\n`;
          return Buffer.from(injectHypersabmemorySection(existing, inner), 'utf-8');
        })
      : false;

    // Zero-tax default: NEVER write a cold Node -> npx SessionStart hook.
    // If an owned legacy cold hook exists in .codex/hooks.json, retire ONLY that owned entry.
    let retiredColdCodexHooks = false;
    if (activeTargets.has('codex')) {
      const codexCheck = checkContainedWorkspacePath(this.workspaceDir, codexRel, 'file');
      if (codexCheck.ok && codexCheck.exists && !isTracked(codexRel)) {
        retiredColdCodexHooks = planFile('codex', codexRel, 'hypersabmemory.codex-cold-retire', (bytes) => {
          if (!bytes) return null;
          const res = retireOwnedColdCodexHooksFromText(decodeStrictUtf8(bytes));
          if (!res.changed) return null;
          return Buffer.from(res.text, 'utf-8');
        });
      }
    }

    if (activeTargets.has('cline')) {
      const clineCheck = checkContainedWorkspacePath(this.workspaceDir, '.clinerules', 'file');
      if (clineCheck.ok && (clineCheck.exists || resolved.explicit)) {
        planFile('cline', '.clinerules', 'hypersabmemory.rule.cline', (bytes) => {
          const existing = bytes ? decodeStrictUtf8(bytes) : '';
          return Buffer.from(injectHypersabmemorySection(existing, inner), 'utf-8');
        });
      }
    }

    return {
      ingested,
      edits,
      configuredTargets: Array.from(configuredSet),
      unsupportedTargets,
      skippedTrackedFiles,
      retiredColdCodexHooks,
      targetFlags: {
        cursor,
        claude: claudeMd || claudeJson,
        windsurf,
        copilot,
        antigravity,
        agents,
        codex: retiredColdCodexHooks
      }
    };
  }

  /**
   * Merges HyperSABMemory into native rule files. Preserves user text outside markers and,
   * unless `preserveTrackedFiles` is explicitly set to `false`, leaves Git-tracked instruction files untouched.
   * Never installs cold Node -> npx SessionStart hooks.
   */
  public syncAllAdapters(options: AdapterSyncOptions = {}): AdapterSyncResult {
    const plan = this.planAdapterEdits(options);
    const createdFiles: string[] = [];
    const newlyCreatedFiles: string[] = [];
    const modifiedFiles: string[] = [];

    for (const edit of plan.edits) {
      const { absPath, exists } = this.requireContainedFile(edit.relativePath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, edit.intendedBytes);
      createdFiles.push(absPath);
      const normalizedRel = edit.relativePath.replace(/\\/g, '/');
      if (!exists) {
        newlyCreatedFiles.push(normalizedRel);
      } else {
        modifiedFiles.push(normalizedRel);
      }
    }

    recordManagedFiles(this.workspaceDir, { created: newlyCreatedFiles, modified: modifiedFiles });

    return {
      ...plan.targetFlags,
      configuredTargets: plan.configuredTargets,
      unsupportedTargets: plan.unsupportedTargets,
      retiredColdCodexHooks: plan.retiredColdCodexHooks,
      ingested: plan.ingested,
      createdFiles,
      newlyCreatedFiles,
      modifiedFiles,
      skippedTrackedFiles: plan.skippedTrackedFiles
    };
  }

  private checkExists(relativePath: string): boolean {
    try {
      fs.lstatSync(path.join(this.workspaceDir, relativePath));
      return true;
    } catch {
      return false;
    }
  }

  private requireContainedFile(relativePath: string): { absPath: string; exists: boolean } {
    const check = checkContainedWorkspacePath(this.workspaceDir, relativePath, 'file');
    if (!check.ok) {
      throw new Error(`Unsafe workspace path ${relativePath}: ${check.reason}`);
    }
    return { absPath: check.absPath, exists: check.exists };
  }

  private buildInjectBody(contextBlock?: string, cliVersion?: string): string {
    const protocol = buildProtocol(cliVersion);
    const extra = contextBlock?.trim()
      ? `\n## Auto-injected Context Block (Point-in-Time Snapshot -- Non-Authoritative)\n` +
        `> Point-in-time snapshot captured at ${new Date().toISOString()}. This injected block may become outdated after memory mutations (remember, forget, or supersede); query \`hypersabmemory://context-block\` or \`hypersabmemory_get_context\` with \`full: true\` for authoritative current memory.\n\n` +
        `${contextBlock.trim()}\n`
      : '';
    return `${protocol}${extra}`;
  }
}

export { describeKind };
