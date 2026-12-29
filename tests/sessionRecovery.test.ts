import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  captureSessionRecovery,
  markSessionCleanExit,
  readSessionSnapshot,
  recordSessionSnapshot,
  redactSessionText
} from '../src/harness/sessionRecovery.js';
import { startTask, checkpointTask } from '../src/cli/taskWorkflow.js';

const dirs: string[] = [];

function makeDir(prefix = 'hsm-rec-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

describe('Workstream 1 — Automatic Session Recovery', () => {
  it('never fabricates missing state in an empty workspace', () => {
    const dir = makeDir();
    const report = captureSessionRecovery(dir);

    expect(report.recoveryStatus).toBe('empty');
    expect(report.uncleanTerminationDetected).toBe(false);
    expect(report.activeTaskSelection).toBe('none');
    expect(report.observed.objective).toBeUndefined();
    expect(report.observed.nextActions).toEqual([]);
    expect(report.unknown).toContain('objective');
    expect(report.unknown).toContain('next_action');
    expect(report.unknown).toContain('verification_results');
    expect(report.unknown).toContain('session_snapshot');
    expect(report.retainedPolicy.excluded.some((line) => /API keys|secrets/i.test(line))).toBe(true);
  });

  it('recovers incrementally persisted session state after unexpected termination without manual checkpoint', () => {
    const dir = makeDir();
    initGit(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export const verify = () => true;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export const verify = () => false;\n', 'utf8');

    const saved = recordSessionSnapshot(dir, {
      source: 'watcher',
      cleanExit: false,
      activeFile: 'src/auth.ts',
      modifiedFiles: ['src/auth.ts', '.env', 'certs/server.pem'],
      objective: 'Fix token verification regression',
      decisions: ['Use constant-time comparison'],
      attemptedSolutions: ['Tried loose string equality — failed timing test'],
      nextActions: ['Add constantTimeEqual and run auth tests']
    });

    expect(saved).not.toBeNull();
    // Sensitive file paths (.env, .pem) must never be retained.
    expect(saved!.unscoped!.modifiedFiles).toEqual(['src/auth.ts']);

    const report = captureSessionRecovery(dir);
    expect(report.uncleanTerminationDetected).toBe(true);
    expect(report.recoveryStatus).toBe('partial');
    expect(report.observed.objective).toBe('Fix token verification regression');
    expect(report.observed.decisions).toContain('Use constant-time comparison');
    expect(report.observed.attemptedSolutions[0]).toContain('loose string equality');
    expect(report.observed.relevantFiles).toContain('src/auth.ts');
    expect(report.observed.nextActions).toContain('Add constantTimeEqual and run auth tests');
    expect(report.inferred.some((line) => /clean exit/i.test(line))).toBe(true);
    expect(report.unknown).toContain('verification_results');
    expect(report.unknown).toContain('completed_work');

    // Clean exit clears unclean termination flag.
    markSessionCleanExit(dir, 'watcher');
    const afterClean = captureSessionRecovery(dir);
    expect(afterClean.uncleanTerminationDetected).toBe(false);
    expect(afterClean.observed.lastSessionActivity?.cleanExit).toBe(true);
  });

  it('redacts secrets, tokens, private keys, and credential URLs before persisting', () => {
    const samples = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret',
      'token=ghp_1234567890abcdef123456',
      'api_key: "sk-proj-abcdefghijklmnopqrstuvwxyz"',
      'postgres://admin:supersecret@db.internal:5432/app',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----',
      'AWS key AKIAIOSFODNN7EXAMPLE'
    ];
    for (const s of samples) {
      const redacted = redactSessionText(s);
      expect(redacted).toContain('[REDACTED]');
      expect(redacted).not.toContain('supersecret');
      expect(redacted).not.toContain('ghp_1234567890abcdef123456');
      expect(redacted).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz');
      expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
    }

    const dir = makeDir();
    recordSessionSnapshot(dir, {
      source: 'task',
      decisions: ['Set api_key=sk-secretvalue1234567890 temporarily'],
      blockers: ['Auth failed with Bearer abcdef123456']
    });
    const snap = readSessionSnapshot(dir)!;
    expect(snap.unscoped!.decisions[0]).not.toContain('sk-secretvalue1234567890');
    expect(snap.unscoped!.decisions[0]).toContain('[REDACTED]');
    expect(snap.unscoped!.blockers[0]).toContain('[REDACTED]');
  });

  it('auto-selects unambiguous task, flags workspace drift, and marks cleanExit on release', () => {
    const dir = makeDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const file = path.join(dir, 'src', 'pricing.ts');
    fs.writeFileSync(file, 'export const total = (p: number) => p;\n', 'utf8');

    const started = startTask(dir, {
      goal: 'Fix rounding error in pricing',
      sourcePaths: ['src/pricing.ts'],
      agent: 'claude-code',
      nextAction: 'Clamp negative discount'
    });
    checkpointTask(dir, started.shortId, {
      agent: 'claude-code',
      sessionId: started.sessionId,
      decisions: ['Round to integer cents'],
      checks: ['pricing.test.ts: 1 fail (negative discount)'],
      nextAction: 'Clamp negative discount'
    });

    // Mutate file between sessions -> stale evidence must be flagged & nextAction must not blindly repeat stale advice!
    fs.writeFileSync(file, 'export const total = (p: number) => Math.max(0, p);\n', 'utf8');
    const report = captureSessionRecovery(dir);
    expect(report.activeTaskSelection).toBe('unique');
    expect(report.activeTaskId).toBe(started.task.id);
    expect(report.staleSources).toContain('src/pricing.ts');
    expect(report.observed.decisions).toContain('Round to integer cents');
    expect(report.observed.verificationResults).toContain('pricing.test.ts: 1 fail (negative discount)');
    expect(report.observed.nextActions[0]).toMatch(/Re-read changed file\(s\).*src\/pricing\.ts/);
  });

  it('refuses to auto-select when multiple unfinished tasks exist', () => {
    const dir = makeDir();
    startTask(dir, { goal: 'Task Alpha', agent: 'codex' });
    startTask(dir, { goal: 'Task Beta', agent: 'claude-code' });

    const report = captureSessionRecovery(dir);
    expect(report.activeTaskSelection).toBe('ambiguous');
    expect(report.activeTaskId).toBeUndefined();
    expect(report.candidateTasks).toHaveLength(2);
    expect(report.warnings.some((w) => /specify --task/i.test(w))).toBe(true);
  });

  it('never creates session_recovery.json when calling markSessionCleanExit on an idle dir', () => {
    const dir = makeDir();
    markSessionCleanExit(dir, 'watcher');
    expect(fs.existsSync(path.join(dir, '.hypersabmemory', 'session_recovery.json'))).toBe(false);
  });
});
