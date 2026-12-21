/**
 * HyperSABMemory — Remove Command Engine
 * Clean uninstall: strips injected marker sections from rule files, removes
 * hypersabmemory entries from JSON/JSONC MCP configs (preserving other servers and comments),
 * deletes empty generated untracked rule files, and removes the local store directory.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { checkContainedWorkspacePath } from '../harness/gitWorktree.js';
import { hasJsoncSyntax, removeJsoncServerEntry } from '../harness/jsonc.js';
import { normalizeManagedKey, readManagedFiles } from '../harness/managedFiles.js';
import { applyTransactionalRemove } from '../hooks/relayLifecycle.js';

// Marker literals mirror src/harness/universalAdapters.ts; redefined here because
// that module is owned by another workstream and exports no marker constants.
const START = '<!-- HYPERSABMEMORY:START -->';
const END = '<!-- HYPERSABMEMORY:END -->';

const DEFAULT_SKILL_FRONTMATTER =
  /^---\r?\nname:\s*hypersabmemory\r?\ndescription:\s*Universal IDE Context Harness & Memory Engine\r?\n---\s*$/;

const DEFAULT_CURSOR_MDC_FRONTMATTER =
  /^---\r?\ndescription:\s*HyperSABMemory agent rules\r?\nglobs:\s*"\*"\r?\nalwaysApply:\s*true\r?\n---\s*$/;

const MARKER_RULE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  '.windsurfrules',
  path.join('.github', 'copilot-instructions.md'),
  '.clinerules',
  path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md'),
  path.join('.cursor', 'rules', 'hypersabmemory.mdc')
];

const MCP_TARGETS: Array<{ file: string; key: 'mcpServers' | 'servers' }> = [
  { file: path.join('.cursor', 'mcp.json'), key: 'mcpServers' },
  { file: '.mcp.json', key: 'mcpServers' },
  { file: path.join('.vscode', 'mcp.json'), key: 'servers' }
];

export interface RemoveError {
  file: string;
  reason: string;
}

export interface RemoveOptions {
  /** Explicitly purge `.hypersabmemory/` task and memory data. Default is false (preserve user data). */
  purgeData?: boolean;
  /** Override private local inverse state root (for isolated tests). */
  privateStateRoot?: string;
}

export interface RemoveResult {
  cleanedFiles: string[];
  removedFiles: string[];
  storeRemoved: boolean;
  dataPreserved?: boolean;
  conflicts?: Array<{ file: string; reason: string }>;
  errors: RemoveError[];
}

function stripInjectedSections(content: string): string {
  const pattern = new RegExp(`\\n*${START}[\\s\\S]*?${END}\\n*`, 'g');
  return content.replace(pattern, '');
}

function isGitTracked(workspaceDir: string, relativePath: string): boolean {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', relativePath.replace(/\\/g, '/')], {
      cwd: workspaceDir,
      stdio: 'ignore'
    });
    return true;
  } catch {
    return false;
  }
}

