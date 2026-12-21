/**
 * HyperSABMemory v1.7.0 — Versioned Proof Harness (Phase 4)
 *
 * Manifest-driven, resumable proof harness alongside legacy `relayBench.ts`
 * (which stays completely untouched). Provides:
 *   - Deterministic seeded paired bootstrap CIs (seed 1700, 10,000 resamples)
 *   - Resumable JSONL artifact scheduler surviving cleanup failures
 *   - Secret-redacted raw artifact manifest with SHA-256 bindings
 *   - Deterministic verification suite:
 *       1. Idle latency (100 cold launches + 1,000 warm dispatches, 0 tokens)
 *       2. Codec accuracy (100 eligible + 100 negative across Codex/Claude/Gemini CLI)
 *       3. Compaction state integrity & deduplication
 *       4. SQLite WAL claims conflict / stale generation / corrupt fail-safe
 *       5. Reversible setup/remove roundtrip & conflict safety
 *       6. ParcelDesk Dead-End + Drift framing-only vs full AST slice ablation prep
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSurgicalEditSlice } from '../harness/surgicalSlice.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';
import {
  applyTransactionalInstall,
  applyTransactionalRemove,
  buildHarnessAdapters,
  createCodexAdapter,
  createGeminiCliAdapter,
  RelayLifecycleEngine,
  type SessionBinding
} from '../hooks/relayLifecycle.js';
import { RelayClaimsStore } from '../memory/relayClaims.js';
import { TaskLedger } from '../memory/taskLedger.js';
import { checkout, credit, drift, fixture, mutateProvider, notice, oldField, parcel, prompts, provider, rejected, trap, failure, writeFiles } from './relayFixture.js';

export const PROOF_SCHEMA_VERSION = 'hsm-proof-v1.7.0';
export const DEFAULT_BOOTSTRAP_SEED = 1700;
export const DEFAULT_BOOTSTRAP_RESAMPLES = 10_000;

export interface LatencyStats {
  samples: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface BootstrapCIResult {
  seed: number;
  resamples: number;
  ratioOfSumsSaving: number;
  lower95: number;
  upper95: number;
  pairs: number;
}

export interface ProofBlockSpec {
  blockId: string;
  scenario: string;
  arm: string;
  seed: number;
}

export interface ProofBlockRecord {
  blockId: string;
  scenario: string;
  arm: string;
  completedAt: string;
  passed: boolean;
  metrics: Record<string, number | string | boolean | null>;
}

export interface DeterministicProofReport {
  schemaVersion: typeof PROOF_SCHEMA_VERSION;
  generatedAt: string;
  platform: string;
  nodeVersion: string;
  idle: {
    cold100: LatencyStats;
    warm1000: LatencyStats;
    warmInjectedTokens: 0;
    warmGatePassed: boolean;
    coldExceeds20MsConfirmsNoColdHooks: boolean;
  };
  codec: {
    eligibleCases: number;
    eligibleDenied: number;
    negativeCases: number;
    falseDenials: number;
    passed: boolean;
  };
  compaction: {
    leaseRetained: boolean;
    driftDetected: boolean;
    staleActionSuppressed: boolean;
    duplicateSuppressed: boolean;
    geminiDeferredLabeled: boolean;
    passed: boolean;
  };
  walClaims: {
    allOrNonePartialConflict: boolean;
    crossWorktreeWarned: boolean;
    staleReleaseRejected: boolean;
    corruptFailSafe: boolean;
    passed: boolean;
  };
  setupRoundtrip: {
    bomCrlfPreserved: boolean;
    idempotentRepeatZeroDiff: boolean;
    byteExactCleanRemove: boolean;
    userEditPreservedOnConflict: boolean;
    passed: boolean;
  };
  ablationPrep: {
    deadEnd: {
      framingOnlyTokens: number;
      fullSliceTokens: number;
      fullSliceEdges: number;
      framingOnlyEdges: number;
      checkScript?: string;
    };
    drift: {
      framingOnlyTokens: number;
      fullSliceTokens: number;
      fullSliceEdges: number;
      driftDetected: boolean;
      oldFieldSuppressed: boolean;
    };
  };
  warnings: string[];
  allDeterministicPassed: boolean;
}

const SECRET_RE =
  /(?:-----BEGIN [^-]+ PRIVATE KEY-----|\b(?:Bearer|Basic)\s+[A-Za-z0-9+._~/-]{6,}|(?:api[_-]?key|password|passwd|secret|token|authorization)["']?\s*[:=]\s*[^\s"',}\]]+|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16})/gi;

export function redactArtifactText(input: string): string {
  return input.replace(SECRET_RE, '[REDACTED]');
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return +sorted[idx].toFixed(3);
}

export function summarizeLatencies(samples: number[]): LatencyStats {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    samples: sorted.length,
    minMs: +(sorted[0] ?? 0).toFixed(3),
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: +(sorted[sorted.length - 1] ?? 0).toFixed(3)
  };
}

/**
 * Deterministic paired bootstrap CI over matched (baseline, candidate) pairs.
 * Computes ratio-of-sums saving: 1 - sum(candidate) / sum(baseline).
 */
