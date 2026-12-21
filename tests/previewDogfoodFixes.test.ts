import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OneShotSetupEngine } from '../src/cli/oneShotSetup.js';
import { removeInjection } from '../src/cli/removeCommand.js';
import { readManagedFiles } from '../src/harness/managedFiles.js';
import { resolveMcpLaunch } from '../src/harness/mcpAccess.js';
import { detectWorkspaceTargets, parseSetupTargets } from '../src/harness/setupTargets.js';
import { buildCodexHookCommand, UniversalAdaptersEngine } from '../src/harness/universalAdapters.js';
import { formatCliInvocation, formatNpxPackageSpec, getPackageVersion } from '../src/version.js';
import { removeTestDirs } from './testUtils.js';

const dirs: string[] = [];

function tmpDir(prefix = 'hm-dogfood-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(dir: string): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Dogfood Repo\n\nClean repo baseline.\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
}

afterEach(() => {
  removeTestDirs(dirs);
});

describe('HyperSABMemory 1.6.0-preview.2 dogfooding fixes', () => {
  it('Fix 1: pins prerelease versions in npx package specs and online MCP configs while keeping stable untagged', () => {
    expect(formatNpxPackageSpec('1.6.0-preview.2')).toBe('hypersabmemory@1.6.0-preview.2');
    expect(formatNpxPackageSpec('1.5.0')).toBe('hypersabmemory');
    expect(formatCliInvocation('1.6.0-preview.2')).toBe('npx -y hypersabmemory@1.6.0-preview.2');
    expect(formatCliInvocation('1.5.0')).toBe('hypersabmemory');

    const previewPkg = tmpDir('hm-npx-preview-');
    const previewRoot = path.join(previewPkg, '_npx', 'abc', 'node_modules', 'hypersabmemory');
    fs.mkdirSync(path.join(previewRoot, 'dist', 'cli'), { recursive: true });
    fs.writeFileSync(
      path.join(previewRoot, 'package.json'),
      JSON.stringify({ name: 'hypersabmemory', version: '1.6.0-preview.2' }),
      'utf8'
    );
    fs.writeFileSync(path.join(previewRoot, 'dist', 'cli', 'index.js'), 'console.log("ok");\n', 'utf8');

    const consumer = tmpDir('hm-consumer-');
    const launch = resolveMcpLaunch(consumer, { packageRoot: previewRoot });
    expect(launch.mode).toBe('online_npx');
    expect(launch.args).toContain('hypersabmemory@1.6.0-preview.2');

    const stableLaunch = resolveMcpLaunch(consumer, {
      packageRoot: null,
      packageVersion: '1.5.0',
      allowOnlineFallback: true
    });
    expect(stableLaunch.args).toContain('hypersabmemory');
    expect(stableLaunch.args).not.toContain('hypersabmemory@1.5.0');
  });

  it('Fix 2: records created and modified files in managed_files.json and restores clean git status on remove', async () => {
    const minimalDir = tmpDir('hm-roundtrip-min-');
    initRepo(minimalDir);

    const minSetup = await new OneShotSetupEngine(minimalDir).executeSetup();
    expect(minSetup.success).toBe(true);

    const managedMin = readManagedFiles(minimalDir);
    expect(managedMin.createdFiles.has('.mcp.json')).toBe(true);
    expect(managedMin.createdFiles.has('agents.md') || managedMin.createdFiles.has('AGENTS.md')).toBe(true);

    // Repeating setup preserves createdFiles without downgrading them to modifiedFiles
    expect((await new OneShotSetupEngine(minimalDir).executeSetup()).success).toBe(true);
    const managedRepeat = readManagedFiles(minimalDir);
    expect(managedRepeat.createdFiles.has('.mcp.json')).toBe(true);
    expect(managedRepeat.modifiedFiles.has('.mcp.json')).toBe(false);

    const minRemove = removeInjection(minimalDir);
    expect(minRemove.errors).toEqual([]);
    expect(git(minimalDir, ['status', '--porcelain', '--untracked-files=all'])).toBe('');

    // --all roundtrip on clean repo also restores clean git status
    const allDir = tmpDir('hm-roundtrip-all-');
    initRepo(allDir);
    expect((await new OneShotSetupEngine(allDir).executeSetup({ all: true })).success).toBe(true);
    const managedAll = readManagedFiles(allDir);
    for (const rel of ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json', '.codex/hooks.json', '.claude.json']) {
      expect(managedAll.createdFiles.has(rel)).toBe(true);
    }
    const allRemove = removeInjection(allDir);
    expect(allRemove.errors).toEqual([]);
    expect(git(allDir, ['status', '--porcelain', '--untracked-files=all'])).toBe('');

    // Pre-existing MCP file is recorded in modifiedFiles and preserved (not deleted) on remove
    const preDir = tmpDir('hm-roundtrip-mod-');
    initRepo(preDir);
    fs.writeFileSync(
      path.join(preDir, '.mcp.json'),
      `${JSON.stringify({ mcpServers: { peer: { command: 'node', args: ['peer.js'] } } }, null, 2)}\n`,
      'utf8'
    );
    expect((await new OneShotSetupEngine(preDir).executeSetup()).success).toBe(true);
    const managedPre = readManagedFiles(preDir);
    expect(managedPre.modifiedFiles.has('.mcp.json')).toBe(true);
    expect(managedPre.createdFiles.has('.mcp.json')).toBe(false);
    removeInjection(preDir);
    expect(fs.existsSync(path.join(preDir, '.mcp.json'))).toBe(true);
    const parsedAfter = JSON.parse(fs.readFileSync(path.join(preDir, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsedAfter.mcpServers.peer).toEqual({ command: 'node', args: ['peer.js'] });
    expect(parsedAfter.mcpServers.hypersabmemory).toBeUndefined();
  }, 45_000);

  it('Fix 3: minimal default writes only .mcp.json + AGENTS.md, auto-detects markers, and supports --targets / --all', async () => {
    const emptyDir = tmpDir('hm-targets-default-');
    initRepo(emptyDir);
    const defRes = await new OneShotSetupEngine(emptyDir).executeSetup();
    expect(defRes.success).toBe(true);
    expect(fs.existsSync(path.join(emptyDir, '.mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(emptyDir, 'AGENTS.md'))).toBe(true);
    for (const unexpected of ['.cursor', '.vscode', '.codex', '.claude.json', 'CLAUDE.md', '.windsurfrules', '.github', '.agents']) {
      expect(fs.existsSync(path.join(emptyDir, unexpected))).toBe(false);
    }

    // Auto-detection discovers existing tool markers
    const detectedDir = tmpDir('hm-targets-detect-');
    fs.mkdirSync(path.join(detectedDir, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(detectedDir, '.vscode'), { recursive: true });
    fs.mkdirSync(path.join(detectedDir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(detectedDir, '.github'), { recursive: true });
    fs.writeFileSync(path.join(detectedDir, '.windsurfrules'), 'User windsurf rule\n', 'utf8');
    fs.writeFileSync(path.join(detectedDir, '.claude.json'), '{"keep":true}\n', 'utf8');
    const detected = detectWorkspaceTargets(detectedDir);
    expect(Array.from(detected).sort()).toEqual(['agents', 'claude', 'codex', 'copilot', 'cursor', 'mcp', 'vscode', 'windsurf']);
    expect((await new OneShotSetupEngine(detectedDir).executeSetup()).success).toBe(true);
    expect(fs.existsSync(path.join(detectedDir, '.cursor', 'mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(detectedDir, '.vscode', 'mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(detectedDir, '.codex', 'hooks.json'))).toBe(true);
    expect(fs.existsSync(path.join(detectedDir, '.github', 'copilot-instructions.md'))).toBe(true);
    expect(fs.existsSync(path.join(detectedDir, 'CLAUDE.md'))).toBe(false);

    // CLI --targets and invalid --targets validation
    expect(parseSetupTargets('cursor, vscode, cursor')).toEqual(['cursor', 'vscode']);
    expect(() => parseSetupTargets('unknown-ide')).toThrow(/Unknown setup target/);

    const cli = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
    const cliDir = tmpDir('hm-targets-cli-');
    initRepo(cliDir);
    const bad = spawnSync(process.execPath, [cli, 'setup', '--targets', 'not-a-target'], {
      cwd: cliDir,
      encoding: 'utf8'
    });
    expect(bad.status).toBe(1);
    expect(fs.existsSync(path.join(cliDir, '.mcp.json'))).toBe(false);

    const ok = spawnSync(process.execPath, [cli, 'setup', '--targets', 'codex,antigravity'], {
      cwd: cliDir,
      encoding: 'utf8'
    });
    expect(ok.status).toBe(0);
    expect(fs.existsSync(path.join(cliDir, '.codex', 'hooks.json'))).toBe(true);
    expect(fs.existsSync(path.join(cliDir, '.agents', 'skills', 'hypersabmemory', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(cliDir, '.cursor'))).toBe(false);
  }, 45_000);

  it('Fix 4: prefixes all CLI fallback commands in AGENTS.md and SKILL.md for prerelease vs stable', () => {
    const previewDir = tmpDir('hm-cli-prefix-preview-');
    const adapters = new UniversalAdaptersEngine(previewDir);
    adapters.syncAllAdapters({ targets: ['agents', 'antigravity'], cliVersion: '1.6.0-preview.2' });

    for (const rel of ['AGENTS.md', path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md')]) {
      const content = fs.readFileSync(path.join(previewDir, rel), 'utf8');
      expect(content).toContain('`npx -y hypersabmemory@1.6.0-preview.2 task start');
      expect(content).toContain('`npx -y hypersabmemory@1.6.0-preview.2 task show');
      expect(content).toContain('`npx -y hypersabmemory@1.6.0-preview.2 task resume');
      expect(content).toContain('`npx -y hypersabmemory@1.6.0-preview.2 task checkpoint');
      expect(content).toContain('`npx -y hypersabmemory@1.6.0-preview.2 watch`');
      expect(content).not.toMatch(/`task (start|show|resume|checkpoint)\b/);
    }

    const stableDir = tmpDir('hm-cli-prefix-stable-');
    new UniversalAdaptersEngine(stableDir).syncAllAdapters({
      targets: ['agents', 'antigravity'],
      cliVersion: '1.5.0'
    });
    const stableAgents = fs.readFileSync(path.join(stableDir, 'AGENTS.md'), 'utf8');
    expect(stableAgents).toContain('`hypersabmemory task show');
    expect(stableAgents).toContain('`hypersabmemory watch`');
    expect(stableAgents).not.toContain('hypersabmemory@1.5.0');
  });

  it('Fix 5: generates Windows-safe node -e .codex/hooks.json, merges idempotently, and cleans up on remove', () => {
    const dir = tmpDir('hm-codex-hooks-');
    fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
    const hooksPath = path.join(dir, '.codex', 'hooks.json');
    fs.writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            SessionStart: [{ matcher: 'custom', hooks: [{ type: 'command', command: 'echo user-hook' }] }]
          }
        },
        null,
        2
      ),
      'utf8'
    );

    const adapters = new UniversalAdaptersEngine(dir);
    adapters.syncAllAdapters({ targets: ['codex'], cliVersion: '1.6.0-preview.2' });
    adapters.syncAllAdapters({ targets: ['codex'], cliVersion: '1.6.0-preview.2' });

    const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as {
      hooks: { SessionStart: Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }> };
    };
    expect(parsed.hooks.SessionStart).toHaveLength(2);
    const hmHook = parsed.hooks.SessionStart[1].hooks[0].command;
    expect(hmHook).toBe(buildCodexHookCommand('1.6.0-preview.2'));
    expect(hmHook.startsWith('node -e ')).toBe(true);
    expect(hmHook).toContain('hypersabmemory@1.6.0-preview.2');
    expect(hmHook).not.toMatch(/python3|\$\(|case |esac/);

    // Verify the node -e snippet is valid JS and exits 0 quickly when .hypersabmemory is absent
    const inlineCode = hmHook.slice('node -e "'.length, -1);
    const probe = spawnSync(process.execPath, ['-e', inlineCode], { cwd: dir, encoding: 'utf8', timeout: 5000 });
    expect(probe.status).toBe(0);

    removeInjection(dir);
    const afterRemove = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as {
      hooks: { SessionStart: Array<{ matcher?: string; hooks: Array<{ command: string }> }> };
    };
    expect(afterRemove.hooks.SessionStart).toHaveLength(1);
    expect(afterRemove.hooks.SessionStart[0].hooks[0].command).toBe('echo user-hook');
  });

  it('Fix 6: omits dummy setup memory from context blocks and keeps templates and seeded facts pure ASCII', async () => {
    const dir = tmpDir('hm-ascii-clean-');
    initRepo(dir);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'ascii-probe', description: 'Clean ASCII summary' }),
      'utf8'
    );

    const outcome = await new OneShotSetupEngine(dir).executeSetup({ all: true });
    expect(outcome.success).toBe(true);

    const store = JSON.parse(
      fs.readFileSync(path.join(dir, '.hypersabmemory', 'memory_store.json'), 'utf8')
    ) as Array<{ content: string }>;
    expect(store.some((r) => /Initialized HyperSABMemory/i.test(r.content))).toBe(false);

    const version = getPackageVersion();
    const expectedCli = formatCliInvocation(version);
    for (const rel of [
      'AGENTS.md',
      path.join('.cursor', 'rules', 'hypersabmemory.mdc'),
      path.join('.agents', 'skills', 'hypersabmemory', 'SKILL.md'),
      path.join('.codex', 'hooks.json')
    ]) {
      const text = fs.readFileSync(path.join(dir, rel), 'utf8');
      expect(text).toMatch(/^[\x00-\x7F]*$/);
      expect(text).not.toContain('Initialized HyperSABMemory');
      if (rel !== path.join('.codex', 'hooks.json')) {
        expect(text).toContain(expectedCli);
      }
    }
  }, 30_000);
});
