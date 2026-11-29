import fsDefault from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { McpAccessEngine, resolveMcpLaunch } from '../src/harness/mcpAccess.js';
import { removeTestDirs } from './testUtils.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'hm-mcp-access-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakePackage(root: string, name = 'hypersabmemory', body = 'console.log("ok");\n'): string {
  fs.mkdirSync(path.join(root, 'dist', 'cli'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version: '1.4.1' }));
  const entry = path.join(root, 'dist', 'cli', 'index.js');
  fs.writeFileSync(entry, body);
  return path.resolve(entry);
}

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', descriptor as PropertyDescriptor);
  }
}

afterEach(() => {
  removeTestDirs(tempDirs);
});

describe('HyperSABMemory — offline MCP launch resolution', () => {
  it('prefers validated local workspace dist/cli/index.js inside the hypersabmemory repository', () => {
    const repo = makeTempDir('hm-repo-');
    makeFakePackage(repo, 'hypersabmemory');

    const launch = resolveMcpLaunch(repo);
    expect(launch).toEqual({
      command: 'node',
      args: ['dist/cli/index.js', 'mcp'],
      mode: 'workspace'
    });
  });

  it('ignores an unrelated dist/cli/index.js in an independent consumer workspace', () => {
    const root = makeTempDir('hm-unrelated-');
    const consumer = path.join(root, 'consumer project');
    fs.mkdirSync(consumer, { recursive: true });
    makeFakePackage(consumer, 'unrelated-user-app');

    expect(() => resolveMcpLaunch(consumer, { packageRoot: null, allowOnlineFallback: false })).toThrow(
      /offline MCP launch/i
    );
    const fallback = resolveMcpLaunch(consumer, { packageRoot: null, allowOnlineFallback: true });
    expect(fallback.args).not.toContain('dist/cli/index.js');
    expect(fallback.mode).toBe('online_npx');
  });

  it('throws an actionable error when allowOnlineFallback is false and no installed package exists', () => {
    const consumer = makeTempDir('hm-missing-pkg-');
    makeFakePackage(consumer, 'unrelated-consumer');

    expect(() => resolveMcpLaunch(consumer, { packageRoot: null, allowOnlineFallback: false })).toThrow(
      /offline MCP launch/i
    );
  });

  it('uses consumer node_modules/hypersabmemory entry without falling back to npx', () => {
    const consumer = makeTempDir('hm-local-nm-');
    const installedEntry = makeFakePackage(path.join(consumer, 'node_modules', 'hypersabmemory'), 'hypersabmemory');

    const launch = resolveMcpLaunch(consumer, { packageRoot: null });
    expect(launch).toEqual({
      command: process.execPath,
      args: [installedEntry, 'mcp'],
      mode: 'installed'
    });
  });

  it('resolves the validated installed packageRoot including paths with spaces and spawns with shell:false', () => {
    const root = makeTempDir('hm-spaced-');
    const consumer = path.join(root, 'my consumer repo');
    const pkgRoot = path.join(root, 'global prefix', 'node_modules', 'hypersabmemory');
    fs.mkdirSync(consumer, { recursive: true });
    const entryScript = [
      "if (process.argv[2] !== 'mcp') process.exit(2);",
      "let buf = '';",
      "process.stdin.on('data', (d) => {",
      "  buf += d.toString('utf8');",
      "  if (buf.includes('\\n')) {",
      "    process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');",
      '    process.exit(0);',
      '  }',
      '});'
    ].join('\n');
    const installedEntry = makeFakePackage(pkgRoot, 'hypersabmemory', entryScript);

    const launch = resolveMcpLaunch(consumer, { packageRoot: pkgRoot });
    expect(launch).toEqual({
      command: process.execPath,
      args: [installedEntry, 'mcp'],
      mode: 'installed'
    });

    const spawned = spawnSync(launch.command, launch.args, {
      cwd: consumer,
      shell: false,
      encoding: 'utf8',
      input: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
      timeout: 5000
    });
    expect(spawned.status).toBe(0);
    expect(JSON.parse(spawned.stdout.trim())).toEqual({ argv: ['mcp'] });
  });

  it('treats ephemeral _npx cache paths as online fallback and labels describeFlow explicitly', () => {
    const root = makeTempDir('hm-npx-cache-');
    const consumer = path.join(root, 'consumer');
    const npxCachePkg = path.join(root, '_npx', 'hash123', 'node_modules', 'hypersabmemory');
    fs.mkdirSync(consumer, { recursive: true });
    makeFakePackage(npxCachePkg, 'hypersabmemory');

    const access = new McpAccessEngine(consumer);
    withPlatform('linux', () => {
      const launch = resolveMcpLaunch(consumer, { packageRoot: npxCachePkg });
      expect(launch).toEqual({
        command: 'npx',
        args: ['-y', 'hypersabmemory', 'mcp'],
        mode: 'online_npx'
      });
      const flow = access.describeFlow({ launch, written: [] });
      expect(flow).toMatch(/online npx fallback/i);
    });

    withPlatform('win32', () => {
      const launch = resolveMcpLaunch(consumer, { packageRoot: npxCachePkg });
      expect(launch).toEqual({
        command: 'cmd',
        args: ['/c', 'npx', '-y', 'hypersabmemory', 'mcp'],
        mode: 'online_npx'
      });
    });
  });

  it('connect() persists command/args without leaking internal mode metadata', () => {
    const root = makeTempDir('hm-connect-clean-');
    const consumer = path.join(root, 'consumer space');
    fs.mkdirSync(consumer, { recursive: true });
    const installedEntry = makeFakePackage(path.join(consumer, 'node_modules', 'hypersabmemory'), 'hypersabmemory');
    fs.writeFileSync(
      path.join(consumer, '.mcp.json'),
      JSON.stringify({ mcpServers: { keepme: { command: 'node', args: ['keep.js'] } } })
    );

    const access = new McpAccessEngine(consumer);
    const result = access.connect();
    expect(result.launch.mode).toBe('installed');

    const claude = JSON.parse(fs.readFileSync(path.join(consumer, '.mcp.json'), 'utf8'));
    expect(claude.mcpServers.keepme).toEqual({ command: 'node', args: ['keep.js'] });
    expect(claude.mcpServers.hypersabmemory).toEqual({
      command: process.execPath,
      args: [installedEntry, 'mcp']
    });
    expect(claude.mcpServers.hypersabmemory).not.toHaveProperty('mode');

    const vscode = JSON.parse(fs.readFileSync(path.join(consumer, '.vscode', 'mcp.json'), 'utf8'));
    expect(vscode.servers.hypersabmemory).toEqual({
      command: process.execPath,
      args: [installedEntry, 'mcp'],
      type: 'stdio'
    });
    expect(access.describeFlow(result)).toMatch(/offline local/i);
  });
});

