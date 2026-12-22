/**
 * HyperSABMemory -- Direct MCP access for Cursor, Claude Code, and VS Code.
 * Merges a hypersabmemory server entry into native JSON or JSONC MCP config files without wiping other servers.
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { formatCliInvocation, formatNpxPackageSpec, getPackageVersion } from '../version.js';
import type { McpProfile } from '../mcp/toolSchemas.js';
import { checkContainedWorkspacePath } from './gitWorktree.js';
import { decodeStrictUtf8, hasJsoncSyntax, parseJsonc, upsertJsoncServerEntry } from './jsonc.js';
import { recordManagedFiles } from './managedFiles.js';

export type McpHost = 'cursor' | 'claude' | 'vscode';
export type McpLaunchMode = 'workspace' | 'installed' | 'online_npx';

export interface McpLaunch {
  command: string;
  args: string[];
  mode?: McpLaunchMode;
}

export interface ResolveMcpLaunchOptions {
  /** Whether to fall back to `npx -y hypersabmemory[@version] mcp` when no installed CLI entry is found (default: true). */
  allowOnlineFallback?: boolean;
  /** Override the package root holding `package.json` + `dist/cli/index.js`; pass `null` to skip self-package lookup. */
  packageRoot?: string | null;
  /** Override the Node executable path (default: `process.execPath`). */
  nodeExecutable?: string;
  /** Override the package version used when formatting `online_npx` fallback args. */
  packageVersion?: string;
  /** Optional MCP profile (`full` default, `relay` appends `--mcp-profile relay`). */
  mcpProfile?: McpProfile;
}

export interface McpConnectOptions {
  hosts?: McpHost[];
  packageVersion?: string;
  trackManagedFiles?: boolean;
  mcpProfile?: McpProfile;
}

export interface McpConnectResult {
  launch: McpLaunch;
  written: string[];
  newlyCreated?: string[];
  modified?: string[];
  hosts?: McpHost[];
}

export interface McpConfigInspection {
  file: string;
  key: 'mcpServers' | 'servers';
  exists: boolean;
  valid: boolean;
  hasHypersabmemory: boolean;
  isJsonc: boolean;
  error?: string;
  launch?: McpLaunch;
}

export const MCP_HOST_TARGETS: Array<{ host: McpHost; file: string; key: 'mcpServers' | 'servers' }> = [
  { host: 'cursor', file: '.cursor/mcp.json', key: 'mcpServers' },
  { host: 'claude', file: '.mcp.json', key: 'mcpServers' },
  { host: 'vscode', file: '.vscode/mcp.json', key: 'servers' }
];

function hostLabel(host: McpHost): string {
  switch (host) {
    case 'cursor':
      return 'Cursor (.cursor/mcp.json)';
    case 'claude':
      return 'Claude Code (.mcp.json)';
    case 'vscode':
      return 'VS Code (.vscode/mcp.json)';
    default: {
      const _exhaustive: never = host;
      return _exhaustive;
    }
  }
}

const DEFAULT_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function isEphemeralNpxCache(targetPath: string): boolean {
  return /(?:^|[\\/])_npx(?:[\\/]|$)/.test(targetPath);
}

