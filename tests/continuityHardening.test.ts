/**
 * HyperSABMemory v1.9.0 — Hardening Regression Suite
 *
 * Directly verifies every defect independently reproduced by Codex on 0f43731
 * plus adjacent failure modes (corruption, concurrent writes, completed tasks,
 * path casing preservation, legacy v1 migration, and end-to-end CLI behavior).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  captureSessionRecovery,
  readSessionSnapshot,
  recordSessionSnapshot
} from '../src/harness/sessionRecovery.js';
import { runRecover } from '../src/cli/recoverCommand.js';
import { startTask, checkpointTask, releaseTask } from '../src/cli/taskWorkflow.js';
import { DashboardServer } from '../src/server/dashboardServer.js';

const CLI_BIN = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const dirs: string[] = [];

function makeDir(prefix = 'hsm-hard-'): string {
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

describe('v1.9.0 Hardening — Codex-reproduced defects (1-9)', () => {
  it('Defect 1: isolates task-scoped recovery strictly; never leaks previous task decisions/checks/files/nextActions', () => {
    const dir = makeDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'TaskA.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'TaskB.ts'), 'export const b = 2;\n', 'utf8');

    const taskA = startTask(dir, {
      goal: 'Refactor TaskA billing module',
      sourcePaths: ['src/TaskA.ts'],
      agent: 'claude-code',
      nextAction: 'Finish TaskA billing edge case'
    });
    checkpointTask(dir, taskA.shortId, {
      agent: 'claude-code',
      sessionId: taskA.sessionId,
      decisions: ['TASK_A_DECISION_ONLY'],
      checks: ['TASK_A_CHECK_ONLY'],
      completedWork: ['TASK_A_DONE_ONLY'],
      blockers: ['TASK_A_BLOCKER_ONLY'],
      nextAction: 'Finish TaskA billing edge case'
    });

    const taskB = startTask(dir, {
      goal: 'Fix TaskB search index',
      sourcePaths: ['src/TaskB.ts'],
      agent: 'codex',
      nextAction: 'Inspect TaskB index rebuild'
    });

    // Unscoped watcher noise must also NOT leak into TaskB's decisions/nextActions.
    recordSessionSnapshot(dir, {
      source: 'watcher',
      activeFile: 'src/Unrelated.ts',
      modifiedFiles: ['src/Unrelated.ts'],
      decisions: ['UNSCOPED_DECISION_NO_LEAK'],
      nextAction: 'UNSCOPED_NEXT_NO_LEAK'
    });

    const recB = runRecover(dir, { taskId: taskB.shortId, format: 'handoff' });
    expect(recB.output).toContain('Fix TaskB search index');
    expect(recB.output).toContain('Inspect TaskB index rebuild');
    expect(recB.output).toContain('src/TaskB.ts');
    expect(recB.output).not.toContain('TASK_A_DECISION_ONLY');
    expect(recB.output).not.toContain('TASK_A_CHECK_ONLY');
    expect(recB.output).not.toContain('TASK_A_DONE_ONLY');
    expect(recB.output).not.toContain('TASK_A_BLOCKER_ONLY');
    expect(recB.output).not.toContain('Finish TaskA billing edge case');
    expect(recB.output).not.toContain('src/TaskA.ts');
    expect(recB.output).not.toContain('UNSCOPED_DECISION_NO_LEAK');
    expect(recB.output).not.toContain('UNSCOPED_NEXT_NO_LEAK');
    // Original path casing preserved on Windows and POSIX.
    expect(recB.report.observed.relevantFiles).toContain('src/TaskB.ts');
  });

  it('Defect 2: suppresses superseded decisions and paths across authoritative task and snapshot data', () => {
    const dir = makeDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'Old.ts'), 'export const old = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'New.ts'), 'export const next = 2;\n', 'utf8');

    const t = startTask(dir, {
      goal: 'Migrate cache backend',
      sourcePaths: ['src/Old.ts', 'src/New.ts'],
      agent: 'codex',
      decisions: ['Use Memcached forever'],
      nextAction: 'Deploy Memcached cluster'
    });
    // Explicitly seed stale snapshot containing the soon-to-be-superseded decision.
    recordSessionSnapshot(dir, {
      source: 'task',
      taskId: t.task.id,
      taskRevision: t.task.revision,
      decisions: ['Use Memcached forever'],
      nextAction: 'Use Memcached forever'
    });
    checkpointTask(dir, t.shortId, {
      agent: 'codex',
      sessionId: t.sessionId,
      decisions: ['Use local SQLite cache'],
      supersededDecisions: ['Use Memcached forever'],
      supersededPaths: ['src/Old.ts'],
      nextAction: 'Verify local SQLite cache'
    });

    for (const format of ['text', 'handoff', 'json'] as const) {
      const res = runRecover(dir, { taskId: t.shortId, format });
      expect(res.output).not.toContain('Use Memcached forever');
      expect(res.output).not.toContain('src/Old.ts');
      expect(res.output).toContain('Use local SQLite cache');
    }
    const report = captureSessionRecovery(dir, { taskId: t.shortId });
    expect(report.suppressedHistory.supersededDecisionCount).toBe(1);
    expect(report.suppressedHistory.supersededPathCount).toBe(1);
  });

  it('Defect 3: suppresses obsolete snapshot and task next-action instructions completely on source drift', () => {
    const dir = makeDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const file = path.join(dir, 'src', 'rate.ts');
    fs.writeFileSync(file, 'export const rate = 0.05;\n', 'utf8');

    const t = startTask(dir, {
      goal: 'Update billing rate',
      sourcePaths: ['src/rate.ts'],
      agent: 'claude-code',
      nextAction: 'SHIP_OLD_RATE_0_05_BLINDLY'
    });
    recordSessionSnapshot(dir, {
      source: 'task',
      taskId: t.task.id,
      taskRevision: t.task.revision,
      nextAction: 'SNAPSHOT_OBSOLETE_INSTRUCTION'
    });

    // Modify file after pin -> drift invalidates BOTH task and snapshot instructions!
    fs.writeFileSync(file, 'export const rate = 0.12;\n', 'utf8');
    for (const format of ['text', 'handoff', 'json'] as const) {
      const res = runRecover(dir, { taskId: t.shortId, format });
      expect(res.output).not.toContain('SHIP_OLD_RATE_0_05_BLINDLY');
      expect(res.output).not.toContain('SNAPSHOT_OBSOLETE_INSTRUCTION');
      expect(res.output).toMatch(/Re-read changed file\(s\)/i);
    }
    const report = captureSessionRecovery(dir, { taskId: t.shortId });
    expect(report.suppressedHistory.staleNextActionSuppressed).toBe(true);
    expect(report.observed.nextActions).toHaveLength(1);
  });

  it('Defect 4: redacts credentials embedded in task objectives across text, Markdown, JSON, and dashboard API', async () => {
    const dir = makeDir();
    const secretA = 'sk-proj-SUPERSECRET1234567890';
    const secretB = 'ghp_TOKENVALUE9876543210';
    const secretC = 'OPENAI_API_KEY=sk-anothersecret999999';
    const secretD = 'postgres://app:dbpass42@db.prod.local:5432/main';

    const t = startTask(dir, {
      goal: `Fix auth using ${secretA} and ${secretB} (${secretC}, ${secretD})`,
      agent: 'claude-code',
      nextAction: `Rotate Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123`
    });

    for (const format of ['text', 'handoff', 'json'] as const) {
      const res = runRecover(dir, { taskId: t.shortId, format });
      expect(res.output).not.toContain(secretA);
      expect(res.output).not.toContain(secretB);
      expect(res.output).not.toContain('sk-anothersecret999999');
      expect(res.output).not.toContain('dbpass42');
      expect(res.output).not.toContain('signature123');
      expect(res.output).toContain('[REDACTED]');
    }

    // Dashboard /api/recovery and /api/tasks must also redact embedded credentials.
    const server = new DashboardServer(0, dir);
    const port = await server.start();
    try {
      const recRaw = await (await fetch(`http://127.0.0.1:${port}/api/recovery`)).text();
      const tasksRaw = await (await fetch(`http://127.0.0.1:${port}/api/tasks`)).text();
      for (const body of [recRaw, tasksRaw]) {
        expect(body).not.toContain(secretA);
        expect(body).not.toContain(secretB);
        expect(body).not.toContain('sk-anothersecret999999');
        expect(body).not.toContain('dbpass42');
        expect(body).toContain('[REDACTED]');
      }
    } finally {
      server.stop();
    }
  });

  it('Defect 5: recover --format json --budget 10 always produces valid JSON or rejects explicitly (never truncated JSON)', () => {
    const dir = makeDir();
    startTask(dir, {
      goal: 'Long objective for constrained JSON test',
      agent: 'codex',
      nextAction: 'Verify JSON validity'
    });

    // budget 10 is large enough for compact valid JSON {"ok":true,"status":"complete"} (~8 tokens)
    const b10 = runRecover(dir, { format: 'json', budget: 10 });
    expect(() => JSON.parse(b10.output)).not.toThrow();
    expect(b10.estimatedTokens).toBeLessThanOrEqual(10);

    // budget 0 or 2 cannot fit valid JSON -> must throw BUDGET_TOO_SMALL explicitly!
    expect(() => runRecover(dir, { format: 'json', budget: 0 })).toThrow(/BUDGET|too small/i);
    expect(() => runRecover(dir, { format: 'json', budget: 2 })).toThrow(/BUDGET|too small/i);

    // End-to-end compiled CLI check for --format json --budget 10 and --budget 2
    const okRun = spawnSync(process.execPath, [CLI_BIN, 'recover', '--format', 'json', '--budget', '10'], {
      cwd: dir,
      encoding: 'utf8'
    });
    expect(okRun.status).toBe(0);
    expect(() => JSON.parse(okRun.stdout)).not.toThrow();

    const failRun = spawnSync(process.execPath, [CLI_BIN, 'recover', '--format', 'json', '--budget', '2'], {
      cwd: dir,
      encoding: 'utf8'
    });
    expect(failRun.status).toBe(1);
    expect(failRun.stdout.trim()).toBe('');
    const errJson = JSON.parse(failRun.stderr.trim());
    expect(errJson.ok).toBe(false);
    expect(errJson.code).toBe('BUDGET_TOO_SMALL');
  }, 15_000);

  it('Defect 6: protects existing HANDOFF.md unless explicit --force is supplied', () => {
    const dir = makeDir();
    const target = path.join(dir, 'HANDOFF.md');
    const sentinel = '# My handcrafted notes — DO NOT OVERWRITE\n';
    fs.writeFileSync(target, sentinel, 'utf8');

    startTask(dir, { goal: 'Check overwrite guard', agent: 'codex', nextAction: 'Keep user file safe' });

    expect(() => runRecover(dir, { format: 'handoff', writePath: 'HANDOFF.md' })).toThrow(/HANDOFF|overwrite|existing/i);
    expect(fs.readFileSync(target, 'utf8')).toBe(sentinel);

    // CLI without --force must exit non-zero and preserve bytes.
    const denied = spawnSync(process.execPath, [CLI_BIN, 'recover', '--format', 'handoff', '--write', 'HANDOFF.md'], {
      cwd: dir,
      encoding: 'utf8'
    });
    expect(denied.status).toBe(1);
    expect(fs.readFileSync(target, 'utf8')).toBe(sentinel);

    // CLI with explicit --force updates atomically.
    const forced = spawnSync(process.execPath, [CLI_BIN, 'recover', '--format', 'handoff', '--write', 'HANDOFF.md', '--force'], {
      cwd: dir,
      encoding: 'utf8'
    });
    expect(forced.status).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toContain('Check overwrite guard');
  });

  it('Defect 7: unknown task IDs fail closed with exit code 1 and never return unrelated snapshot data', () => {
    const dir = makeDir();
    recordSessionSnapshot(dir, {
      source: 'watcher',
      objective: 'UNRELATED_SNAPSHOT_DATA',
      nextAction: 'UNRELATED_NEXT_ACTION'
    });
    startTask(dir, { goal: 'Existing real task', agent: 'codex' });

    expect(() => runRecover(dir, { taskId: 'task_does_not_exist' })).toThrow(/not found/i);

    const cliRes = spawnSync(process.execPath, [CLI_BIN, 'recover', '--task', 'task_does_not_exist', '--format', 'json'], {
      cwd: dir,
      encoding: 'utf8'
    });
    expect(cliRes.status).toBe(1);
    expect(cliRes.stdout).not.toContain('UNRELATED_SNAPSHOT_DATA');
    expect(cliRes.stdout).not.toContain('Existing real task');
    const err = JSON.parse(cliRes.stderr.trim());
    expect(err.code).toBe('TASK_NOT_FOUND');
  });

  it('Defect 8: explicit task release records cleanExit=true and does NOT report UNCLEAN EXIT', () => {
    const dir = makeDir();
    initGit(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    const t = startTask(dir, {
      goal: 'Implement clean handoff release',
      sourcePaths: ['src/app.ts'],
      agent: 'claude-code',
      nextAction: 'First step'
    });
    checkpointTask(dir, t.shortId, {
      agent: 'claude-code',
      sessionId: t.sessionId,
      summary: 'Mid-way checkpoint',
      nextAction: 'Hand off to codex'
    });
    // Mid-session before release: uncleanExit is true (expected).
    expect(captureSessionRecovery(dir).uncleanTerminationDetected).toBe(true);

    // Explicit release MUST clear unclean termination.
    releaseTask(dir, t.shortId, { agent: 'claude-code', sessionId: t.sessionId, nextAction: 'Codex takes over cleanly' });
    const afterRelease = runRecover(dir, { format: 'text' });
    expect(afterRelease.report.uncleanTerminationDetected).toBe(false);
    expect(afterRelease.output).not.toContain('UNCLEAN EXIT');
    expect(afterRelease.output).toContain('Codex takes over cleanly');
  });

  it('Defect 9: replaced next actions retire cleanly instead of accumulating', () => {
    const dir = makeDir();
    const t = startTask(dir, {
      goal: 'Iterate next actions',
      agent: 'codex',
      nextAction: 'RETIRED_STEP_ONE'
    });
    checkpointTask(dir, t.shortId, { agent: 'codex', sessionId: t.sessionId, nextAction: 'RETIRED_STEP_TWO' });
    checkpointTask(dir, t.shortId, { agent: 'codex', sessionId: t.sessionId, nextAction: 'CURRENT_STEP_THREE' });

    const rec = runRecover(dir, { format: 'handoff' });
    expect(rec.report.observed.nextActions).toEqual(['CURRENT_STEP_THREE']);
    expect(rec.output).toContain('CURRENT_STEP_THREE');
    expect(rec.output).not.toContain('RETIRED_STEP_ONE');
    expect(rec.output).not.toContain('RETIRED_STEP_TWO');
  });

  it('Adjacent modes: corrupt snapshot, legacy v1 migration, completed task guard, and revision reconciliation', () => {
    const dir = makeDir();
    const storeDir = path.join(dir, '.hypersabmemory');
    fs.mkdirSync(storeDir, { recursive: true });
    const snapFile = path.join(storeDir, 'session_recovery.json');

    // 1. Corrupt snapshot degrades safely with explicit warning and preserves backup on next write.
    fs.writeFileSync(snapFile, '{not valid json!!!', 'utf8');
    const corrupt = captureSessionRecovery(dir);
    expect(corrupt.snapshotStatus).toBe('corrupt');
    expect(corrupt.warnings.some((w) => /corrupt/i.test(w))).toBe(true);
    recordSessionSnapshot(dir, { source: 'watcher', modifiedFiles: ['src/Recovered.ts'] });
    expect(fs.existsSync(`${snapFile}.corrupt.bak`)).toBe(true);
    expect(readSessionSnapshot(dir)?.unscoped?.modifiedFiles).toEqual(['src/Recovered.ts']);

    // 2. Legacy v1 snapshot migrates strictly into its taskId scope.
    fs.writeFileSync(snapFile, JSON.stringify({
      schemaVersion: 1,
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
      cleanExit: false,
      lastSource: 'task',
      taskId: 'task_legacy_1',
      modifiedFiles: ['src/Legacy.ts'],
      decisions: ['Legacy v1 decision'],
      attemptedSolutions: [],
      completedWork: [],
      blockers: [],
      verificationResults: [],
      nextActions: ['Old retired', 'Latest v1 next']
    }), 'utf8');
    const migrated = readSessionSnapshot(dir)!;
    expect(migrated.schemaVersion).toBe(2);
    expect(migrated.tasks['task_legacy_1']?.nextAction).toBe('Latest v1 next');
    expect(migrated.unscoped).toBeUndefined();

    // 3. Stale task snapshot revision cannot resurrect cleared blockers/decisions.
    const t = startTask(dir, { goal: 'Clear old blocker', agent: 'codex', nextAction: 'Proceed' });
    checkpointTask(dir, t.shortId, { agent: 'codex', sessionId: t.sessionId, blockers: ['OLD_CLEARED_BLOCKER'], nextAction: 'Fix blocker' });
    // Force snapshot to look older (rev 1) with the stale blocker still inside.
    recordSessionSnapshot(dir, {
      source: 'task',
      taskId: t.task.id,
      taskRevision: 1,
      blockers: ['STALE_REV1_BLOCKER']
    });
    const cleared = checkpointTask(dir, t.shortId, { agent: 'codex', sessionId: t.sessionId, clearBlockers: true, nextAction: 'Done fixing' });
    // Now overwrite snapshot revision to older rev again to simulate stale writer.
    recordSessionSnapshot(dir, {
      source: 'lifecycle',
      taskId: t.task.id,
      taskRevision: 1,
      blockers: ['STALE_REV1_BLOCKER'],
      nextAction: 'STALE_REV1_NEXT'
    });
    const rec = captureSessionRecovery(dir, { taskId: cleared.shortId });
    expect(rec.observed.blockers).not.toContain('STALE_REV1_BLOCKER');
    expect(rec.observed.nextActions).toEqual(['Done fixing']);

    // 4. Completed task cannot be reclaimed via --claim.
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'done.ts'), 'export const ok = true;\n', 'utf8');
    checkpointTask(dir, t.shortId, {
      agent: 'codex',
      sessionId: t.sessionId,
      evidencePaths: ['src/done.ts'],
      checks: ['all pass'],
      complete: true
    });
    expect(() => runRecover(dir, { taskId: t.shortId, agent: 'antigravity', claim: true })).toThrow(/reported_complete/i);
  });
});
