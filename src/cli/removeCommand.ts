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

function stripRuleFile(workspaceDir: string, relativePath: string, cleaned: string[], removed: string[]): void {
  const abs = path.join(workspaceDir, relativePath);
  if (!fs.existsSync(abs)) return;
  const original = fs.readFileSync(abs, 'utf-8');
  if (!original.includes(START)) return;
  const stripped = stripInjectedSections(original);
  const isGeneratedSkillOnly =
    relativePath === path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md') &&
    DEFAULT_SKILL_FRONTMATTER.test(stripped);

  if ((stripped.trim() === '' || isGeneratedSkillOnly) && !isGitTracked(workspaceDir, relativePath)) {
    fs.rmSync(abs, { force: true });
    removed.push(abs);
    pruneEmptyParents(workspaceDir, abs, [
      path.join('.agents', 'skills', 'hypersabmemory'),
      path.join('.agents', 'skills'),
      '.agents'
    ]);
    return;
  }
  fs.writeFileSync(abs, stripped, 'utf-8');
  cleaned.push(abs);
}

function removeMcpEntry(workspaceDir: string, target: { file: string; key: 'mcpServers' | 'servers' }, cleaned: string[]): void {
  const abs = path.join(workspaceDir, target.file);
  if (!fs.existsSync(abs)) return;
  try {
    const raw = fs.readFileSync(abs, 'utf-8');
    const updated = removeJsoncServerEntry(raw, target.key, 'hypersabmemory');
    if (!updated.changed) return;
    fs.writeFileSync(abs, updated.text, 'utf-8');
    cleaned.push(abs);
  } catch {
    return;
  }
}

function cleanClaudeJson(workspaceDir: string, cleaned: string[]): void {
  const abs = path.join(workspaceDir, '.claude.json');
  if (!fs.existsSync(abs)) return;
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
  fs.writeFileSync(abs, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  cleaned.push(abs);
}

/**
 * Removes everything HyperSABMemory injected into the workspace. Idempotent
 * and safe on workspaces where setup never ran.
 */
export function removeInjection(workspaceDir: string): RemoveResult {
  const cleanedFiles: string[] = [];
  const removedFiles: string[] = [];

  for (const relativePath of MARKER_RULE_FILES) {
    stripRuleFile(workspaceDir, relativePath, cleanedFiles, removedFiles);
  }
  cleanClaudeJson(workspaceDir, cleanedFiles);

  for (const target of MCP_TARGETS) {
    removeMcpEntry(workspaceDir, target, cleanedFiles);
  }

  for (const relativePath of GENERATED_FILES) {
    const abs = path.join(workspaceDir, relativePath);
    if (fs.existsSync(abs)) {
      fs.rmSync(abs, { force: true });
      removedFiles.push(abs);
    }
  }

  const storeDir = path.join(workspaceDir, '.hypersabmemory');
  const storeRemoved = fs.existsSync(storeDir);
  if (storeRemoved) {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }

  return { cleanedFiles, removedFiles, storeRemoved };
}