it('preserves all MCP configurations when one existing configuration cannot be safely merged', () => {
  const consumer = makeTempDir();
  const cursor = path.join(consumer, '.cursor', 'mcp.json');
  const claude = path.join(consumer, '.mcp.json');
  fs.mkdirSync(path.dirname(cursor));
  const original = '{ "mcpServers": { "custom": { "command": "custom" } } }\n';
  fs.writeFileSync(cursor, original);
  for (const incompatible of ['{"mcpServers":', 'null', '{"mcpServers":[]}']) {
    fs.writeFileSync(claude, incompatible);
    expect(() => new McpAccessEngine(consumer).connect()).toThrow(/\.mcp\.json/);
    expect(fs.readFileSync(cursor, 'utf8')).toBe(original);
    expect(fs.readFileSync(claude, 'utf8')).toBe(incompatible);
  }
  fs.writeFileSync(claude, original);
  expect(new McpAccessEngine(consumer).connect().written).toHaveLength(3);
  expect(JSON.parse(fs.readFileSync(claude, 'utf8')).mcpServers.custom).toEqual({ command: 'custom' });
});

it('rolls back earlier MCP file replacements and removes new directories after a late write failure', () => {
  const consumer = makeTempDir();
  const cursor = path.join(consumer, '.cursor', 'mcp.json');
  const claude = path.join(consumer, '.mcp.json');
  fs.mkdirSync(path.dirname(cursor));
  const original = Buffer.from('\uFEFF{ "mcpServers": { "custom": { "command": "custom" } } }\r\n');
  fs.writeFileSync(cursor, original);
  const rename = fsDefault.renameSync;
  const spy = vi.spyOn(fsDefault, 'renameSync').mockImplementation((from, to) => {
    if (path.basename(String(from)) === '2.next') throw new Error('injected final configuration write failure');
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    expect(() => new McpAccessEngine(consumer).connect()).toThrow('injected final configuration write failure');
    expect(spy).toHaveBeenCalledTimes(4);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
  expect(fs.readFileSync(cursor)).toEqual(original);
  expect(fs.existsSync(claude)).toBe(false);
  expect(fs.readdirSync(consumer).sort()).toEqual(['.cursor']);
  expect(new McpAccessEngine(consumer).connect().written).toHaveLength(3);
});

it('merges into JSONC MCP configurations while preserving comments, trailing commas, and sibling servers', () => {
  const consumer = makeTempDir('hm-jsonc-mcp-');
  const vscodePath = path.join(consumer, '.vscode', 'mcp.json');
  fs.mkdirSync(path.dirname(vscodePath), { recursive: true });
  const initialJsonc = [
    '{',
    '  // Team VS Code MCP servers',
    '  "servers": {',
    '    /* keep peer server */',
    '    "github": {',
    '      "type": "stdio",',
    '      "command": "npx",',
    '      "args": ["-y", "@modelcontextprotocol/server-github"],',
    '    },',
    '  },',
    '}',
    ''
  ].join('\n');
  fs.writeFileSync(vscodePath, initialJsonc, 'utf8');

  const result = new McpAccessEngine(consumer).connect();
  expect(result.written).toContain(vscodePath);
  const after = fs.readFileSync(vscodePath, 'utf8');
  expect(after).toContain('// Team VS Code MCP servers');
  expect(after).toContain('/* keep peer server */');

  // Repeated connect updates idempotently and preserves comments
  expect(new McpAccessEngine(consumer).connect().written).toContain(vscodePath);
  const afterRepeat = fs.readFileSync(vscodePath, 'utf8');
  expect(afterRepeat).toContain('// Team VS Code MCP servers');
  expect(afterRepeat.match(/"hypersabmemory"/g)?.length).toBe(1);
});

it('preserves VS Code inputs alongside servers and rolls back atomically on duplicate-key config error', () => {
  const consumer = makeTempDir('hm-vscode-inputs-');
  const cursorPath = path.join(consumer, '.cursor', 'mcp.json');
  const claudePath = path.join(consumer, '.mcp.json');
  const vscodePath = path.join(consumer, '.vscode', 'mcp.json');
  fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
  fs.mkdirSync(path.dirname(vscodePath), { recursive: true });

  const cursorInitial = '{ "mcpServers": { "other": { "command": "node", "args": ["other.js"] } } }\n';
  fs.writeFileSync(cursorPath, cursorInitial, 'utf8');
  fs.writeFileSync(
    vscodePath,
    '{\n  // broken duplicate key\n  "servers": {\n    "hypersabmemory": { "command": "a" },\n    "hypersabmemory": { "command": "b" }\n  }\n}\n',
    'utf8'
  );

  expect(() => new McpAccessEngine(consumer).connect()).toThrow(/Duplicate key "hypersabmemory"/);
  expect(fs.readFileSync(cursorPath, 'utf8')).toBe(cursorInitial);
  expect(fs.existsSync(claudePath)).toBe(false);
  expect(fs.readdirSync(consumer).filter((name) => name.startsWith('.hypersabmemory-mcp-'))).toEqual([]);

  const validVscode = [
    '{',
    '  // keep team inputs',
    '  "inputs": [{ "id": "apiKey", "type": "promptString", "password": true }],',
    '  "servers": {',
    '    "github": { "type": "stdio", "command": "npx", "args": ["-y", "gh"] },',
    '  },',
    '}',
    ''
  ].join('\n');
  fs.writeFileSync(vscodePath, validVscode, 'utf8');
  new McpAccessEngine(consumer).connect();

  const vscodeText = fs.readFileSync(vscodePath, 'utf8');
  expect(vscodeText).toContain('// keep team inputs');
  expect(vscodeText).toContain('"apiKey"');
  const claudeConfig = JSON.parse(fs.readFileSync(claudePath, 'utf8')) as { mcpServers: Record<string, Record<string, unknown>> };
  expect(claudeConfig.mcpServers.hypersabmemory.type).toBeUndefined();
});

it('preserves caller workspace root aliases (symlinks/junctions/short names) in written MCP paths', () => {
  const base = makeTempDir('hm-ws-alias-');
  const realDir = path.join(base, 'real-consumer');
  const aliasDir = path.join(base, 'alias-consumer');
  fs.mkdirSync(realDir, { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    fs.symlinkSync(realDir, aliasDir, linkType);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
    throw err;
  }

  const res = new McpAccessEngine(aliasDir).connect();
  expect(res.written).toContain(path.join(aliasDir, '.vscode', 'mcp.json'));
});