function validatePackageCliEntry(packageRoot: string): string | null {
  try {
    const manifestPath = path.join(packageRoot, 'package.json');
    if (!fs.existsSync(manifestPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as { name?: unknown };
    if (!parsed || typeof parsed !== 'object' || parsed.name !== 'hypersabmemory') return null;

    const cliEntry = path.join(packageRoot, 'dist', 'cli', 'index.js');
    if (!fs.existsSync(cliEntry) || !fs.statSync(cliEntry).isFile()) return null;
    return path.resolve(cliEntry);
  } catch {
    return null;
  }
}

function readPackageVersion(packageRoot: string | null | undefined): string | null {
  if (!packageRoot) return null;
  try {
    const manifestPath = path.join(packageRoot, 'package.json');
    if (!fs.existsSync(manifestPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as { name?: unknown; version?: unknown };
    if (!parsed || typeof parsed !== 'object' || parsed.name !== 'hypersabmemory') return null;
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

export function resolveMcpLaunch(workspaceDir: string, options: ResolveMcpLaunchOptions = {}): McpLaunch {
  const nodeExecutable = options.nodeExecutable ?? process.execPath;
  const profileArgs = options.mcpProfile === 'relay' ? ['--mcp-profile', 'relay'] : [];

  if (validatePackageCliEntry(workspaceDir)) {
    return { command: 'node', args: ['dist/cli/index.js', 'mcp', ...profileArgs], mode: 'workspace' };
  }

  const consumerLocalEntry = validatePackageCliEntry(path.join(workspaceDir, 'node_modules', 'hypersabmemory'));
  if (consumerLocalEntry) {
    return { command: nodeExecutable, args: [consumerLocalEntry, 'mcp', ...profileArgs], mode: 'installed' };
  }

  const packageRoot = options.packageRoot === undefined ? DEFAULT_PACKAGE_ROOT : options.packageRoot;
  if (packageRoot && !isEphemeralNpxCache(packageRoot)) {
    const installedEntry = validatePackageCliEntry(packageRoot);
    if (installedEntry) {
      return { command: nodeExecutable, args: [installedEntry, 'mcp', ...profileArgs], mode: 'installed' };
    }
  }

  if (options.allowOnlineFallback === false) {
    throw new Error(
      'Unable to locate an installed hypersabmemory CLI entry point for offline MCP launch. ' +
      'Install hypersabmemory in this project (`npm install --save-dev hypersabmemory`) or run `setup` from an installed package.'
    );
  }

  const resolvedVersion = options.packageVersion ?? readPackageVersion(packageRoot) ?? getPackageVersion();
  const pkgSpec = formatNpxPackageSpec(resolvedVersion);

  if (process.platform === 'win32') {
    return { command: 'cmd', args: ['/c', 'npx', '-y', pkgSpec, 'mcp', ...profileArgs], mode: 'online_npx' };
  }
  return { command: 'npx', args: ['-y', pkgSpec, 'mcp', ...profileArgs], mode: 'online_npx' };
}

export function inspectMcpConfigFile(
  workspaceDir: string,
  relativePath: string,
  key: 'mcpServers' | 'servers'
): McpConfigInspection {
  const check = checkContainedWorkspacePath(workspaceDir, relativePath, 'file');
  if (!check.ok) {
    return {
      file: relativePath,
      key,
      exists: check.exists,
      valid: false,
      hasHypersabmemory: false,
      isJsonc: false,
      error: check.reason
    };
  }
  if (!check.exists) {
    return { file: relativePath, key, exists: false, valid: true, hasHypersabmemory: false, isJsonc: false };
  }
  const abs = check.absPath;
  try {
    const raw = fs.readFileSync(abs, 'utf-8');
    const isJsonc = hasJsoncSyntax(raw);
    const parsed: unknown = parseJsonc(raw);
    if (!isConfigObject(parsed)) {
      return { file: relativePath, key, exists: true, valid: false, hasHypersabmemory: false, isJsonc, error: 'expected a JSON object' };
    }
    const bucket = parsed[key];
    if (bucket !== undefined && !isConfigObject(bucket)) {
      return { file: relativePath, key, exists: true, valid: false, hasHypersabmemory: false, isJsonc, error: `${key} must be a JSON object` };
    }
    const entry = isConfigObject(bucket) ? bucket.hypersabmemory : undefined;
    if (entry !== undefined && isConfigObject(entry) && typeof entry.command === 'string' && Array.isArray(entry.args)) {
      return {
        file: relativePath,
        key,
        exists: true,
        valid: true,
        hasHypersabmemory: true,
        isJsonc,
        launch: { command: entry.command, args: entry.args.map(String) }
      };
    }
    return {
      file: relativePath,
      key,
      exists: true,
      valid: true,
      hasHypersabmemory: entry !== undefined,
      isJsonc
    };
  } catch (error) {
    return {
      file: relativePath,
      key,
      exists: true,
      valid: false,
      hasHypersabmemory: false,
      isJsonc: false,
      error: error instanceof SyntaxError
        ? (/duplicate key/i.test(error.message) ? error.message : 'invalid JSON/JSONC')
        : ((error as NodeJS.ErrnoException).code ?? (error as Error).message)
    };
  }
}

export const MCP_TOOL_FLOW = [
  'hypersabmemory_get_context',
  'hypersabmemory_remember',
  'hypersabmemory_query',
  'hypersabmemory_query_evidence',
  'hypersabmemory_forget',
  'hypersabmemory_context_block',
  'hypersabmemory_inject_adapters',
  'hypersabmemory_checkpoint',
  'hypersabmemory_scope_sources',
  'hypersabmemory_task_create',
  'hypersabmemory_task_claim',
  'hypersabmemory_task_checkpoint',
  'hypersabmemory_task_context',
  'hypersabmemory_task_grounded_query',
  'hypersabmemory_broadcast',
  'hypersabmemory_claim_task',
  'hypersabmemory_sync_swarm'
];

export interface PlannedMcpConfig {
  rel: string;
  abs: string;
  host: McpHost;
  content: string;
  original?: Buffer;
  mode?: number;
}

export class McpAccessEngine {
  private workspaceDir: string;

  constructor(workspaceDir: string = process.cwd()) {
    this.workspaceDir = workspaceDir;
  }

  public planConfigs(options: McpConnectOptions = {}): {
    launch: McpLaunch;
    hosts: McpHost[];
    configs: PlannedMcpConfig[];
  } {
    const launch = resolveMcpLaunch(
      this.workspaceDir,
      {
        ...(options.packageVersion ? { packageVersion: options.packageVersion } : {}),
        ...(options.mcpProfile ? { mcpProfile: options.mcpProfile } : {})
      }
    );
    const selectedTargets = options.hosts
      ? MCP_HOST_TARGETS.filter((target) => options.hosts!.includes(target.host))
      : MCP_HOST_TARGETS;
    if (selectedTargets.length === 0) {
      return { launch, hosts: [], configs: [] };
    }
    const configs = selectedTargets.map((target) => ({
      ...this.planConfig(
        target.file,
        target.key,
        launch,
        target.host === 'vscode' ? { type: 'stdio' } : {}
      ),
      host: target.host
    }));
    return {
      launch,
      hosts: selectedTargets.map((target) => target.host),
      configs
    };
  }

  public connect(options: McpConnectOptions = {}): McpConnectResult {
    const { launch, hosts, configs } = this.planConfigs(options);
    if (configs.length === 0) {
      return { launch, written: [], newlyCreated: [], modified: [], hosts: [] };
    }
    const staging = fs.mkdtempSync(path.join(this.workspaceDir, '.hypersabmemory-mcp-'));
    const createdDirs: string[] = [];
    const written: typeof configs = [];
    let recoveryRequired = false;
    try {
      for (const [index, { content, original, mode }] of configs.entries()) {
        fs.writeFileSync(path.join(staging, index + '.next'), content, { mode });
        if (original) fs.writeFileSync(path.join(staging, index + '.original'), original, { mode });
      }
      for (const [index, config] of configs.entries()) {
        const dir = path.dirname(config.abs);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir);
          createdDirs.push(dir);
        }
        fs.renameSync(path.join(staging, index + '.next'), config.abs);
        written.push(config);
      }
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (let index = written.length - 1; index >= 0; index--) {
        const { abs, original } = written[index];
        try {
          if (original) fs.renameSync(path.join(staging, index + '.original'), abs);
          else fs.unlinkSync(abs);
        } catch (failure) {
          rollbackErrors.push(failure);
        }
      }
      for (const dir of createdDirs.reverse()) {
        try { fs.rmdirSync(dir); } catch (failure) { rollbackErrors.push(failure); }
      }
      recoveryRequired = rollbackErrors.length > 0;
      if (recoveryRequired) {
        throw new AggregateError([error, ...rollbackErrors], 'MCP configuration rollback failed. Recovery files: ' + staging);
      }
      throw error;
    } finally {
      if (!recoveryRequired) fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5 });
    }

    const newlyCreated = written.filter((config) => config.original === undefined).map((config) => config.rel);
    const modified = written.filter((config) => config.original !== undefined).map((config) => config.rel);
    if (options.trackManagedFiles !== false) {
      recordManagedFiles(this.workspaceDir, { created: newlyCreated, modified }, { createStoreDir: true });
    }

    return {
      launch,
      written: written.map((config) => config.abs),
      newlyCreated,
      modified,
      hosts
    };
  }

  public describeFlow(result: McpConnectResult): string {
    const tools = MCP_TOOL_FLOW.map((name) => `  - ${name}`).join('\n');
    const hosts = (result.hosts && result.hosts.length > 0
      ? result.hosts
      : MCP_HOST_TARGETS.map((target) => target.host)
    )
      .map((host) => `  - ${hostLabel(host)}`)
      .join('\n');
    const cli = formatCliInvocation();
    const launchLabel =
      result.launch.mode === 'online_npx'
        ? 'Launch (online npx fallback -- requires npm registry or local npx cache)'
        : 'Launch (offline local)';
    return `Direct access is wired. Reload the IDE (or run \`${cli} doctor\` to verify), then use these tools:

${tools}

Hosts:
${hosts}

${launchLabel}: ${result.launch.command} ${result.launch.args.join(' ')}`;
  }

  private planConfig(
    relativePath: string,
    key: 'mcpServers' | 'servers',
    launch: McpLaunch,
    extra: Record<string, string> = {}
  ): { rel: string; abs: string; content: string; original?: Buffer; mode?: number } {
    const entryValue = { command: launch.command, args: launch.args, ...extra };
    let original: Buffer | undefined;
    let mode: number | undefined;
    let baseText = '{}';
    try {
      const check = checkContainedWorkspacePath(this.workspaceDir, relativePath, 'file');
      if (!check.ok) {
        throw new Error(check.reason);
      }
      const abs = check.absPath;
      if (check.exists) {
        const stat = fs.lstatSync(abs);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
          throw new Error('target must be a regular single-link file');
        }
        mode = stat.mode & 0o777;
        original = fs.readFileSync(abs);
        baseText = decodeStrictUtf8(original);
      }
      const content = upsertJsoncServerEntry(baseText, key, 'hypersabmemory', entryValue);
      return { rel: relativePath.replace(/\\/g, '/'), abs, content, original, mode };
    } catch (error) {
      const detail = error instanceof SyntaxError
        ? (/duplicate key/i.test(error.message) ? error.message : 'invalid JSON/JSONC')
        : (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      throw new Error('Cannot merge MCP configuration ' + relativePath + ': ' + detail);
    }
  }
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
