import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TaskError, TaskLedger } from '../src/memory/taskLedger.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import {
  checkpointTask,
  formatTaskError,
  listTasks,
  releaseTask,
  resolveTask,
  resumeTask,
  showTask,
  startTask,
  TaskWorkflowError
} from '../src/cli/taskWorkflow.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];
function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-task-wf-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('task workflow CLI layer', () => {
  it('supports 1-step start, prefix resolution, append checkpoint, release, and cross-agent resume', () => {
    const ws = makeWorkspace();
    const started = startTask(ws, {
      goal: 'Fix pagination bug in routes.ts',
      acceptanceCriteria: ['GET /items preserves cursor'],
      sourcePaths: ['src/app.ts'],
      nextAction: 'Add cursor boundary test',
      agent: 'codex-agent'
    });

    expect(started.claimed).toBe(true);
    expect(started.task.state).toBe('claimed');
    expect(started.task.owner).toBe('codex-agent');
    expect(started.task.revision).toBe(1);
    expect(started.task.leaseGeneration).toBe(1);
    expect(started.usedDefaultAcceptance).toBe(false);

    // Omitted ID resolves cleanly when only one active task exists
    const cp1 = checkpointTask(ws, undefined, {
      agent: 'codex-agent',
      sessionId: started.sessionId,
      summary: 'Implemented cursor offset fix',
      decisions: ['Use opaque base64 cursor'],
      completedWork: ['Updated src/app.ts handler'],
      checks: ['npm test passed']
    });
    expect(cp1.task.revision).toBe(2);

    // Second checkpoint appends without wiping earlier decisions/completedWork
    const cp2 = checkpointTask(ws, started.shortId.slice(5), {
      agent: 'codex-agent',
      sessionId: started.sessionId,
      decisions: ['Use opaque base64 cursor', 'Keep limit <= 100'],
      completedWork: ['Added regression test'],
      openIssues: ['Check null cursor edge case'],
      rememberDecisions: true
    });
    expect(cp2.task.decisions).toEqual(['Use opaque base64 cursor', 'Keep limit <= 100']);
    expect(cp2.task.completedWork).toEqual(['Updated src/app.ts handler', 'Added regression test']);
    expect(cp2.rememberedDecisions).toEqual(['Use opaque base64 cursor', 'Keep limit <= 100']);

    const memories = new TemporalMemoryEngine(ws).getActive();
    expect(memories.some((m) => m.content === 'Keep limit <= 100')).toBe(true);

    // Release with handoff note -> unclaimed ready
    const rel = releaseTask(ws, started.shortId, {
      agent: 'codex-agent',
      sessionId: started.sessionId,
      summary: 'Ready for review',
      nextAction: 'Review diff and run integration checks'
    });
    expect(rel.task.state).toBe('ready');
    expect(rel.task.owner).toBeUndefined();
    expect(rel.task.nextAction).toBe('Review diff and run integration checks');

    // Gemini agent resumes cleanly, sees current source, clears resolved issue, and completes with evidence
    const resumed = resumeTask(ws, started.shortId, { agent: 'gemini-reviewer' });
    expect(resumed.action).toBe('acquired');
    expect(resumed.task.owner).toBe('gemini-reviewer');
    expect(resumed.context.sources[0]?.status).toBe('current');

    fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const version = 2;\n', 'utf8');
    const inspected = showTask(ws, started.shortId);
    expect(inspected.context.sources[0]?.status).toBe('modified');
    expect(inspected.context.warnings.some((w) => w.includes('src/app.ts: modified'))).toBe(true);

    const done = checkpointTask(ws, started.shortId, {
      agent: 'gemini-reviewer',
      sessionId: resumed.sessionId,
      clearIssues: true,
      evidencePaths: ['src/app.ts'],
      checks: ['vitest 12/12 pass'],
      complete: true
    });
    expect(done.task.state).toBe('reported_complete');
    expect(done.task.openIssues).toEqual([]);
    expect(listTasks(ws)).toHaveLength(0);
    expect(listTasks(ws, { all: true })).toHaveLength(1);
  });

  it('never bypasses active lease conflicts, revision conflicts, or multi-task ambiguity', () => {
    const ws = makeWorkspace();
    const t1 = startTask(ws, { goal: 'Task one', agent: 'codex-1' });
    const t2 = startTask(ws, { goal: 'Task two', agent: 'codex-2' });

    // Two active tasks -> omitting ID must fail closed
    expect(() => resolveTask(new TaskLedger(ws))).toThrowError(/2 active tasks exist/);

    // Resuming an actively owned task as another agent must fail closed (CLAIM_CONFLICT)
    let conflictErr: unknown;
    try {
      resumeTask(ws, t1.shortId, { agent: 'gemini-intruder' });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeTruthy();
    expect(formatTaskError(conflictErr, t1.shortId)).toContain('Held by codex-1');
    expect(formatTaskError(conflictErr, t1.shortId)).toContain('task release');

    // Wrong agent cannot checkpoint or release t1
    expect(() =>
      checkpointTask(ws, t1.shortId, { agent: 'gemini-intruder', summary: 'hijack' })
    ).toThrowError(/current task owner/i);
    expect(() =>
      releaseTask(ws, t1.shortId, { agent: 'gemini-intruder' })
    ).toThrowError(/current task owner/i);

    // Explicit stale --revision fails closed with REVISION_CONFLICT
    checkpointTask(ws, t1.shortId, { agent: 'codex-1', sessionId: t1.sessionId, summary: 'advance to r2' });
    expect(() =>
      checkpointTask(ws, t1.shortId, { agent: 'codex-1', sessionId: t1.sessionId, revision: 1, summary: 'stale write' })
    ).toThrowError(/revision changed/i);

    // Same owner active resume renews cleanly ONLY with matching session identity
    const renewed = resumeTask(ws, t2.shortId, { agent: 'codex-2', sessionId: t2.sessionId, leaseMinutes: 20 });
    expect(renewed.action).toBe('renewed');
    expect(renewed.task.leaseGeneration).toBe(t2.task.leaseGeneration);
  });

  it('reclaims expired leases cleanly and surfaces stale sources on resume', () => {
    const ws = makeWorkspace();
    const t0 = new Date('2026-11-29T10:00:00.000Z');
    const later = new Date('2026-11-29T10:30:00.000Z');
    const ledger = new TaskLedger(ws, { now: () => t0 });
    const created = ledger.create({
      goal: 'Run interrupted migration',
      acceptanceCriteria: ['Schema updated cleanly'],
      sourceRefs: ['src/app.ts']
    });
    ledger.claim({ taskId: created.id, agentId: 'old-session', leaseMinutes: 5 });
    expect(later.getTime()).toBeGreaterThan(t0.getTime());

    // Edit source while lease was left behind
    fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const version = 99;\n', 'utf8');

    const resumed = resumeTask(ws, created.id, { agent: 'fresh-session' });
    expect(resumed.action).toBe('acquired');
    expect(resumed.leaseWasExpired).toBe(true);
    expect(resumed.previousOwner).toBe('old-session');
    expect(resumed.context.warnings.some((w) => w.includes('src/app.ts: modified'))).toBe(true);
  });

  it('runs end-to-end via compiled CLI commands with --json output and exit codes', () => {
    const ws = makeWorkspace();
    const runCli = (args: string[]) =>
      execFileSync(process.execPath, [cliEntry, ...args], { cwd: ws, encoding: 'utf8', stdio: 'pipe' });

    const startOut = JSON.parse(runCli([
      'task', 'start', 'CLI workflow smoke',
      '--source', 'src/app.ts',
      '--agent', 'cli-tester',
      '--json'
    ])) as { ok: boolean; shortId: string; sessionId: string; task: { state: string } };
    expect(startOut.ok).toBe(true);
    expect(startOut.task.state).toBe('claimed');

    const cpOut = JSON.parse(runCli([
      'task', 'checkpoint', startOut.shortId,
      '--agent', 'cli-tester',
      '--session', startOut.sessionId,
      '--done', 'Patched file',
      '--evidence', 'src/app.ts',
      '--check', 'vitest pass',
      '--complete',
      '--json'
    ])) as { ok: boolean; task: { state: string } };
    expect(cpOut.ok).toBe(true);
    expect(cpOut.task.state).toBe('reported_complete');

    const listAllOut = JSON.parse(runCli(['task', 'list', '--all', '--json'])) as { count: number };
    expect(listAllOut.count).toBe(1);

    // Non-zero exit code on missing/conflicting task claim via CLI
    const t2 = JSON.parse(runCli(['task', 'start', 'Second CLI task', '--agent', 'owner-a', '--json'])) as { shortId: string };
    expect(() => runCli(['task', 'resume', t2.shortId, '--agent', 'owner-b', '--json'])).toThrow();
  }, 30_000);

  it('prevents anonymous session identity collisions and requires explicit agent for mutations', () => {
    const ws = makeWorkspace();
    const prevEnv = process.env.HYPERSABMEMORY_AGENT;
    delete process.env.HYPERSABMEMORY_AGENT;
    try {
      const s1 = startTask(ws, { goal: 'Session isolation check' });
      expect(s1.agentIdGenerated).toBe(true);
      expect(s1.agentId).toMatch(/^cli:.+:[0-9a-f]{8}$/);

      // A second anonymous resume receives a distinct session ID and must hit CLAIM_CONFLICT
      expect(() => resumeTask(ws, s1.shortId)).toThrowError(/already claimed/i);

      // Anonymous checkpoint & release fail closed with AGENT_ID_REQUIRED
      let cpErr: unknown;
      try {
        checkpointTask(ws, s1.shortId, { summary: 'anonymous edit' });
      } catch (err) {
        cpErr = err;
      }
      expect(cpErr).toBeInstanceOf(TaskWorkflowError);
      expect((cpErr as TaskWorkflowError).code).toBe('AGENT_ID_REQUIRED');

      let relErr: unknown;
      try {
        releaseTask(ws, s1.shortId);
      } catch (err) {
        relErr = err;
      }
      expect(relErr).toBeInstanceOf(TaskWorkflowError);
      expect((relErr as TaskWorkflowError).code).toBe('AGENT_ID_REQUIRED');
    } finally {
      if (prevEnv !== undefined) process.env.HYPERSABMEMORY_AGENT = prevEnv;
    }
  });

  it('pre-validates leases, starts/releases atomically, and formats TASK_COMMIT_UNCERTAIN recovery', () => {
    const ws = makeWorkspace();
    expect(() =>
      startTask(ws, { goal: 'Bad lease', agent: 'dev-a', leaseMinutes: 0 })
    ).toThrowError(/Lease duration/i);
    // No orphaned task left behind when lease pre-validation fails
    expect(listTasks(ws, { all: true })).toHaveLength(0);

    // Single-mutation createAndClaim starts claimed at r1, leaseGen=1
    const started = startTask(ws, { goal: 'Atomic start task', agent: 'dev-a' });
    expect(started.task.state).toBe('claimed');
    expect(started.task.revision).toBe(1);
    expect(started.task.leaseGeneration).toBe(1);

    // Single-mutation checkpointAndRelease updates summary + releases lease in one revision bump
    const released = releaseTask(ws, started.shortId, {
      agent: 'dev-a',
      sessionId: started.sessionId,
      summary: 'Atomic handoff',
      nextAction: 'Continue review'
    });
    expect(released.task.state).toBe('ready');
    expect(released.task.owner).toBeUndefined();
    expect(released.task.revision).toBe(2);
    expect(released.task.summary).toBe('Atomic handoff');

    // TASK_COMMIT_UNCERTAIN recovery guidance includes taskId and revision
    const uncertain = new TaskError('TASK_COMMIT_UNCERTAIN', 'The task ledger was replaced, but the SQLite coordinator commit failed.', {
      taskId: started.task.id,
      revision: 3
    });
    const formatted = formatTaskError(uncertain);
    expect(formatted).toContain(started.shortId);
    expect(formatted).toContain('r3');
    expect(formatted).toContain('task show');
  });

  it('rejects duplicate starts cleanly across concurrent OS processes', async () => {
    const ws = makeWorkspace();
    const runStart = (agent: string) => new Promise<{ code: number; stdout: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cliEntry, 'task', 'start', 'Concurrent duplicate goal', '--agent', agent, '--json'],
        { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 1, stdout }));
    });

    const [a, b] = await Promise.all([runStart('proc-a'), runStart('proc-b')]);
    const results = [a, b].map((item) => ({ code: item.code, body: JSON.parse(item.stdout) as { ok: boolean; code?: string; shortId?: string } }));
    const winners = results.filter((r) => r.code === 0 && r.body.ok);
    const losers = results.filter((r) => r.code !== 0 && r.body.code === 'DUPLICATE_TASK');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(listTasks(ws)).toHaveLength(1);
  }, 30_000);

  it('rejects empty/conflicting checkpoints, blocks silent stale ref refreshes, and enforces decision provenance', () => {
    const ws = makeWorkspace();
    fs.writeFileSync(path.join(ws, 'src', 'other.ts'), 'export const other = 1;\n', 'utf8');
    const started = startTask(ws, {
      goal: 'Guard stale refs & provenance',
      sourcePaths: ['src/app.ts'],
      agent: 'codex-1'
    });

    // Empty checkpoint fails closed without bumping revision
    let emptyErr: unknown;
    try {
      checkpointTask(ws, started.shortId, { agent: 'codex-1', sessionId: started.sessionId });
    } catch (err) {
      emptyErr = err;
    }
    expect((emptyErr as TaskWorkflowError).code).toBe('NO_CHANGES');
    expect(showTask(ws, started.shortId).task.revision).toBe(1);

    // Conflicting --complete and --state blocked fails closed
    expect(() =>
      checkpointTask(ws, started.shortId, { agent: 'codex-1', sessionId: started.sessionId, complete: true, state: 'blocked' })
    ).toThrowError(/Cannot combine --complete/i);

    // Modify pinned src/app.ts on disk
    fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const version = 2;\n', 'utf8');

    // Appending src/other.ts WITHOUT re-passing stale src/app.ts must fail closed (STALE_REF_REFRESH_BLOCKED)
    let staleBlockErr: unknown;
    try {
      checkpointTask(ws, started.shortId, {
        agent: 'codex-1',
        sessionId: started.sessionId,
        sourcePaths: ['src/other.ts']
      });
    } catch (err) {
      staleBlockErr = err;
    }
    expect(staleBlockErr).toBeInstanceOf(TaskWorkflowError);
    expect((staleBlockErr as TaskWorkflowError).code).toBe('STALE_REF_REFRESH_BLOCKED');
    expect(showTask(ws, started.shortId).context.sources[0]?.status).toBe('modified');

    // Promoting decisions while pinned source is stale must fail closed (STALE_SOURCES_FOR_PROMOTION)
    let promoStaleErr: unknown;
    try {
      checkpointTask(ws, started.shortId, {
        agent: 'codex-1',
        sessionId: started.sessionId,
        decisions: ['Unverified decision on stale file'],
        rememberDecisions: true
      });
    } catch (err) {
      promoStaleErr = err;
    }
    expect(promoStaleErr).toBeInstanceOf(TaskWorkflowError);
    expect((promoStaleErr as TaskWorkflowError).code).toBe('STALE_SOURCES_FOR_PROMOTION');

    // Explicitly re-passing src/app.ts alongside src/other.ts succeeds and records agent-reported provenance
    const okCp = checkpointTask(ws, started.shortId, {
      agent: 'codex-1',
      sessionId: started.sessionId,
      sourcePaths: ['src/app.ts', 'src/other.ts'],
      decisions: ['Re-read app.ts v2 and confirmed contract'],
      rememberDecisions: true
    });
    expect(okCp.context.sources.every((s) => s.status === 'current')).toBe(true);
    const active = new TemporalMemoryEngine(ws).getActive();
    const rec = active.find((m) => m.content === 'Re-read app.ts v2 and confirmed contract');
    expect(rec?.tags).toContain('agent-reported');
    expect(rec?.tags).toContain('agent:codex-1');
    expect(rec?.intent).toContain('Agent-reported decision by codex-1');

    // Verify stale evidenceRefs are also protected against silent re-hash
    checkpointTask(ws, started.shortId, {
      agent: 'codex-1',
      sessionId: started.sessionId,
      evidencePaths: ['src/app.ts']
    });
    fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const version = 3;\n', 'utf8');
    let staleEvErr: unknown;
    try {
      checkpointTask(ws, started.shortId, {
        agent: 'codex-1',
        sessionId: started.sessionId,
        evidencePaths: ['src/other.ts']
      });
    } catch (err) {
      staleEvErr = err;
    }
    expect((staleEvErr as TaskWorkflowError).code).toBe('STALE_REF_REFRESH_BLOCKED');
  });
});
