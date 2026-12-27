import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRecover } from '../src/cli/recoverCommand.js';
import { recordSessionSnapshot } from '../src/harness/sessionRecovery.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { startTask, checkpointTask, releaseTask } from '../src/cli/taskWorkflow.js';

const dirs: string[] = [];

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-recover-cmd-'));
  dirs.push(dir);
  return dir;
}

function initGit(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'dev@local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'dev'], { cwd: dir });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

describe('Workstream 2 — Cross-Agent Continuity (`recover`)', () => {
  it('supports one-command recovery across claude-code -> codex -> antigravity without task ID', () => {
    const dir = makeDir();
    initGit(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'tax.ts'), 'export const rate = 0.1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init tax'], { cwd: dir, stdio: 'ignore' });

    const memory = new TemporalMemoryEngine(dir);
    memory.remember('decision', 'Tax rounds half-up per invoice line', ['tax'], {
      artifacts: ['src/tax.ts']
    });
    const forgotten = memory.remember('decision', 'FORGOTTEN_TAX_RULE must not reappear');
    memory.forget(forgotten.id);

    const started = startTask(dir, {
      goal: 'Fix tax rounding on multi-item orders',
      sourcePaths: ['src/tax.ts'],
      agent: 'claude-code',
      nextAction: 'Add half-up helper and rerun tax tests'
    });
    checkpointTask(dir, started.shortId, {
      agent: 'claude-code',
      decisions: ['Use integer cents arithmetic'],
      blockers: ['Waiting on edge-case fixture'],
      checks: ['tax.test.ts: 2 pass, 1 fail'],
      nextAction: 'Add half-up helper and rerun tax tests'
    });
    releaseTask(dir, started.shortId, { agent: 'claude-code' });

    // Switch to codex with --claim without knowing the task ID!
    const codexRes = runRecover(dir, { agent: 'codex', claim: true, format: 'handoff', explain: true });
    expect(codexRes.ambiguousSelection).toBe(false);
    expect(codexRes.claimedTask?.agentId).toBe('codex');
    expect(codexRes.claimedTask?.action).toBe('acquired');
    expect(codexRes.output).toContain('Fix tax rounding on multi-item orders');
    expect(codexRes.output).toContain('Add half-up helper and rerun tax tests');
    expect(codexRes.output).toContain('Use integer cents arithmetic');
    expect(codexRes.output).toContain('Waiting on edge-case fixture');
    expect(codexRes.output).not.toContain('FORGOTTEN_TAX_RULE');
    expect(codexRes.output).toContain('Retained vs excluded data');
    expect(codexRes.estimatedTokens).toBeLessThanOrEqual(600);

    // Export portable HANDOFF.md for Gemini/Antigravity without MCP
    const exported = runRecover(dir, { format: 'handoff', writePath: 'HANDOFF.md' });
    expect(exported.writtenFile).toBe('HANDOFF.md');
    const disk = fs.readFileSync(path.join(dir, 'HANDOFF.md'), 'utf8');
    expect(disk).toContain('# HyperSABMemory Session Recovery & Handoff');
    expect(disk).toContain('Fix tax rounding on multi-item orders');
    expect(disk).not.toContain('FORGOTTEN_TAX_RULE');
  }, 15_000);

  it('refuses to write portable handoff outside workspace bounds', () => {
    const dir = makeDir();
    expect(() => runRecover(dir, { writePath: '../escape.md' })).toThrow(/outside workspace/i);
  });

  it('handles multiple concurrent tasks safely and blocks --claim when ambiguous', () => {
    const dir = makeDir();
    const t1 = startTask(dir, { goal: 'Fix auth timeout', agent: 'codex' });
    startTask(dir, { goal: 'Update retry policy', agent: 'claude-code' });

    const res = runRecover(dir, { format: 'text' });
    expect(res.ambiguousSelection).toBe(true);
    expect(res.output).toContain('Fix auth timeout');
    expect(res.output).toContain('Update retry policy');
    expect(res.output).toContain('--task');

    expect(() => runRecover(dir, { claim: true, agent: 'antigravity' })).toThrow(/unfinished tasks/i);

    const specific = runRecover(dir, { taskId: t1.shortId, format: 'json' });
    expect(specific.ambiguousSelection).toBe(false);
    const parsed = JSON.parse(specific.output);
    expect(parsed.recovery.activeTaskShortId).toBe(t1.shortId);
    expect(parsed.hostCapabilities.length).toBeGreaterThanOrEqual(4);
  });

  it('strictly enforces custom token budgets including tiny budgets 0..24', () => {
    const dir = makeDir();
    recordSessionSnapshot(dir, {
      source: 'watcher',
      objective: 'Very long objective description about refactoring database pooling and timeout retry logic',
      modifiedFiles: ['src/pool.ts', 'src/retry.ts'],
      nextActions: ['Run pool integration tests after fixing connection leak']
    });

    for (const budget of [0, 1, 10, 24, 60, 150, 600]) {
      const res = runRecover(dir, { format: 'handoff', budget });
      expect(res.estimatedTokens).toBeLessThanOrEqual(budget);
      expect(TokenCompressor.estimateTokens(res.output)).toBeLessThanOrEqual(budget);
    }
  });

  it('runs cleanly end-to-end via compiled CLI binary `dist/cli/index.js recover`', () => {
    const dir = makeDir();
    const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
    const raw = execFileSync(process.execPath, [cli, 'recover', '--format', 'json'], {
      cwd: dir,
      encoding: 'utf8'
    });
    const parsed = JSON.parse(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.recovery.recoveryStatus).toBe('empty');
    expect(parsed.recovery.unknown).toContain('objective');
  });
});
