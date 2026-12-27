import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { readSessionCredential } from '../src/memory/sessionCredentials.js';
import {
  checkpointTask,
  releaseTask,
  resumeTask,
  startTask
} from '../src/cli/taskWorkflow.js';
import { runRecover } from '../src/cli/recoverCommand.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';
import { RelayLifecycleEngine } from '../src/hooks/relayLifecycle.js';
import { projectTask } from '../src/harness/taskProjection.js';
import { restoreTaskContext } from '../src/harness/taskContext.js';
import { buildSurgicalEditSlice } from '../src/harness/surgicalSlice.js';
import { StructuralGraphEngine } from '../src/memory/structuralGraph.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { DashboardServer } from '../src/server/dashboardServer.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { captureSessionRecovery } from '../src/harness/sessionRecovery.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];

function makeWorkspace(prefix = 'hm-coord-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

describe('v1.9.0-preview.2 — P0 Session Ownership Integrity', () => {
  it('blocks same-agent acquisition takeover across TaskLedger, resumeTask, and recover --claim', () => {
    const ws = makeWorkspace();
    const ledger = new TaskLedger(ws);
    const task = ledger.create({ goal: 'Exclusive lease', acceptanceCriteria: ['one session'] });

    const acq = ledger.claimWithSession({ taskId: task.id, agentId: 'codex', leaseMinutes: 10 });
    expect(acq.leaseSession?.sessionId).toBeTruthy();
    expect(acq.leaseSession?.leaseToken).toBeTruthy();

    // Same agentId acquire on active unexpired lease MUST fail closed.
    expect(() => ledger.claim({ taskId: task.id, agentId: 'codex', leaseMinutes: 10 })).toThrow(/already claimed/i);
    expect(() => ledger.claimWithSession({ taskId: task.id, agentId: 'codex', leaseMinutes: 10 })).toThrow(/already claimed/i);

    // Independent CLI/workflow session with same agentId cannot renew or claim.
    expect(() => resumeTask(ws, task.id, { agent: 'codex', sessionId: 'other-session' })).toThrow(/already|different session|owner/i);
    expect(() => resumeTask(ws, task.id, { agent: 'codex' })).toThrow(/already|different session/i);
    expect(() => runRecover(ws, { taskId: task.id, agent: 'codex', claim: true })).toThrow(/already|different session/i);

    // Matching session credential CAN renew cleanly without advancing leaseGeneration.
    const renewed = ledger.claim({
      taskId: task.id,
      agentId: 'codex',
      action: 'renew',
      sessionId: acq.leaseSession!.sessionId,
      leaseToken: acq.leaseSession!.leaseToken,
      leaseGeneration: acq.task.leaseGeneration
    });
    expect(renewed.leaseGeneration).toBe(acq.task.leaseGeneration);
    expect(renewed.revision).toBe(acq.task.revision + 1);
  });

  it('rejects stale session checkpoint, release, and renewal after lease expiry and same-agent reacquisition', () => {
    const ws = makeWorkspace();
    let nowMs = Date.now();
    const ledger = new TaskLedger(ws, { now: () => new Date(nowMs) });
    const s1 = ledger.createAndClaimWithSession({
      goal: 'Session handoff fencing',
      acceptanceCriteria: ['no stale overwrite'],
      agentId: 'codex',
      sessionId: 'sess-1',
      leaseMinutes: 1
    });

    // Advance past expiry and reacquire with a new session using the SAME agentId.
    nowMs += 120_000;
    const s2 = ledger.claimWithSession({
      taskId: s1.task.id,
      agentId: 'codex',
      action: 'acquire',
      sessionId: 'sess-2',
      leaseMinutes: 10
    });
    expect(s2.task.leaseGeneration).toBe(2);

    const s2Cp = ledger.checkpoint({
      taskId: s1.task.id,
      agentId: 'codex',
      sessionId: 'sess-2',
      leaseToken: s2.leaseSession!.leaseToken,
      expectedRevision: s2.task.revision,
      leaseGeneration: s2.task.leaseGeneration,
      summary: 'SESSION-2-AUTHORITATIVE'
    });

    // Older Session 1 attempts with old OR adopted rev/gen MUST all fail closed.
    expect(() =>
      ledger.checkpoint({
        taskId: s1.task.id,
        agentId: 'codex',
        sessionId: 'sess-1',
        leaseToken: s1.leaseSession.leaseToken,
        expectedRevision: s2Cp.revision,
        leaseGeneration: s2Cp.leaseGeneration,
        summary: 'STALE-OVERWRITE'
      })
    ).toThrow(/Session identity|credential/i);

    expect(() =>
      ledger.claim({
        taskId: s1.task.id,
        agentId: 'codex',
        action: 'release',
        sessionId: 'sess-1',
        leaseToken: s1.leaseSession.leaseToken,
        leaseGeneration: s2Cp.leaseGeneration
      })
    ).toThrow(/Session identity|credential/i);

    expect(() =>
      ledger.claim({
        taskId: s1.task.id,
        agentId: 'codex',
        action: 'renew',
        sessionId: 'sess-1',
        leaseToken: s1.leaseSession.leaseToken,
        leaseGeneration: s2Cp.leaseGeneration
      })
    ).toThrow(/Session identity|credential/i);

    // Public task metadata and tasks.json MUST NOT contain plaintext leaseToken.
    const rawTasks = fs.readFileSync(path.join(ws, '.hypersabmemory', 'tasks.json'), 'utf8');
    expect(rawTasks).not.toContain(s2.leaseSession!.leaseToken);
    expect(rawTasks).not.toContain(s1.leaseSession.leaseToken);
    expect(ledger.get(s1.task.id).summary).toBe('SESSION-2-AUTHORITATIVE');

    // Never silently adopt via CLI even with only --agent codex.
    const res = (() => {
      try {
        execFileSync(process.execPath, [cliEntry, 'task', 'checkpoint', s1.task.id, '--agent', 'codex', '--summary', 'CLI-BYPASS', '--json'], {
          cwd: ws,
          encoding: 'utf8',
          stdio: 'pipe'
        });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    })();
    expect(res.ok).toBe(false);
    expect(ledger.get(s1.task.id).summary).toBe('SESSION-2-AUTHORITATIVE');
  });

  it('enforces session-bound ownership in MCP task tools and relayLifecycle.recordObservedCheckpoint', () => {
    const ws = makeWorkspace();
    const ledger = new TaskLedger(ws);
    const created = executeTaskTool(ws, ledger, 'hypersabmemory_task_create', {
      goal: 'MCP & hook session binding',
      acceptanceCriteria: ['verified'],
      agentId: 'codex',
      sessionId: 'mcp-s1'
    })!;
    expect(created.isError).not.toBe(true);
    const meta = created.structuredContent as { taskId: string; revision: number; leaseGeneration: number; sessionId: string; leaseToken: string };
    expect(meta.sessionId).toBe('mcp-s1');
    expect(meta.leaseToken).toMatch(/^lt_/);

    // MCP checkpoint with wrong token fails closed.
    const badCp = executeTaskTool(ws, ledger, 'hypersabmemory_task_checkpoint', {
      taskId: meta.taskId,
      agentId: 'codex',
      sessionId: 'mcp-s1',
      leaseToken: 'lt_wrong_token_000000000000',
      expectedRevision: meta.revision,
      leaseGeneration: meta.leaseGeneration,
      summary: 'bad'
    })!;
    expect(badCp.isError).toBe(true);

    // Hook recordObservedCheckpoint without credentials refuses to adopt newer ownership.
    const engine = new RelayLifecycleEngine({ ledgerProvider: (dir) => new TaskLedger(dir) });
    const deniedHook = engine.recordObservedCheckpoint(
      ws,
      { workspaceDir: ws, canonicalRoot: ws, sessionId: 'other-hook-sess', actor: 'codex', trust: 'trusted_in_process' },
      { taskId: meta.taskId, summary: 'rogue hook write' }
    );
    expect(deniedHook.status).toBe('unavailable');
    expect(deniedHook.reason).toContain('SESSION_OWNERSHIP_REQUIRED');

    // Hook WITH matching credentials commits cleanly.
    const okHook = engine.recordObservedCheckpoint(
      ws,
      {
        workspaceDir: ws,
        canonicalRoot: ws,
        sessionId: 'mcp-s1',
        actor: 'codex',
        leaseToken: meta.leaseToken,
        expectedRevision: meta.revision,
        leaseGeneration: meta.leaseGeneration,
        trust: 'trusted_in_process'
      },
      { taskId: meta.taskId, summary: 'authenticated hook write' }
    );
    expect(okHook.status).toBe('committed');
    expect(ledger.get(meta.taskId).summary).toBe('authenticated hook write');

    // task_context NEVER leaks plaintext leaseToken.
    const ctx = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: meta.taskId, compact: true })!;
    expect(JSON.stringify(ctx)).not.toContain(meta.leaseToken);
  });

  it('tracks private credentials per (workspace, taskId, sessionId) and clears them on release', () => {
    const ws = makeWorkspace();
    const started = startTask(ws, { goal: 'Credential lifecycle', agent: 'dev', sessionId: 'sess-alpha' });
    expect(readSessionCredential(ws, started.task.id, 'sess-alpha')).not.toBeNull();
    expect(readSessionCredential(ws, started.task.id, 'sess-beta')).toBeNull();

    checkpointTask(ws, started.shortId, { agent: 'dev', sessionId: 'sess-alpha', summary: 'step 1' });
    expect(readSessionCredential(ws, started.task.id, 'sess-alpha')?.revision).toBe(2);

    releaseTask(ws, started.shortId, { agent: 'dev', sessionId: 'sess-alpha' });
    expect(readSessionCredential(ws, started.task.id, 'sess-alpha')).toBeNull();
  });
});

