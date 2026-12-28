import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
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
import { buildHandoffBrief } from '../src/cli/handoffCommand.js';
import Database from 'better-sqlite3';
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
const ledgerDistEntry = path.join(repoRoot, 'dist', 'memory', 'taskLedger.js');
const crashChildScript = path.join(repoRoot, 'tests', 'helpers', 'taskLedgerCrashChild.mjs');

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

  it('suppresses retired nextAction across all 5 MCP modes, CLI, handoff, recover, and dashboard while preserving surviving qualified decision', async () => {
    const ws = makeWorkspace();
    const retired = 'Use old cache';
    const qualified = 'Use old cache only in fixtures';
    const sourceContent = `Decision: ${retired}\nDecision: ${qualified}\n`;
    fs.writeFileSync(path.join(ws, 'Architecture.md'), sourceContent, 'utf8');

    const s = startTask(ws, {
      goal: 'Cache retirement',
      sourcePaths: ['Architecture.md'],
      decisions: [retired, qualified],
      nextAction: retired,
      agent: 'codex'
    });
    checkpointTask(ws, s.shortId, {
      agent: 'codex',
      sessionId: s.sessionId,
      supersededDecisions: [retired]
    });

    const forbiddenRe = /Use old cache(?!\s+only in fixtures)/i;
    const ledger = new TaskLedger(ws);
    const task = ledger.get(s.task.id);

    // Raw authoritative ledger keeps historical records untouched.
    expect(task.nextAction).toBe(retired);
    expect(task.decisions).toContain(retired);
    expect(task.supersededDecisions).toContain(retired);

    // All 5 MCP context modes must suppress retired nextAction and retain qualified decision.
    for (const [label, opts] of [
      ['standard', {}],
      ['brief', { brief: true }],
      ['compact', { compact: true }],
      ['adaptive', { adaptive: true }],
      ['surgical', { surgical: true }]
    ] as const) {
      const view = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, ...opts })!;
      expect(view.isError, `MCP ${label} error`).not.toBe(true);
      const renderedText = view.content.map((c) => c.text).join('\n');
      expect(renderedText, `MCP ${label} leaked retired nextAction/decision`).not.toMatch(forbiddenRe);
      expect(renderedText, `MCP ${label} dropped qualified decision`).toContain(qualified);
      const structured = view.structuredContent as Record<string, unknown>;
      expect(String(structured.nextAction ?? ''), `MCP ${label} structured.nextAction`).not.toMatch(forbiddenRe);
      if (label === 'standard') {
        const bundle = structured.answerBundle as { recordedTask: { nextAction: string | null } };
        expect(bundle.recordedTask.nextAction, 'standard answerBundle.recordedTask.nextAction').toBeNull();
        expect(String(structured.capsule ?? ''), 'standard capsule').not.toMatch(forbiddenRe);
      }
      // Historical provenance stays intact in _meta.decisionPins.
      if (view._meta && 'decisionPins' in view._meta) {
        const pins = view._meta.decisionPins as Array<{ decision: string; classification: string }>;
        expect(pins.some((pin) => pin.decision === retired && pin.classification === 'SUPERSEDED')).toBe(true);
      }
    }

    // CLI show, show --json, and list outputs.
    const cliShow = execFileSync(process.execPath, [cliEntry, 'task', 'show', s.shortId], { cwd: ws, encoding: 'utf8' });
    expect(cliShow).toContain('Next action: (not recorded)');
    const cliShowActive = cliShow.split(/\r?\n/).filter((line) => !line.startsWith('SUPERSEDED · decision pins for ')).join('\n');
    expect(cliShowActive).not.toMatch(forbiddenRe);
    expect(cliShow).toContain(qualified);

    const cliShowJson = execFileSync(process.execPath, [cliEntry, 'task', 'show', s.shortId, '--json'], { cwd: ws, encoding: 'utf8' });
    const parsedShow = JSON.parse(cliShowJson) as { task: { nextAction: string }; context: { capsule: string } };
    expect(parsedShow.task.nextAction).toBe('');
    expect(parsedShow.context.capsule).not.toMatch(forbiddenRe);
    expect(cliShowJson).toContain(qualified);

    const cliList = execFileSync(process.execPath, [cliEntry, 'task', 'list'], { cwd: ws, encoding: 'utf8' });
    expect(cliList).not.toMatch(forbiddenRe);

    // Recovery outputs (text, handoff, json).
    for (const format of ['text', 'handoff', 'json'] as const) {
      const rec = runRecover(ws, { taskId: task.id, format });
      expect(rec.output, `recover ${format} leaked retired`).not.toMatch(forbiddenRe);
      expect(rec.output, `recover ${format} dropped qualified`).toContain(qualified);
    }

    // Handoff brief output.
    const handoffOut = await buildHandoffBrief(ws);
    const handoffActive = handoffOut.split(/\r?\n/).filter((line) => !line.startsWith('SUPERSEDED · decision pins for ')).join('\n');
    expect(handoffActive).not.toMatch(forbiddenRe);

    // Dashboard /api/tasks and /api/recovery.
    const server = new DashboardServer(0, ws);
    const port = await server.start();
    try {
      const tasksText = await (await fetch(`http://127.0.0.1:${port}/api/tasks`)).text();
      expect(tasksText).not.toMatch(forbiddenRe);
      const recText = await (await fetch(`http://127.0.0.1:${port}/api/recovery`)).text();
      expect(recText).not.toMatch(forbiddenRe);
      expect(recText).toContain(qualified);
    } finally {
      server.stop();
    }

    // Original source bytes untouched.
    expect(fs.readFileSync(path.join(ws, 'Architecture.md'), 'utf8')).toBe(sourceContent);
  }, 20_000);

  it('preserves independently meaningful neighboring statements in mixed intra-line and multi-line evidence', () => {
    const ws = makeWorkspace();
    const ledger = new TaskLedger(ws);
    const created = ledger.createAndClaim({
      goal: 'Mixed-statement evidence matrix',
      acceptanceCriteria: ['keep neighbors'],
      agentId: 'codex',
      decisions: ['Use old cache', 'Use café cache']
    });
    const task = ledger.checkpoint({
      taskId: created.id,
      agentId: 'codex',
      expectedRevision: created.revision,
      leaseGeneration: created.leaseGeneration,
      supersededDecisions: ['Use old cache', 'Use café cache']
    });
    const p = projectTask(task);

    // Exact Codex repro: same-line mixed statements.
    expect(p.filterStatementLines('Use old cache. Keep timeout at 5s.')).toBe('Keep timeout at 5s.');
    expect(p.filterStatementLines('Keep timeout at 5s. Use old cache.')).toBe('Keep timeout at 5s.');
    expect(p.filterStatementLines('Use old cache! Keep timeout at 5s?')).toBe('Keep timeout at 5s?');
    expect(p.filterStatementLines('Use old cache; Keep timeout at 5s.')).toBe('Keep timeout at 5s.');
    expect(p.filterStatementLines('Use old cache. Use old cache only in fixtures. Keep timeout at 5s.')).toBe(
      'Use old cache only in fixtures. Keep timeout at 5s.'
    );

    // Exceptions and negations preserved; verbatim revert reference dropped.
    expect(p.filterStatementLines('Use old cache except when offline. Use old cache. Keep timeout at 5s.')).toBe(
      'Use old cache except when offline. Keep timeout at 5s.'
    );
    expect(p.filterStatementLines('Do not use old cache. Use old cache. Keep timeout at 5s.')).toBe(
      'Do not use old cache. Keep timeout at 5s.'
    );
    expect(p.filterStatementLines('Do not revert to Use old cache. Keep timeout at 5s.')).toBe(
      'Keep timeout at 5s.'
    );

    // Abbreviations, versions, ellipses, and prefixes.
    expect(p.filterStatementLines('Keep timeout at 5s, e.g. 5000ms (v1.8.0)... Use old cache.')).toBe(
      'Keep timeout at 5s, e.g. 5000ms (v1.8.0)...'
    );
    expect(p.filterStatementLines('1| Decision: Use old cache.')).toBe('');
    expect(p.filterStatementLines('1| Use old cache. Keep timeout at 5s.')).toBe('1| Keep timeout at 5s.');
    expect(p.filterStatementLines('Rationale: Use old cache. Keep timeout at 5s.')).toBe('Rationale: Keep timeout at 5s.');
    expect(p.filterStatementLines('L1: Use old cache | L2: Keep timeout at 5s')).toBe('L2: Keep timeout at 5s');

    // Unicode: NFD/NFC equivalence, CJK punctuation, and Unicode boundary protection.
    expect(p.filterStatementLines('Use cafe\u0301 cache. Keep timeout at 5s.')).toBe('Keep timeout at 5s.');
    expect(p.filterStatementLines('Use café cache。タイムアウトは5秒に維持。')).toBe('タイムアウトは5秒に維持。');
    expect(p.filterStatementLines('Use caféキャッシュ. Keep timeout at 5s.')).toBe('Use caféキャッシュ. Keep timeout at 5s.');

    // Multi-line mixed evidence.
    expect(
      p.filterStatementLines([
        'Use old cache. Keep timeout at 5s.',
        'Use old cache only in fixtures',
        'Use old cache',
        'Keep Redis TTL at 60s.'
      ].join('\n'))
    ).toBe([
      'Keep timeout at 5s.',
      'Use old cache only in fixtures',
      'Keep Redis TTL at 60s.'
    ].join('\n'));

    // End-to-end rendered output preserves neighboring statements in linked memory and nextAction.
    const docPath = path.join(ws, 'notes.md');
    const docContent = 'Decision: Keep Redis\nRationale: Use old cache. Keep timeout at 5s.\n';
    fs.writeFileSync(docPath, docContent, 'utf8');
    const mem = new TemporalMemoryEngine(ws);
    const savedMem = mem.remember('decision', 'Use old cache. Keep timeout at 5s.', [], {
      artifacts: ['notes.md'],
      errorsAndFixes: 'Use old cache. Keep retry limit at 3.'
    });
    const rawStoreBefore = fs.readFileSync(path.join(ws, '.hypersabmemory', 'memory_store.json'), 'utf8');

    const mixedTask = ledger.checkpoint({
      taskId: task.id,
      agentId: 'codex',
      expectedRevision: task.revision,
      leaseGeneration: task.leaseGeneration,
      decisions: ['Use old cache', 'Keep Redis'],
      supersededDecisions: ['Use old cache'],
      sourcePaths: ['notes.md'],
      nextAction: 'Use old cache. Keep timeout at 5s.'
    });

    const briefView = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: mixedTask.id, brief: true })!;
    const briefText = briefView.content[0].text;
    expect(briefText).not.toMatch(/Use old cache(?!\s+only in fixtures)/i);
    expect(briefText).toContain('Keep timeout at 5s.');
    expect(briefText).toContain('Keep retry limit at 3.');

    // Original source file bytes and memory_store.json remain untouched.
    expect(fs.readFileSync(docPath, 'utf8')).toBe(docContent);
    expect(fs.readFileSync(path.join(ws, '.hypersabmemory', 'memory_store.json'), 'utf8')).toBe(rawStoreBefore);
    expect(savedMem.content).toBe('Use old cache. Keep timeout at 5s.');
  });
});

