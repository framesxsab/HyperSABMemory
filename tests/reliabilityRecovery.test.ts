import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { readTaskLedgerState } from '../src/cli/cliUtils.js';
import { buildHandoffBrief } from '../src/cli/handoffCommand.js';
import { captureTaskSources } from '../src/harness/taskSources.js';
import { runRecover } from '../src/cli/recoverCommand.js';
import { captureSessionRecovery } from '../src/harness/sessionRecovery.js';
import { renderTaskCapsule } from '../src/harness/taskContext.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { HyperSABMemoryMcpServer } from '../src/mcp/server.js';
import { removeTestDirs } from './testUtils.js';

const dirs: string[] = [];
const makeWorkspace = (prefix = 'hm-rel-'): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  removeTestDirs(dirs);
});

describe('HyperSABMemory — Reliability & Recovery regressions', () => {
  it('distinguishes EMPTY, HEALTHY, RECOVERABLE, CORRUPT, and UNCERTAIN task ledger states', () => {
    const emptyWs = makeWorkspace('hm-state-empty-');
    expect(readTaskLedgerState(emptyWs).state).toBe('EMPTY');

    const healthyWs = makeWorkspace('hm-state-ok-');
    const ledger = new TaskLedger(healthyWs);
    ledger.create({ goal: 'Healthy task', acceptanceCriteria: ['Done'] });
    const healthy = readTaskLedgerState(healthyWs);
    expect(healthy.state).toBe('HEALTHY');
    expect(healthy.tasks).toHaveLength(1);

    const stateDir = path.join(healthyWs, '.hypersabmemory');
    fs.writeFileSync(path.join(stateDir, 'tasks.json'), '{corrupt-json', 'utf-8');
    const corrupt = readTaskLedgerState(healthyWs);
    expect(corrupt.state).toBe('CORRUPT');
    expect(corrupt.warning).toMatch(/unreadable or corrupt/i);

    const recoverableWs = makeWorkspace('hm-state-bak-');
    const recDir = path.join(recoverableWs, '.hypersabmemory');
    fs.mkdirSync(recDir, { recursive: true });
    fs.writeFileSync(path.join(recDir, 'tasks.json.bak'), '{"tasks":[]}', 'utf-8');
    const recoverable = readTaskLedgerState(recoverableWs);
    expect(recoverable.state).toBe('RECOVERABLE');
    expect(recoverable.warning).toMatch(/backup/i);

    const uncertainWs = makeWorkspace('hm-state-unc-');
    const uncDir = path.join(uncertainWs, '.hypersabmemory');
    fs.mkdirSync(uncDir, { recursive: true });
    fs.writeFileSync(path.join(uncDir, 'tasks-journal.sqlite'), '', 'utf-8');
    expect(readTaskLedgerState(uncertainWs).state).toBe('UNCERTAIN');
  });

  it('handoff warns and withholds un-scoped workspace facts when task ledger is corrupt, and notes omitted tasks', async () => {
    const ws = makeWorkspace('hm-handoff-');
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'Retired decision canary that must not reappear unwarned');

    const ledger = new TaskLedger(ws);
    for (let i = 1; i <= 6; i++) {
      ledger.create({ goal: `Active task ${i}`, acceptanceCriteria: [`Done ${i}`] });
    }
    const many = await buildHandoffBrief(ws);
    expect(many).toMatch(/2 more active tasks omitted/i);

    fs.writeFileSync(path.join(ws, '.hypersabmemory', 'tasks.json'), '{bad-json', 'utf-8');
    const corruptHandoff = await buildHandoffBrief(ws);
    expect(corruptHandoff).toContain('CORRUPT');
    expect(corruptHandoff).not.toContain('Retired decision canary that must not reappear unwarned');
  });

  it('sessionRecovery never reports empty or not_found when task ledger is missing with backup or corrupt', () => {
    const bakWs = makeWorkspace('hm-rec-bak-');
    const bakDir = path.join(bakWs, '.hypersabmemory');
    fs.mkdirSync(bakDir, { recursive: true });
    fs.writeFileSync(path.join(bakDir, 'tasks.json.bak'), '{"tasks":[]}', 'utf-8');

    const bakReport = captureSessionRecovery(bakWs);
    expect(bakReport.recoveryStatus).toBe('partial');
    expect(bakReport.warnings.join(' ')).toMatch(/missing while backup/i);

    const explicitReport = captureSessionRecovery(bakWs, { taskId: 'task_missing_id' });
    expect(explicitReport.recoveryStatus).toBe('partial');
    expect(explicitReport.activeTaskSelection).not.toBe('not_found');
    expect(explicitReport.warnings.join(' ')).toMatch(/unreadable or incomplete/i);
  });

  it('recover --claim prevalidates small JSON budget and existing handoff path without claiming the task', () => {
    const ws = makeWorkspace('hm-rec-preval-');
    const ledger = new TaskLedger(ws);
    const task = ledger.create({ goal: 'Prevalidate before claim', acceptanceCriteria: ['Safe'] });

    expect(() =>
      runRecover(ws, { taskId: task.id, claim: true, agent: 'agent-a', format: 'json', budget: 1 })
    ).toThrow(/BUDGET_TOO_SMALL|too small/i);
    expect(ledger.get(task.id)?.owner).toBeUndefined();

    const target = path.join(ws, 'existing-handoff.md');
    fs.writeFileSync(target, 'keep me', 'utf-8');
    expect(() =>
      runRecover(ws, { taskId: task.id, claim: true, agent: 'agent-a', writePath: 'existing-handoff.md' })
    ).toThrow(/existing file/i);
    expect(ledger.get(task.id)?.owner).toBeUndefined();
    expect(fs.readFileSync(target, 'utf-8')).toBe('keep me');
  });

  it('renderTaskCapsule preserves DRIFTED warning and Prior plan label even when base exceeds 600 tokens', () => {
    const ws = makeWorkspace('hm-cap-drift-');
    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'A very detailed goal '.repeat(25).trim(),
      constraints: ['Constraint one '.repeat(12).trim(), 'Constraint two '.repeat(12).trim()],
      acceptanceCriteria: ['Acceptance one '.repeat(12).trim()],
      sourceRefs: ['src/app.ts'],
      nextAction: 'Apply the old plan after confirming assumptions'
    });
    const capsule = renderTaskCapsule(task, task.quarantines ?? [], {
      sources: [{ path: 'src/app.ts', sha256: 'abc', status: 'modified', classification: 'DRIFTED' } as never],
      evidence: [],
      anchors: new Map()
    });
    expect(capsule).toContain('DRIFTED');
    expect(capsule).toContain('Prior plan (recheck):');
    expect(capsule).not.toContain('Next action:');
  });

  it('idle MCP context warns when a matched decision has stale evidence and checkpoint reports failures honestly', async () => {
    const ws = makeWorkspace('hm-mcp-idle-');
    const policy = path.join(ws, 'policy.md');
    fs.writeFileSync(policy, 'Use strict timeout 5s\n', 'utf-8');
    const mem = new TemporalMemoryEngine(ws);
    const pinned = captureTaskSources(ws, ['policy.md']);
    mem.remember('decision', 'Timeout policy requires strict timeout limit', [], {
      artifacts: ['policy.md'],
      evidence: pinned.map((p) => ({
        path: p.path,
        sha256: p.sha256,
        capturedAt: new Date().toISOString(),
        sourceKind: 'workspace_capture' as const
      }))
    });

    const server = new HyperSABMemoryMcpServer(ws);
    const clean = await server.dispatchToolCall('hypersabmemory_get_context', { query: 'timeout policy' });
    expect(clean.content[0]?.text).toContain('Timeout policy requires strict timeout limit');
    expect(clean.content[0]?.text).not.toContain('WARNING: backed evidence stale/changed');

    fs.writeFileSync(policy, 'Use relaxed timeout 60s\n', 'utf-8');
    const stale = await server.dispatchToolCall('hypersabmemory_get_context', { query: 'timeout policy' });
    expect(stale.content[0]?.text).toContain('WARNING: backed evidence stale/changed');
    expect(stale.content[0]?.text).toContain('policy.md');

    const autoCommit = (server as unknown as { autoCommit: { createCheckpoint: () => Promise<{ committed: boolean; status: string }> } }).autoCommit;
    vi.spyOn(autoCommit, 'createCheckpoint').mockResolvedValue({ committed: false, status: 'failed' });
    const cp = await server.dispatchToolCall('hypersabmemory_checkpoint', { reason: 'test' });
    expect(cp.isError).toBe(true);
    expect(cp.content[0]?.text).toContain('failed');
    expect(cp.content[0]?.text).not.toContain('No uncommitted changes');
  });

  it('blocks a new task mutation when an unresolved journal entry cannot be cleared under lock', () => {
    const ws = makeWorkspace('hm-ledger-unc-');
    const ledger = new TaskLedger(ws);
    ledger.create({ goal: 'Initial task', acceptanceCriteria: ['Done'] });

    const journalPath = path.join(ws, '.hypersabmemory', 'tasks-journal.sqlite');
    const jdb = new Database(journalPath);
    jdb.prepare(
      `INSERT INTO task_journal (tx_id, task_id, op_type, status, prev_ledger_sha256, next_ledger_sha256, expected_revision, expected_lease_generation, lease_op, lease_row_json, created_at)
       VALUES (?, ?, ?, 'prepared', ?, ?, ?, ?, 'none', NULL, ?)`
    ).run('tx_stale_mismatch', 'task_fake', 'create', 'prev_mismatch', 'next_mismatch', 1, 0, new Date().toISOString());
    jdb.close();

    expect(() => ledger.create({ goal: 'Second task', acceptanceCriteria: ['Done'] })).toThrow(/TASK_COMMIT_UNCERTAIN|journal/i);
  });
});
