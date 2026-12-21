import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'fs';
import { removeTestDirs } from './testUtils.js';
import * as os from 'os';
import * as path from 'path';
import { removeInjection } from '../src/cli/removeCommand.js';
import { canonicalPath } from '../src/harness/gitWorktree.js';
import { UniversalAdaptersEngine } from '../src/harness/universalAdapters.js';
import { McpAccessEngine } from '../src/harness/mcpAccess.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';

const dirs: string[] = [];

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-remove-'));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  dir: string;
  agentsMd: string;
  cursorMcp: string;
}

function seedFixtureWorkspace(): Fixture {
  const dir = tmpDir();

  const agentsMd = path.join(dir, 'AGENTS.md');
  fs.writeFileSync(agentsMd, '# My Project\n\nCustom agent rules live here.\n');

  const cursorDir = path.join(dir, '.cursor');
  fs.mkdirSync(cursorDir, { recursive: true });
  const cursorMcp = path.join(cursorDir, 'mcp.json');
  fs.writeFileSync(
    cursorMcp,
    `${JSON.stringify({ mcpServers: { 'other-server': { command: 'uvx', args: ['some-server'] } } }, null, 2)}\n`
  );

  const memory = new TemporalMemoryEngine(dir);
  memory.remember('architecture', 'Remove fixture fact about the store');

  const adapters = new UniversalAdaptersEngine(dir);
  adapters.syncAllAdapters({ contextBlock: memory.getContextBlock(), all: true });

  const access = new McpAccessEngine(dir);
  access.connect();

  // Simulate user text written outside/below the injected marker block after setup.
  fs.appendFileSync(agentsMd, '\nUser footnote added after setup.\n');

  return { dir, agentsMd, cursorMcp };
}

afterEach(() => {
  removeTestDirs(dirs);
});

