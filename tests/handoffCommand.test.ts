import { describe, it, expect, afterEach } from 'vitest';
import { execSync, execFileSync } from 'child_process';
import * as fs from 'fs';
import { removeTestDirs } from './testUtils.js';
import * as os from 'os';
import * as path from 'path';
import { buildHandoffBrief, parsePorcelainPaths } from '../src/cli/handoffCommand.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

const dirs: string[] = [];

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-handoff-'));
  dirs.push(dir);
  return dir;
}

function initFixtureRepo(dir: string): void {
  execSync('git init', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.email test@local', { cwd: dir });
  execSync('git config user.name test', { cwd: dir });
  execSync('git commit --allow-empty -m "checkpoint: auto snapshot (fixture one)"', { cwd: dir, stdio: 'ignore' });
  execSync('git commit --allow-empty -m "unrelated user commit"', { cwd: dir, stdio: 'ignore' });
  execSync('git commit --allow-empty -m "checkpoint: auto snapshot (fixture two)"', { cwd: dir, stdio: 'ignore' });
}

function seedStore(dir: string): void {
  const engine = new TemporalMemoryEngine(dir);
  engine.remember('architecture', 'Handoff fixture architecture fact about the store layout');
  engine.remember(
    'decision',
    'Handoff fixture decision fact about rollback guards',
    [],
    { nextSteps: 'Verify the rollback guard on a monorepo subdir' }
  );
}

afterEach(() => {
  removeTestDirs(dirs);
});

describe('HyperSABMemory — handoff command (F2)', () => {
  it('keeps the forward brief paste-ready and under the 600-token budget', async () => {
    const dir = tmpDir();
    initFixtureRepo(dir);
    seedStore(dir);

    const brief = await buildHandoffBrief(dir);

    expect(brief).toContain('# HyperSABMemory Handoff');
    expect(brief).toContain('Handoff fixture architecture fact');
    expect(brief).toContain('Verify the rollback guard on a monorepo subdir');
    // Repo token estimator (TokenCompressor, ~4 chars/token) is the documented heuristic.
    expect(TokenCompressor.estimateTokens(brief)).toBeLessThanOrEqual(600);
  });

  it('only cites checkpoint hashes that resolve in the fixture repo', async () => {
    const dir = tmpDir();
    initFixtureRepo(dir);
    seedStore(dir);

    const brief = await buildHandoffBrief(dir);
    const section = brief.split('## Recent checkpoints')[1] ?? '';
    const hashes = Array.from(section.matchAll(/^- ([0-9a-f]{7,40}) /gm)).map((m) => m[1]);

    expect(hashes.length).toBeGreaterThanOrEqual(1);
    const unresolvable: string[] = [];
    for (const hash of hashes) {
      try {
        execFileSync('git', ['cat-file', '-e', `${hash}^{commit}`], { cwd: dir, stdio: 'ignore' });
      } catch {
        unresolvable.push(hash);
      }
    }
    expect(unresolvable).toEqual([]);
    // The grep convention must exclude plain user commits.
    expect(section).not.toContain('unrelated user commit');
  });

  it('renders --story byte-identically across two runs on the same state', async () => {
    const dir = tmpDir();
    initFixtureRepo(dir);
    seedStore(dir);

    const first = await buildHandoffBrief(dir, { story: true });
    const second = await buildHandoffBrief(dir, { story: true });

    expect(first).toBe(second);
    expect(first).toContain("Captain's Log");
    expect(first).toContain('Facts learned today: 2');
    expect(first).toContain('Facts forgotten today: 0');
    expect(first).toContain('Checkpoints recorded: 2');
  });

  it('produces a valid minimal brief in an empty non-git workspace', async () => {
    const dir = tmpDir();

    const brief = await buildHandoffBrief(dir);
    const story = await buildHandoffBrief(dir, { story: true });

    expect(brief).toContain('# HyperSABMemory Handoff');
    expect(TokenCompressor.estimateTokens(brief)).toBeLessThanOrEqual(600);
    expect(story).toContain("Captain's Log");
    expect(story).toContain('Facts learned today: 0');
    expect(fs.existsSync(path.join(dir, '.hypersabmemory'))).toBe(false);
  });

  it('includes active MCP tasks and their nextAction in the forward handoff brief without exceeding 600 tokens', async () => {
    const dir = tmpDir();
    initFixtureRepo(dir);
    seedStore(dir);

    const ledger = new TaskLedger(dir);
    const task = ledger.create({
      goal: 'Preserve JSONC comments in VS Code MCP config',
      acceptanceCriteria: ['Comments remain intact'],
      nextAction: 'Run doctor to verify live handshake'
    });
    const claimed = ledger.claim({ taskId: task.id, agentId: 'usability-agent' });
    ledger.checkpoint({
      taskId: task.id,
      agentId: 'usability-agent',
      expectedRevision: claimed.revision,
      leaseGeneration: claimed.leaseGeneration,
      summary: 'Added comment-preserving JSONC merger',
      nextAction: 'Run doctor to verify live handshake'
    });

    const brief = await buildHandoffBrief(dir);
    expect(brief).toContain('## Active tasks');
    expect(brief).toContain('Preserve JSONC comments in VS Code MCP config');
    expect(brief).toContain('Added comment-preserving JSONC merger');
    expect(brief).toContain('Run doctor to verify live handshake');
    expect(TokenCompressor.estimateTokens(brief)).toBeLessThanOrEqual(600);
  });

  it('excludes forgotten/superseded facts and flags expired leases and stale task sources', async () => {
    const dir = tmpDir();
    initFixtureRepo(dir);
    const engine = new TemporalMemoryEngine(dir);
    const obsolete = engine.remember(
      'decision',
      'Obsolete rule that must never reappear after forget',
      [],
      { nextSteps: 'Obsolete forgotten next step' }
    );
    engine.forget(obsolete.id);
    engine.remember('decision', 'Current active decision for auth tokens');

    const trackedSrc = path.join(dir, 'spec.md');
    fs.writeFileSync(trackedSrc, '# Initial Spec\n', 'utf8');

    const pastLedger = new TaskLedger(dir, { now: () => new Date('2020-01-01T00:00:00.000Z') });
    const staleTask = pastLedger.create({
      goal: 'Validate auth spec',
      acceptanceCriteria: ['Matches spec.md'],
      sourceRefs: ['spec.md'],
      nextAction: 'Ship stale nextAction that must be suppressed'
    });
    const claimed = pastLedger.claim({ taskId: staleTask.id, agentId: 'old-agent', leaseMinutes: 5 });
    pastLedger.checkpoint({
      taskId: staleTask.id,
      agentId: 'old-agent',
      expectedRevision: claimed.revision,
      leaseGeneration: claimed.leaseGeneration,
      summary: 'Old stale summary before spec edit',
      nextAction: 'Ship stale nextAction that must be suppressed'
    });

    const ledger = new TaskLedger(dir);
    const completedTask = ledger.create({
      goal: 'Already finished task',
      acceptanceCriteria: ['Done']
    });
    const claimedDone = ledger.claim({ taskId: completedTask.id, agentId: 'finisher' });
    ledger.checkpoint({
      taskId: completedTask.id,
      agentId: 'finisher',
      expectedRevision: claimedDone.revision,
      leaseGeneration: claimedDone.leaseGeneration,
      state: 'reported_complete',
      evidencePaths: ['spec.md'],
      checks: ['spec check passed'],
      summary: 'Finished summary'
    });

    // Mutate spec.md after checkpointing so sourceRefs become stale
    fs.writeFileSync(trackedSrc, '# Changed Spec\n\nBreaking change.\n', 'utf8');

    const brief = await buildHandoffBrief(dir);
    expect(brief).not.toContain('Obsolete rule that must never reappear');
    expect(brief).not.toContain('Obsolete forgotten next step');
    expect(brief).not.toContain('Already finished task');
    expect(brief).not.toContain('old-agent');
    expect(brief).toContain('lease expired');
    expect(brief).not.toContain('Old stale summary before spec edit');
    expect(brief).not.toContain('Ship stale nextAction that must be suppressed');
    expect(brief).toContain('stale sources: spec.md');
    expect(brief).toContain('Re-verify stale sources for task');
    expect(TokenCompressor.estimateTokens(brief)).toBeLessThanOrEqual(600);
  });

  it('preserves leading whitespace when parsing git status --porcelain lines (e.g. " M calc.ts")', async () => {
    expect(parsePorcelainPaths([' M calc.ts', '?? AGENTS.md', 'M  src/index.ts'])).toEqual([
      'calc.ts',
      'AGENTS.md',
      'src/index.ts'
    ]);

    const dir = tmpDir();
    initFixtureRepo(dir);
    const calcPath = path.join(dir, 'calc.ts');
    fs.writeFileSync(calcPath, 'export const price = 10;\n', 'utf8');
    execFileSync('git', ['add', 'calc.ts'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add calc.ts'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(calcPath, 'export const price = 20;\n', 'utf8');

    const brief = await buildHandoffBrief(dir);
    expect(brief).toContain('1 uncommitted file(s): calc.ts');
    expect(brief).not.toMatch(/[:,\s]alc\.ts\b/);
  });

  it('supports handoff --task <id> --surgical with ablation toggle and rejects conflicting flags', async () => {
    const dir = tmpDir();
    initFixtureRepo(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'handoff-surg', scripts: { test: 'node --test test/*.test.js' } }), 'utf8');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'calc.js'), 'exports.add = (a, b) => a + b;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add calc'], { cwd: dir, stdio: 'ignore' });

    const ledger = new TaskLedger(dir);
    const task = ledger.create({
      goal: 'Verify calc add',
      acceptanceCriteria: ['Passes tests'],
      sourceRefs: ['src/calc.js']
    });

    const full = await buildHandoffBrief(dir, { surgical: true, taskId: task.id });
    const framing = await buildHandoffBrief(dir, { surgical: true, taskId: task.id, sliceMode: 'framing-only' });
    const compat = await buildHandoffBrief(dir, { surgical: true, taskId: task.id, sliceMode: 'full', experimentalAst: true });
    expect(full).toContain('Slice |');
    expect(full).toContain('mode:full');
    expect(compat).toBe(full);
    expect(framing).toContain('mode:framing-only');
    expect(TokenCompressor.estimateTokens(full)).toBeLessThanOrEqual(600);

    // P7 parity: unique task prefix (>= 8 chars) works identically in CLI handoffCommand!
    const prefix = task.id.slice(0, 14);
    const byPrefix = await buildHandoffBrief(dir, { surgical: true, taskId: prefix });
    expect(byPrefix).toBe(full);

    await expect(buildHandoffBrief(dir, { surgical: true, story: true, taskId: task.id })).rejects.toThrow(/cannot be combined/);
    await expect(buildHandoffBrief(dir, { surgical: true })).rejects.toThrow(/requires --task/);
    await expect(buildHandoffBrief(dir, { taskId: task.id })).rejects.toThrow(/requires --surgical/);
    await expect(buildHandoffBrief(dir, { sliceMode: 'framing-only' })).rejects.toThrow(/requires --surgical/);
  });

  it('separates task scope from workspace memory when a retired workspace decision remains on a task with matching pins', async () => {
    const dir = tmpDir();
    initFixtureRepo(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'webhook.ts'), 'export const retry = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'docs.md'), 'Decision: Reuse delivery ID on retry.\n', 'utf8');

    const engine = new TemporalMemoryEngine(dir);
    const oldMem = engine.remember('decision', 'Reuse delivery ID on retry.', [], {
      artifacts: ['src/webhook.ts', 'docs.md']
    });
    engine.supersedeDecision(oldMem.id, {
      content: 'Generate a fresh delivery ID per attempt.',
      reason: 'Policy updated'
    });

    const ledger = new TaskLedger(dir);
    ledger.create({
      goal: 'Keep webhook retries safe',
      acceptanceCriteria: ['verify'],
      sourceRefs: ['src/webhook.ts', 'docs.md'],
      decisions: ['Reuse delivery ID on retry.']
    });

    const brief = await buildHandoffBrief(dir);
    expect(TokenCompressor.estimateTokens(brief)).toBeLessThanOrEqual(600);
    expect(brief).toContain('## Active tasks (task-scoped)');
    expect(brief).toContain('## Top active facts (workspace memory, unverified)');
    expect(brief).toContain('VERIFIED · linked task file matches · decision unassessed · Reuse delivery ID on retry.');
    expect(brief).not.toContain('VERIFIED · decision pins for ');
    // Superseded workspace record stays out of Top active facts, while replacement is present.
    const factsSection = brief.split('## Top active facts')[1] ?? '';
    expect(factsSection).toContain('Generate a fresh delivery ID per attempt.');
    expect(factsSection).not.toContain('Reuse delivery ID on retry.');
  });

  it('keeps surviving task clauses and qualifies scope under partial task retirement', async () => {
    const dir = tmpDir();
    initFixtureRepo(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'policy.ts'), 'export const mode = "strict";\n', 'utf8');

    const ledger = new TaskLedger(dir);
    const created = ledger.create({
      goal: 'Update policy rules',
      acceptanceCriteria: ['verify'],
      sourceRefs: ['src/policy.ts'],
      decisions: ['Retire legacy retry.', 'Keep strict timeout.']
    });
    const claimed = ledger.claimWithSession({ taskId: created.id, agentId: 'dev-a' });
    ledger.checkpoint({
      taskId: created.id,
      agentId: 'dev-a',
      sessionId: claimed.leaseSession.sessionId,
      leaseToken: claimed.leaseSession.leaseToken,
      expectedRevision: claimed.task.revision,
      leaseGeneration: claimed.task.leaseGeneration,
      supersededDecisions: ['Retire legacy retry.']
    });

    const brief = await buildHandoffBrief(dir);
    expect(TokenCompressor.estimateTokens(brief)).toBeLessThanOrEqual(600);
    expect(brief).toContain('SUPERSEDED · decision pins for Retire legacy retry.');
    expect(brief).toContain('VERIFIED · task file bytes match · decision unassessed · Keep strict timeout.');
    expect(brief).not.toContain('VERIFIED · decision pins for ');
  });
});
