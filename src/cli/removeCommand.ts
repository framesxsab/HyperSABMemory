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
import { removeJsoncServerEntry } from '../harness/jsonc.js';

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

export interface RemoveResult {
  cleanedFiles: string[];
  removedFiles: string[];
  storeRemoved: boolean;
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

function normalizeManagedKey(relativePath: string): string {
  const posix = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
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

function readManagedCreatedFiles(workspaceDir: string): Set<string> {
  const check = checkContainedWorkspacePath(workspaceDir, path.join('.hypersabmemory', 'managed_files.json'), 'file');
  const out = new Set<string>();
  if (!check.ok || !check.exists) return out;
  try {
    const parsed = JSON.parse(fs.readFileSync(check.absPath, 'utf-8')) as { createdFiles?: unknown };
    if (Array.isArray(parsed?.createdFiles)) {
      for (const item of parsed.createdFiles) {
        if (typeof item === 'string' && item.trim()) {
          out.add(normalizeManagedKey(item));
        }
      }
    }
  } catch {
    return out;
  }
  return out;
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

function removeMcpEntry(
  workspaceDir: string,
  target: { file: string; key: 'mcpServers' | 'servers' },
  cleaned: string[],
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
    atomicWriteFile(check.absPath, updated.text);
    cleaned.push(check.absPath);
  } catch (err) {
    errors.push({ file: relPosix, reason: err instanceof Error ? err.message : String(err) });
  }
}

function cleanClaudeJson(workspaceDir: string, cleaned: string[], errors: RemoveError[]): void {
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
    atomicWriteFile(check.absPath, `${JSON.stringify(payload, null, 2)}\n`);
    cleaned.push(check.absPath);
  } catch (err) {
    errors.push({ file: '.claude.json', reason: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Removes everything HyperSABMemory injected into the workspace. Idempotent,
 * contained inside the workspace root, and reports cleanup failures honestly.
 */
export function removeInjection(workspaceDir: string): RemoveResult {
  const cleanedFiles: string[] = [];
  const removedFiles: string[] = [];
  const errors: RemoveError[] = [];
  const managedCreated = readManagedCreatedFiles(workspaceDir);

  for (const relativePath of MARKER_RULE_FILES) {
    stripRuleFile(workspaceDir, relativePath, managedCreated, cleanedFiles, removedFiles, errors);
  }
  cleanClaudeJson(workspaceDir, cleanedFiles, errors);

  for (const target of MCP_TARGETS) {
    removeMcpEntry(workspaceDir, target, cleanedFiles, errors);
  }

  let storeRemoved = false;
  const storeCheck = checkContainedWorkspacePath(workspaceDir, '.hypersabmemory', 'dir');
  if (!storeCheck.ok) {
    errors.push({ file: '.hypersabmemory', reason: storeCheck.reason });
  } else if (storeCheck.exists) {
    try {
      fs.rmSync(storeCheck.absPath, { recursive: true, force: true });
      storeRemoved = true;
    } catch (err) {
      errors.push({ file: '.hypersabmemory', reason: err instanceof Error ? err.message : String(err) });
    }
  }

  return { cleanedFiles, removedFiles, storeRemoved, errors };
}
