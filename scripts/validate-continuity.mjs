#!/usr/bin/env node
/**
 * HyperSABMemory v1.9.0 — Offline Continuity Evaluation & Comparison Script
 *
 * Compares:
 *   1. Previous blind-truncation baseline (pre-v1.9.0 overflow + double-tokenized memory scan)
 *   2. Improved HyperSABMemory v1.9.0 (`recover --format handoff` + priority compression + cached search)
 *   3. Competent manual HANDOFF.md baseline
 *
 * Fixtures:
 *   - order-service (realistic multi-file TypeScript project)
 *   - hypersabmemory-dogfood (mirrors this repo's own v1.9.0 development workflow)
 *
 * IMPORTANT: Deterministic offline evaluation only — NOT live agent/model evidence.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { runRecover } from '../dist/cli/recoverCommand.js';
import { TokenCompressor } from '../dist/harness/tokenCompressor.js';
import { HybridSearchEngine, recordSearchText, tokenizeSearchQuery, tokenizeSearchText } from '../dist/memory/hybridSearch.js';
import { TemporalMemoryEngine } from '../dist/memory/temporalMemory.js';
import { startTask, checkpointTask, releaseTask } from '../dist/cli/taskWorkflow.js';

function legacyCompressText(text, maxTokens) {
  const current = Math.ceil(text.length / 4);
  if (current <= maxTokens) return text;
  return `${text.slice(0, maxTokens * 4 - 100)}\n... [HyperSABMemory: Compressed ${current - maxTokens} tokens] ...`;
}

function legacyScoreMemoryLeg(records, query) {
  const qTokens = tokenizeSearchQuery(query);
  const qTerms = new Set(qTokens);
  const docTokensList = records.map(r => tokenizeSearchText(recordSearchText(r)));
  let totalLen = 0;
  const docFreq = new Map();
  for (const tokens of docTokensList) {
    totalLen += tokens.length;
    const seen = new Set();
    for (const t of tokens) {
      if (qTerms.has(t) && !seen.has(t)) {
        seen.add(t);
        docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
      }
    }
  }
  const avgLen = docTokensList.length ? totalLen / docTokensList.length : 1;
  const out = [];
  for (const r of records) {
    const tokens = tokenizeSearchText(recordSearchText(r));
    const tf = new Map();
    for (const t of tokens) if (qTerms.has(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const t of qTokens) {
      const f = tf.get(t) ?? 0;
      if (!f) continue;
      const df = docFreq.get(t) ?? 0;
      const idf = Math.log(1 + (records.length - df + 0.5) / (df + 0.5));
      score += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (tokens.length / avgLen))));
    }
    if (score > 0) out.push({ id: r.id, score });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 10);
}

function setupFixture(name, spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hsm-eval-${name}-`));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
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

  // Populate 500 unrelated distractors + target + forgotten + superseded
  const mem = new TemporalMemoryEngine(dir);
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

  const task = startTask(dir, {
    goal: spec.goal,
    sourcePaths: [spec.targetFile],
    agent: 'claude-code',
    nextAction: spec.nextAction
  });
  checkpointTask(dir, task.shortId, {
    agent: 'claude-code',
    decisions: [spec.decision],
    blockers: [spec.blocker],
    checks: [spec.check],
    nextAction: spec.nextAction
  });
  releaseTask(dir, task.shortId, { agent: 'claude-code' });

  return { dir, mem, records };
}

function scoreCompleteness(text, requiredItems) {
  const hits = requiredItems.filter(item => text.includes(item)).length;
  return Number(((hits / requiredItems.length) * 100).toFixed(1));
}

function evaluateFixture(name, spec) {
  const { dir, mem, records } = setupFixture(name, spec);
  try {
    const required = [spec.goal, spec.decision, spec.blocker, spec.check, spec.nextAction, spec.targetFile];

    // 1. Previous baseline: blind truncation of full dump + legacy double-tokenized scan
    const activeOnly = records.filter(r => r.status === 'active');
    const rawDump = [
      ...activeOnly.slice(0, 60).map(r => `- ${r.content}`),
      `Objective: ${spec.goal}`,
      `Decision: ${spec.decision}`,
      `Blocker: ${spec.blocker}`,
      `Check: ${spec.check}`,
      `Next action: ${spec.nextAction}`,
      `File: ${spec.targetFile}`
    ].join('\n');
    const prevOut = legacyCompressText(rawDump, 600);
    const prevTinyOverflow = [0, 12, 24].filter(b => TokenCompressor.estimateTokens(legacyCompressText(rawDump, b)) > b).length;
    const tPrev = performance.now();
    for (let i = 0; i < 15; i++) legacyScoreMemoryLeg(activeOnly, spec.query);
    const prevLatencyMs = (performance.now() - tPrev) / 15;

    // 2. Improved v1.9.0: unified recover + snapshot-cached hybrid search
    const improved = runRecover(dir, { format: 'handoff', budget: 600 });
    const newTinyOverflow = [0, 12, 24].filter(b => runRecover(dir, { format: 'handoff', budget: b }).estimatedTokens > b).length;
    const hybrid = new HybridSearchEngine(dir, mem);
    const tCold = performance.now();
    const coldHits = hybrid.searchRecords(spec.query, 5, { activePaths: [spec.targetFile], boostFreshness: true });
    const coldMs = performance.now() - tCold;
    const tWarm = performance.now();
    for (let i = 0; i < 15; i++) hybrid.search(spec.query, 10, { activePaths: [spec.targetFile], boostFreshness: true });
    const warmMs = (performance.now() - tWarm) / 15;

    // 3. Competent manual HANDOFF.md baseline
    const manual = [
      `# HANDOFF`,
      `Goal: ${spec.goal}`,
      `Decision: ${spec.decision}`,
      `Blocker: ${spec.blocker}`,
      `Check: ${spec.check}`,
      `Files: ${spec.targetFile}`,
      `Next: ${spec.nextAction}`
    ].join('\n');

    return {
      fixture: name,
      scope: 'offline_synthetic_evaluation_not_live_agent',
      previous: {
        completenessPct: scoreCompleteness(prevOut, required),
        manualSteps: 4,
        staleLeaked: Number(prevOut.includes('SUPERSEDED_STALE') || prevOut.includes('FORGOTTEN_STALE')),
        nextActionRetained: prevOut.includes(spec.nextAction),
        estTokens: TokenCompressor.estimateTokens(prevOut),
        tinyBudgetOverflows_0_12_24: prevTinyOverflow,
        warmSearchMs: Number(prevLatencyMs.toFixed(2)),
        targetRecallTop5: legacyScoreMemoryLeg(activeOnly, spec.query).slice(0, 5).some(x => x.id === 'target-key')
      },
      improvedV190: {
        completenessPct: scoreCompleteness(improved.output, required),
        manualSteps: 1,
        staleLeaked: Number(improved.output.includes('SUPERSEDED_STALE') || improved.output.includes('FORGOTTEN_STALE')),
        nextActionRetained: improved.output.includes(spec.nextAction),
        estTokens: improved.estimatedTokens,
        tinyBudgetOverflows_0_12_24: newTinyOverflow,
        coldSearchMs: Number(coldMs.toFixed(2)),
        warmSearchMs: Number(warmMs.toFixed(2)),
        cacheStats: hybrid.getCacheStats(),
        targetRecallTop5: coldHits.some(r => r.id === 'target-key')
      },
      manualHandoff: {
        completenessPct: scoreCompleteness(manual, required),
        manualSteps: 5,
        staleLeaked: 0,
        nextActionRetained: true,
        estTokens: TokenCompressor.estimateTokens(manual)
      }
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
}

const results = [
  evaluateFixture('order-service', {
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
  }),
  evaluateFixture('hypersabmemory-dogfood', {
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
  })
];

console.log(JSON.stringify({ generatedAt: new Date().toISOString(), evaluationKind: 'offline_synthetic_deterministic', results }, null, 2));
