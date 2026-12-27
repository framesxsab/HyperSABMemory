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
      sessionId: started.sessionId,
      decisions: ['Use integer cents arithmetic'],
      blockers: ['Waiting on edge-case fixture'],
      checks: ['tax.test.ts: 2 pass, 1 fail'],
      nextAction: 'Add half-up helper and rerun tax tests'
    });
    releaseTask(dir, started.shortId, { agent: 'claude-code', sessionId: started.sessionId });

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

    // --json alias matches task subcommands
    const aliasRaw = execFileSync(process.execPath, [cli, 'recover', '--json'], {
      cwd: dir,
      encoding: 'utf8'
    });
    expect(JSON.parse(aliasRaw).ok).toBe(true);

    // empty/git_only text output guides new users to start tracking
    const textRaw = execFileSync(process.execPath, [cli, 'recover'], {
      cwd: dir,
      encoding: 'utf8'
    });
    expect(textRaw).toContain('task start');
  }, 15_000);

  it('adds an active-lease note when recover inspects an unreleased claimed task', () => {
    const dir = makeDir();
    startTask(dir, { goal: 'Active task check', agent: 'antigravity', nextAction: 'Keep editing' });
    const res = runRecover(dir, { format: 'text' });
    expect(res.report.uncleanTerminationDetected).toBe(true);
    expect(res.output).toContain('lease is still active');
  });

  it('preserves full first modified filename from git status --porcelain (Codex bug 1)', () => {
    const dir = makeDir();
    initGit(dir);
    fs.writeFileSync(path.join(dir, 'README.md'), '# hello\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'alpha.ts'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    // Unstaged modification produces " M README.md" where .trim() used to corrupt it to "EADME.md"
    fs.writeFileSync(path.join(dir, 'README.md'), '# updated\n', 'utf8');
    const res = runRecover(dir, { format: 'json' });
    const parsed = JSON.parse(res.output);
    expect(parsed.recovery.observed.git.dirtyFiles).toContain('README.md');
    expect(parsed.recovery.observed.git.dirtyFiles).not.toContain('EADME.md');
  });

  it('does NOT report UNCLEAN EXIT when recover --claim acquires a cleanly released task (Codex bug 2)', () => {
    const dir = makeDir();
    initGit(dir);
    fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    const t = startTask(dir, { goal: 'Clean release claim check', sourcePaths: ['app.ts'], agent: 'claude-code', nextAction: 'Hand off' });
    checkpointTask(dir, t.shortId, { agent: 'claude-code', sessionId: t.sessionId, summary: 'Ready', nextAction: 'Codex continue' });
    releaseTask(dir, t.shortId, { agent: 'claude-code', sessionId: t.sessionId, nextAction: 'Codex continue' });

    const claimed = runRecover(dir, { agent: 'codex', claim: true, format: 'text' });
    expect(claimed.claimedTask?.action).toBe('acquired');
    expect(claimed.report.uncleanTerminationDetected).toBe(false);
    expect(claimed.output).not.toContain('UNCLEAN EXIT');
    expect(claimed.output).not.toMatch(/without a clean exit/i);

    // Subsequent read without release still detects active/unreleased state on disk,
    // while Markdown/text clearly label a cleanly acquired recover --claim lease (not a crash).
    const subsequent = runRecover(dir, { format: 'text' });
    expect(subsequent.report.uncleanTerminationDetected).toBe(true);
    expect(subsequent.output).toContain('ACTIVE LEASE');
    expect(subsequent.output).not.toContain('UNCLEAN EXIT');

    const mdAfterCleanClaim = runRecover(dir, { format: 'handoff' });
    expect(mdAfterCleanClaim.output).toContain('active lease — not yet released');
    expect(mdAfterCleanClaim.output).not.toContain('unclean exit detected');
    expect(mdAfterCleanClaim.output).not.toMatch(/without a clean exit/i);

    // Genuine interruption detection: if a second task was NOT cleanly released before --claim,
    // subsequent recover --format handoff MUST still report the prior unclean termination.
    const t2 = startTask(dir, { goal: 'Interrupted task check', sourcePaths: ['app.ts'], agent: 'claude-code', nextAction: 'Finish fix' });
    checkpointTask(dir, t2.shortId, { agent: 'claude-code', sessionId: t2.sessionId, summary: 'Crashed mid-edit', nextAction: 'Inspect diff' });
    const claimAfterCrash = runRecover(dir, { taskId: t2.shortId, agent: 'claude-code', sessionId: t2.sessionId, claim: true, format: 'handoff' });
    expect(claimAfterCrash.report.uncleanTerminationDetected).toBe(true);
    expect(claimAfterCrash.output).toContain('unclean exit detected');

    const mdAfterCrashClaim = runRecover(dir, { taskId: t2.shortId, format: 'handoff' });
    expect(mdAfterCrashClaim.report.uncleanTerminationDetected).toBe(true);
    expect(mdAfterCrashClaim.output).toContain('unclean exit detected');
  }, 15_000);

  it('never emits empty trailing headings under tight budgets, prioritizes non-seeded memories, and supports --cwd + --tags', () => {
    const dir = makeDir();
    const memory = new TemporalMemoryEngine(dir);
    memory.remember('general', 'Top-level tests/ directory present (tests)', ['seeded']);
    memory.remember('decision', 'Prefer SQLite WAL mode for local coordination', ['db']);
    startTask(dir, {
      goal: 'Tight budget handoff check with a sufficiently descriptive goal statement',
      agent: 'codex',
      decisions: ['Keep recovery compact and honest', 'Avoid trailing empty headings'],
      nextAction: 'Verify compressed handoff formatting'
    });

    // Tight budgets must never emit bare headings with no body items beneath them.
    for (const budget of [40, 80, 120, 200, 600]) {
      const res = runRecover(dir, { format: 'handoff', budget });
      const lines = res.output.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('## ')) {
          const nextNonEmpty = lines.slice(i + 1).find((l) => l.trim().length > 0);
          expect(nextNonEmpty).toBeDefined();
          expect(nextNonEmpty!.startsWith('## ')).toBe(false);
        }
      }
    }

    // Non-seeded decision must outrank seeded layout boilerplate.
    const normal = runRecover(dir, { format: 'handoff' });
    expect(normal.output).toContain('Prefer SQLite WAL mode');
    expect(normal.output).not.toContain('Top-level tests/ directory present');

    // CLI --cwd works from an unrelated directory, and remember --tags accepts CSV.
    const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
    const otherDir = makeDir();
    const viaCwd = execFileSync(process.execPath, [cli, 'recover', '--cwd', dir, '--json'], {
      cwd: otherDir,
      encoding: 'utf8'
    });
    expect(JSON.parse(viaCwd).recovery.observed.objective).toContain('Tight budget handoff');

    const rem = execFileSync(process.execPath, [cli, 'remember', 'CSV tag test note', '--tags', 'alpha,beta'], {
      cwd: dir,
      encoding: 'utf8'
    });
    expect(rem).toContain('Saved memory');
    const saved = memory.getActive().find((m) => m.content === 'CSV tag test note');
    expect(saved?.tags).toEqual(['alpha', 'beta']);

    // CAPSULE_BUDGET_EXCEEDED includes actual token count / limit.
    const bigTask = startTask(dir, { goal: 'Second task for budget error test', agent: 'codex' });
    expect(() =>
      checkpointTask(dir, bigTask.shortId, {
        agent: 'codex',
        sessionId: bigTask.sessionId,
        summary: 'x'.repeat(1800),
        decisions: ['y'.repeat(500), 'z'.repeat(500)],
        nextAction: 'Shorten this'
      })
    ).toThrow(/\/600/);
  }, 20_000);
});
