/**
 * HyperSABMemory — Remove Command Engine
 * Clean uninstall: strips injected marker sections from rule files, removes
 * hypersabmemory entries from JSON/JSONC MCP configs (preserving other servers and comments),
 * deletes empty generated untracked rule files, and removes the local store directory.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { removeJsoncServerEntry } from '../harness/jsonc.js';

// Marker literals mirror src/harness/universalAdapters.ts; redefined here because
// that module is owned by another workstream and exports no marker constants.
const START = '<!-- HYPERSABMEMORY:START -->';
const END = '<!-- HYPERSABMEMORY:END -->';

const DEFAULT_SKILL_FRONTMATTER =
  /^---\r?\nname:\s*hypersabmemory\r?\ndescription:\s*Universal IDE Context Harness & Memory Engine\r?\n---\s*$/;

const MARKER_RULE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  '.windsurfrules',
  path.join('.github', 'copilot-instructions.md'),
  '.clinerules',
  path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md')
];

const GENERATED_FILES = [
  path.join('.cursor', 'rules', 'hypersabmemory.mdc')
];

const MCP_TARGETS: Array<{ file: string; key: 'mcpServers' | 'servers' }> = [
  { file: path.join('.cursor', 'mcp.json'), key: 'mcpServers' },
  { file: '.mcp.json', key: 'mcpServers' },
  { file: path.join('.vscode', 'mcp.json'), key: 'servers' }
];

export interface RemoveResult {
  cleanedFiles: string[];
  removedFiles: string[];
  storeRemoved: boolean;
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

function pruneEmptyParents(workspaceDir: string, filePath: string, stopAtRelDirs: string[]): void {
  const stopSet = new Set(stopAtRelDirs.map((rel) => path.resolve(workspaceDir, rel)));
  let current = path.dirname(filePath);
  while (current !== path.resolve(workspaceDir) && current.startsWith(path.resolve(workspaceDir) + path.sep)) {
    if (!stopSet.has(current)) break;
    try {
      if (fs.readdirSync(current).length === 0) {
        fs.rmdirSync(current);
        current = path.dirname(current);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

function isRegularFile(absPath: string): boolean {
  const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
  return Boolean(stat && !stat.isSymbolicLink() && stat.isFile());
}

function normalizeManagedKey(relativePath: string): string {
  const posix = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function readManagedCreatedFiles(workspaceDir: string): Set<string> {
  const manifestPath = path.join(workspaceDir, '.hypersabmemory', 'managed_files.json');
  const out = new Set<string>();
  if (!isRegularFile(manifestPath)) return out;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as { createdFiles?: unknown };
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

function stripRuleFile(
  workspaceDir: string,
  relativePath: string,
  managedCreated: ReadonlySet<string>,
  cleaned: string[],
  removed: string[]
): void {
  const abs = path.join(workspaceDir, relativePath);
  if (!isRegularFile(abs)) return;
  const original = fs.readFileSync(abs, 'utf-8');
  if (!original.includes(START)) return;
  const stripped = stripInjectedSections(original);
  const isGeneratedSkillOnly =
    relativePath === path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md') &&
    DEFAULT_SKILL_FRONTMATTER.test(stripped);

  if (
    (stripped.trim() === '' || isGeneratedSkillOnly) &&
    !isGitTracked(workspaceDir, relativePath) &&
    managedCreated.has(normalizeManagedKey(relativePath))
  ) {
    fs.rmSync(abs, { force: true });
    removed.push(abs);
    pruneEmptyParents(workspaceDir, abs, [
      path.join('.agents', 'skills', 'hypersabmemory'),
      path.join('.agents', 'skills'),
      '.agents'
    ]);
    return;
  }
  atomicWriteFile(abs, stripped);
  cleaned.push(abs);
}

function removeMcpEntry(workspaceDir: string, target: { file: string; key: 'mcpServers' | 'servers' }, cleaned: string[]): void {
  const abs = path.join(workspaceDir, target.file);
  if (!isRegularFile(abs)) return;
  try {
    const raw = fs.readFileSync(abs, 'utf-8');
    const updated = removeJsoncServerEntry(raw, target.key, 'hypersabmemory');
    if (!updated.changed) return;
    atomicWriteFile(abs, updated.text);
    cleaned.push(abs);
  } catch {
    return;
  }
}

function cleanClaudeJson(workspaceDir: string, cleaned: string[]): void {
  const abs = path.join(workspaceDir, '.claude.json');
  if (!isRegularFile(abs)) return;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(fs.readFileSync(abs, 'utf-8')) as Record<string, unknown>;
  } catch {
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
  atomicWriteFile(abs, `${JSON.stringify(payload, null, 2)}\n`);
  cleaned.push(abs);
}

/**
 * Removes everything HyperSABMemory injected into the workspace. Idempotent
 * and safe on workspaces where setup never ran.
 */
export function removeInjection(workspaceDir: string): RemoveResult {
  const cleanedFiles: string[] = [];
  const removedFiles: string[] = [];
  const managedCreated = readManagedCreatedFiles(workspaceDir);

  for (const relativePath of MARKER_RULE_FILES) {
    stripRuleFile(workspaceDir, relativePath, managedCreated, cleanedFiles, removedFiles);
  }
  cleanClaudeJson(workspaceDir, cleanedFiles);

  for (const target of MCP_TARGETS) {
    removeMcpEntry(workspaceDir, target, cleanedFiles);
  }

  for (const relativePath of GENERATED_FILES) {
    const abs = path.join(workspaceDir, relativePath);
    if (!isRegularFile(abs)) continue;
    if (isGitTracked(workspaceDir, relativePath)) continue;
    const body = fs.readFileSync(abs, 'utf-8');
    if (!managedCreated.has(normalizeManagedKey(relativePath)) && !body.includes('description: HyperSABMemory agent rules')) {
      continue;
    }
    fs.rmSync(abs, { force: true });
    removedFiles.push(abs);
    pruneEmptyParents(workspaceDir, abs, [path.join('.cursor', 'rules'), '.cursor']);
  }

  const storeDir = path.join(workspaceDir, '.hypersabmemory');
  const storeStat = fs.lstatSync(storeDir, { throwIfNoEntry: false });
  const storeRemoved = Boolean(storeStat && !storeStat.isSymbolicLink() && storeStat.isDirectory());
  if (storeRemoved) {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }

  return { cleanedFiles, removedFiles, storeRemoved };
}
