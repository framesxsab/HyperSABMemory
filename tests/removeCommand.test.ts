import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import { removeTestDirs } from './testUtils.js';
import * as os from 'os';
import * as path from 'path';
import { removeInjection } from '../src/cli/removeCommand.js';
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
  adapters.syncAllAdapters({ contextBlock: memory.getContextBlock() });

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
      const config = JSON.parse(fs.readFileSync(path.join(fixture.dir, rel), 'utf-8')) as {
        mcpServers?: Record<string, unknown>;
        servers?: Record<string, unknown>;
      };
      expect(config.mcpServers?.hypersabmemory ?? config.servers?.hypersabmemory).toBeUndefined();
    }
  });

  it('removes generated adapter files and the whole store directory', () => {
    const fixture = seedFixtureWorkspace();

    removeInjection(fixture.dir);

    expect(fs.existsSync(path.join(fixture.dir, '.hypersabmemory'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.dir, '.cursor', 'rules', 'hypersabmemory.mdc'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.dir, 'AGENTS.md'))).toBe(true);
  });

  it('is a safe no-op on an empty workspace without injected files', () => {
    const dir = tmpDir();

    expect(() => removeInjection(dir)).not.toThrow();
    expect(fs.existsSync(path.join(dir, '.hypersabmemory'))).toBe(false);
  });

  it('cleans the injected instructions field out of .claude.json', () => {
    const fixture = seedFixtureWorkspace();
    const claudeJson = path.join(fixture.dir, '.claude.json');

    removeInjection(fixture.dir);

    const payload = JSON.parse(fs.readFileSync(claudeJson, 'utf-8')) as { instructions?: string };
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
    new UniversalAdaptersEngine(dir).syncAllAdapters({ contextBlock: memory.getContextBlock() });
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
    expect((await new OneShotSetupEngine(dir).executeSetup()).success).toBe(true);
    expect((await new OneShotSetupEngine(dir).executeSetup()).success).toBe(true);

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
    expect((await new OneShotSetupEngine(dir).executeSetup()).success).toBe(true);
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

    removeInjection(dir);
    expect(fs.readFileSync(externalTarget, 'utf8')).toBe(originalTargetBody);
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
  });
});
