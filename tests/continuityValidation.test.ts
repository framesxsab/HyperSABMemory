/**
 * HyperSABMemory v1.9.0 — Workstream 6 Realistic Offline Product Validation
 *
 * Covers all 9 required continuity scenarios using isolated temp workspaces:
 *   1. Unexpected agent termination (no final manual checkpoint)
 *   2. Switching agents during an unfinished bug fix
 *   3. File changes between sessions (stale evidence invalidation)
 *   4. Forgotten and superseded memories
 *   5. Large unrelated memory collections (500+ distractors)
 *   6. Multiple concurrent tasks
 *   7. Missing checkpoints and unavailable host integrations
 *   8. First-time setup
 *   9. Long-running sessions (bounded state + cache reuse)
 *
 * NOTE: These are deterministic offline evaluations, NOT live model/agent trials.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { captureSessionRecovery, recordSessionSnapshot } from '../src/harness/sessionRecovery.js';
import { runRecover } from '../src/cli/recoverCommand.js';
import { buildHandoffBrief } from '../src/cli/handoffCommand.js';
import { OneShotSetupEngine } from '../src/cli/oneShotSetup.js';
import { startTask, checkpointTask, releaseTask } from '../src/cli/taskWorkflow.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { HybridSearchEngine } from '../src/memory/hybridSearch.js';
import { buildContextBlock } from '../src/memory/contextBlock.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';

const dirs: string[] = [];

function makeOrderServiceFixture(withGit = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-order-svc-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'order-service', version: '1.0.0', scripts: { test: 'node --test' } }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'pricing.ts'),
    'export function applyDiscount(subtotal: number, discount: number): number {\n  return subtotal - discount;\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'tax.ts'),
    'export function computeTax(amount: number, rate = 0.08): number {\n  return Math.round(amount * rate);\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'checkout.ts'),
    'import { applyDiscount } from "./pricing.js";\nimport { computeTax } from "./tax.js";\nexport function total(sub: number, disc: number) {\n  const net = applyDiscount(sub, disc);\n  return net + computeTax(net);\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'tests', 'pricing.test.ts'),
    'import assert from "node:assert";\nimport { applyDiscount } from "../src/pricing.js";\nassert.strictEqual(applyDiscount(100, 150), 0);\n',
    'utf8'
  );
  if (withGit) {
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@local'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'dev'], { cwd: dir });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'initial order-service'], { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

describe('Workstream 6 — Offline Continuity Validation (9 Scenarios)', () => {
  it('Scenario 1: unexpected agent termination without manual final checkpoint', () => {
    const dir = makeOrderServiceFixture(true);
    recordSessionSnapshot(dir, {
      source: 'watcher',
      cleanExit: false,
      activeFile: 'src/pricing.ts',
      modifiedFiles: ['src/pricing.ts', 'src/checkout.ts'],
      objective: 'Fix negative order total when coupon exceeds subtotal',
      decisions: ['Clamp net subtotal to >= 0 before tax'],
      nextActions: ['Update applyDiscount and run tests/pricing.test.ts']
    });
    fs.writeFileSync(
      path.join(dir, 'src', 'pricing.ts'),
      'export function applyDiscount(subtotal: number, discount: number): number {\n  return subtotal - discount; // WIP\n}\n',
      'utf8'
    );

    const res = runRecover(dir, { format: 'handoff' });
    expect(res.report.uncleanTerminationDetected).toBe(true);
    expect(res.output).toContain('unclean exit detected');
    expect(res.output).toContain('Fix negative order total when coupon exceeds subtotal');
    expect(res.output).toContain('Update applyDiscount and run tests/pricing.test.ts');
    expect(res.output).toContain('src/pricing.ts');
    expect(res.estimatedTokens).toBeLessThanOrEqual(600);
  });

  it('Scenario 2: switching agents mid-bugfix (claude-code -> codex -> antigravity)', () => {
    const dir = makeOrderServiceFixture(true);
    const t = startTask(dir, {
      goal: 'Prevent negative total in applyDiscount',
      sourcePaths: ['src/pricing.ts', 'tests/pricing.test.ts'],
      agent: 'claude-code',
      nextAction: 'Clamp discount to subtotal in src/pricing.ts'
    });
    checkpointTask(dir, t.shortId, {
      agent: 'claude-code',
      sessionId: t.sessionId,
      decisions: ['Use integer cents and Math.max(0, subtotal - discount)'],
      checks: ['tests/pricing.test.ts: FAIL (expected 0, got -50)'],
      nextAction: 'Clamp discount to subtotal in src/pricing.ts'
    });
    releaseTask(dir, t.shortId, { agent: 'claude-code', sessionId: t.sessionId });

    const codex = runRecover(dir, { agent: 'codex', claim: true, format: 'handoff', writePath: 'HANDOFF.md' });
    expect(codex.claimedTask?.agentId).toBe('codex');
    expect(codex.output).toContain('Prevent negative total in applyDiscount');
    expect(codex.output).toContain('Clamp discount to subtotal in src/pricing.ts');
    expect(codex.output).toContain('tests/pricing.test.ts: FAIL');
    expect(fs.existsSync(path.join(dir, 'HANDOFF.md'))).toBe(true);
    expect(codex.estimatedTokens).toBeLessThanOrEqual(600);
  });

  it('Scenario 3: file changes between sessions invalidate outdated evidence', () => {
    const dir = makeOrderServiceFixture(true);
    const t = startTask(dir, {
      goal: 'Verify tax rounding after discount',
      sourcePaths: ['src/tax.ts'],
      agent: 'codex',
      nextAction: 'Assume 8% flat tax from src/tax.ts'
    });
    checkpointTask(dir, t.shortId, {
      agent: 'codex',
      sessionId: t.sessionId,
      evidencePaths: ['src/tax.ts'],
      checks: ['tax check passed on old code'],
      nextAction: 'Assume 8% flat tax from src/tax.ts'
    });

    // External edit between sessions
    fs.writeFileSync(
      path.join(dir, 'src', 'tax.ts'),
      'export function computeTax(amount: number, rate = 0.1): number {\n  return Math.ceil(amount * rate);\n}\n',
      'utf8'
    );

    const rec = runRecover(dir, { format: 'handoff' });
    expect(rec.report.staleSources).toContain('src/tax.ts');
    expect(rec.report.invalidatedEvidence).toContain('src/tax.ts');
    expect(rec.output).toContain('[STALE');
    expect(rec.output).toContain('Re-read changed file(s)');
    // Stale next action must NOT be emitted as the current recommendation.
    expect(rec.report.observed.nextActions[0]).not.toBe('Assume 8% flat tax from src/tax.ts');
  });

  it('Scenario 4: forgotten and superseded memories never leak across recovery surfaces', () => {
    const dir = makeOrderServiceFixture(true);
    const mem = new TemporalMemoryEngine(dir);
    const oldDec = mem.remember('decision', 'OLD_TAX_RULE: Always round tax down', ['tax'], { artifacts: ['src/tax.ts'] });
    mem.supersedeDecision(oldDec.id, {
      content: 'NEW_TAX_RULE: Round tax half-up in integer cents',
      artifacts: ['src/tax.ts'],
      reason: 'Finance audit'
    });
    const secretBug = mem.remember('bug', 'FORGOTTEN_SENTINEL: Drop discount validation');
    mem.forget(secretBug.id);

    const rec = runRecover(dir, { format: 'handoff' });
    const brief = buildHandoffBrief(dir);
    const block = buildContextBlock(mem.getActive(), 'order-service');
    const searchHits = new HybridSearchEngine(dir, mem).search('tax rule discount validation', 10);

    expect(rec.output).not.toContain('OLD_TAX_RULE');
    expect(rec.output).not.toContain('FORGOTTEN_SENTINEL');
    expect(block).not.toContain('OLD_TAX_RULE');
    expect(block).not.toContain('FORGOTTEN_SENTINEL');
    expect(block).toContain('NEW_TAX_RULE');
    expect(searchHits.some((h) => h.snippet.includes('OLD_TAX_RULE') || h.snippet.includes('FORGOTTEN_SENTINEL'))).toBe(false);
    return brief.then((text) => {
      expect(text).not.toContain('OLD_TAX_RULE');
      expect(text).not.toContain('FORGOTTEN_SENTINEL');
    });
  });

  it('Scenario 5: large unrelated memory collection (500 distractors) cannot displace active task state', () => {
    const dir = makeOrderServiceFixture(true);
    const mem = new TemporalMemoryEngine(dir);
    const storeFile = path.join(dir, '.hypersabmemory', 'memory_store.json');
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    const distractors = Array.from({ length: 500 }, (_, i) => ({
      id: `noise-${i}`,
      category: 'decision',
      content: `Unrelated legacy billing note #${i} about quarterly spreadsheet exports and archive retention policies`,
      artifacts: [`docs/legacy-${i}.md`],
      timestamp: new Date().toISOString(),
      status: 'active'
    }));
    distractors.push({
      id: 'target-pricing',
      category: 'bug',
      content: 'Discount overflow in src/pricing.ts produces negative checkout totals',
      artifacts: ['src/pricing.ts'],
      timestamp: new Date(Date.now() - 86_400_000).toISOString(),
      status: 'active'
    });
    fs.writeFileSync(storeFile, JSON.stringify(distractors), 'utf8');

    const t = startTask(dir, {
      goal: 'Fix negative discount overflow in pricing',
      sourcePaths: ['src/pricing.ts'],
      agent: 'codex',
      nextAction: 'Clamp discount to subtotal in applyDiscount'
    });
    checkpointTask(dir, t.shortId, {
      agent: 'codex',
      sessionId: t.sessionId,
      blockers: ['Need negative coupon test vector'],
      nextAction: 'Clamp discount to subtotal in applyDiscount'
    });

    const rec = runRecover(dir, { format: 'handoff', budget: 600 });
    expect(rec.estimatedTokens).toBeLessThanOrEqual(600);
    expect(rec.output).toContain('Fix negative discount overflow in pricing');
    expect(rec.output).toContain('Clamp discount to subtotal in applyDiscount');
    expect(rec.output).toContain('Need negative coupon test vector');
    expect(rec.output).toContain('Discount overflow in src/pricing.ts');

    const hybrid = new HybridSearchEngine(dir, mem);
    const top = hybrid.searchRecords('negative discount overflow pricing', 5, {
      activePaths: ['src/pricing.ts'],
      boostFreshness: true
    });
    expect(top[0]?.id).toBe('target-pricing');
  });

  it('Scenario 6: multiple concurrent tasks require safe selection', () => {
    const dir = makeOrderServiceFixture(true);
    const a = startTask(dir, { goal: 'Fix pricing clamp bug', agent: 'codex' });
    startTask(dir, { goal: 'Add tax exemption flag', agent: 'claude-code' });

    const ambiguous = runRecover(dir, { format: 'text' });
    expect(ambiguous.ambiguousSelection).toBe(true);
    expect(ambiguous.output).toContain(a.shortId);
    expect(ambiguous.output).toContain('Add tax exemption flag');
    expect(() => runRecover(dir, { claim: true, agent: 'antigravity' })).toThrow(/unfinished tasks/i);

    const picked = runRecover(dir, { taskId: a.shortId, format: 'handoff' });
    expect(picked.ambiguousSelection).toBe(false);
    expect(picked.output).toContain('Fix pricing clamp bug');
  });

  it('Scenario 7: missing checkpoints and unavailable host integrations degrade cleanly without fabrication', () => {
    const dir = makeOrderServiceFixture(false); // non-git, no checkpoints, no MCP config
    const res = runRecover(dir, { format: 'handoff', writePath: 'HANDOFF.md' });
    expect(res.report.recoveryStatus).toBe('empty');
    expect(res.report.observed.git.available).toBe(false);
    expect(res.report.unknown).toContain('objective');
    expect(res.report.unknown).toContain('next_action');
    expect(res.output).toContain('unknown');
    expect(res.estimatedTokens).toBeLessThanOrEqual(600);
    expect(fs.existsSync(path.join(dir, 'HANDOFF.md'))).toBe(true);
  });

  it('Scenario 8: first-time setup produces a ready-to-use local-first workspace', async () => {
    const dir = makeOrderServiceFixture(true);
    const privateStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-priv-'));
    dirs.push(privateStateRoot);
    const outcome = await new OneShotSetupEngine(dir).executeSetup({
      zeroTax: true,
      privateStateRoot
    });
    expect(outcome.success).toBe(true);
    const rec = captureSessionRecovery(dir);
    expect(rec.recoveryStatus).toBe('git_only'); // setup wrote untracked MCP configs; no fabricated tasks
    expect(rec.observed.objective).toBeUndefined();
    expect(rec.unknown).toContain('objective');
    expect(rec.unknown).toContain('next_action');
    expect(rec.retainedPolicy.excluded.length).toBeGreaterThan(0);
  });

  it('Scenario 9: long-running session keeps modifiedFiles bounded and warm search cached', () => {
    const dir = makeOrderServiceFixture(true);
    const mem = new TemporalMemoryEngine(dir);
    const files = Array.from({ length: 260 }, (_, i) => `src/mod-${i}.ts`);
    recordSessionSnapshot(dir, { source: 'watcher', modifiedFiles: files, cleanExit: false });
    const rec = captureSessionRecovery(dir);
    expect(rec.observed.lastSessionActivity?.modifiedFiles.length).toBeLessThanOrEqual(50);

    const storeFile = path.join(dir, '.hypersabmemory', 'memory_store.json');
    const records = Array.from({ length: 300 }, (_, i) => ({
      id: `lr-${i}`,
      category: 'architecture',
      content: `Service component ${i % 30} handles retry backoff and checkpoint validation`,
      artifacts: [`src/mod-${i % 30}.ts`],
      timestamp: new Date(Date.now() - i * 60_000).toISOString(),
      status: 'active'
    }));
    fs.writeFileSync(storeFile, JSON.stringify(records), 'utf8');

    const hybrid = new HybridSearchEngine(dir, mem);
    hybrid.search('retry backoff checkpoint', 10);
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) hybrid.search('retry backoff checkpoint', 10);
    const avgMs = (performance.now() - t0) / 20;
    const stats = hybrid.getCacheStats();
    expect(stats.hits).toBe(20);
    expect(stats.misses).toBe(1);
    expect(avgMs).toBeLessThan(20);
  });
});