export function pairedBootstrapCI(
  pairs: Array<{ baseline: number; candidate: number }>,
  options: { resamples?: number; seed?: number } = {}
): BootstrapCIResult {
  const resamples = options.resamples ?? DEFAULT_BOOTSTRAP_RESAMPLES;
  const seed = options.seed ?? DEFAULT_BOOTSTRAP_SEED;
  if (pairs.length === 0) {
    return { seed, resamples, ratioOfSumsSaving: 0, lower95: 0, upper95: 0, pairs: 0 };
  }
  const sumBase = pairs.reduce((a, p) => a + p.baseline, 0);
  const sumCand = pairs.reduce((a, p) => a + p.candidate, 0);
  const point = sumBase === 0 ? 0 : 1 - sumCand / sumBase;

  const rng = mulberry32(seed);
  const estimates: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let bSum = 0;
    let cSum = 0;
    for (let i = 0; i < pairs.length; i++) {
      const idx = Math.floor(rng() * pairs.length);
      bSum += pairs[idx].baseline;
      cSum += pairs[idx].candidate;
    }
    estimates.push(bSum === 0 ? 0 : 1 - cSum / bSum);
  }
  estimates.sort((a, b) => a - b);
  return {
    seed,
    resamples,
    ratioOfSumsSaving: +point.toFixed(6),
    lower95: +estimates[Math.floor(resamples * 0.025)].toFixed(6),
    upper95: +estimates[Math.min(resamples - 1, Math.floor(resamples * 0.975))].toFixed(6),
    pairs: pairs.length
  };
}

/**
 * Manifest-driven resumable scheduler: skips completed `blockId:arm` keys,
 * writes redacted JSONL records incrementally, and survives cleanup errors.
 */
export function runResumableProofManifest(
  blocks: ProofBlockSpec[],
  outputDir: string,
  runner: (block: ProofBlockSpec) => ProofBlockRecord
): { records: ProofBlockRecord[]; skipped: number; warnings: string[] } {
  fs.mkdirSync(outputDir, { recursive: true });
  const jsonlPath = path.join(outputDir, 'results.jsonl');
  const existing = new Map<string, ProofBlockRecord>();
  if (fs.existsSync(jsonlPath)) {
    for (const line of fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as ProofBlockRecord;
        existing.set(`${rec.blockId}:${rec.arm}`, rec);
      } catch {
        // Ignore truncated trailing line on interrupted write
      }
    }
  }

  let skipped = 0;
  const warnings: string[] = [];
  const records: ProofBlockRecord[] = [];
  for (const block of blocks) {
    const key = `${block.blockId}:${block.arm}`;
    if (existing.has(key)) {
      records.push(existing.get(key)!);
      skipped += 1;
      continue;
    }
    const rec = runner(block);
    const serialized = redactArtifactText(JSON.stringify(rec));
    fs.appendFileSync(jsonlPath, serialized + '\n', 'utf8');
    records.push(JSON.parse(serialized) as ProofBlockRecord);
  }
  return { records, skipped, warnings };
}