describe('HyperSABMemory — remove command (H1)', () => {
  it('strips injected sections but preserves user text outside the markers', () => {
    const fixture = seedFixtureWorkspace();

    const result = removeInjection(fixture.dir);

    const agentsContent = fs.readFileSync(fixture.agentsMd, 'utf-8');
    expect(agentsContent).toContain('# My Project');
    expect(agentsContent).toContain('Custom agent rules live here.');
    expect(agentsContent).toContain('User footnote added after setup.');
    expect(agentsContent).not.toContain('HYPERSABMEMORY:START');
    expect(agentsContent).not.toContain('HYPERSABMEMORY:END');
    expect(agentsContent).not.toContain('HyperSABMemory AI Agent Harness Protocol');

    expect(result.cleanedFiles.some((f) => f.endsWith('AGENTS.md'))).toBe(true);
  });

  it('keeps other MCP servers while dropping the hypersabmemory entries', () => {
    const fixture = seedFixtureWorkspace();

    removeInjection(fixture.dir);

    const cursorConfig = JSON.parse(fs.readFileSync(fixture.cursorMcp, 'utf-8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(cursorConfig.mcpServers['other-server']).toEqual({ command: 'uvx', args: ['some-server'] });
    expect(cursorConfig.mcpServers.hypersabmemory).toBeUndefined();

    for (const rel of ['.mcp.json', path.join('.vscode', 'mcp.json')]) {
      expect(fs.existsSync(path.join(fixture.dir, rel))).toBe(false);
    }
  });

  it('removes generated adapter files while preserving .hypersabmemory data by default, and deletes it on explicit purgeData', () => {
    const fixture = seedFixtureWorkspace();

    const preserved = removeInjection(fixture.dir);
    expect(preserved.storeRemoved).toBe(false);
    expect(preserved.dataPreserved).toBe(true);
    expect(fs.existsSync(path.join(fixture.dir, '.hypersabmemory'))).toBe(true);
    expect(fs.existsSync(path.join(fixture.dir, '.cursor', 'rules', 'hypersabmemory.mdc'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.dir, 'AGENTS.md'))).toBe(true);

    const purged = removeInjection(fixture.dir, { purgeData: true });
    expect(purged.storeRemoved).toBe(true);
    expect(fs.existsSync(path.join(fixture.dir, '.hypersabmemory'))).toBe(false);
  });

  it('is a safe no-op on an empty workspace without injected files', () => {
    const dir = tmpDir();

    expect(() => removeInjection(dir)).not.toThrow();
    expect(fs.existsSync(path.join(dir, '.hypersabmemory'))).toBe(false);
  });

  it('cleans the injected instructions field out of .claude.json', () => {
    const fixture = seedFixtureWorkspace();
    const claudeJson = path.join(fixture.dir, '.claude.json');
    const existing = JSON.parse(fs.readFileSync(claudeJson, 'utf-8')) as Record<string, unknown>;
    existing.keepKey = 'user-value';
    fs.writeFileSync(claudeJson, `${JSON.stringify(existing, null, 2)}\n`, 'utf-8');

    removeInjection(fixture.dir);

    const payload = JSON.parse(fs.readFileSync(claudeJson, 'utf-8')) as { keepKey?: string; instructions?: string };
    expect(payload.keepKey).toBe('user-value');
    expect(payload.instructions === undefined || !payload.instructions.includes('HYPERSABMEMORY:START')).toBe(true);
  });

  it('removes empty generated untracked rule files and preserves JSONC comments in MCP configs', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.vscode', 'mcp.json'),
      `{\n  // Keep this comment\n  "servers": {\n    "other": { "command": "npx", "args": ["other"], },\n  },\n}\n`,
      'utf8'
    );

    const memory = new TemporalMemoryEngine(dir);
    memory.remember('architecture', 'Clean uninstall check');
    new UniversalAdaptersEngine(dir).syncAllAdapters({ contextBlock: memory.getContextBlock(), all: true });
    new McpAccessEngine(dir).connect();

    const result = removeInjection(dir);
    expect(fs.existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.windsurfrules'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.agents', 'skills', 'hypersabmemory', 'SKILL.md'))).toBe(false);
    expect(result.removedFiles.some((f) => f.endsWith('CLAUDE.md'))).toBe(true);

    const vscodeAfter = fs.readFileSync(path.join(dir, '.vscode', 'mcp.json'), 'utf8');
    expect(vscodeAfter).toContain('// Keep this comment');
    expect(vscodeAfter).not.toContain('hypersabmemory');
    expect(vscodeAfter).toContain('"other"');
  });

  it('never deletes pre-existing empty untracked user files and keeps setup/remove idempotent', async () => {
    const dir = tmpDir();
    const { OneShotSetupEngine } = await import('../src/cli/oneShotSetup.js');

    // Pre-existing 0-byte untracked user files + VS Code JSONC with inputs
    const emptyAgents = path.join(dir, 'AGENTS.md');
    const emptyClaude = path.join(dir, 'CLAUDE.md');
    fs.writeFileSync(emptyAgents, '', 'utf8');
    fs.writeFileSync(emptyClaude, '', 'utf8');
    fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
    const initialVscode = [
      '{',
      '  // Team config',
      '  "inputs": [{ "id": "token", "type": "promptString" }],',
      '  "servers": {',
      '    "peer": { "type": "stdio", "command": "node", "args": ["peer.js"], },',
      '  },',
      '}',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(dir, '.vscode', 'mcp.json'), initialVscode, 'utf8');

    // Repeated setup -> setup -> remove -> remove -> setup -> remove
    expect((await new OneShotSetupEngine(dir).executeSetup({ all: true })).success).toBe(true);
    expect((await new OneShotSetupEngine(dir).executeSetup({ all: true })).success).toBe(true);

    const firstRemove = removeInjection(dir);
    expect(fs.existsSync(emptyAgents)).toBe(true);
    expect(fs.existsSync(emptyClaude)).toBe(true);
    expect(fs.readFileSync(emptyAgents, 'utf8')).toBe('');
    expect(fs.readFileSync(emptyClaude, 'utf8')).toBe('');
    // Generated files that did not exist before setup ARE removed
    expect(fs.existsSync(path.join(dir, '.windsurfrules'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.agents', 'skills', 'hypersabmemory', 'SKILL.md'))).toBe(false);
    expect(firstRemove.removedFiles.some((f) => f.endsWith('.windsurfrules'))).toBe(true);

    const vscodeMid = fs.readFileSync(path.join(dir, '.vscode', 'mcp.json'), 'utf8');
    expect(vscodeMid).toContain('// Team config');
    expect(vscodeMid).toContain('"token"');
    expect(vscodeMid).not.toContain('hypersabmemory');

    // Second remove is an idempotent no-op
    const secondRemove = removeInjection(dir);
    expect(secondRemove.cleanedFiles).toEqual([]);
    expect(secondRemove.removedFiles).toEqual([]);
    expect(secondRemove.storeRemoved).toBe(false);

    // Second full cycle continues to preserve pre-existing empty files
    expect((await new OneShotSetupEngine(dir).executeSetup({ all: true })).success).toBe(true);
    removeInjection(dir);
    expect(fs.existsSync(emptyAgents)).toBe(true);
    expect(fs.existsSync(emptyClaude)).toBe(true);
    expect(fs.readFileSync(emptyAgents, 'utf8')).toBe('');
    expect(fs.readFileSync(emptyClaude, 'utf8')).toBe('');
  });

  it('skips symlinked MCP config targets without following links', () => {
    const dir = tmpDir();
    const externalTarget = path.join(dir, 'outside-mcp.json');
    const originalTargetBody = JSON.stringify({
      mcpServers: { hypersabmemory: { command: 'node', args: ['mcp'] } }
    });
    fs.writeFileSync(externalTarget, originalTargetBody, 'utf8');

    const linkPath = path.join(dir, '.mcp.json');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(externalTarget, linkPath, 'file');
      symlinkCreated = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    }
    if (!symlinkCreated) return;

    const removeRes = removeInjection(dir);
    expect(removeRes.errors.some((e) => e.file === '.mcp.json')).toBe(true);
    expect(fs.readFileSync(externalTarget, 'utf8')).toBe(originalTargetBody);
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
  });

  it('preserves user edits made to .cursor/rules/hypersabmemory.mdc and reports conflict without stripping on remove', async () => {
    const dir = tmpDir();
    const { OneShotSetupEngine } = await import('../src/cli/oneShotSetup.js');

    expect((await new OneShotSetupEngine(dir).executeSetup({ targets: ['cursor'] })).success).toBe(true);
    const cursorRule = path.join(dir, '.cursor', 'rules', 'hypersabmemory.mdc');
    expect(fs.existsSync(cursorRule)).toBe(true);
    const initialBody = fs.readFileSync(cursorRule, 'utf8');
    expect(initialBody).toContain('Periodic auto-checkpoints are off by default');
    expect(initialBody).not.toContain('auto-checkpointed every 3-5m');

    // Append user-authored rules after generation
    fs.appendFileSync(cursorRule, '\n# User Custom Cursor Rule\nAlways run strict typechecks.\n', 'utf8');
    const repeat = await new OneShotSetupEngine(dir).executeSetup({ targets: ['cursor'] });
    expect(repeat.success).toBe(false);
    expect(repeat.conflicts?.some((c) => c.relativePath === '.cursor/rules/hypersabmemory.mdc')).toBe(true);
    const afterReSetup = fs.readFileSync(cursorRule, 'utf8');
    expect(afterReSetup).toContain('# User Custom Cursor Rule');
    expect(afterReSetup).toContain('Always run strict typechecks.');

    const res = removeInjection(dir);
    expect(res.incomplete).toBe(true);
    expect(res.conflicts?.some((c) => c.file === '.cursor/rules/hypersabmemory.mdc')).toBe(true);
    expect(fs.existsSync(cursorRule)).toBe(true);
    const afterRemove = fs.readFileSync(cursorRule, 'utf8');
    expect(afterRemove).toContain('# User Custom Cursor Rule');
    expect(afterRemove).toContain('Always run strict typechecks.');
    expect(afterRemove).toContain('HYPERSABMEMORY:START');
  });

  it('preserves pre-existing markerless user .cursor/rules/hypersabmemory.mdc across setup and remove', async () => {
    const dir = tmpDir();
    const { OneShotSetupEngine } = await import('../src/cli/oneShotSetup.js');
    const cursorRule = path.join(dir, '.cursor', 'rules', 'hypersabmemory.mdc');
    fs.mkdirSync(path.dirname(cursorRule), { recursive: true });
    fs.writeFileSync(cursorRule, '---\ndescription: My team Cursor rules\n---\nKeep formatting consistent.\n', 'utf8');

    expect((await new OneShotSetupEngine(dir).executeSetup()).success).toBe(true);
    expect(fs.readFileSync(cursorRule, 'utf8')).toContain('Keep formatting consistent.');

    const res = removeInjection(dir);
    expect(res.errors).toEqual([]);
    expect(fs.existsSync(cursorRule)).toBe(true);
    const afterRemove = fs.readFileSync(cursorRule, 'utf8');
    expect(afterRemove).toContain('Keep formatting consistent.');
    expect(afterRemove).not.toContain('HYPERSABMEMORY:START');
  });

  it('rejects symlinked or junctioned parent directories during setup and remove without mutating external files', async () => {
    const parentRoot = tmpDir();
    const workspace = path.join(parentRoot, 'workspace');
    const outside = path.join(parentRoot, 'outside');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(path.join(outside, 'rules'), { recursive: true });

    const externalMcp = path.join(outside, 'mcp.json');
    const externalMcpBody = JSON.stringify({ mcpServers: { hypersabmemory: { command: 'node', args: ['mcp'] } } });
    fs.writeFileSync(externalMcp, externalMcpBody, 'utf8');

    const externalRule = path.join(outside, 'rules', 'hypersabmemory.mdc');
    const externalRuleBody = '<!-- HYPERSABMEMORY:START -->\nExternal rule\n<!-- HYPERSABMEMORY:END -->\n';
    fs.writeFileSync(externalRule, externalRuleBody, 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      fs.symlinkSync(outside, path.join(workspace, '.cursor'), linkType);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }

    expect(() => new UniversalAdaptersEngine(workspace).syncAllAdapters()).toThrow(/symbolic link or junction/i);
    expect(() => new McpAccessEngine(workspace).connect()).toThrow(/symbolic link or junction/i);

    const removed = removeInjection(workspace);
    expect(removed.errors.some((e) => e.file === '.cursor/mcp.json')).toBe(true);
    expect(removed.errors.some((e) => e.file === '.cursor/rules/hypersabmemory.mdc')).toBe(true);
    expect(fs.readFileSync(externalMcp, 'utf8')).toBe(externalMcpBody);
    expect(fs.readFileSync(externalRule, 'utf8')).toBe(externalRuleBody);
  });

  it('reports cleanup failures accurately and sets non-zero CLI exit code when configs cannot be parsed', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.vscode', 'mcp.json'), '{ "servers": corrupt ', 'utf8');
    fs.writeFileSync(path.join(dir, '.claude.json'), '{ invalid json', 'utf8');

    const res = removeInjection(dir);
    expect(res.errors.map((e) => e.file).sort()).toEqual(['.claude.json', '.vscode/mcp.json']);

    const cli = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
    let exitStatus = 0;
    let output = '';
    try {
      execFileSync(process.execPath, [cli, 'remove'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      const failed = err as { status?: number; stdout?: string; stderr?: string };
      exitStatus = failed.status ?? 1;
      output = `${failed.stdout ?? ''}\n${failed.stderr ?? ''}`;
    }
    expect(exitStatus).toBe(1);
    expect(output).toContain('.vscode/mcp.json');
    expect(output).toContain('.claude.json');
  });

  it('P1 regression: zero-tax CLI setup emits no cold startup commands, no unsolicited context header, and does not report inert targets as configured', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gemini', 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'opencode.json'), '{}\n', 'utf8');

    const stateDir = tmpDir();
    const cli = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
    const out = execFileSync(process.execPath, [cli, 'setup'], {
      cwd: dir,
      env: { ...process.env, HYPERSABMEMORY_STATE_DIR: stateDir },
      encoding: 'utf8'
    });

    expect(fs.existsSync(path.join(dir, '.codex', 'hooks.json'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.gemini', 'settings.json'), 'utf8')).toBe('{}\n');
    expect(fs.readFileSync(path.join(dir, 'opencode.json'), 'utf8')).toBe('{}\n');
    expect(out).not.toMatch(/Configured targets:.*(gemini-cli|opencode)/);
    expect(out).toMatch(/Detected but not configured.*gemini-cli.*opencode/);
    const agentsText = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(agentsText).not.toContain('Auto-injected Context Block');
    expect(agentsText).not.toContain('node -e');
  });

  it('P1 regression: --zero-tax setup skips static AGENTS.md and transparently reports static/schema token overhead', () => {
    const dir = tmpDir();
    const stateDir = tmpDir();
    const cli = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
    const out = execFileSync(process.execPath, [cli, 'setup', '--zero-tax'], {
      cwd: dir,
      env: { ...process.env, HYPERSABMEMORY_STATE_DIR: stateDir },
      encoding: 'utf8'
    });

    expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.codex', 'hooks.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.mcp.json'))).toBe(true);
    expect(out).toContain('--zero-tax');
    expect(out).toContain('0 est. static rule tokens');
    expect(out).toMatch(/est\. schema tokens/);
    expect(out).toContain('0 cold hooks');
  });

  it('P2 regression: preserves user-edited .mcp.json entry, skips --purge-data on conflict, exits nonzero, and cleans managed_files.json on pristine roundtrip', () => {
    const dir = tmpDir();
    const stateDir = tmpDir();
    const cli = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
    const env = { ...process.env, HYPERSABMEMORY_STATE_DIR: stateDir };

    // 1. Setup -> pristine remove cleans setup-only managed_files.json debris while preserving memory store.
    execFileSync(process.execPath, [cli, 'setup'], { cwd: dir, env, encoding: 'utf8' });
    expect(fs.existsSync(path.join(dir, '.hypersabmemory', 'managed_files.json'))).toBe(true);
    const sentinelPath = path.join(dir, '.hypersabmemory', 'user-sentinel.txt');
    fs.writeFileSync(sentinelPath, 'keep-user-data\n', 'utf8');

    execFileSync(process.execPath, [cli, 'remove'], { cwd: dir, env, encoding: 'utf8' });
    expect(fs.existsSync(path.join(dir, '.hypersabmemory', 'managed_files.json'))).toBe(false);
    expect(fs.readFileSync(sentinelPath, 'utf8')).toBe('keep-user-data\n');
    expect(fs.existsSync(path.join(dir, '.mcp.json'))).toBe(false);

    // 2. Setup -> user edits .mcp.json hypersabmemory command -> remove MUST preserve edit, skip purge, and exit 1!
    execFileSync(process.execPath, [cli, 'setup'], { cwd: dir, env, encoding: 'utf8' });
    const mcpPath = path.join(dir, '.mcp.json');
    const mcpObj = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as {
      mcpServers: { hypersabmemory: { command: string; args: string[] } };
    };
    mcpObj.mcpServers.hypersabmemory.command = 'user-custom-wrapper';
    fs.writeFileSync(mcpPath, `${JSON.stringify(mcpObj, null, 2)}\n`, 'utf8');

    let exitStatus = 0;
    let output = '';
    try {
      execFileSync(process.execPath, [cli, 'remove', '--purge-data'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        stdio: 'pipe'
      });
    } catch (err) {
      const failed = err as { status?: number; stdout?: string; stderr?: string };
      exitStatus = failed.status ?? 1;
      output = `${failed.stdout ?? ''}\n${failed.stderr ?? ''}`;
    }

    expect(exitStatus).toBe(1);
    expect(output).toContain('.mcp.json');
    expect(output).toContain('Skipped --purge-data');
    expect(fs.existsSync(mcpPath)).toBe(true);
    expect(fs.readFileSync(mcpPath, 'utf8')).toContain('user-custom-wrapper');
    expect(fs.readFileSync(sentinelPath, 'utf8')).toBe('keep-user-data\n');
  }, 20_000);

  it('P2 regression: malformed owned-entries.json fails closed without running legacy stripping or --purge-data', () => {
    const dir = tmpDir();
    const stateDir = tmpDir();
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { hypersabmemory: { command: 'node', args: ['mcp'] } } }), 'utf8');
    fs.mkdirSync(path.join(dir, '.hypersabmemory'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.hypersabmemory', 'keep.txt'), 'precious', 'utf8');

    // Write corrupt owned-entries.json matching workspace bucket
    const wsHash = createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 24);
    const bucket = path.join(stateDir, 'installs', wsHash);
    fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(path.join(bucket, 'owned-entries.json'), '{not-valid-json', 'utf8');

    const res = removeInjection(dir, { privateStateRoot: stateDir, purgeData: true });
    expect(res.incomplete).toBe(true);
    expect(res.storeRemoved).toBe(false);
    expect(res.errors.some((e) => e.file === 'owned-entries.json')).toBe(true);
    expect(fs.existsSync(path.join(dir, '.mcp.json'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.hypersabmemory', 'keep.txt'), 'utf8')).toBe('precious');
  });
});
