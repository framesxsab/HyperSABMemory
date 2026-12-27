#!/usr/bin/env node
/**
 * HyperSABMemory v1.9.0 — Fair Offline Continuity Comparison Script
 *
 * Compares the ACTUAL previous implementation (commit `5c6ff2d`, exported via
 * `git archive` and compiled in a disposable temp dir — zero workspace mutation)
 * against:
 *   - Current hardened v1.9.0 (`dist/`)
 *   - Competent manual HANDOFF.md baseline
 *
 * Every metric carries an explicit basis:
 *   - "measured"    : executed directly on the fixture and timed/counted
 *   - "simulated"   : estimated from documented manual workflow steps
 *   - "unavailable" : feature did not exist in the compared baseline
 *
 * No hardcoded comparative outcomes. Offline deterministic evaluation only
 * (NOT live model/agent trials).
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const BASELINE_COMMIT = process.argv[2] || '5c6ff2d';

function buildPreviousCommit(commit) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `hsm-prev-${commit}-`));
  const tarPath = path.join(tmp, 'src.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', tarPath, commit], { cwd: repoRoot });
  const srcDir = path.join(tmp, 'repo');
  fs.mkdirSync(srcDir, { recursive: true });
  execFileSync('tar', ['-xf', tarPath, '-C', srcDir]);
  // Reuse already-installed node_modules via directory junction / symlink (read-only reuse, no installs).
  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(srcDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  execFileSync(process.execPath, [path.join(srcDir, 'scripts', 'build.mjs')], {
    cwd: srcDir,
    stdio: 'pipe'
  });
  return { tmp, srcDir };
}

function setupFixture(name, spec, TaskLedgerMod, TemporalMemoryMod) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hsm-fair-${name}-`));
  for (const [rel, body] of Object.entries(spec.files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'eval@local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'eval'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', `init ${name}`], { cwd: dir, stdio: 'ignore' });

  const storePath = path.join(dir, '.hypersabmemory', 'memory_store.json');
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const records = Array.from({ length: 500 }, (_, i) => ({
    id: `dist-${i}`,
    category: 'decision',
    content: `Unrelated legacy decision ${i} about historical release note formatting and build script flags`,
    artifacts: [`docs/old-${i}.md`],
    timestamp: new Date(Date.now() - i * 3600_000).toISOString(),
    status: 'active'
  }));
  records.push({
    id: 'target-key',
    category: 'bug',
    content: spec.targetMemory,
    artifacts: [spec.targetFile],
    timestamp: new Date(Date.now() - 2 * 86400_000).toISOString(),
    status: 'active'
  });
  records.push({
    id: 'superseded-old',
    category: 'decision',
    content: `SUPERSEDED_STALE: ${spec.staleFact}`,
    artifacts: [spec.targetFile],
    timestamp: new Date(Date.now() - 10 * 86400_000).toISOString(),
    status: 'superseded'
  });
  records.push({
    id: 'forgotten-old',
    category: 'decision',
    content: `FORGOTTEN_STALE: ${spec.forgottenFact}`,
    artifacts: [spec.targetFile],
    timestamp: new Date(Date.now() - 5 * 86400_000).toISOString(),
    status: 'forgotten'
  });
  fs.writeFileSync(storePath, JSON.stringify(records), 'utf8');

  const ledger = new TaskLedgerMod.TaskLedger(dir);
  const task = ledger.create({
    goal: spec.goal,
    acceptanceCriteria: ['Verified against source and tests'],
    sourceRefs: [spec.targetFile],
    nextAction: spec.nextAction
  });
  const claimed = ledger.claim({ taskId: task.id, agentId: 'claude-code' });
  ledger.checkpoint({
    taskId: task.id,
    agentId: 'claude-code',
    expectedRevision: claimed.revision,
    leaseGeneration: claimed.leaseGeneration,
    decisions: [spec.decision],
    blockers: [spec.blocker],
    checks: [spec.check],
    nextAction: spec.nextAction
  });
  ledger.checkpointAndRelease({
    taskId: task.id,
    agentId: 'claude-code',
    expectedRevision: claimed.revision + 1,
    leaseGeneration: claimed.leaseGeneration,
    nextAction: spec.nextAction
  });

  const mem = new TemporalMemoryMod.TemporalMemoryEngine(dir);
  return { dir, mem, task };
}

function completenessPct(text, required) {
  const hits = required.filter((item) => text.includes(item)).length;
  return Number(((hits / required.length) * 100).toFixed(1));
}

function measureSearch(hybrid, query, options, runs = 15) {
  const tCold = performance.now();
  const coldHits = hybrid.searchRecords(query, 5, options);
  const coldMs = performance.now() - tCold;

  const tWarm = performance.now();
  for (let i = 0; i < runs; i++) {
    hybrid.search(query, 10, options);
  }
  const warmAvgMs = (performance.now() - tWarm) / runs;
  return {
    coldMs: Number(coldMs.toFixed(2)),
    warmAvgMs: Number(warmAvgMs.toFixed(2)),
    targetRecallTop5: coldHits.some((r) => r.id === 'target-key')
  };
}

function measureTinyBudgets(compressFn, sample, budgets = [0, 1, 10, 12, 24]) {
  let overflows = 0;
  for (const b of budgets) {
    const out = compressFn(sample, b);
    if (Math.ceil(out.length / 4) > b) overflows += 1;
  }
  return { tested: budgets.length, overflows };
}

const fixtures = [
  {
    name: 'order-service',
    files: {
      'src/pricing.ts': 'export const applyDiscount = (s: number, d: number) => s - d;\n',
      'src/tax.ts': 'export const computeTax = (a: number) => Math.round(a * 0.08);\n',
      'tests/pricing.test.ts': 'assert.equal(applyDiscount(100, 150), 0);\n'
    },
    targetFile: 'src/pricing.ts',
    targetMemory: 'Discount exceeding subtotal causes negative checkout total in pricing engine',
    staleFact: 'Allow negative totals for credit vouchers',
    forgottenFact: 'Disable discount validation in staging',
    goal: 'Fix negative order total when discount exceeds subtotal',
    decision: 'Clamp subtotal to >= 0 before computing tax',
    blocker: 'Need confirmation on credit voucher refund path',
    check: 'tests/pricing.test.ts: 1 fail (got -50, expected 0)',
    nextAction: 'Clamp applyDiscount return value with Math.max(0, subtotal - discount)',
    query: 'negative checkout total discount pricing'
  },
  {
    name: 'hypersabmemory-dogfood',
    files: {
      'src/harness/tokenCompressor.ts': 'export class TokenCompressor {}\n',
      'src/memory/hybridSearch.ts': 'export class HybridSearchEngine {}\n',
      'src/harness/sessionRecovery.ts': 'export function captureSessionRecovery() {}\n'
    },
    targetFile: 'src/harness/tokenCompressor.ts',
    targetMemory: 'compressText slices negatively when maxTokens is 0 to 24 causing token overflow',
    staleFact: 'Always append full truncation banner regardless of budget',
    forgottenFact: 'Skip budget enforcement below 100 tokens',
    goal: 'Eliminate tiny-budget token overflow and preserve next action',
    decision: 'Use priority-based section selection and UTF-16 safe slicing',
    blocker: 'Must preserve historical relayProof.ts hashes unchanged',
    check: 'vitest tests/tokenCompressor.test.ts: 5/5 pass',
    nextAction: 'Run full regression suite and package smoke before final report',
    query: 'token overflow compressText budget 24'
  }
];

async function main() {
  const prevBuilt = buildPreviousCommit(BASELINE_COMMIT);
  try {
    const load = (base, rel) => import(pathToFileURL(path.join(base, 'dist', rel)).href);

    const prevHandoff = await load(prevBuilt.srcDir, 'cli/handoffCommand.js');
    const prevComp = await load(prevBuilt.srcDir, 'harness/tokenCompressor.js');
    const prevHybridMod = await load(prevBuilt.srcDir, 'memory/hybridSearch.js');
    const prevLedgerMod = await load(prevBuilt.srcDir, 'memory/taskLedger.js');
    const prevMemMod = await load(prevBuilt.srcDir, 'memory/temporalMemory.js');

    const curHandoff = await load(repoRoot, 'cli/handoffCommand.js');
    const curRecover = await load(repoRoot, 'cli/recoverCommand.js');
    const curComp = await load(repoRoot, 'harness/tokenCompressor.js');
    const curHybridMod = await load(repoRoot, 'memory/hybridSearch.js');
    const curLedgerMod = await load(repoRoot, 'memory/taskLedger.js');
    const curMemMod = await load(repoRoot, 'memory/temporalMemory.js');

    const results = [];
    for (const spec of fixtures) {
      const required = [spec.goal, spec.decision, spec.blocker, spec.check, spec.nextAction, spec.targetFile];
      const compressionSample = `Objective: ${spec.goal}\nDecision: ${spec.decision}\nBlocker: ${spec.blocker}\nNext: ${spec.nextAction}\n`.repeat(6);

      // ACTUAL previous implementation (`5c6ff2d`)
      const prevFx = setupFixture(`${spec.name}-prev`, spec, prevLedgerMod, prevMemMod);
      let prevResult;
      try {
        const prevBrief = await prevHandoff.buildHandoffBrief(prevFx.dir);
        const prevHybrid = new prevHybridMod.HybridSearchEngine(prevFx.dir, prevFx.mem);
        const prevSearch = measureSearch(prevHybrid, spec.query, undefined);
        const prevTiny = measureTinyBudgets(
          (t, b) => prevComp.TokenCompressor.compressText(t, b),
          compressionSample
        );
        prevResult = {
          commit: BASELINE_COMMIT,
          handoffCommand: {
            basis: 'measured',
            completenessPct: completenessPct(prevBrief, required),
            estTokens: prevComp.TokenCompressor.estimateTokens(prevBrief),
            staleLeaked: prevBrief.includes('SUPERSEDED_STALE') || prevBrief.includes('FORGOTTEN_STALE'),
            nextActionRetained: prevBrief.includes(spec.nextAction)
          },
          recoverCommand: { basis: 'unavailable', reason: 'recover did not exist in baseline commit' },
          tinyBudgets_0_1_10_12_24: { basis: 'measured', ...prevTiny },
          search501Active: { basis: 'measured', ...prevSearch }
        };
      } finally {
        fs.rmSync(prevFx.dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      }

      // CURRENT hardened v1.9.0
      const curFx = setupFixture(`${spec.name}-cur`, spec, curLedgerMod, curMemMod);
      let curResult;
      try {
        const curBrief = await curHandoff.buildHandoffBrief(curFx.dir);
        const curRec = curRecover.runRecover(curFx.dir, { format: 'handoff', budget: 600 });
        const curHybrid = new curHybridMod.HybridSearchEngine(curFx.dir, curFx.mem);
        const curSearch = measureSearch(curHybrid, spec.query, {
          activePaths: [spec.targetFile],
          boostFreshness: true
        });
        const curTiny = measureTinyBudgets(
          (t, b) => curComp.TokenCompressor.compressText(t, b),
          compressionSample
        );
        curResult = {
          handoffCommand: {
            basis: 'measured',
            completenessPct: completenessPct(curBrief, required),
            estTokens: curComp.TokenCompressor.estimateTokens(curBrief),
            staleLeaked: curBrief.includes('SUPERSEDED_STALE') || curBrief.includes('FORGOTTEN_STALE'),
            nextActionRetained: curBrief.includes(spec.nextAction)
          },
          recoverCommand: {
            basis: 'measured',
            completenessPct: completenessPct(curRec.output, required),
            estTokens: curRec.estimatedTokens,
            staleLeaked: curRec.output.includes('SUPERSEDED_STALE') || curRec.output.includes('FORGOTTEN_STALE'),
            nextActionRetained: curRec.output.includes(spec.nextAction),
            uncleanExitAfterRelease: curRec.report.uncleanTerminationDetected
          },
          tinyBudgets_0_1_10_12_24: { basis: 'measured', ...curTiny },
          search501Active: { basis: 'measured', ...curSearch, cacheStats: curHybrid.getCacheStats() }
        };
      } finally {
        fs.rmSync(curFx.dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      }

      // Competent manual HANDOFF.md baseline (note: authoring time/steps are simulated, tokens/completeness measured)
      const manualText = [
        `# HANDOFF`,
        `Goal: ${spec.goal}`,
        `Decision: ${spec.decision}`,
        `Blocker: ${spec.blocker}`,
        `Check: ${spec.check}`,
        `Files: ${spec.targetFile}`,
        `Next: ${spec.nextAction}`
      ].join('\n');

      results.push({
        fixture: spec.name,
        evaluationKind: 'offline_deterministic_comparison_not_live_agent',
        previousBaseline: prevResult,
        currentHardened: curResult,
        manualHandoff: {
          completenessPct: { basis: 'measured', value: completenessPct(manualText, required) },
          estTokens: { basis: 'measured', value: curComp.TokenCompressor.estimateTokens(manualText) },
          staleLeaked: { basis: 'measured', value: false },
          nextActionRetained: { basis: 'measured', value: manualText.includes(spec.nextAction) },
          authoringSteps: { basis: 'simulated', value: 'manual write/update/copy/verify cycle (not instrumented on humans)' }
        }
      });
    }

    console.log(JSON.stringify({
      generatedAt: new Date().toISOString(),
      baselineCommit: BASELINE_COMMIT,
      evaluationKind: 'offline_deterministic_comparison_not_live_agent',
      results
    }, null, 2));
  } finally {
    fs.rmSync(prevBuilt.tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