function measureIdleGates() {
  // 100 cold Node spawns (proxy proving why per-event cold Node hooks are banned!)
  const coldSamples: number[] = [];
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    spawnSync(process.execPath, ['-e', "require('node:fs').existsSync('nonexistent-hsm-probe')"], {
      windowsHide: true,
      stdio: 'ignore'
    });
    coldSamples.push(performance.now() - t0);
  }

  // 1,000 warm in-process dispatches (actual shipped zero-tax hot path)
  const engine = new RelayLifecycleEngine();
  const warmSamples: number[] = [];
  let nonSilent = 0;
  for (let i = 0; i < 1000; i++) {
    const t0 = performance.now();
    const out = engine.handleEvent({
      eventId: `warm-idle-${i}`,
      kind: 'before',
      sessionId: 'unbound',
      actor: 'agent',
      toolClass: 'read'
    });
    warmSamples.push(performance.now() - t0);
    if (out.kind !== 'silent') nonSilent += 1;
  }

  const cold100 = summarizeLatencies(coldSamples);
  const warm1000 = summarizeLatencies(warmSamples);
  return {
    cold100,
    warm1000,
    warmInjectedTokens: 0 as const,
    warmGatePassed: nonSilent === 0 && warm1000.maxMs <= 20,
    coldExceeds20MsConfirmsNoColdHooks: cold100.p50Ms > 20
  };
}

function measureCodecGate() {
  const adapters = buildHarnessAdapters();
  const binding: SessionBinding = {
    workspaceDir: '/tmp/proof',
    canonicalRoot: '/tmp/proof',
    sessionId: 'proof-codec',
    actor: 'proof',
    trust: 'trusted_in_process',
    channelToken: 'tok-proof'
  };
  const engine = new RelayLifecycleEngine();
  engine.bindSession({ ...binding, taskId: 't-proof' });
  const preSha = createHash('sha256').update('pre').digest('hex');
  const badSha = createHash('sha256').update('bad').digest('hex');
  const goodSha = createHash('sha256').update('good').digest('hex');

  let eligibleDenied = 0;
  let falseDenials = 0;
  for (let i = 0; i < 100; i++) {
    const ad = adapters[i % adapters.length];
    const fp = `src/f${i}.js`;
    engine.handleEvent(ad.decode({
      hook_event_name: ad.host === 'gemini-cli' ? 'AfterTool' : 'PostToolUse',
      eventId: `a-${i}`,
      tool_name: 'Bash',
      paths: [fp],
      preimageSha256ByPath: { [fp]: preSha },
      candidatePostimageByPath: { [fp]: badSha },
      runnerArgv: ['node', '--test'],
      cwd: '/tmp/proof',
      checkId: `c-${i}`,
      resultKind: 'fail',
      diagnosticCode: `E_${i}`
    }, binding)!);
    if (engine.handleEvent(ad.decode({
      hook_event_name: ad.host === 'gemini-cli' ? 'BeforeTool' : 'PreToolUse',
      eventId: `b-${i}`,
      tool_name: 'Edit',
      paths: [fp],
      preimageSha256ByPath: { [fp]: preSha },
      candidatePostimageByPath: { [fp]: badSha },
      runnerArgv: ['node', '--test'],
      cwd: '/tmp/proof',
      checkId: `c-${i}`
    }, binding)!).kind === 'deny') eligibleDenied += 1;
    if (engine.handleEvent(ad.decode({
      hook_event_name: ad.host === 'gemini-cli' ? 'BeforeTool' : 'PreToolUse',
      eventId: `g-${i}`,
      tool_name: 'Edit',
      paths: [fp],
      preimageSha256ByPath: { [fp]: preSha },
      candidatePostimageByPath: { [fp]: goodSha },
      runnerArgv: ['node', '--test'],
      cwd: '/tmp/proof',
      checkId: `c-${i}`
    }, binding)!).kind === 'deny') falseDenials += 1;
  }
  return { eligibleCases: 100, eligibleDenied, negativeCases: 100, falseDenials, passed: eligibleDenied === 100 && falseDenials === 0 };
}