function pruneEmptyParents(workspaceDir: string, relativeFilePath: string, stopAtRelDirs: string[]): void {
  const stopSet = new Set(stopAtRelDirs.map(normalizeManagedKey));
  let currentRel = path.dirname(relativeFilePath);
  while (currentRel && currentRel !== '.' && stopSet.has(normalizeManagedKey(currentRel))) {
    const check = checkContainedWorkspacePath(workspaceDir, currentRel, 'dir');
    if (!check.ok || !check.exists) break;
    try {
      if (fs.readdirSync(check.absPath).length === 0) {
        fs.rmdirSync(check.absPath);
        currentRel = path.dirname(currentRel);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

function atomicWriteFile(absPath: string, content: string): void {
  const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
  const mode = stat ? (stat.mode & 0o777) : undefined;
  const tmp = `${absPath}.hm-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, content, mode !== undefined ? { encoding: 'utf-8', mode } : { encoding: 'utf-8' });
    fs.renameSync(tmp, absPath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Ignore temp cleanup errors
    }
    throw err;
  }
}

function canRemoveEmptiedRuleFile(relativePath: string, stripped: string): boolean {
  if (stripped.trim() === '') return true;
  if (relativePath === path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md')) {
    return DEFAULT_SKILL_FRONTMATTER.test(stripped);
  }
  if (relativePath === path.join('.cursor', 'rules', 'hypersabmemory.mdc')) {
    return DEFAULT_CURSOR_MDC_FRONTMATTER.test(stripped);
  }
  return false;
}

function pruneDirsForRule(relativePath: string): string[] {
  if (relativePath === path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md')) {
    return [
      path.join('.agents', 'skills', 'hypersabmemory'),
      path.join('.agents', 'skills'),
      '.agents'
    ];
  }
  if (relativePath === path.join('.cursor', 'rules', 'hypersabmemory.mdc')) {
    return [path.join('.cursor', 'rules'), '.cursor'];
  }
  if (relativePath === path.join('.github', 'copilot-instructions.md')) {
    return ['.github'];
  }
  return [];
}

function stripRuleFile(
  workspaceDir: string,
  relativePath: string,
  managedCreated: ReadonlySet<string>,
  cleaned: string[],
  removed: string[],
  errors: RemoveError[]
): void {
  const relPosix = relativePath.replace(/\\/g, '/');
  const check = checkContainedWorkspacePath(workspaceDir, relativePath, 'file');
  if (!check.ok) {
    errors.push({ file: relPosix, reason: check.reason });
    return;
  }
  if (!check.exists) return;

  try {
    const abs = check.absPath;
    const original = fs.readFileSync(abs, 'utf-8');
    if (!original.includes(START)) return;
    const stripped = stripInjectedSections(original);

    if (
      canRemoveEmptiedRuleFile(relativePath, stripped) &&
      !isGitTracked(workspaceDir, relativePath) &&
      managedCreated.has(normalizeManagedKey(relativePath))
    ) {
      fs.rmSync(abs, { force: true });
      removed.push(abs);
      const pruneTargets = pruneDirsForRule(relativePath);
      if (pruneTargets.length > 0) {
        pruneEmptyParents(workspaceDir, relativePath, pruneTargets);
      }
      return;
    }
    atomicWriteFile(abs, stripped);
    cleaned.push(abs);
  } catch (err) {
    errors.push({ file: relPosix, reason: err instanceof Error ? err.message : String(err) });
  }
}

function canDeleteEmptiedMcpFile(text: string, key: 'mcpServers' | 'servers'): boolean {
  if (hasJsoncSyntax(text)) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const keys = Object.keys(parsed);
    if (keys.length === 0) return true;
    if (keys.length !== 1 || keys[0] !== key) return false;
    const bucket = (parsed as Record<string, unknown>)[key];
    return Boolean(bucket && typeof bucket === 'object' && !Array.isArray(bucket) && Object.keys(bucket).length === 0);
  } catch {
    return false;
  }
}

function removeMcpEntry(
  workspaceDir: string,
  target: { file: string; key: 'mcpServers' | 'servers' },
  managedCreated: ReadonlySet<string>,
  cleaned: string[],
  removed: string[],
  errors: RemoveError[]
): void {
  const relPosix = target.file.replace(/\\/g, '/');
  const check = checkContainedWorkspacePath(workspaceDir, target.file, 'file');
  if (!check.ok) {
    errors.push({ file: relPosix, reason: check.reason });
    return;
  }
  if (!check.exists) return;

  try {
    const raw = fs.readFileSync(check.absPath, 'utf-8');
    const updated = removeJsoncServerEntry(raw, target.key, 'hypersabmemory');
    if (!updated.changed) return;

    if (
      canDeleteEmptiedMcpFile(updated.text, target.key) &&
      !isGitTracked(workspaceDir, target.file) &&
      managedCreated.has(normalizeManagedKey(target.file))
    ) {
      fs.rmSync(check.absPath, { force: true });
      removed.push(check.absPath);
      const parentRel = path.dirname(target.file);
      if (parentRel && parentRel !== '.') {
        pruneEmptyParents(workspaceDir, target.file, [parentRel]);
      }
      return;
    }

    atomicWriteFile(check.absPath, updated.text);
    cleaned.push(check.absPath);
  } catch (err) {
    errors.push({ file: relPosix, reason: err instanceof Error ? err.message : String(err) });
  }
}

function cleanClaudeJson(
  workspaceDir: string,
  managedCreated: ReadonlySet<string>,
  cleaned: string[],
  removed: string[],
  errors: RemoveError[]
): void {
  const check = checkContainedWorkspacePath(workspaceDir, '.claude.json', 'file');
  if (!check.ok) {
    errors.push({ file: '.claude.json', reason: check.reason });
    return;
  }
  if (!check.exists) return;

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(check.absPath, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push({ file: '.claude.json', reason: 'expected a JSON object' });
      return;
    }
    payload = parsed as Record<string, unknown>;
  } catch (err) {
    errors.push({ file: '.claude.json', reason: err instanceof Error ? err.message : String(err) });
    return;
  }

  const instructions = payload.instructions;
  if (typeof instructions !== 'string' || !instructions.includes(START)) return;
  const stripped = stripInjectedSections(instructions).trim();
  if (stripped) {
    payload.instructions = stripped;
  } else {
    delete payload.instructions;
  }
  try {
    if (
      Object.keys(payload).length === 0 &&
      !isGitTracked(workspaceDir, '.claude.json') &&
      managedCreated.has(normalizeManagedKey('.claude.json'))
    ) {
      fs.rmSync(check.absPath, { force: true });
      removed.push(check.absPath);
      return;
    }
    atomicWriteFile(check.absPath, `${JSON.stringify(payload, null, 2)}\n`);
    cleaned.push(check.absPath);
  } catch (err) {
    errors.push({ file: '.claude.json', reason: err instanceof Error ? err.message : String(err) });
  }
}

function cleanCodexHooks(
  workspaceDir: string,
  managedCreated: ReadonlySet<string>,
  cleaned: string[],
  removed: string[],
  errors: RemoveError[]
): void {
  const relPath = path.join('.codex', 'hooks.json');
  const relPosix = '.codex/hooks.json';
  const check = checkContainedWorkspacePath(workspaceDir, relPath, 'file');
  if (!check.ok) {
    errors.push({ file: relPosix, reason: check.reason });
    return;
  }
  if (!check.exists) return;

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(check.absPath, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push({ file: relPosix, reason: 'expected a JSON object' });
      return;
    }
    payload = parsed as Record<string, unknown>;
  } catch (err) {
    errors.push({ file: relPosix, reason: err instanceof Error ? err.message : String(err) });
    return;
  }

  const hooksRaw = payload.hooks;
  if (!hooksRaw || typeof hooksRaw !== 'object' || Array.isArray(hooksRaw)) return;
  const hooksObj = { ...(hooksRaw as Record<string, unknown>) };
  if (!Array.isArray(hooksObj.SessionStart)) return;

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
      const cmd = (entry as { command?: unknown }).command;
      const isHm = typeof cmd === 'string' && /hypersabmemory/i.test(cmd);
      if (isHm) changed = true;
      return !isHm;
    });
    if (keptHooks.length > 0) {
      remainingGroups.push({ ...typedGroup, hooks: keptHooks });
    }
  }

  if (!changed) return;

  if (remainingGroups.length > 0) {
    hooksObj.SessionStart = remainingGroups;
  } else {
    delete hooksObj.SessionStart;
  }
  if (Object.keys(hooksObj).length > 0) {
    payload.hooks = hooksObj;
  } else {
    delete payload.hooks;
  }

  try {
    if (
      Object.keys(payload).length === 0 &&
      !isGitTracked(workspaceDir, relPosix) &&
      managedCreated.has(normalizeManagedKey(relPosix))
    ) {
      fs.rmSync(check.absPath, { force: true });
      removed.push(check.absPath);
      pruneEmptyParents(workspaceDir, relPath, ['.codex']);
      return;
    }
    atomicWriteFile(check.absPath, `${JSON.stringify(payload, null, 2)}\n`);
    cleaned.push(check.absPath);
  } catch (err) {
    errors.push({ file: relPosix, reason: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Removes everything HyperSABMemory injected into the workspace. Idempotent,
 * contained inside the workspace root, preserves pre-existing/authored task &
 * memory data by default (pass `{ purgeData: true }` to delete `.hypersabmemory/`),
 * and reports conflicts/failures honestly without clobbering user edits.
 */
export function removeInjection(workspaceDir: string, options: RemoveOptions = {}): RemoveResult {
  const cleanedFiles: string[] = [];
  const removedFiles: string[] = [];
  const errors: RemoveError[] = [];
  const conflicts: Array<{ file: string; reason: string }> = [];
  const { createdFiles: managedCreated } = readManagedFiles(workspaceDir);

  // Reconcile transactional owned entries (inverse preimages) first.
  const tx = applyTransactionalRemove(workspaceDir, { privateStateRoot: options.privateStateRoot });
  cleanedFiles.push(...tx.restored);
  removedFiles.push(...tx.removed);
  for (const c of tx.conflicts) {
    conflicts.push({ file: c.relativePath, reason: c.reason });
  }

  for (const relativePath of MARKER_RULE_FILES) {
    stripRuleFile(workspaceDir, relativePath, managedCreated, cleanedFiles, removedFiles, errors);
  }
  cleanClaudeJson(workspaceDir, managedCreated, cleanedFiles, removedFiles, errors);
  cleanCodexHooks(workspaceDir, managedCreated, cleanedFiles, removedFiles, errors);

  for (const target of MCP_TARGETS) {
    removeMcpEntry(workspaceDir, target, managedCreated, cleanedFiles, removedFiles, errors);
  }

  let storeRemoved = false;
  let dataPreserved = false;
  const storeCheck = checkContainedWorkspacePath(workspaceDir, '.hypersabmemory', 'dir');
  if (!storeCheck.ok) {
    errors.push({ file: '.hypersabmemory', reason: storeCheck.reason });
  } else if (storeCheck.exists) {
    if (options.purgeData === true) {
      try {
        fs.rmSync(storeCheck.absPath, { recursive: true, force: true });
        storeRemoved = true;
      } catch (err) {
        errors.push({ file: '.hypersabmemory', reason: err instanceof Error ? err.message : String(err) });
      }
    } else {
      dataPreserved = true;
    }
  }

  return {
    cleanedFiles,
    removedFiles,
    storeRemoved,
    ...(dataPreserved ? { dataPreserved: true } : {}),
    ...(conflicts.length > 0 ? { conflicts } : {}),
    errors
  };
}