describe('v1.9.0-preview.2 — P1 Supersession Precision', () => {
  it('distinguishes qualified, negated, exception, Unicode, hyphenated, and exact retired statements deterministically', () => {
    const ws = makeWorkspace();
    const ledger = new TaskLedger(ws);
    const created = ledger.createAndClaim({
      goal: 'Supersession precision matrix',
      acceptanceCriteria: ['precise filtering'],
      agentId: 'a',
      decisions: ['Use old cache', 'Use café cache', 'Use SQLite for task coordination.']
    });
    const task = ledger.checkpoint({
      taskId: created.id,
      agentId: 'a',
      expectedRevision: created.revision,
      leaseGeneration: created.leaseGeneration,
      supersededDecisions: ['Use old cache', 'Use café cache', 'Use SQLite for task coordination.']
    });
    const p = projectTask(task);

    // Must SUPPRESS exact standalone, wrapped, numbered, whitespace, and verbatim reference leaks:
    for (const s of [
      'Use old cache',
      'Use  old   cache',
      'Decision: Use old cache.',
      '1| Decision: Use old cache',
      'L2: Use old cache',
      'Rationale: Use old cache',
      'Use café cache',
      'Replaced Use SQLite for task coordination. because locks differed.',
      'Supersedes Use SQLite for task coordination.',
      'Do not revert to Use SQLite for task coordination.'
    ]) {
      expect(p.allowsStatement(s), `expected suppressed: ${s}`).toBe(false);
    }

    // Must ALLOW legitimate qualifications, exceptions, negations, identifier extensions, and Unicode boundaries:
    for (const s of [
      'Use old cache only in fixtures',
      'Use old cache except when offline',
      'Use old cache unless invalidated',
      'Use old cache for testing',
      'Use old cache in dev',
      'Use old cache (fixtures only)',
      'Use old cache-v2',
      'Do not use old cache',
      'Never use old cache',
      'Use café cache only in dev',
      'Use caféキャッシュ',
      'Keep Redis TTL at 60s'
    ]) {
      expect(p.allowsStatement(s), `expected allowed: ${s}`).toBe(true);
    }

    // Mixed multi-line evidence keeps legitimate qualified/sibling lines while dropping retired line.
    const mixed = ['Use old cache', 'Use old cache only in fixtures', 'Keep timeout at 5s'].join('\n');
    expect(p.filterStatementLines(mixed)).toBe('Use old cache only in fixtures\nKeep timeout at 5s');
  });

  it('preserves qualified statements while suppressing retired ones across CLI, MCP, recover, and dashboard', async () => {
    const ws = makeWorkspace();
    const retired = 'Use old cache';
    const qualified = 'Use old cache only in fixtures';
    fs.writeFileSync(path.join(ws, 'Architecture.md'), `Decision: ${retired}\nDecision: ${qualified}\n`, 'utf8');
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', qualified, [], { artifacts: ['Architecture.md'] });

    const s = startTask(ws, {
      goal: 'Cache migration',
      sourcePaths: ['Architecture.md'],
      decisions: [retired, qualified],
      agent: 'codex',
      nextAction: retired
    });
    checkpointTask(ws, s.shortId, {
      agent: 'codex',
      sessionId: s.sessionId,
      supersededDecisions: [retired]
    });

    const ledger = new TaskLedger(ws);
    const task = ledger.get(s.task.id);
    for (const opts of [{}, { compact: true }, { brief: true }, { adaptive: true }, { surgical: true }]) {
      const view = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, ...opts })!;
      expect(view.isError).not.toBe(true);
      expect(JSON.stringify(view.content)).toContain(qualified);
    }
    const rec = runRecover(ws, { taskId: task.id, format: 'handoff' });
    expect(rec.output).toContain(qualified);
    expect(rec.report.observed.decisions).toEqual([qualified]);
    expect(rec.report.observed.nextActions).not.toContain(retired);

    const server = new DashboardServer(0, ws);
    const port = await server.start();
    try {
      const tasksRes = await (await fetch(`http://127.0.0.1:${port}/api/tasks`)).json() as { tasks: Array<{ nextAction: string }> };
      expect(tasksRes.tasks[0].nextAction).toBe('');
      const recRes = await (await fetch(`http://127.0.0.1:${port}/api/recovery`)).json() as { observed: { decisions: string[] } };
      expect(recRes.observed.decisions).toEqual([qualified]);
    } finally {
      server.stop();
    }

    // Source bytes and historical store records remain completely untouched.
    expect(fs.readFileSync(path.join(ws, 'Architecture.md'), 'utf8')).toBe(`Decision: ${retired}\nDecision: ${qualified}\n`);
  });
});