function measureAblationPrep(baseDir: string) {
  const buildScenario = (scenario: typeof trap | typeof drift) => {
    const dir = fs.mkdtempSync(path.join(baseDir, scenario === trap ? 'trap-' : 'drift-'));
    const files = fixture(scenario);
    checkout(dir, files);
    const ledger = new TaskLedger(dir);
    const created = ledger.createAndClaim({
      goal: prompts[scenario],
      agentId: 'A',
      sourceRefs: scenario === trap ? [notice, parcel] : [credit, provider],
      acceptanceCriteria: ['Project checks and runtime contract pass']
    });
    ledger.checkpointAndRelease({
      taskId: created.id,
      agentId: 'A',
      expectedRevision: created.revision,
      leaseGeneration: created.leaseGeneration,
      nextAction: scenario === trap ? 'Use parcelRef helper' : `Use ${oldField}`,
      checks: ['node --test'],
      ...(scenario === trap
        ? { rejectedApproaches: [{ hypothesis: rejected, targetFiles: [parcel], failureSignature: failure }] }
        : { decisions: [`Original provider field: ${oldField}`] })
    });
    if (scenario === drift) {
      mutateProvider(files);
      writeFiles(dir, { [provider]: files[provider] });
    }
    const task = ledger.get(created.id);
    const framingOnly = buildSurgicalEditSlice(dir, task, { sliceMode: 'framing-only' });
    const full = buildSurgicalEditSlice(dir, task, { sliceMode: 'full' });
    return { framingOnly, full };
  };

  const tRes = buildScenario(trap);
  const dRes = buildScenario(drift);
  return {
    deadEnd: {
      framingOnlyTokens: TokenCompressor.estimateTokens(tRes.framingOnly.text),
      fullSliceTokens: TokenCompressor.estimateTokens(tRes.full.text),
      fullSliceEdges: tRes.full.edges.length,
      framingOnlyEdges: tRes.framingOnly.edges.length,
      checkScript: tRes.full.checkPlan.scriptCommand
    },
    drift: {
      framingOnlyTokens: TokenCompressor.estimateTokens(dRes.framingOnly.text),
      fullSliceTokens: TokenCompressor.estimateTokens(dRes.full.text),
      fullSliceEdges: dRes.full.edges.length,
      driftDetected: dRes.full.drifted,
      oldFieldSuppressed: !dRes.full.text.includes(`Use ${oldField}`)
    }
  };
}

