/**
 * HyperSABMemory — Remove Command Engine
 * Single owner-aware inverse pipeline:
 *   1. Reconcile transactional owned entries first using authenticated minimal inverses.
 *   2. Never pass restored, removed, pending, or conflicted paths through legacy stripping.
 *   3. Fail closed on malformed owned-entry state (never clobber or purge on corrupt state).
 *   4. Skip --purge-data when conflicts or errors occurred.
 *   5. Clean setup-only debris (.hypersabmemory/managed_files.json) on a pristine roundtrip
 *      while preserving pre-existing/authored task and memory data unless --purge-data is passed.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { checkContainedWorkspacePath } from '../harness/gitWorktree.js';
import {
  decodeStrictUtf8,
  hasJsoncSyntax,
  parseJsonc,
  removeJsoncProperty,
  removeJsoncServerEntry,
  upsertJsoncProperty
} from '../harness/jsonc.js';
import {
  normalizeManagedKey,
  readManagedFiles,
  removeManagedFilesManifest
} from '../harness/managedFiles.js';
import { retireOwnedColdCodexHooksFromText } from '../harness/universalAdapters.js';
import { applyTransactionalRemove } from '../hooks/relayLifecycle.js';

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
  incomplete?: boolean;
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
    const original = decodeStrictUtf8(fs.readFileSync(abs));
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
    const parsed: unknown = parseJsonc(text);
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
    const raw = decodeStrictUtf8(fs.readFileSync(check.absPath));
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

  let raw: string;
  let payload: Record<string, unknown>;
  try {
    raw = decodeStrictUtf8(fs.readFileSync(check.absPath));
    const parsed: unknown = parseJsonc(raw);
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
  try {
    const nextText = stripped
      ? upsertJsoncProperty(raw, 'instructions', stripped)
      : removeJsoncProperty(raw, 'instructions').text;
    const nextParsed = parseJsonc<Record<string, unknown>>(nextText);
    if (
      Object.keys(nextParsed).length === 0 &&
      !isGitTracked(workspaceDir, '.claude.json') &&
      managedCreated.has(normalizeManagedKey('.claude.json'))
    ) {
      fs.rmSync(check.absPath, { force: true });
      removed.push(check.absPath);
      return;
    }
    atomicWriteFile(check.absPath, nextText);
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

  try {
    const raw = decodeStrictUtf8(fs.readFileSync(check.absPath));
    const res = retireOwnedColdCodexHooksFromText(raw);
    if (!res.changed) return;
    if (
      res.emptied &&
      !isGitTracked(workspaceDir, relPosix) &&
      managedCreated.has(normalizeManagedKey(relPosix))
    ) {
      fs.rmSync(check.absPath, { force: true });
      removed.push(check.absPath);
      pruneEmptyParents(workspaceDir, relPath, ['.codex']);
      return;
    }
    atomicWriteFile(check.absPath, res.text);
    cleaned.push(check.absPath);
  } catch (err) {
    errors.push({ file: relPosix, reason: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Removes HyperSABMemory injections safely via one owner-aware inverse pipeline.
 * Never passes restored, removed, pending, or conflicted paths through legacy stripping.
 * Returns `incomplete: true` on any conflict or error and skips `--purge-data` until resolved.
 */
export function removeInjection(workspaceDir: string, options: RemoveOptions = {}): RemoveResult {
  const cleanedFiles: string[] = [];
  const removedFiles: string[] = [];
  const errors: RemoveError[] = [];
  const conflicts: Array<{ file: string; reason: string }> = [];

  // 1. Reconcile transactional owned entries (authenticated minimal inverses) first.
  const tx = applyTransactionalRemove(workspaceDir, { privateStateRoot: options.privateStateRoot });
  cleanedFiles.push(...tx.restored);
  removedFiles.push(...tx.removed);
  for (const c of tx.conflicts) {
    conflicts.push({ file: c.relativePath, reason: c.reason });
  }
  for (const e of tx.errors) {
    errors.push({ file: e.relativePath, reason: e.reason });
  }

  // Track every path handled or blocked by the owner-aware transaction.
  // Legacy cleaners MUST NEVER strip or unlink any of these paths.
  const txHandledKeys = new Set<string>();
  for (const p of tx.restored) txHandledKeys.add(normalizeManagedKey(p));
  for (const p of tx.removed) txHandledKeys.add(normalizeManagedKey(p));
  for (const p of tx.pending) txHandledKeys.add(normalizeManagedKey(p));
  for (const c of tx.conflicts) txHandledKeys.add(normalizeManagedKey(c.relativePath));
  for (const e of tx.errors) txHandledKeys.add(normalizeManagedKey(e.relativePath));

  // If owned-entries state itself failed closed, do not proceed with legacy stripping or purge.
  const ownedStateCorrupt = tx.errors.some((e) => e.relativePath === 'owned-entries.json');

  if (!ownedStateCorrupt) {
    const { createdFiles: managedCreated } = readManagedFiles(workspaceDir);

    for (const relativePath of MARKER_RULE_FILES) {
      if (txHandledKeys.has(normalizeManagedKey(relativePath))) continue;
      stripRuleFile(workspaceDir, relativePath, managedCreated, cleanedFiles, removedFiles, errors);
    }
    if (!txHandledKeys.has(normalizeManagedKey('.claude.json'))) {
      cleanClaudeJson(workspaceDir, managedCreated, cleanedFiles, removedFiles, errors);
    }
    if (!txHandledKeys.has(normalizeManagedKey('.codex/hooks.json'))) {
      cleanCodexHooks(workspaceDir, managedCreated, cleanedFiles, removedFiles, errors);
    }
    for (const target of MCP_TARGETS) {
      if (txHandledKeys.has(normalizeManagedKey(target.file))) continue;
      removeMcpEntry(workspaceDir, target, managedCreated, cleanedFiles, removedFiles, errors);
    }
  }

  const hasUnresolved = conflicts.length > 0 || errors.length > 0 || tx.pending.length > 0;

  let storeRemoved = false;
  let dataPreserved = false;
  const storeCheck = checkContainedWorkspacePath(workspaceDir, '.hypersabmemory', 'dir');
  if (!storeCheck.ok) {
    errors.push({ file: '.hypersabmemory', reason: storeCheck.reason });
  } else if (storeCheck.exists) {
    if (options.purgeData === true) {
      if (hasUnresolved) {
        dataPreserved = true;
      } else {
        try {
          fs.rmSync(storeCheck.absPath, { recursive: true, force: true });
          storeRemoved = true;
        } catch (err) {
          errors.push({ file: '.hypersabmemory', reason: err instanceof Error ? err.message : String(err) });
        }
      }
    } else {
      if (!hasUnresolved) {
        // Remove setup-only ownership metadata debris on a clean roundtrip while keeping task/memory data.
        removeManagedFilesManifest(workspaceDir);
      }
      if (fs.existsSync(storeCheck.absPath)) {
        dataPreserved = true;
      }
    }
  }

  const incomplete = conflicts.length > 0 || errors.length > 0 || tx.pending.length > 0;

  return {
    cleanedFiles,
    removedFiles,
    storeRemoved,
    ...(dataPreserved ? { dataPreserved: true } : {}),
    ...(incomplete ? { incomplete: true } : {}),
    ...(conflicts.length > 0 ? { conflicts } : {}),
    errors
  };
}