describe('v1.9.0-preview.2 — P0 Crash Consistency Across JSON Ledger & SQLite Coordinator', () => {
  const BOUNDARIES = [
    'after_prepare_before_tmp',
    'after_tmp_before_rename',
    'after_save_before_commit',
    'after_commit_before_journal_clear'
  ] as const;

  function runCrashChild(args: {
    ws: string;
    op: 'acquire' | 'checkpoint' | 'release';
    boundary: typeof BOUNDARIES[number];
    taskId: string;
    agentId: string;
    sessionId: string;
    leaseToken: string;
    expectedRevision: number;
    leaseGeneration: number;
    summary?: string;
  }) {
    const res = spawnSync(
      process.execPath,
      [
        crashChildScript,
        ledgerDistEntry,
        args.ws,
        args.op,
        args.boundary,
        args.taskId,
        args.agentId,
        args.sessionId,
        args.leaseToken,
        String(args.expectedRevision),
        String(args.leaseGeneration),
        args.summary ?? ''
      ],
      { cwd: args.ws, encoding: 'utf8', stdio: 'pipe' }
    );
    expect(res.stderr, `expected boundary marker for ${args.op}:${args.boundary}`).toContain(`CRASH_BOUNDARY:${args.op}:${args.boundary}`);
    expect(res.stdout).not.toContain('COMPLETED_NORMALLY');
    expect(res.status === null || res.signal === 'SIGKILL' || res.status !== 0).toBe(true);
    return res;
  }

  for (const boundary of BOUNDARIES) {
    it(`recovers acquisition cleanly after real child SIGKILL at ${boundary} with zero ownership downgrade`, () => {
      const ws = makeWorkspace('hm-crash-acq-');
      const ledger = new TaskLedger(ws);
      const task = ledger.create({ goal: 'Crash-safe acquire', acceptanceCriteria: ['atomic'] });
      const sess = 'crash-sess-1';
      const token = 'lt_crash_token_000000000000000000000001';

      runCrashChild({
        ws,
        op: 'acquire',
        boundary,
        taskId: task.id,
        agentId: 'codex',
        sessionId: sess,
        leaseToken: token,
        expectedRevision: 1,
        leaseGeneration: 0
      });

      const reopened = new TaskLedger(ws);
      const binding = reopened.inspectLeaseBinding(task.id);
      const after = reopened.get(task.id);

      if (boundary === 'after_prepare_before_tmp' || boundary === 'after_tmp_before_rename') {
        // Rolled back cleanly: prior ready state preserved, zero phantom claim, zero downgrade.
        expect(after.state).toBe('ready');
        expect(after.revision).toBe(1);
        expect(after.leaseGeneration).toBe(0);
        expect(after.owner).toBeUndefined();
        expect(binding).toMatchObject({ bindingMode: 'none', mismatchesLedger: false });
      } else {
        // Rolled forward deterministically (including Codex's exact after_save_before_commit!).
        expect(after.state).toBe('claimed');
        expect(after.revision).toBe(2);
        expect(after.leaseGeneration).toBe(1);
        expect(after.owner).toBe('codex');
        expect(binding).toMatchObject({
          bindingMode: 'session',
          ownerAgentId: 'codex',
          leaseGeneration: 1,
          hasSessionId: true,
          hasTokenHash: true,
          mismatchesLedger: false
        });

        // Must NEVER be treated as a legacy lease: missing or wrong session fails closed.
        expect(() =>
          reopened.checkpoint({
            taskId: task.id,
            agentId: 'codex',
            expectedRevision: 2,
            leaseGeneration: 1,
            summary: 'hijack'
          })
        ).toThrow(/session|credential/i);
        expect(() =>
          reopened.checkpoint({
            taskId: task.id,
            agentId: 'codex',
            sessionId: 'wrong-session',
            leaseToken: token,
            expectedRevision: 2,
            leaseGeneration: 1,
            summary: 'hijack'
          })
        ).toThrow(/Session identity|credential/i);

        // Owning session continues cleanly with zero lost write.
        const cp = reopened.checkpoint({
          taskId: task.id,
          agentId: 'codex',
          sessionId: sess,
          leaseToken: token,
          expectedRevision: 2,
          leaseGeneration: 1,
          summary: 'RECOVERED-OWNER-OK'
        });
        expect(cp.summary).toBe('RECOVERED-OWNER-OK');
      }
    });

    it(`recovers checkpoint cleanly after real child SIGKILL at ${boundary} with consistent session binding`, () => {
      const ws = makeWorkspace('hm-crash-cp-');
      const ledger = new TaskLedger(ws);
      const sess = 'crash-sess-2';
      const token = 'lt_crash_token_000000000000000000000002';
      const started = ledger.createAndClaimWithSession({
        goal: 'Crash-safe checkpoint',
        acceptanceCriteria: ['consistent'],
        agentId: 'codex',
        sessionId: sess,
        leaseToken: token,
        summary: 'INITIAL'
      });

      runCrashChild({
        ws,
        op: 'checkpoint',
        boundary,
        taskId: started.task.id,
        agentId: 'codex',
        sessionId: sess,
        leaseToken: token,
        expectedRevision: started.task.revision,
        leaseGeneration: started.task.leaseGeneration,
        summary: 'AFTER-CRASH-CP'
      });

      const reopened = new TaskLedger(ws);
      const binding = reopened.inspectLeaseBinding(started.task.id);
      const after = reopened.get(started.task.id);
      expect(binding).toMatchObject({
        bindingMode: 'session',
        ownerAgentId: 'codex',
        leaseGeneration: 1,
        hasSessionId: true,
        hasTokenHash: true,
        mismatchesLedger: false
      });

      if (boundary === 'after_prepare_before_tmp' || boundary === 'after_tmp_before_rename') {
        expect(after.revision).toBe(1);
        expect(after.summary).toBe('INITIAL');
      } else {
        expect(after.revision).toBe(2);
        expect(after.summary).toBe('AFTER-CRASH-CP');
      }
    });

    it(`recovers release cleanly after real child SIGKILL at ${boundary} with no orphaned lease row`, () => {
      const ws = makeWorkspace('hm-crash-rel-');
      const ledger = new TaskLedger(ws);
      const sess = 'crash-sess-3';
      const token = 'lt_crash_token_000000000000000000000003';
      const started = ledger.createAndClaimWithSession({
        goal: 'Crash-safe release',
        acceptanceCriteria: ['clean handoff'],
        agentId: 'codex',
        sessionId: sess,
        leaseToken: token,
        summary: 'BEFORE-REL'
      });

      runCrashChild({
        ws,
        op: 'release',
        boundary,
        taskId: started.task.id,
        agentId: 'codex',
        sessionId: sess,
        leaseToken: token,
        expectedRevision: started.task.revision,
        leaseGeneration: started.task.leaseGeneration,
        summary: 'RELEASED-SUMMARY'
      });

      const reopened = new TaskLedger(ws);
      const binding = reopened.inspectLeaseBinding(started.task.id);
      const after = reopened.get(started.task.id);

      if (boundary === 'after_prepare_before_tmp' || boundary === 'after_tmp_before_rename') {
        expect(after.state).toBe('claimed');
        expect(after.revision).toBe(1);
        expect(after.summary).toBe('BEFORE-REL');
        expect(binding).toMatchObject({ bindingMode: 'session', mismatchesLedger: false });
      } else {
        expect(after.state).toBe('ready');
        expect(after.revision).toBe(2);
        expect(after.owner).toBeUndefined();
        expect(after.summary).toBe('RELEASED-SUMMARY');
        expect(binding).toMatchObject({ bindingMode: 'none', mismatchesLedger: false });
        // Next session can cleanly acquire without any orphaned lock conflict.
        const next = reopened.claimWithSession({ taskId: started.task.id, agentId: 'gemini', sessionId: 'sess-next' });
        expect(next.task.leaseGeneration).toBe(2);
      }
    });
  }

  it('fails closed as uncertain when a claimed task loses its coordinator lease row or tasks.json diverges from prepared journal', () => {
    const ws = makeWorkspace('hm-crash-uncertain-');
    const ledger = new TaskLedger(ws);
    const created = ledger.createAndClaimWithSession({
      goal: 'Never downgrade missing lease row',
      acceptanceCriteria: ['fail closed'],
      agentId: 'codex',
      sessionId: 'sess-orig'
    });

    // Simulate missing task_leases row on a claimed task (no legacy baseline, no journal).
    const coordDb = new Database(path.join(ws, '.hypersabmemory', 'tasks-coordinator.sqlite'));
    coordDb.prepare('DELETE FROM task_leases WHERE task_id = ?').run(created.task.id);
    coordDb.close();

    const reopened = new TaskLedger(ws);
    const missingBinding = reopened.inspectLeaseBinding(created.task.id);
    expect(missingBinding.bindingMode).toBe('uncertain');
    expect(missingBinding.mismatchesLedger).toBe(true);
    expect(() =>
      reopened.checkpoint({
        taskId: created.task.id,
        agentId: 'codex',
        expectedRevision: created.task.revision,
        leaseGeneration: created.task.leaseGeneration,
        summary: 'must-not-downgrade'
      })
    ).toThrow(/missing its coordinator lease binding|OWNERSHIP_CONFLICT/i);

    // Simulate tampered tasks.json diverging from a prepared journal entry.
    const jdb = new Database(path.join(ws, '.hypersabmemory', 'tasks-journal.sqlite'));
    jdb.exec(
      'CREATE TABLE IF NOT EXISTS task_journal (' +
      '  tx_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, op_type TEXT NOT NULL,' +
      "  status TEXT NOT NULL CHECK (status IN ('prepared'))," +
      '  prev_ledger_sha256 TEXT, next_ledger_sha256 TEXT NOT NULL,' +
      '  expected_revision INTEGER NOT NULL, expected_lease_generation INTEGER NOT NULL,' +
      "  lease_op TEXT NOT NULL CHECK (lease_op IN ('none', 'upsert', 'delete'))," +
      '  lease_row_json TEXT, created_at TEXT NOT NULL' +
      ');'
    );
    jdb.prepare(
      'INSERT INTO task_journal (tx_id, task_id, op_type, status, prev_ledger_sha256, next_ledger_sha256, expected_revision, expected_lease_generation, lease_op, lease_row_json, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('tx_diverged', created.task.id, 'acquire', 'prepared', '0'.repeat(64), '1'.repeat(64), 2, 1, 'none', null, new Date().toISOString());
    jdb.close();

    const rawBefore = fs.readFileSync(path.join(ws, '.hypersabmemory', 'tasks.json'), 'utf8');
    const divergedBinding = reopened.inspectLeaseBinding(created.task.id);
    expect(divergedBinding).toMatchObject({
      bindingMode: 'uncertain',
      mismatchesLedger: true,
      pendingRecovery: true
    });
    expect(() => reopened.get(created.task.id)).toThrow(/TASK_COMMIT_UNCERTAIN|does not match/i);
    expect(fs.readFileSync(path.join(ws, '.hypersabmemory', 'tasks.json'), 'utf8')).toBe(rawBefore);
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