export function runDeterministicProofSuite(artifactDir?: string): DeterministicProofReport {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-proof-suite-'));
  const warnings: string[] = [];
  try {
    const idle = measureIdleGates();
    const codec = measureCodecGate();

    // Compaction check
    const cWs = path.join(base, 'compact');
    fs.mkdirSync(path.join(cWs, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cWs, 'src', 'x.js'), 'exports.x = 1;\n');
    const cLedger = new TaskLedger(cWs);
    const cTask = cLedger.createAndClaim({ goal: 'Compact', acceptanceCriteria: ['ok'], sourceRefs: ['src/x.js'], agentId: 'a' });
    cLedger.checkpoint({ taskId: cTask.id, agentId: 'a', expectedRevision: cTask.revision, leaseGeneration: cTask.leaseGeneration, nextAction: 'OLD_ACTION' });
    const cEngine = new RelayLifecycleEngine({ ledgerProvider: d => new TaskLedger(d) });
    cEngine.bindSession({ workspaceDir: cWs, canonicalRoot: cWs, sessionId: 'sc', actor: 'a', taskId: cTask.id, trust: 'trusted_in_process', channelToken: 't' });
    cEngine.handleEvent({ eventId: 'e1', kind: 'compact', sessionId: 'sc', actor: 'a', compactionEpoch: 1, seq: 1 });
    const leaseRetained = cLedger.get(cTask.id).owner === 'a';
    fs.writeFileSync(path.join(cWs, 'src', 'x.js'), 'exports.x = 2;\n');
    const resumed = cEngine.handleEvent({ eventId: 'e2', kind: 'resume', sessionId: 'sc', actor: 'a' });
    const dup = cEngine.handleEvent({ eventId: 'e3', kind: 'resume', sessionId: 'sc', actor: 'a' });
    const gWs = path.join(base, 'gemini');
    fs.mkdirSync(path.join(gWs, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(gWs, '.gemini', 'settings.json'), '{}');
    const geminiDeferredLabeled = createGeminiCliAdapter().detect(gWs)?.compactionRecovery === 'deferred';
    const compaction = {
      leaseRetained,
      driftDetected: resumed.kind === 'context' && resumed.text.includes('DRIFTED'),
      staleActionSuppressed: resumed.kind === 'context' && !resumed.text.includes('OLD_ACTION'),
      duplicateSuppressed: dup.kind === 'silent',
      geminiDeferredLabeled,
      passed: false
    };
    compaction.passed = compaction.leaseRetained && compaction.driftDetected && compaction.staleActionSuppressed && compaction.duplicateSuppressed && compaction.geminiDeferredLabeled;

    // WAL claims check
    const wState = path.join(base, 'wal-state');
    const w1 = path.join(base, 'wt1');
    const w2 = path.join(base, 'wt2');
    fs.mkdirSync(w1, { recursive: true });
    fs.mkdirSync(w2, { recursive: true });
    let nowMs = 10_000;
    const claims = new RelayClaimsStore({ repoId: 'proof_repo', missionId: 'proof_miss', members: ['a', 'b'], stateRootOverride: wState }, { now: () => nowMs });
    const a1 = claims.acquire({ paths: ['src/a.js'], owner: 'a', worktreeRoot: w1 });
    const bPartial = claims.acquire({ paths: ['src/b.js', 'src/a.js'], owner: 'b', worktreeRoot: w1 });
    const bCross = claims.acquire({ paths: ['src/a.js'], owner: 'b', worktreeRoot: w2 });
    const genA = a1.status === 'acquired' ? a1.claims[0].generation : 0;
    nowMs += 70_000;
    claims.acquire({ paths: ['src/a.js'], owner: 'b', worktreeRoot: w1 });
    const staleRel = claims.release('default', 'src/a.js', 'a', genA);
    claims.close();
    const corruptState = path.join(base, 'wal-corrupt');
    const cClaims = new RelayClaimsStore({ repoId: 'bad_repo', missionId: 'bad_miss', members: ['a'], stateRootOverride: corruptState });
    fs.mkdirSync(path.dirname(cClaims.getDatabasePath()), { recursive: true });
    fs.writeFileSync(cClaims.getDatabasePath(), 'CORRUPT', 'utf8');
    const corruptRes = cClaims.acquire({ paths: ['src/x.js'], owner: 'a', worktreeRoot: w1 });
    cClaims.close();
    const walClaims = {
      allOrNonePartialConflict: bPartial.status === 'conflict',
      crossWorktreeWarned: bCross.status === 'acquired' && bCross.warnings.some(w => w.includes('CROSS_WORKTREE_OVERLAP')),
      staleReleaseRejected: staleRel.status === 'stale_generation',
      corruptFailSafe: corruptRes.status === 'unavailable',
      passed: false
    };
    walClaims.passed = walClaims.allOrNonePartialConflict && walClaims.crossWorktreeWarned && walClaims.staleReleaseRejected && walClaims.corruptFailSafe;

    // Setup/remove roundtrip check
    const sWs = path.join(base, 'setup-ws');
    const sState = path.join(base, 'setup-state');
    fs.mkdirSync(path.join(sWs, '.codex'), { recursive: true });
    const orig = Buffer.from('\uFEFF{\r\n  "keep": 1\r\n}\r\n', 'utf8');
    fs.writeFileSync(path.join(sWs, '.codex', 'hooks.json'), orig);
    const codex = createCodexAdapter();
    const edits = codex.plan(codex.detect(sWs)!, [], { workspaceDir: sWs, localBinPath: '/usr/local/bin/hsm', pluginVersion: '1.7.0' });
    applyTransactionalInstall(sWs, edits, { privateStateRoot: sState });
    const afterText = fs.readFileSync(path.join(sWs, '.codex', 'hooks.json'), 'utf8');
    const repeat = applyTransactionalInstall(sWs, edits, { privateStateRoot: sState });
    applyTransactionalRemove(sWs, { privateStateRoot: sState });
    const restored = fs.readFileSync(path.join(sWs, '.codex', 'hooks.json'));
    applyTransactionalInstall(sWs, edits, { privateStateRoot: sState });
    fs.writeFileSync(path.join(sWs, '.codex', 'hooks.json'), afterText.replace('"keep": 1', '"keep": 2'));
    const conflict = applyTransactionalRemove(sWs, { privateStateRoot: sState });
    const setupRoundtrip = {
      bomCrlfPreserved: afterText.startsWith('\uFEFF') && afterText.includes('\r\n'),
      idempotentRepeatZeroDiff: repeat.applied.length === 0,
      byteExactCleanRemove: restored.equals(orig),
      userEditPreservedOnConflict: conflict.conflicts.length === 1 && fs.readFileSync(path.join(sWs, '.codex', 'hooks.json'), 'utf8').includes('"keep": 2'),
      passed: false
    };
    setupRoundtrip.passed = setupRoundtrip.bomCrlfPreserved && setupRoundtrip.idempotentRepeatZeroDiff && setupRoundtrip.byteExactCleanRemove && setupRoundtrip.userEditPreservedOnConflict;

    const ablationPrep = measureAblationPrep(base);

    const report: DeterministicProofReport = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      nodeVersion: process.version,
      idle,
      codec,
      compaction,
      walClaims,
      setupRoundtrip,
      ablationPrep,
      warnings,
      allDeterministicPassed: idle.warmGatePassed && codec.passed && compaction.passed && walClaims.passed && setupRoundtrip.passed
    };

    if (artifactDir) {
      fs.mkdirSync(artifactDir, { recursive: true });
      const body = redactArtifactText(JSON.stringify(report, null, 2) + '\n');
      const reportPath = path.join(artifactDir, 'deterministic-proof.json');
      fs.writeFileSync(reportPath, body, 'utf8');
      const sha256 = createHash('sha256').update(body, 'utf8').digest('hex');
      fs.writeFileSync(path.join(artifactDir, 'manifest.json'), JSON.stringify({
        schemaVersion: PROOF_SCHEMA_VERSION,
        generatedAt: report.generatedAt,
        files: { 'deterministic-proof.json': sha256 }
      }, null, 2) + '\n', 'utf8');
    }

    return report;
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (err) {
      warnings.push(`Cleanup warning: ${String(err)}`);
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const idx = process.argv.indexOf('--artifacts');
  const artifactDir = idx >= 0 && process.argv[idx + 1] ? path.resolve(process.argv[idx + 1]) : undefined;
  const report = runDeterministicProofSuite(artifactDir);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (!report.allDeterministicPassed) process.exitCode = 1;
}
