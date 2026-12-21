import * as fs from 'fs';
import * as path from 'path';
import type { McpHost } from './mcpAccess.js';

export const ALL_SETUP_TARGETS = [
  'mcp',
  'agents',
  'cursor',
  'vscode',
  'claude',
  'windsurf',
  'copilot',
  'codex',
  'antigravity',
  'cline',
  'gemini-cli',
  'opencode'
] as const;

export type SetupTarget = (typeof ALL_SETUP_TARGETS)[number];

const TARGET_SET = new Set<string>(ALL_SETUP_TARGETS);

export function parseSetupTargets(csv: string): SetupTarget[] {
  const parts = csv
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Invalid --targets value: expected one or more of ${ALL_SETUP_TARGETS.join(', ')}`);
  }
  const unique: SetupTarget[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (!TARGET_SET.has(part)) {
      throw new Error(`Unknown setup target "${part}". Valid targets: ${ALL_SETUP_TARGETS.join(', ')}`);
    }
    if (!seen.has(part)) {
      seen.add(part);
      unique.push(part as SetupTarget);
    }
  }
  return unique;
}

function markerExists(workspaceDir: string, relativePath: string): boolean {
  try {
    fs.lstatSync(path.join(workspaceDir, relativePath));
    return true;
  } catch {
    return false;
  }
}

export function detectWorkspaceTargets(workspaceDir: string): Set<SetupTarget> {
  const targets = new Set<SetupTarget>(['mcp', 'agents']);

  if (markerExists(workspaceDir, '.cursor') || markerExists(workspaceDir, '.cursorrules')) {
    targets.add('cursor');
  }
  if (markerExists(workspaceDir, '.vscode')) {
    targets.add('vscode');
  }
  if (
    markerExists(workspaceDir, 'CLAUDE.md') ||
    markerExists(workspaceDir, '.claude.json') ||
    markerExists(workspaceDir, '.claude')
  ) {
    targets.add('claude');
  }
  if (markerExists(workspaceDir, '.windsurfrules') || markerExists(workspaceDir, '.windsurf')) {
    targets.add('windsurf');
  }
  if (markerExists(workspaceDir, '.github')) {
    targets.add('copilot');
  }
  if (markerExists(workspaceDir, '.codex')) {
    targets.add('codex');
  }
  if (
    markerExists(workspaceDir, '.agents') ||
    markerExists(workspaceDir, '.antigravity') ||
    markerExists(workspaceDir, '.gemini')
  ) {
    targets.add('antigravity');
  }
  if (markerExists(workspaceDir, '.clinerules')) {
    targets.add('cline');
  }
  if (markerExists(workspaceDir, path.join('.gemini', 'settings.json'))) {
    targets.add('gemini-cli');
  }
  if (
    markerExists(workspaceDir, 'opencode.json') ||
    markerExists(workspaceDir, 'opencode.jsonc') ||
    markerExists(workspaceDir, '.opencode')
  ) {
    targets.add('opencode');
  }

  return targets;
}

export function resolveSetupTargets(
  workspaceDir: string,
  options: { targets?: ReadonlySet<SetupTarget> | SetupTarget[] | string; all?: boolean } = {}
): { targets: Set<SetupTarget>; explicit: boolean } {
  if (options.all === true) {
    return { targets: new Set<SetupTarget>(ALL_SETUP_TARGETS), explicit: true };
  }
  if (options.targets !== undefined) {
    if (typeof options.targets === 'string') {
      return { targets: new Set<SetupTarget>(parseSetupTargets(options.targets)), explicit: true };
    }
    return { targets: new Set<SetupTarget>(options.targets), explicit: true };
  }
  return { targets: detectWorkspaceTargets(workspaceDir), explicit: false };
}

export function mcpHostsForTargets(targets: ReadonlySet<SetupTarget>): McpHost[] {
  const hosts: McpHost[] = [];
  if (targets.has('cursor')) hosts.push('cursor');
  if (targets.has('mcp') || targets.has('claude')) hosts.push('claude');
  if (targets.has('vscode')) hosts.push('vscode');
  return hosts;
}
