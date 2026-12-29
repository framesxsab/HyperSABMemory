import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRecover } from '../src/cli/recoverCommand.js';
import { buildHandoffBrief } from '../src/cli/handoffCommand.js';
import { recordSessionSnapshot } from '../src/harness/sessionRecovery.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';

const CLI_BIN = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const dirs: string[] = [];

function makeDir(prefix = 'hsm-rec-cons-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function initRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'legacy.ts'), 'export const cache = "legacy-cache";\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'wal.ts'), 'export const cache = "wal-cache";\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'notes.md'), 'Decision: Use legacy cache\nRationale: Fast boot.\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture-app', scripts: { test: 'node --test' } }), 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function runCli(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
}

function stripAllowedMentions(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) =>
      !/only in fixtures|\(fixtures only\)|except when offline|do not use legacy cache|never use legacy cache/i.test(line) &&
      !line.startsWith('SUPERSEDED · decision pins for ')
    )
    .join('\n');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

describe('v1.9.0 Recovery Consistency & Task-Scoped Memory Hardening', () => {
  it('filters retired statements and superseded paths across all 7 CLI outputs while preserving exceptions, negations, and global memory', async () => {
    const dir = makeDir();
    initRepo(dir);
    const retired = 'Use legacy cache';
    const retiredStep = 'Deploy legacy cache cluster';
    const memory = new TemporalMemoryEngine(dir);
    memory.remember('decision', retired, ['cache'], {
      artifacts: ['src/legacy.ts', 'src/wal.ts'],
      intent: 'Keep legacy cache active',
      errorsAndFixes: 'Fallback: Use legacy cache',
      nextSteps: retiredStep
    });
    memory.remember('decision', 'Use WAL coordination', ['cache'], {
      artifacts: ['src/wal.ts'],
      intent: `Supersedes ${retired}`,
      errorsAndFixes: `Do not revert to ${retired}`,
      nextSteps: `${retired}. Keep retry limit at 3.`
    });
    memory.remember('decision', `${retired} only in fixtures`, ['fixtures'], {
      artifacts: ['src/wal.ts'],
      intent: 'Qualified fixture exception'
    });
    memory.remember('decision', `${retired} except when offline`, ['offline'], {
      artifacts: ['src/wal.ts'],
      intent: 'Offline exception rule'
    });
    memory.remember('decision', `Never ${retired.toLowerCase()}`, ['guard'], {
      artifacts: ['src/wal.ts'],
      intent: 'Direct negation rule'
    });
    memory.remember('decision', `Do not ${retired.toLowerCase()}`, ['guard2'], {
      artifacts: ['src/wal.ts'],
      intent: 'Imperative negation rule'
    });
    memory.remember('general', 'Legacy timeout constant stays 5s', ['legacy'], {
      artifacts: ['src/legacy.ts']
    });
    memory.remember('general', 'Unrelated logging format stays JSON', ['logging']);

    const storePath = path.join(dir, '.hypersabmemory', 'memory_store.json');
    const storeBytesBefore = fs.readFileSync(storePath, 'utf8');

    const ledger = new TaskLedger(dir);
    const task = ledger.createAndClaim({
      goal: 'Migrate cache module to WAL coordination',
      acceptanceCriteria: ['WAL active', 'Legacy retired'],
      sourceRefs: ['src/wal.ts', 'src/legacy.ts', 'src/notes.md'],
      agentId: 'agent-a',
      nextAction: 'Verify WAL coordination tests'
    });
    const updated = ledger.checkpointAndRelease({
      taskId: task.id,
      agentId: 'agent-a',
      expectedRevision: task.revision,
      leaseGeneration: task.leaseGeneration,
      summary: `${retired}. WAL migration ready.`,
      decisions: [retired, retiredStep, 'Use WAL coordination'],
      supersededDecisions: [retired, retiredStep],
      supersededPaths: ['src/legacy.ts'],
      nextAction: 'Verify WAL coordination tests'
    });

    // Seed task snapshot containing a superseded activeFile / modifiedFiles entry to confirm JSON isolation.
    recordSessionSnapshot(dir, {
      source: 'task',
      taskId: updated.id,
      taskRevision: updated.revision,
      activeFile: 'src/legacy.ts',
      modifiedFiles: ['src/legacy.ts', 'src/wal.ts']
    });

    const outputs: Array<{ label: string; text: string; isJson?: boolean }> = [
      { label: 'recover', text: runCli(dir, ['recover']).stdout },
      { label: 'recover --explain', text: runCli(dir, ['recover', '--explain']).stdout },
      { label: 'recover --format handoff', text: runCli(dir, ['recover', '--format', 'handoff']).stdout },
      {
        label: 'recover --write',
        text: (() => {
          const r = runCli(dir, ['recover', '--write', 'H1.md']);
          expect(r.status).toBe(0);
          return fs.readFileSync(path.join(dir, 'H1.md'), 'utf8');
        })()
      },
      {
        label: 'recover --json --write',
        text: (() => {
          const r = runCli(dir, ['recover', '--json', '--write', 'H2.md']);
          expect(r.status).toBe(0);
          const parsed = JSON.parse(r.stdout);
          expect(parsed.ok).toBe(true);
          expect(parsed.recovery.retainedPolicy.retained.length).toBeGreaterThan(0);
          expect(parsed.recovery.observed.lastSessionActivity.activeFile).toBeUndefined();
          expect(parsed.recovery.observed.lastSessionActivity.modifiedFiles).toEqual(['src/wal.ts']);
          expect(JSON.stringify(parsed.recovery.observed)).not.toContain('src/legacy.ts');
          return fs.readFileSync(path.join(dir, 'H2.md'), 'utf8');
        })(),
        isJson: true
      },
      { label: 'handoff', text: await buildHandoffBrief(dir) }
    ];

    for (const { label, text } of outputs) {
      const active = stripAllowedMentions(text);
      expect(active, `${label} leaked retired statement`).not.toContain(retired);
      expect(active, `${label} leaked retired next step`).not.toContain(retiredStep);
      expect(active, `${label} leaked superseded-only fact`).not.toContain('Legacy timeout constant stays 5s');
      // In handoff, `SUPERSEDED · src/legacy.ts` is explicit labeled relay history; otherwise src/legacy.ts must not appear.
      const nonSupersededLines = active.split(/\r?\n/).filter((l) => !l.startsWith('SUPERSEDED · '));
      expect(nonSupersededLines.join('\n'), `${label} leaked superseded path`).not.toContain('src/legacy.ts');
      expect(text, `${label} dropped active WAL decision`).toContain('Use WAL coordination');
    }

    // Precision exemptions & retained next-step clause preserved in recover --format handoff and handoff.
    const handoffRec = outputs.find((o) => o.label === 'recover --format handoff')!.text;
    expect(handoffRec).toContain('only in fixtures');
    expect(handoffRec).toContain('except when offline');
    expect(handoffRec).toMatch(/Never use legacy cache/i);
    expect(handoffRec).toContain('Keep retry limit at 3.');
    expect(handoffRec).toContain('unverified history');
    expect(handoffRec).toContain('Task decisions (observed/unverified)');

    const explainOut = outputs.find((o) => o.label === 'recover --explain')!.text;
    expect(explainOut).toMatch(/retention policy only, not a complete retrieval/i);

    const handoffExplain = runRecover(dir, { format: 'handoff', explain: true });
    expect(handoffExplain.output).toContain('Retained vs excluded data');
    expect(handoffExplain.output).toMatch(/retention policy only, not a complete retrieval/i);

    const forwardBrief = outputs.find((o) => o.label === 'handoff')!.text;
    expect(forwardBrief).toContain('Keep retry limit at 3.');
    expect(forwardBrief).toContain(`[${updated.id.slice(0, 13)}] Verify WAL coordination tests`);
    expect(forwardBrief).toContain('[memory] Keep retry limit at 3.');
    expect(forwardBrief).toContain('workspace memory, unverified');
    expect(forwardBrief).toContain('WAL migration ready.');

    const surgical = await buildHandoffBrief(dir, { surgical: true, taskId: updated.id });
    expect(stripAllowedMentions(surgical)).not.toContain(retired);
    expect(stripAllowedMentions(surgical)).not.toContain(retiredStep);
    expect(surgical).not.toContain('src/legacy.ts');
    expect(surgical).toContain('Use WAL coordination');

    // Global memory store bytes remain completely untouched.
    expect(fs.readFileSync(storePath, 'utf8')).toBe(storeBytesBefore);
    expect(new TemporalMemoryEngine(dir).getActive().some((r) => r.content === retired)).toBe(true);
  }, 30_000);

  it('preserves individual task scopes when Task A retires a decision that Task B retains (and omits when both retire)', async () => {
    const dir = makeDir();
    initRepo(dir);
    const retiredA = 'Use legacy cache';
    const retiredB = 'Use polling sync';
    const retiredBoth = 'Use global mutable singleton';
    const memory = new TemporalMemoryEngine(dir);
    memory.remember('decision', retiredA, ['cache'], {
      artifacts: ['src/wal.ts'],
      intent: 'Shared promoted cache decision',
      nextSteps: 'Run legacy cache benchmark'
    });
    memory.remember('decision', retiredB, ['sync'], {
      artifacts: ['src/wal.ts'],
      nextSteps: 'Check polling interval'
    });
    memory.remember('decision', retiredBoth, ['global'], {
      artifacts: ['src/wal.ts'],
      nextSteps: 'Remove singleton later'
    });

    const ledger = new TaskLedger(dir);
    const tA0 = ledger.createAndClaim({
      goal: 'Task A: retire legacy cache',
      acceptanceCriteria: ['WAL active'],
      sourceRefs: ['src/wal.ts', 'src/legacy.ts'],
      agentId: 'agent-a'
    });
    const tA = ledger.checkpointAndRelease({
      taskId: tA0.id,
      agentId: 'agent-a',
      expectedRevision: tA0.revision,
      leaseGeneration: tA0.leaseGeneration,
      decisions: [retiredA, retiredBoth, 'Use WAL coordination'],
      supersededDecisions: [retiredA, retiredBoth],
      supersededPaths: ['src/legacy.ts'],
      nextAction: 'Verify WAL tests for Task A'
    });

    const tB0 = ledger.createAndClaim({
      goal: 'Task B: keep legacy cache for compat',
      acceptanceCriteria: ['legacy compat'],
      sourceRefs: ['src/wal.ts', 'src/legacy.ts'],
      agentId: 'agent-b'
    });
    const tB = ledger.checkpointAndRelease({
      taskId: tB0.id,
      agentId: 'agent-b',
      expectedRevision: tB0.revision,
      leaseGeneration: tB0.leaseGeneration,
      decisions: [retiredA, retiredB, retiredBoth],
      supersededDecisions: [retiredB, retiredBoth],
      nextAction: 'Verify legacy compat for Task B'
    });

    const shortA = tA.id.slice(0, 13);
    const shortB = tB.id.slice(0, 13);

    // Ambiguous recover exits 2, refuses to blend tasks or inject memories, and does not show a contradictory next action.
    const ambText = runCli(dir, ['recover']);
    expect(ambText.status).toBe(2);
    expect(ambText.stdout).toContain(shortA);
    expect(ambText.stdout).toContain(shortB);
    expect(ambText.stdout).not.toContain(retiredA);

    const ambHandoff = runRecover(dir, { format: 'handoff' });
    expect(ambHandoff.ambiguousSelection).toBe(true);
    expect(ambHandoff.output).toContain('multiple active tasks — pass --task');
    expect(ambHandoff.output).not.toContain('Relevant workspace memories');

    // Task A view excludes retiredA & retiredBoth, keeps retiredB (not retired by A).
    const recA = runRecover(dir, { taskId: tA.id, format: 'handoff' });
    expect(recA.output).not.toContain(retiredA);
    expect(recA.output).not.toContain('Run legacy cache benchmark');
    expect(recA.output).not.toContain(retiredBoth);
    expect(recA.output).not.toContain('Remove singleton later');
    expect(recA.output).toContain(retiredB);
    expect(recA.output).not.toContain('src/legacy.ts');

    // Task B view legitimately retains retiredA and src/legacy.ts, excludes retiredB & retiredBoth.
    const recB = runRecover(dir, { taskId: tB.id, format: 'handoff' });
    expect(recB.output).toContain(retiredA);
    expect(recB.output).toContain('Run legacy cache benchmark');
    expect(recB.output).toContain('src/legacy.ts');
    expect(recB.output).not.toContain(retiredB);
    expect(recB.output).not.toContain('Check polling interval');
    expect(recB.output).not.toContain(retiredBoth);

    // Workspace-wide handoff attributes conflicting decisions clearly, distinguishes explicit acceptance
    // from absence of retirement, and omits universally retired ones.
    const brief = await buildHandoffBrief(dir);
    expect(brief).toContain(`[${shortA}] Verify WAL tests for Task A`);
    expect(brief).toContain(`[${shortB}] Verify legacy compat for Task B`);
    expect(brief).toContain(`retired by ${shortA}; active in ${shortB}] ${retiredA}`);
    expect(brief).toContain(`retired by ${shortA}; active in ${shortB}] Run legacy cache benchmark`);
    expect(brief).toContain(`retired by ${shortB}; not explicitly accepted] ${retiredB}`);
    expect(brief).toContain(`retired by ${shortB}; not explicitly accepted] Check polling interval`);
    expect(brief).not.toContain(`active in ${shortA}`);
    expect(stripAllowedMentions(brief)).not.toContain(retiredBoth);
    expect(brief).not.toContain('Remove singleton later');
    expect(TokenCompressor.estimateTokens(brief)).toBeLessThanOrEqual(600);

    // Global store retains all 3 records intact.
    expect(memory.getActive().map((r) => r.content)).toEqual(
      expect.arrayContaining([retiredA, retiredB, retiredBoth])
    );
  }, 30_000);

  it('filters before ranking and token-budget selection under tight budgets and ignores superseded stale sources in handoff', async () => {
    const dir = makeDir();
    initRepo(dir);
    const retired = 'Use legacy cache';
    const memory = new TemporalMemoryEngine(dir);
    // Lower-ranked older unrelated general memory should win the tight budget once the newer matching retired decision is filtered first.
    const oldTs = '2026-01-01T00:00:00.000Z';
    const newTs = new Date().toISOString();
    memory.remember('general', 'Keep audit trail immutable for billing exports', ['billing'], {
      artifacts: ['src/wal.ts']
    });
    const store = new TemporalMemoryEngine(dir).getAll();
    const older = store.find((r) => r.content.includes('audit trail'))!;
    older.timestamp = oldTs;
    fs.writeFileSync(path.join(dir, '.hypersabmemory', 'memory_store.json'), JSON.stringify(store, null, 2));

    memory.remember('decision', `${retired} for testing only`, ['cache'], {
      artifacts: ['src/wal.ts'],
      intent: `${retired} intent boost`,
      nextSteps: `${retired} next step boost`
    });
    // Also add exact retired decision (newer, higher category weight, matching task terms & paths).
    memory.remember('decision', retired, ['cache'], {
      artifacts: ['src/wal.ts'],
      intent: 'WAL migration cache speed',
      nextSteps: 'Verify WAL cache migration'
    });
    // Keep timestamp fresh to ensure retired records would otherwise outrank the older general record.
    const afterAll = new TemporalMemoryEngine(dir).getAll();
    for (const r of afterAll) {
      if (r.content === retired) r.timestamp = newTs;
    }
    fs.writeFileSync(path.join(dir, '.hypersabmemory', 'memory_store.json'), JSON.stringify(afterAll, null, 2));

    const ledger = new TaskLedger(dir);
    const t0 = ledger.createAndClaim({
      goal: 'WAL cache migration budget test',
      acceptanceCriteria: ['budget respected'],
      sourceRefs: ['src/wal.ts', 'src/legacy.ts'],
      agentId: 'agent-a'
    });
    const task = ledger.checkpointAndRelease({
      taskId: t0.id,
      agentId: 'agent-a',
      expectedRevision: t0.revision,
      leaseGeneration: t0.leaseGeneration,
      decisions: [retired, 'Keep audit trail'],
      supersededDecisions: [retired],
      supersededPaths: ['src/legacy.ts'],
      nextAction: 'Verify WAL cache migration'
    });

    // Mutate the SUPERSEDED file src/legacy.ts: handoff must NOT falsely treat task as stale or suppress its valid nextAction!
    fs.writeFileSync(path.join(dir, 'src', 'legacy.ts'), 'export const cache = "changed-superseded";\n', 'utf8');
    const handoffAfterSupersededEdit = await buildHandoffBrief(dir);
    expect(handoffAfterSupersededEdit).not.toContain('stale sources: src/legacy.ts');
    expect(handoffAfterSupersededEdit).toContain(`[${task.id.slice(0, 13)}] Verify WAL cache migration`);

    // Tight budget recover must stay within budget, exclude exact retired decision before ranking/selection,
    // keep the legitimate older memory, and strip retired intent/nextSteps from the qualified rule.
    const tight = runRecover(dir, { taskId: task.id, format: 'handoff', budget: 180 });
    expect(tight.estimatedTokens).toBeLessThanOrEqual(180);
    expect(tight.output.split(/\r?\n/).filter((l) => !/for testing only/i.test(l)).join('\n')).not.toContain(retired);
    expect(tight.output).not.toContain('intent boost');
    expect(tight.output).not.toContain('next step boost');
    expect(tight.output).toContain('Keep audit trail immutable');

    // Now mutate the ACTIVE pinned file src/wal.ts: both recover and handoff must flag stale source and suppress old nextAction.
    fs.writeFileSync(path.join(dir, 'src', 'wal.ts'), 'export const cache = "mutated-wal";\n', 'utf8');
    const staleRec = runRecover(dir, { taskId: task.id, format: 'handoff' });
    expect(staleRec.report.staleSources).toEqual(['src/wal.ts']);
    expect(staleRec.output).toMatch(/Re-read changed file\(s\)/i);
    expect(staleRec.output).not.toContain('Verify WAL cache migration');

    const staleHandoff = await buildHandoffBrief(dir);
    expect(staleHandoff).toContain('stale sources: src/wal.ts');
    expect(staleHandoff).toContain('Re-verify stale sources for task');
    expect(staleHandoff).not.toContain('Verify WAL cache migration');
  }, 30_000);

  it('keeps all MCP task_context modes and grounded_query scoped cleanly without leaking retired statements or superseded paths', () => {
    const dir = makeDir();
    initRepo(dir);
    const retired = 'Use legacy cache';
    const memory = new TemporalMemoryEngine(dir);
    memory.remember('decision', retired, ['cache'], {
      artifacts: ['src/wal.ts', 'src/legacy.ts'],
      intent: 'WAL migration cache speed',
      errorsAndFixes: `Do not revert to ${retired}`,
      nextSteps: `${retired} now`
    });
    memory.remember('decision', 'Use WAL coordination', ['cache'], {
      artifacts: ['src/wal.ts'],
      intent: `Supersedes ${retired}`,
      errorsAndFixes: `Do not revert to ${retired}`,
      nextSteps: `${retired}. Keep retry limit at 3.`
    });
    memory.remember('decision', `${retired} only in fixtures`, ['fixtures'], {
      artifacts: ['src/wal.ts'],
      intent: 'Qualified fixture exception'
    });
    memory.remember('general', 'Legacy timeout constant stays 5s', ['legacy'], {
      artifacts: ['src/legacy.ts']
    });

    const ledger = new TaskLedger(dir);
    const a0 = ledger.createAndClaim({
      goal: 'Migrate cache module to WAL coordination',
      acceptanceCriteria: ['WAL active'],
      sourceRefs: ['src/wal.ts', 'src/legacy.ts', 'src/notes.md'],
      agentId: 'agent-a'
    });
    const taskA = ledger.checkpointAndRelease({
      taskId: a0.id,
      agentId: 'agent-a',
      expectedRevision: a0.revision,
      leaseGeneration: a0.leaseGeneration,
      decisions: [retired, 'Use WAL coordination'],
      supersededDecisions: [retired],
      supersededPaths: ['src/legacy.ts'],
      nextAction: 'Verify WAL tests'
    });
    const b0 = ledger.createAndClaim({
      goal: 'Maintain legacy cache compatibility',
      acceptanceCriteria: ['legacy retained'],
      sourceRefs: ['src/wal.ts', 'src/legacy.ts'],
      agentId: 'agent-b'
    });
    const taskB = ledger.checkpointAndRelease({
      taskId: b0.id,
      agentId: 'agent-b',
      expectedRevision: b0.revision,
      leaseGeneration: b0.leaseGeneration,
      decisions: [retired],
      nextAction: 'Verify legacy compat'
    });

    // Task A: zero leak of retired text or superseded path across all 5 MCP task_context modes + grounded_query.
    for (const opts of [{}, { compact: true }, { brief: true }, { adaptive: true }, { surgical: true }]) {
      const res = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: taskA.id, ...opts })!;
      expect(res.isError).not.toBe(true);
      const serialized = JSON.stringify(res.structuredContent);
      expect(stripAllowedMentions(serialized.replace(/\\n/g, '\n'))).not.toContain(retired);
      expect(serialized).not.toContain('src/legacy.ts');
      expect(serialized).not.toContain('Legacy timeout constant stays 5s');
    }

    const briefA = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: taskA.id, brief: true })!.structuredContent as Record<string, any>;
    expect(briefA.mode).toBe('brief');
    expect(briefA.unverified).toBe(true);
    expect(briefA.coverage.scope).toBe('task_linked_memories_only');
    expect(briefA.sources).toEqual(expect.arrayContaining(['src/wal.ts', 'src/notes.md']));
    expect(briefA.sources).not.toContain('src/legacy.ts');
    const walMemA = briefA.memories.find((m: any) => m.statement === 'Use WAL coordination');
    expect(walMemA).toBeDefined();
    expect(walMemA.rationale).toBeUndefined();
    expect(walMemA.guidance).toBeUndefined();
    expect(briefA.memories.some((m: any) => m.statement === `${retired} only in fixtures`)).toBe(true);

    const compactA = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: taskA.id, compact: true })!.structuredContent as Record<string, any>;
    expect(compactA.compact).toBe(true);
    expect(compactA.attribution.relatedMemories).toBe('recorded_memory');
    expect(compactA.decisionPins.every((p: any) => !p.paths.includes('src/legacy.ts'))).toBe(true);

    const groundedA = executeTaskTool(dir, ledger, 'hypersabmemory_task_grounded_query', {
      taskId: taskA.id,
      query: 'What decision was recorded about legacy cache?'
    })!;
    expect(groundedA.structuredContent.canAssert).toBe(false);
    expect(stripAllowedMentions(JSON.stringify(groundedA.structuredContent))).not.toContain(retired);

    // Task B legitimately retains the decision and path in MCP modes.
    for (const opts of [{}, { compact: true }, { brief: true }, { adaptive: true }]) {
      const res = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: taskB.id, ...opts })!;
      expect(res.isError).not.toBe(true);
      expect(JSON.stringify(res.structuredContent)).toContain(retired);
    }
    const briefB = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: taskB.id, brief: true })!.structuredContent as Record<string, any>;
    expect(briefB.sources).toContain('src/legacy.ts');
    expect(briefB.memories.some((m: any) => m.statement === 'Legacy timeout constant stays 5s')).toBe(true);
  }, 30_000);

  it('projects multiline and partially retired memory statements and nextSteps without resurrecting shared retirements', async () => {
    const dir = makeDir();
    initRepo(dir);
    const memory = new TemporalMemoryEngine(dir);
    memory.remember(
      'decision',
      'Use shared retired cache\nUse alpha parser\nUse beta parser\nUse stable logger',
      ['parser'],
      {
        nextSteps: 'Drop shared retired cache\nBenchmark alpha parser\nBenchmark beta parser\nCheck stable logger'
      }
    );
    const storePath = path.join(dir, '.hypersabmemory', 'memory_store.json');
    const storeBytesBefore = fs.readFileSync(storePath, 'utf8');

    const ledger = new TaskLedger(dir);
    const tA0 = ledger.createAndClaim({
      goal: 'Task A parser migration',
      acceptanceCriteria: ['alpha retired'],
      agentId: 'agent-a'
    });
    const tA = ledger.checkpointAndRelease({
      taskId: tA0.id,
      agentId: 'agent-a',
      expectedRevision: tA0.revision,
      leaseGeneration: tA0.leaseGeneration,
      decisions: [
        'Use shared retired cache',
        'Use alpha parser',
        'Drop shared retired cache',
        'Benchmark alpha parser',
        'Use beta parser',
        'Use stable logger'
      ],
      supersededDecisions: [
        'Use shared retired cache',
        'Use alpha parser',
        'Drop shared retired cache',
        'Benchmark alpha parser'
      ],
      nextAction: 'Benchmark beta parser'
    });
    const tB0 = ledger.createAndClaim({
      goal: 'Task B parser migration',
      acceptanceCriteria: ['beta retired'],
      agentId: 'agent-b'
    });
    const tB = ledger.checkpointAndRelease({
      taskId: tB0.id,
      agentId: 'agent-b',
      expectedRevision: tB0.revision,
      leaseGeneration: tB0.leaseGeneration,
      decisions: [
        'Use shared retired cache',
        'Use beta parser',
        'Drop shared retired cache',
        'Benchmark beta parser',
        'Use alpha parser',
        'Use stable logger'
      ],
      supersededDecisions: [
        'Use shared retired cache',
        'Use beta parser',
        'Drop shared retired cache',
        'Benchmark beta parser'
      ],
      nextAction: 'Benchmark alpha parser'
    });

    const shortA = tA.id.slice(0, 13);
    const shortB = tB.id.slice(0, 13);
    const brief = await buildHandoffBrief(dir);
    const activeBrief = stripAllowedMentions(brief);

    expect(activeBrief).not.toContain('Use shared retired cache');
    expect(activeBrief).not.toContain('Drop shared retired cache');
    expect(brief).toContain(`[decision; retired by ${shortA}; active in ${shortB}] Use alpha parser`);
    expect(brief).toContain(`[decision; retired by ${shortB}; active in ${shortA}] Use beta parser`);
    expect(brief).toContain('[decision] Use stable logger');
    expect(brief).toContain(`[memory; retired by ${shortA}; active in ${shortB}] Benchmark alpha parser`);
    expect(brief).toContain(`[memory; retired by ${shortB}; active in ${shortA}] Benchmark beta parser`);
    expect(brief).toContain('[memory] Check stable logger');
    expect(TokenCompressor.estimateTokens(brief)).toBeLessThanOrEqual(600);
    expect(fs.readFileSync(storePath, 'utf8')).toBe(storeBytesBefore);

    // Also verify partial-retirement nextSteps without explicit acceptance in either task is never marked active in.
    const dir2 = makeDir();
    initRepo(dir2);
    const mem2 = new TemporalMemoryEngine(dir2);
    mem2.remember('decision', 'Shared note\nOnly alpha note\nOnly beta note', ['notes'], {
      nextSteps: 'Step shared\nStep alpha\nStep beta'
    });
    const led2 = new TaskLedger(dir2);
    const a0 = led2.createAndClaim({ goal: 'Task A partial', acceptanceCriteria: ['done'], agentId: 'a' });
    const a = led2.checkpointAndRelease({
      taskId: a0.id,
      agentId: 'a',
      expectedRevision: a0.revision,
      leaseGeneration: a0.leaseGeneration,
      decisions: ['Shared note', 'Only alpha note', 'Step shared', 'Step alpha'],
      supersededDecisions: ['Shared note', 'Only alpha note', 'Step shared', 'Step alpha'],
      nextAction: ''
    });
    const b0 = led2.createAndClaim({ goal: 'Task B partial', acceptanceCriteria: ['done'], agentId: 'b' });
    const b = led2.checkpointAndRelease({
      taskId: b0.id,
      agentId: 'b',
      expectedRevision: b0.revision,
      leaseGeneration: b0.leaseGeneration,
      decisions: ['Shared note', 'Only beta note', 'Step shared', 'Step beta'],
      supersededDecisions: ['Shared note', 'Only beta note', 'Step shared', 'Step beta'],
      nextAction: ''
    });
    const brief2 = await buildHandoffBrief(dir2);
    const activeBrief2 = stripAllowedMentions(brief2);
    expect(activeBrief2).not.toContain('Shared note');
    expect(activeBrief2).not.toContain('Step shared');
    expect(brief2).toContain(`[decision; retired by ${a.id.slice(0, 13)}; not explicitly accepted] Only alpha note`);
    expect(brief2).toContain(`[decision; retired by ${b.id.slice(0, 13)}; not explicitly accepted] Only beta note`);
    expect(brief2).toContain(`[memory; retired by ${a.id.slice(0, 13)}; not explicitly accepted] Step alpha`);
    expect(brief2).toContain(`[memory; retired by ${b.id.slice(0, 13)}; not explicitly accepted] Step beta`);
    expect(brief2).not.toContain('active in ');
    expect(TokenCompressor.estimateTokens(brief2)).toBeLessThanOrEqual(600);
  }, 30_000);

  it('projects semicolon-separated facts and nextSteps and never labels unrelated tasks as active in', async () => {
    const dir = makeDir();
    initRepo(dir);
    const memory = new TemporalMemoryEngine(dir);
    memory.remember(
      'decision',
      'Use shared legacy flag; Use retry jitter; Use batch flushing; Use utf8 output',
      ['runtime'],
      {
        nextSteps: 'Remove shared flag; Tune retry jitter; Tune batch flushing; Verify utf8 output'
      }
    );
    const storePath = path.join(dir, '.hypersabmemory', 'memory_store.json');
    const storeBytesBefore = fs.readFileSync(storePath, 'utf8');

    const ledger = new TaskLedger(dir);
    const tA0 = ledger.createAndClaim({
      goal: 'Task A runtime',
      acceptanceCriteria: ['jitter retired'],
      agentId: 'agent-a'
    });
    const tA = ledger.checkpointAndRelease({
      taskId: tA0.id,
      agentId: 'agent-a',
      expectedRevision: tA0.revision,
      leaseGeneration: tA0.leaseGeneration,
      decisions: [
        'Use shared legacy flag',
        'Use retry jitter',
        'Remove shared flag',
        'Tune retry jitter',
        'Use batch flushing',
        'Use utf8 output'
      ],
      supersededDecisions: [
        'Use shared legacy flag',
        'Use retry jitter',
        'Remove shared flag',
        'Tune retry jitter'
      ],
      nextAction: 'Tune batch flushing'
    });
    const tB0 = ledger.createAndClaim({
      goal: 'Task B runtime',
      acceptanceCriteria: ['batch retired'],
      agentId: 'agent-b'
    });
    const tB = ledger.checkpointAndRelease({
      taskId: tB0.id,
      agentId: 'agent-b',
      expectedRevision: tB0.revision,
      leaseGeneration: tB0.leaseGeneration,
      decisions: [
        'Use shared legacy flag',
        'Use batch flushing',
        'Remove shared flag',
        'Tune batch flushing',
        'Use retry jitter',
        'Use utf8 output'
      ],
      supersededDecisions: [
        'Use shared legacy flag',
        'Use batch flushing',
        'Remove shared flag',
        'Tune batch flushing'
      ],
      nextAction: 'Tune retry jitter'
    });

    const shortA = tA.id.slice(0, 13);
    const shortB = tB.id.slice(0, 13);

    // Two tasks: shared retired clause is completely omitted from both facts and nextSteps, no dangling semicolons.
    const twoTaskBrief = await buildHandoffBrief(dir);
    const activeTwoTask = stripAllowedMentions(twoTaskBrief);
    expect(activeTwoTask).not.toContain('Use shared legacy flag');
    expect(activeTwoTask).not.toContain('Remove shared flag');
    expect(twoTaskBrief).toContain(`[decision; retired by ${shortA}; active in ${shortB}] Use retry jitter`);
    expect(twoTaskBrief).toContain(`[decision; retired by ${shortB}; active in ${shortA}] Use batch flushing`);
    expect(twoTaskBrief).toContain('[decision] Use utf8 output');
    expect(twoTaskBrief).toContain(`[memory; retired by ${shortA}; active in ${shortB}] Tune retry jitter`);
    expect(twoTaskBrief).toContain(`[memory; retired by ${shortB}; active in ${shortA}] Tune batch flushing`);
    expect(twoTaskBrief).toContain('[memory] Verify utf8 output');
    expect(twoTaskBrief).not.toMatch(/Use (?:retry jitter|batch flushing|utf8 output);(?:\r?\n|$)/);
    expect(TokenCompressor.estimateTokens(twoTaskBrief)).toBeLessThanOrEqual(600);

    // Add unrelated Task C: it must NEVER be labeled "active in" merely for lacking a retirement.
    const tC0 = ledger.createAndClaim({
      goal: 'Task C unrelated docs',
      acceptanceCriteria: ['docs updated'],
      agentId: 'agent-c'
    });
    const tC = ledger.checkpointAndRelease({
      taskId: tC0.id,
      agentId: 'agent-c',
      expectedRevision: tC0.revision,
      leaseGeneration: tC0.leaseGeneration,
      decisions: ['Use GraphQL schema docs'],
      nextAction: ''
    });
    const shortC = tC.id.slice(0, 13);
    const threeTaskBrief = await buildHandoffBrief(dir);

    expect(threeTaskBrief).not.toContain(`active in ${shortC}`);
    expect(threeTaskBrief).toMatch(new RegExp(`\\[decision; retired by (?:${shortA}, ${shortB}|${shortB}, ${shortA}); not explicitly accepted\\] Use shared legacy flag`));
    expect(threeTaskBrief).toMatch(new RegExp(`\\[memory; retired by (?:${shortA}, ${shortB}|${shortB}, ${shortA}); not explicitly accepted\\] Remove shared flag`));
    expect(threeTaskBrief).toContain(`[decision; retired by ${shortA}; active in ${shortB}] Use retry jitter`);
    expect(threeTaskBrief).toContain(`[decision; retired by ${shortB}; active in ${shortA}] Use batch flushing`);
    expect(TokenCompressor.estimateTokens(threeTaskBrief)).toBeLessThanOrEqual(600);
    expect(fs.readFileSync(storePath, 'utf8')).toBe(storeBytesBefore);
  }, 30_000);

  it('evaluates conflict scope across all five active tasks before applying TASK_LIMIT=4 presentation cap', async () => {
    const createAt = (
      targetDir: string,
      iso: string,
      agentId: string,
      goal: string,
      decisions: string[],
      supersededDecisions: string[],
      nextAction = ''
    ) => {
      const ledger = new TaskLedger(targetDir, { now: () => new Date(iso) });
      const created = ledger.createAndClaim({ goal, acceptanceCriteria: ['done'], agentId });
      return ledger.checkpointAndRelease({
        taskId: created.id,
        agentId,
        expectedRevision: created.revision,
        leaseGeneration: created.leaseGeneration,
        decisions: [...new Set([...decisions, ...supersededDecisions])],
        supersededDecisions,
        nextAction
      });
    };

    // Scenario A: 5th oldest task (outside TASK_LIMIT=4) retires a policy/step while tasks 1-4 do not retire it.
    const dirA = makeDir();
    initRepo(dirA);
    const memA = new TemporalMemoryEngine(dirA);
    memA.remember('decision', 'Older task retired policy', ['policy'], {
      nextSteps: 'Older task retired step'
    });
    memA.remember('decision', 'Contested across limit policy', ['policy'], {
      nextSteps: 'Contested across limit step'
    });
    const storePathA = path.join(dirA, '.hypersabmemory', 'memory_store.json');
    const storeBytesA = fs.readFileSync(storePathA, 'utf8');

    const a5 = createAt(
      dirA,
      '2026-12-01T00:00:00.000Z',
      'agent-5',
      'Fifth oldest task',
      [],
      [
        'Older task retired policy',
        'Older task retired step',
        'Contested across limit policy',
        'Contested across limit step'
      ]
    );
    const a4 = createAt(dirA, '2026-12-02T00:00:00.000Z', 'agent-4', 'Fourth task', [], []);
    const a3 = createAt(dirA, '2026-12-03T00:00:00.000Z', 'agent-3', 'Third task', [], []);
    const a2 = createAt(dirA, '2026-12-04T00:00:00.000Z', 'agent-2', 'Second task', [], []);
    const a1 = createAt(dirA, '2026-12-05T00:00:00.000Z', 'agent-1', 'Newest task', ['Contested across limit policy'], []);

    const briefA = await buildHandoffBrief(dirA);
    const activeSectionA = briefA.split('## Active tasks')[1]?.split('## Open next steps')[0] ?? '';
    expect(activeSectionA).toContain(a1.id.slice(0, 13));
    expect(activeSectionA).toContain(a4.id.slice(0, 13));
    expect(activeSectionA).not.toContain(a5.id.slice(0, 13));

    expect(briefA).not.toContain('[decision] Older task retired policy');
    expect(briefA).toContain(`[decision; retired by ${a5.id.slice(0, 13)}; not explicitly accepted] Older task retired policy`);
    expect(briefA).toContain(`[memory; retired by ${a5.id.slice(0, 13)}; not explicitly accepted] Older task retired step`);
    expect(briefA).toContain(`[decision; retired by ${a5.id.slice(0, 13)}; active in ${a1.id.slice(0, 13)}] Contested across limit policy`);
    expect(briefA).toContain(`[memory; retired by ${a5.id.slice(0, 13)}; active in ${a1.id.slice(0, 13)}] Contested across limit step`);
    for (const unrelated of [a2.id.slice(0, 13), a3.id.slice(0, 13), a4.id.slice(0, 13)]) {
      expect(briefA).not.toContain(`active in ${unrelated}`);
    }
    expect(TokenCompressor.estimateTokens(briefA)).toBeLessThanOrEqual(600);
    expect(fs.readFileSync(storePathA, 'utf8')).toBe(storeBytesA);

    // Scenario B: Tasks 1-4 retire policies, while 5th oldest task retains one and retires the other.
    const dirB = makeDir();
    initRepo(dirB);
    const memB = new TemporalMemoryEngine(dirB);
    memB.remember('decision', 'Accepted only by fifth policy', ['policy'], {
      nextSteps: 'Accepted only by fifth step'
    });
    memB.remember('decision', 'Retired by all five policy', ['policy'], {
      nextSteps: 'Retired by all five step'
    });
    const storePathB = path.join(dirB, '.hypersabmemory', 'memory_store.json');
    const storeBytesB = fs.readFileSync(storePathB, 'utf8');

    const b5 = createAt(
      dirB,
      '2026-12-01T00:00:00.000Z',
      'agent-5',
      'Fifth oldest task',
      ['Accepted only by fifth policy'],
      ['Retired by all five policy', 'Retired by all five step']
    );
    const b4 = createAt(dirB, '2026-12-02T00:00:00.000Z', 'agent-4', 'Fourth task', [], ['Accepted only by fifth policy', 'Accepted only by fifth step', 'Retired by all five policy', 'Retired by all five step']);
    const b3 = createAt(dirB, '2026-12-03T00:00:00.000Z', 'agent-3', 'Third task', [], ['Accepted only by fifth policy', 'Accepted only by fifth step', 'Retired by all five policy', 'Retired by all five step']);
    const b2 = createAt(dirB, '2026-12-04T00:00:00.000Z', 'agent-2', 'Second task', [], ['Accepted only by fifth policy', 'Accepted only by fifth step', 'Retired by all five policy', 'Retired by all five step']);
    const b1 = createAt(dirB, '2026-12-05T00:00:00.000Z', 'agent-1', 'Newest task', [], ['Accepted only by fifth policy', 'Accepted only by fifth step', 'Retired by all five policy', 'Retired by all five step']);

    const briefB = await buildHandoffBrief(dirB);
    const activeBriefB = stripAllowedMentions(briefB);
    const activeSectionB = briefB.split('## Active tasks')[1]?.split('## Open next steps')[0] ?? '';
    expect(activeSectionB).toContain(b1.id.slice(0, 13));
    expect(activeSectionB).toContain(b4.id.slice(0, 13));
    expect(activeSectionB).not.toContain(b5.id.slice(0, 13));

    expect(briefB).toContain(
      `[decision; retired by ${b1.id.slice(0, 13)}, ${b2.id.slice(0, 13)}, ${b3.id.slice(0, 13)}, ${b4.id.slice(0, 13)}; active in ${b5.id.slice(0, 13)}] Accepted only by fifth policy`
    );
    expect(briefB).toContain(
      `[memory; retired by ${b1.id.slice(0, 13)}, ${b2.id.slice(0, 13)}, ${b3.id.slice(0, 13)}, ${b4.id.slice(0, 13)}; active in ${b5.id.slice(0, 13)}] Accepted only by fifth step`
    );
    expect(activeBriefB).not.toContain('Retired by all five policy');
    expect(activeBriefB).not.toContain('Retired by all five step');
    expect(TokenCompressor.estimateTokens(briefB)).toBeLessThanOrEqual(600);
    expect(fs.readFileSync(storePathB, 'utf8')).toBe(storeBytesB);
  }, 30_000);
});
