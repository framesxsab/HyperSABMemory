import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { executeTaskTool, TASK_TOOLS } from '../src/mcp/taskTools.js';
import { experienceSourceFingerprint } from '../src/harness/adaptiveTaskContext.js';
import { resumeTask, showTask, startTask, TaskWorkflowError } from '../src/cli/taskWorkflow.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];
function makeGitWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-life-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'handler.ts'), 'export const ok = true;\n', 'utf8');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('MCP-first atomic lifecycle and CLI --adaptive access', () => {
  it('supports backward-compatible create-and-claim and checkpoint-and-release on existing MCP tools', () => {
    const ws = makeGitWorkspace();
    const ledger = new TaskLedger(ws);
    expect(TASK_TOOLS).toHaveLength(6);

    // 1. Legacy task_create without agentId still creates unclaimed ready task
    const legacy = executeTaskTool(ws, ledger, 'hypersabmemory_task_create', {
      goal: 'Legacy unclaimed task',
      acceptanceCriteria: ['Works unchanged']
    });
    expect(legacy?.isError).not.toBe(true);
    expect(legacy?.structuredContent).toMatchObject({ state: 'ready', revision: 1, leaseGeneration: 0 });
    expect(legacy?.structuredContent.owner).toBeUndefined();

    // leaseMinutes without agentId fails closed
    const badLease = executeTaskTool(ws, ledger, 'hypersabmemory_task_create', {
      goal: 'Invalid lease args',
      acceptanceCriteria: ['Fails closed'],
      leaseMinutes: 5
    });
    expect(badLease?.isError).toBe(true);
    expect(badLease?.structuredContent).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

    // 2. Atomic createAndClaim via agentId + rejectDuplicateGoal: true
    const created = executeTaskTool(ws, ledger, 'hypersabmemory_task_create', {
      goal: 'Atomic MCP lifecycle task',
      acceptanceCriteria: ['Single call start and release'],
      sourceRefs: ['src/handler.ts'],
      agentId: 'mcp-agent-1',
      leaseMinutes: 15,
      rejectDuplicateGoal: true
    });
    expect(created?.isError).not.toBe(true);
    expect(created?.structuredContent).toMatchObject({
      state: 'claimed',
      owner: 'mcp-agent-1',
      revision: 1,
      leaseGeneration: 1
    });
    const taskId = String(created!.structuredContent.taskId);

    // Duplicate goal fails closed when rejectDuplicateGoal: true
    const dup = executeTaskTool(ws, ledger, 'hypersabmemory_task_create', {
      goal: '  atomic   mcp lifecycle task ',
      acceptanceCriteria: ['Duplicate'],
      agentId: 'mcp-agent-2',
      rejectDuplicateGoal: true
    });
    expect(dup?.isError).toBe(true);
    expect(dup?.structuredContent).toMatchObject({ error: { code: 'DUPLICATE_TASK' } });

    // 3. Wrong owner or stale revision fails closed on checkpoint with release: true
    const wrongOwner = executeTaskTool(ws, ledger, 'hypersabmemory_task_checkpoint', {
      taskId,
      agentId: 'intruder',
      expectedRevision: 1,
      leaseGeneration: 1,
      summary: 'hijack',
      release: true
    });
    expect(wrongOwner?.isError).toBe(true);
    expect(wrongOwner?.structuredContent).toMatchObject({ error: { code: 'NOT_TASK_OWNER' } });

    const staleRev = executeTaskTool(ws, ledger, 'hypersabmemory_task_checkpoint', {
      taskId,
      agentId: 'mcp-agent-1',
      expectedRevision: 99,
      leaseGeneration: 1,
      summary: 'stale',
      release: true
    });
    expect(staleRev?.isError).toBe(true);
    expect(staleRev?.structuredContent).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });

    // 4. Atomic checkpointAndRelease increments revision once and releases lease
    const released = executeTaskTool(ws, ledger, 'hypersabmemory_task_checkpoint', {
      taskId,
      agentId: 'mcp-agent-1',
      expectedRevision: 1,
      leaseGeneration: 1,
      summary: 'Implemented core change; ready for review',
      nextAction: 'Verify and complete',
      release: true
    });
    expect(released?.isError).not.toBe(true);
    expect(released?.structuredContent).toMatchObject({
      taskId,
      state: 'ready',
      revision: 2,
      leaseGeneration: 1
    });
    expect(released?.structuredContent.owner).toBeUndefined();

    // 5. Claim by reviewer + complete atomically with reported_complete
    const claimed2 = executeTaskTool(ws, ledger, 'hypersabmemory_task_claim', {
      taskId,
      agentId: 'mcp-agent-2',
      action: 'acquire'
    });
    expect(claimed2?.structuredContent).toMatchObject({ revision: 3, leaseGeneration: 2, owner: 'mcp-agent-2' });

    const completed = executeTaskTool(ws, ledger, 'hypersabmemory_task_checkpoint', {
      taskId,
      agentId: 'mcp-agent-2',
      expectedRevision: 3,
      leaseGeneration: 2,
      state: 'reported_complete',
      evidencePaths: ['src/handler.ts'],
      checks: ['PASS vitest']
    });
    expect(completed?.isError).not.toBe(true);
    expect(completed?.structuredContent).toMatchObject({ state: 'reported_complete', revision: 4 });
  });

  it('surfaces TASK_COMMIT_UNCERTAIN details through MCP task_checkpoint on post-replacement coordinator failure', () => {
    const ws = makeGitWorkspace();
    const ledger = new TaskLedger(ws);
    const created = executeTaskTool(ws, ledger, 'hypersabmemory_task_create', {
      goal: 'Uncertain commit MCP check',
      acceptanceCriteria: ['Preserves recovery metadata'],
      agentId: 'mcp-a'
    });
    const taskId = String(created!.structuredContent.taskId);

    const probe = new Database(':memory:');
    const proto = Object.getPrototypeOf(probe);
    const origTx = proto.transaction;
    try {
      vi.spyOn(proto, 'transaction').mockImplementation(function (this: Database.Database, fn: () => unknown) {
        return origTx.call(this, () => {
          fn();
          throw new Error('injected sqlite commit failure');
        });
      });
      const res = executeTaskTool(ws, ledger, 'hypersabmemory_task_checkpoint', {
        taskId,
        agentId: 'mcp-a',
        expectedRevision: 1,
        leaseGeneration: 1,
        summary: 'persisted before commit error',
        release: true
      });
      expect(res?.isError).toBe(true);
      expect(res?.structuredContent).toMatchObject({
        error: {
          code: 'TASK_COMMIT_UNCERTAIN',
          details: { taskId, revision: 2 }
        }
      });
    } finally {
      vi.restoreAllMocks();
      probe.close();
    }
  });

  it('exposes read-only --adaptive (with --focus and --include-experience) on CLI show and resume', () => {
    const ws = makeGitWorkspace();
    const started = startTask(ws, {
      goal: 'Direct CLI adaptive context check',
      sourcePaths: ['src/handler.ts'],
      agent: 'cli-s1'
    });

    const ref = started.task.sourceRefs[0]!;
    const expPath = `.hypersabmemory/experience/${started.task.id}.json`;
    fs.mkdirSync(path.join(ws, '.hypersabmemory', 'experience'), { recursive: true });
    fs.writeFileSync(path.join(ws, expPath), JSON.stringify({
      version: 2,
      intent: 'fix_defect',
      approach: 'raw_prefix_match',
      outcome: 'regression_observed',
      applicability: 'overlapping_identifiers',
      nextAction: 'check_boundary',
      sourceFingerprints: [experienceSourceFingerprint(ref)]
    }), 'utf8');

    const ledger = new TaskLedger(ws);
    ledger.checkpointAndRelease({
      taskId: started.task.id,
      agentId: 'cli-s1',
      sessionId: started.sessionId,
      leaseToken: started.leaseToken,
      expectedRevision: 1,
      leaseGeneration: 1,
      evidencePaths: [expPath],
      summary: 'Handed off with experience'
    });

    // Validation: --focus or --include-experience without --adaptive fails closed
    expect(() => showTask(ws, started.shortId, { focus: 'handler' })).toThrow(TaskWorkflowError);
    expect(() => showTask(ws, started.shortId, { includeExperience: true })).toThrow(TaskWorkflowError);

    // Stock showTask remains unchanged when adaptive is omitted
    const stock = showTask(ws, started.shortId);
    expect(stock.adaptive).toBeUndefined();
    expect(stock.context.capsule).toContain('Task ');

    // Programmatic adaptive showTask reuses Codex adaptiveTaskContext + experience cleanly
    const shown = showTask(ws, started.shortId, { adaptive: true, focus: 'handler', includeExperience: true });
    expect(shown.adaptive).toMatchObject({
      adaptive: true,
      taskId: started.task.id,
      experience: { status: 'current', approach: 'raw_prefix_match', attribution: 'agent_reported_unverified' }
    });
    expect(showTask(ws, started.shortId).task.state).toBe('ready');

    // Compiled CLI `task show --adaptive --json` and `task resume --adaptive --json`
    const runCli = (args: string[]) => JSON.parse(
      execFileSync(process.execPath, [cliEntry, ...args], { cwd: ws, encoding: 'utf8', stdio: 'pipe' })
    ) as { ok: boolean; action?: string; task: { owner?: string }; adaptive?: { adaptive: boolean; experience?: { status: string } } };

    const cliShown = runCli(['task', 'show', started.shortId, '--adaptive', '--focus', 'handler', '--include-experience', '--json']);
    expect(cliShown.ok).toBe(true);
    expect(cliShown.adaptive?.adaptive).toBe(true);
    expect(cliShown.adaptive?.experience?.status).toBe('current');

    const cliResumed = runCli(['task', 'resume', started.shortId, '--agent', 'cli-s2', '--adaptive', '--json']);
    expect(cliResumed.ok).toBe(true);
    expect(cliResumed.action).toBe('acquired');
    expect(cliResumed.task.owner).toBe('cli-s2');
    expect(cliResumed.adaptive?.adaptive).toBe(true);
  }, 30_000);

  it('P7 regression: CLI and MCP surgical slices share prefix resolution, default to full (verified AST), preserve framing-only ablation, and avoid structuredContent duplication', async () => {
    const ws = makeGitWorkspace();
    fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'exports.run = () => 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'p7', scripts: { test: 'node --test' } }), 'utf8');
    execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add app'], { cwd: ws, stdio: 'ignore' });
    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'P7 prefix parity',
      acceptanceCriteria: ['CLI equals MCP'],
      sourceRefs: ['src/app.js']
    });
    const prefix = task.id.slice(0, 14);
    const cliText = execFileSync(process.execPath, [cliEntry, 'handoff', '--task', prefix, '--surgical'], {
      cwd: ws,
      encoding: 'utf8'
    }).trim();
    const mcpRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: prefix, surgical: true });
    expect(mcpRes?.isError).not.toBe(true);
    expect(mcpRes?.content[0].text).toBe(cliText);
    expect(mcpRes?.content[0].text).toContain('mode:full');
    expect(mcpRes?.structuredContent?.slice).toBeUndefined();
    expect(mcpRes?.structuredContent?.edges).toBeUndefined();
    expect(mcpRes?.structuredContent?.unresolved).toBeUndefined();

    const cliFraming = execFileSync(process.execPath, [cliEntry, 'handoff', '--task', prefix, '--surgical', '--slice-mode', 'framing-only'], {
      cwd: ws,
      encoding: 'utf8'
    }).trim();
    const mcpFraming = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: prefix, surgical: true, sliceMode: 'framing-only' });
    expect(mcpFraming?.isError).not.toBe(true);
    expect(mcpFraming?.content[0].text).toBe(cliFraming);
    expect(mcpFraming?.content[0].text).toContain('mode:framing-only');

    // Near-budget task: dynamic wrapper measurement MUST keep combined {content, structuredContent} <= 600 est. tokens!
    const nearFiles = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    for (const f of nearFiles) {
      fs.writeFileSync(path.join(ws, 'src', `${f}.js`), `exports.${f} = () => 1;\n`, 'utf8');
    }
    const nearCreated = ledger.createAndClaim({
      goal: 'Near budget combined MCP cap',
      acceptanceCriteria: ['Combined payload <= 600 est tokens'],
      constraints: [
        'Constraint one: keep exact wire format and retry idempotency across accounts and batches',
        'Constraint two: do not change public exports or outbox signatures in dispatch module',
        'Constraint three: preserve zero runtime dependencies in package.json manifest file',
        'Constraint four: preserve deterministic ordering of notifications across sibling parcels',
        'Constraint five: preserve tracking reference body text format on every emitted notice'
      ],
      sourceRefs: nearFiles.map((f) => `src/${f}.js`),
      agentId: 'a'
    });
    ledger.checkpointAndRelease({
      taskId: nearCreated.id,
      agentId: 'a',
      expectedRevision: nearCreated.revision,
      leaseGeneration: nearCreated.leaseGeneration,
      nextAction: 'Use parcelRef helper for stable deduplication key across accounts',
      checks: ['node --test'],
      rejectedApproaches: [
        { hypothesis: 'orderId alone as key', targetFiles: ['src/a.js'], failureSignature: 'E_PARCEL_SUPPRESSED' },
        { hypothesis: 'deliveryId plus timestamp key', targetFiles: ['src/b.js'], failureSignature: 'E_DUP_RETRY' }
      ]
    });
    const nearMcp = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: nearCreated.id, surgical: true })!;
    const combined = JSON.stringify({ content: nearMcp.content, structuredContent: nearMcp.structuredContent });
    expect(Math.ceil(combined.length / 4)).toBeLessThanOrEqual(600);
    expect(Number(nearMcp.structuredContent.estimatedTokens)).toBeLessThanOrEqual(600);
  }, 30_000);
});