describe('v1.9.0-preview.2 — P1 Context Reliability', () => {
  it('detects changed, deleted, renamed, and restored sources without presenting stale evidence as verified', () => {
    const ws = makeWorkspace();
    const original = 'export const value = 42;\n';
    const fileA = path.join(ws, 'src', 'a.ts');
    const fileB = path.join(ws, 'src', 'b.ts');
    fs.writeFileSync(fileA, original, 'utf8');

    const ledger = new TaskLedger(ws);
    const task = ledger.create({ goal: 'Source lifecycle', acceptanceCriteria: ['ok'], sourceRefs: ['src/a.ts'] });

    // 1. Changed
    fs.writeFileSync(fileA, 'export const value = 99;\n', 'utf8');
    expect(restoreTaskContext(ws, task).sources[0].status).toBe('modified');
    expect(restoreTaskContext(ws, task).sources[0].classification).toBe('DRIFTED');

    // 2. Deleted / renamed
    fs.renameSync(fileA, fileB);
    expect(restoreTaskContext(ws, task).sources[0].status).toBe('missing');

    // 3. Restored to exact original bytes -> re-verified current!
    fs.writeFileSync(fileA, original, 'utf8');
    expect(restoreTaskContext(ws, task).sources[0].status).toBe('current');
    expect(restoreTaskContext(ws, task).sources[0].classification).toBe('VERIFIED');
  });

  it('never marks contradictory decisions VERIFIED, surfaces corrupt graph/snapshot indexes, and bounds exhausted budgets', () => {
    const ws = makeWorkspace();
    fs.writeFileSync(path.join(ws, 'doc.md'), 'Decision: Keep X\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'graph.json'), '{broken-json', 'utf8');
    fs.mkdirSync(path.join(ws, '.hypersabmemory'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.hypersabmemory', 'session_recovery.json'), '{bad-snapshot', 'utf8');

    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Contradiction & corruption check',
      acceptanceCriteria: ['safe'],
      sourceRefs: ['doc.md'],
      decisions: ['Keep X'],
      openIssues: ['Conflicting decisions reported']
    });

    const ctx = restoreTaskContext(ws, task);
    expect(ctx.decisionPins[0].classification).toBe('DRIFTED');
    expect(ctx.decisionEvidence).toEqual([]);

    const summary = new StructuralGraphEngine(ws).getGraphSummary();
    expect(summary).toMatch(/corrupt|unreadable/i);

    const rec = captureSessionRecovery(ws, { taskId: task.id });
    expect(rec.snapshotStatus).toBe('corrupt');
    expect(rec.warnings.some((w) => /corrupt/i.test(w))).toBe(true);

    // Exhausted budget stays <= 600 in surgicalSlice and explicitly flags incomplete.
    const bigTask = {
      ...task,
      constraints: Array.from({ length: 30 }, (_, i) => `Constraint ${i}: ${'x'.repeat(90)}`)
    };
    const slice = buildSurgicalEditSlice(ws, bigTask);
    expect(TokenCompressor.estimateTokens(slice.text)).toBeLessThanOrEqual(600);
    expect(slice.incomplete).toBe(true);
  });
});
