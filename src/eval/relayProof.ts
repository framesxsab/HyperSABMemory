/**
 * HyperSABMemory v1.7.0 — Versioned Proof Harness (Phase 4)
 *
 * Manifest-driven, resumable proof harness alongside legacy `relayBench.ts`
 * (which stays completely untouched). Provides:
 *   - Strict typed allowlist redaction BEFORE serialization + JSON roundtrip validation
 *   - Frozen manifest hash binding (scenario, seed, revision, model, arm, attemptId)
 *   - Separate failed/interrupted attempt log + persisted cleanup warnings
 *   - Deterministic paired & clustered bootstrap CIs with explicit invalid-input rejection
 *   - Connected MCP stdio idle probe (startup, handshake, schema size, 1,000 live calls)
 *     + explicit zero-cold-hook verification on default setup
 *   - Resumable live-trial runner replacing ad-hoc scripts
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { OneShotSetupEngine } from '../cli/oneShotSetup.js';
import type { McpProfile } from '../mcp/toolSchemas.js';
import { buildSurgicalEditSlice, type SurgicalSliceMode } from '../harness/surgicalSlice.js';
import { restoreTaskContext } from '../harness/taskContext.js';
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
import { TaskLedger, type TaskRecord } from '../memory/taskLedger.js';
import { createIsolatedCodexHome, runCodex, type BenchRequest, type BenchTurn, type LaunchObservation } from './relayCodex.js';
import {
  checkout,
  credit,
  drift,
  failure,
  fixture,
  mutateProvider,
  notice,
  oldField,
  parcel,
  prompts,
  provider,
  rejected,
  trap,
  writeFiles
} from './relayFixture.js';

export const PROOF_SCHEMA_VERSION = 'hsm-proof-v1.7.0-r2';
export const DEFAULT_BOOTSTRAP_SEED = 1700;
export const DEFAULT_BOOTSTRAP_RESAMPLES = 10_000;
const MAX_STRING_FIELD_LEN = 2000;

export interface LatencyStats {
  samples: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface BootstrapPair {
  baseline: number;
  candidate: number;
  blockId?: string;
  repoId?: string;
}

export interface BootstrapCIResult {
  seed: number;
  resamples: number;
  clusterBy: 'pair' | 'block' | 'repo';
  percentileConvention: 'zero-based-floor(n*p)';
  ratioOfSumsSaving: number;
  lower95: number;
  upper95: number;
  pairs: number;
  clusters: number;
}

export interface ProofBlockSpec {
  blockId: string;
  scenario: string;
  arm: string;
  seed: number;
  revision?: string;
  model?: string;
  attemptId?: string;
}

export type SafeMetricScalar = string | number | boolean | null;

export interface ProofBlockRecord {
  manifestHash: string;
  blockId: string;
  scenario: string;
  arm: string;
  seed: number;
  revision: string;
  model: string;
  attemptId: string;
  completedAt: string;
  status: 'passed' | 'failed' | 'interrupted';
  passed: boolean;
  metrics: Record<string, SafeMetricScalar>;
}

export interface ProofManifest {
  schemaVersion: string;
  revision: string;
  model: string;
  blocks: Array<{ blockId: string; scenario: string; arm: string; seed: number }>;
  manifestHash: string;
  createdAt: string;
}

export interface ConnectedMcpIdleStats {
  status: 'measured' | 'unavailable';
  profile?: McpProfile;
  reason?: string;
  startupHandshakeMs: number;
  toolCount: number;
  toolsListBytes: number;
  estimatedSchemaTokens: number;
  callsAttempted: number;
  nonEmptyResponses: number;
  addedIdleModelVisibleTokens: number;
  warm: LatencyStats;
  warmDispatchPassed: boolean;
  unconditionalZeroTaxPassed: boolean;
  zeroTaxNote: string;
  warmGatePassed: boolean;
}

export interface DefaultSetupColdHookCheck {
  codexHooksCreated: boolean;
  coldHookCommandsFound: number;
  unsolicitedContextHeaderFound: boolean;
  passed: boolean;
}

export interface DeterministicProofReport {
  schemaVersion: typeof PROOF_SCHEMA_VERSION;
  generatedAt: string;
  platform: string;
  nodeVersion: string;
  defaultSetupZeroColdHooks: DefaultSetupColdHookCheck;
  idle: {
    connectedMcp: ConnectedMcpIdleStats;
    connectedMcpRelay: ConnectedMcpIdleStats;
    warmDispatchPassed: boolean;
    unconditionalZeroTaxPassed: boolean;
    warmGatePassed: boolean;
  };
  codec: {
    eligibleCases: number;
    eligibleDenied: number;
    negativeCases: number;
    falseDenials: number;
    perCodec: Record<string, {
      eligibleCases: number;
      eligibleDenied: number;
      negativeCases: number;
      falseDenials: number;
      passed: boolean;
    }>;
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
    bothCrossWorktreeOwnersSurvived: boolean;
    doubleGrantRejected: boolean;
    staleReleaseRejected: boolean;
    corruptFailSafe: boolean;
    passed: boolean;
  };
  setupRoundtrip: {
    bomCrlfPreserved: boolean;
    idempotentRepeatZeroDiff: boolean;
    idempotentRepeatZeroConflicts: boolean;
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

// --- Strict Typed Allowlist Redaction (BEFORE Serialization) ---

const SENSITIVE_KEY_RE =
  /(?:^|[._-])(?:password|passwd|passphrase|secret|api[_-]?key|private[_-]?key|access[_-]?key|authorization|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|bearer[_-]?token|client[_-]?secret|cookie|credential|token)$/;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /(?:\b[a-z]:[\\/]|\/(?:home|Users)\/)[^\r\n"']*/gi,
  /-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+ PRIVATE KEY-----|$)/gi,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9+._~:/-]+=*/gi,
  /(?:"|')?(?:api[_-]?key|password|passwd|passphrase|secret|access[_-]?key(?:_id)?|private[_-]?key|authorization|auth[_-]?token|access[_-]?token|refresh[_-]?token|session[_-]?token|token)(?:"|')?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gi,
  /(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{10,}/gi,
  /(?:AKIA|ASIA)[A-Z0-9]{16}/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
  /:\/\/[^/\s:@]+:[^/\s@]+@/g
];

export function redactArtifactText(input: string, maxLen = MAX_STRING_FIELD_LEN): string {
  let out = input.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ');
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED]');
  }
  return out.length > maxLen ? `${out.slice(0, maxLen - 3)}...` : out;
}

function containsUnredactedSecret(value: string): boolean {
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(value)) return true;
  }
  return false;
}

function isSensitiveKey(key: string): boolean {
  // Normalize camelCase/PascalCase boundaries before matching so userPassword, mySecret, accessToken, apiKey are caught
  // while plural metric counters like inputTokens / estimatedSchemaTokens remain intact.
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return SENSITIVE_KEY_RE.test(normalized);
}

/**
 * Typed allowlist sanitizer applied BEFORE JSON serialization.
 * Redacts sensitive keys regardless of value type (string, quoted string, numeric token, etc.).
 * Rejects non-finite numbers and unsupported object types cleanly.
 */
export function sanitizeTypedValue(value: unknown, key = '', maxLen = MAX_STRING_FIELD_LEN): unknown {
  if (key && isSensitiveKey(key)) {
    return '[REDACTED]';
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Unsafe non-finite number in proof field "${key || '<root>'}"`);
    }
    return value;
  }
  if (typeof value === 'string') {
    return redactArtifactText(value, maxLen);
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => sanitizeTypedValue(item, `${key}[${idx}]`, maxLen));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') {
        throw new Error(`Unsupported value type in proof field "${k}"`);
      }
      out[k] = sanitizeTypedValue(v, k, maxLen);
    }
    return out;
  }
  throw new Error(`Unsupported proof field type (${typeof value}) at "${key || '<root>'}"`);
}

function assertCleanSerializedObject(value: unknown, key = ''): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error(`Non-finite number persisted in field "${key}"`);
    }
    return;
  }
  if (typeof value === 'string') {
    if (containsUnredactedSecret(value)) {
      throw new Error(`Unredacted secret pattern detected in field "${key}"`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertCleanSerializedObject(value[i], `${key}[${i}]`);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k) && v !== '[REDACTED]') {
        throw new Error(`Unredacted sensitive key "${k}" detected before append`);
      }
      assertCleanSerializedObject(v, k);
    }
  }
}

export function serializeSafeRecord(record: unknown, maxStringLen = MAX_STRING_FIELD_LEN): string {
  const sanitized = sanitizeTypedValue(record, '', maxStringLen);
  const json = JSON.stringify(sanitized);
  // Mandatory parse-back validation before any append/write!
  const reparsed = JSON.parse(json) as unknown;
  assertCleanSerializedObject(reparsed);
  return json;
}

function sanitizeMetrics(metrics: Record<string, SafeMetricScalar>): Record<string, SafeMetricScalar> {
  const out: Record<string, SafeMetricScalar> = {};
  for (const [k, v] of Object.entries(metrics)) {
    out[k] = sanitizeTypedValue(v, k) as SafeMetricScalar;
  }
  return out;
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
 * Deterministic paired (or whole-block / repository-clustered) bootstrap CI.
 * Computes ratio-of-sums saving: 1 - sum(candidate) / sum(baseline).
 * Rejects empty, missing, negative, non-finite, or zero-denominator inputs explicitly.
 * Uses zero-based percentile convention: floor(resamples * 0.025) and min(n-1, floor(resamples * 0.975)).
 */
export function pairedBootstrapCI(
  pairs: BootstrapPair[],
  options: { resamples?: number; seed?: number; clusterBy?: 'pair' | 'block' | 'repo' } = {}
): BootstrapCIResult {
  const resamples = options.resamples ?? DEFAULT_BOOTSTRAP_RESAMPLES;
  const seed = options.seed ?? DEFAULT_BOOTSTRAP_SEED;
  const clusterBy = options.clusterBy ?? 'pair';

  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new Error('pairedBootstrapCI requires at least one valid pair.');
  }
  if (!Number.isInteger(resamples) || resamples < 100 || resamples > 1_000_000) {
    throw new Error(`Invalid bootstrap resamples (${String(resamples)}); expected integer in [100, 1000000].`);
  }
  if (!Number.isFinite(seed)) {
    throw new Error(`Invalid bootstrap seed (${String(seed)}).`);
  }

  for (let i = 0; i < pairs.length; i += 1) {
    const p = pairs[i];
    if (
      !p ||
      typeof p.baseline !== 'number' || !Number.isFinite(p.baseline) || p.baseline < 0 ||
      typeof p.candidate !== 'number' || !Number.isFinite(p.candidate) || p.candidate < 0
    ) {
      throw new Error(`Invalid bootstrap pair at index ${i}: baseline and candidate must be finite non-negative numbers.`);
    }
    if (clusterBy === 'block' && (!p.blockId || typeof p.blockId !== 'string')) {
      throw new Error(`clusterBy="block" requires blockId on pair ${i}.`);
    }
    if (clusterBy === 'repo' && (!p.repoId || typeof p.repoId !== 'string')) {
      throw new Error(`clusterBy="repo" requires repoId on pair ${i}.`);
    }
  }

  const clusterMap = new Map<string, { b: number; c: number }>();
  for (let i = 0; i < pairs.length; i += 1) {
    const p = pairs[i];
    const key = clusterBy === 'block' ? p.blockId! : clusterBy === 'repo' ? p.repoId! : String(i);
    const cur = clusterMap.get(key) ?? { b: 0, c: 0 };
    cur.b += p.baseline;
    cur.c += p.candidate;
    clusterMap.set(key, cur);
  }
  const clusters = [...clusterMap.values()];
  const sumBase = clusters.reduce((a, cl) => a + cl.b, 0);
  const sumCand = clusters.reduce((a, cl) => a + cl.c, 0);
  if (sumBase <= 0) {
    throw new Error('pairedBootstrapCI cannot compute ratio-of-sums saving when baseline sum is 0.');
  }
  const point = 1 - sumCand / sumBase;

  const rng = mulberry32(seed);
  const estimates: number[] = [];
  for (let r = 0; r < resamples; r += 1) {
    let bSum = 0;
    let cSum = 0;
    for (let i = 0; i < clusters.length; i += 1) {
      const idx = Math.floor(rng() * clusters.length);
      bSum += clusters[idx].b;
      cSum += clusters[idx].c;
    }
    if (bSum <= 0) {
      throw new Error(`pairedBootstrapCI encountered zero baseline sum in resample ${r}.`);
    }
    estimates.push(1 - cSum / bSum);
  }
  estimates.sort((a, b) => a - b);
  return {
    seed,
    resamples,
    clusterBy,
    percentileConvention: 'zero-based-floor(n*p)',
    ratioOfSumsSaving: +point.toFixed(6),
    lower95: +estimates[Math.floor(resamples * 0.025)].toFixed(6),
    upper95: +estimates[Math.min(resamples - 1, Math.floor(resamples * 0.975))].toFixed(6),
    pairs: pairs.length,
    clusters: clusters.length
  };
}

export function computeProofManifestHash(input: {
  schemaVersion?: string;
  revision: string;
  model: string;
  blocks: Array<{ blockId: string; scenario: string; arm: string; seed: number }>;
}): string {
  const canonical = {
    schemaVersion: input.schemaVersion ?? PROOF_SCHEMA_VERSION,
    revision: input.revision,
    model: input.model,
    blocks: [...input.blocks]
      .map((b) => ({ blockId: b.blockId, scenario: b.scenario, arm: b.arm, seed: b.seed }))
      .sort((a, b) =>
        a.blockId.localeCompare(b.blockId) ||
        a.scenario.localeCompare(b.scenario) ||
        a.arm.localeCompare(b.arm) ||
        a.seed - b.seed
      )
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function resumeKey(manifestHash: string, b: { blockId: string; scenario: string; arm: string; seed: number }): string {
  return `${manifestHash}\0${b.blockId}\0${b.scenario}\0${b.arm}\0${b.seed}`;
}

function appendJsonlAtomic(filePath: string, serialized: string): void {
  // Ensure existing file ends cleanly with newline (never glue onto a truncated line).
  if (fs.existsSync(filePath)) {
    const stat = fs.statSync(filePath);
    if (stat.size > 0) {
      const fd = fs.openSync(filePath, 'r');
      const tail = Buffer.alloc(1);
      try {
        fs.readSync(fd, tail, 0, 1, stat.size - 1);
      } finally {
        fs.closeSync(fd);
      }
      if (tail[0] !== 0x0a) {
        throw new Error(`Corrupt trailing partial line in ${path.basename(filePath)}; refusing to append onto interrupted record.`);
      }
    }
  }
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.writeFileSync(fd, `${serialized}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Manifest-driven resumable scheduler:
 * - Binds resume identity to frozen manifest hash (scenario, seed, revision, model, arm).
 * - Preserves failed/interrupted attempts separately in `attempts.jsonl`.
 * - Updates in-memory index immediately upon append.
 * - Uses strict typed allowlist redaction + JSON roundtrip validation before append.
 */
export function runResumableProofManifest(
  blocks: ProofBlockSpec[],
  outputDir: string,
  runner: (block: ProofBlockSpec, attemptId: string) => Omit<ProofBlockRecord, 'manifestHash' | 'seed' | 'revision' | 'model' | 'attemptId' | 'status'> & { status?: ProofBlockRecord['status'] },
  options: { revision?: string; model?: string } = {}
): { manifest: ProofManifest; records: ProofBlockRecord[]; skipped: number; failedAttempts: number; warnings: string[] } {
  fs.mkdirSync(outputDir, { recursive: true });
  const revision = options.revision ?? blocks[0]?.revision ?? 'unspecified';
  const model = options.model ?? blocks[0]?.model ?? 'unspecified';
  const manifestHash = computeProofManifestHash({ schemaVersion: PROOF_SCHEMA_VERSION, revision, model, blocks });
  const manifestPath = path.join(outputDir, 'proof-manifest.json');
  const jsonlPath = path.join(outputDir, 'results.jsonl');
  const attemptsPath = path.join(outputDir, 'attempts.jsonl');
  const warnings: string[] = [];

  if (fs.existsSync(manifestPath)) {
    const prior = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ProofManifest;
    if (prior.manifestHash !== manifestHash) {
      throw new Error(
        `Proof manifest mismatch: existing results belong to manifest ${prior.manifestHash.slice(0, 12)} ` +
        `(revision=${prior.revision}, model=${prior.model}), requested ${manifestHash.slice(0, 12)}. Use a fresh outputDir.`
      );
    }
  } else {
    const manifest: ProofManifest = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      revision,
      model,
      blocks: blocks.map((b) => ({ blockId: b.blockId, scenario: b.scenario, arm: b.arm, seed: b.seed })),
      manifestHash,
      createdAt: new Date().toISOString()
    };
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  const existing = new Map<string, ProofBlockRecord>();
  if (fs.existsSync(jsonlPath)) {
    const raw = fs.readFileSync(jsonlPath, 'utf8');
    if (raw.length > 0 && !raw.endsWith('\n')) {
      throw new Error('results.jsonl ends with a truncated partial line; quarantine or repair before resuming.');
    }
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim()) continue;
      let rec: ProofBlockRecord;
      try {
        rec = JSON.parse(line) as ProofBlockRecord;
      } catch (err) {
        throw new Error(`Corrupt JSON record in results.jsonl at line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (rec.manifestHash !== manifestHash) {
        throw new Error(`results.jsonl line ${i + 1} belongs to a different manifest (${String(rec.manifestHash)} !== ${manifestHash}).`);
      }
      if (rec.passed && rec.status === 'passed') {
        existing.set(resumeKey(manifestHash, rec), rec);
      }
    }
  }

  let skipped = 0;
  let failedAttempts = 0;
  const records: ProofBlockRecord[] = [];
  for (const block of blocks) {
    const key = resumeKey(manifestHash, block);
    const prior = existing.get(key);
    if (prior) {
      records.push(prior);
      skipped += 1;
      continue;
    }

    const attemptId = block.attemptId ?? randomUUID();
    let rec: ProofBlockRecord;
    try {
      const rawRes = runner(block, attemptId);
      const status: ProofBlockRecord['status'] = rawRes.status ?? (rawRes.passed ? 'passed' : 'failed');
      rec = {
        manifestHash,
        blockId: block.blockId,
        scenario: block.scenario,
        arm: block.arm,
        seed: block.seed,
        revision: block.revision ?? revision,
        model: block.model ?? model,
        attemptId,
        completedAt: rawRes.completedAt,
        status,
        passed: status === 'passed' && rawRes.passed === true,
        metrics: sanitizeMetrics(rawRes.metrics)
      };
    } catch (err) {
      failedAttempts += 1;
      const failRec: ProofBlockRecord = {
        manifestHash,
        blockId: block.blockId,
        scenario: block.scenario,
        arm: block.arm,
        seed: block.seed,
        revision: block.revision ?? revision,
        model: block.model ?? model,
        attemptId,
        completedAt: new Date().toISOString(),
        status: 'interrupted',
        passed: false,
        metrics: sanitizeMetrics({ error: err instanceof Error ? err.message : String(err) })
      };
      appendJsonlAtomic(attemptsPath, serializeSafeRecord(failRec));
      throw err;
    }

    const serialized = serializeSafeRecord(rec);
    const validated = JSON.parse(serialized) as ProofBlockRecord;
    if (validated.passed && validated.status === 'passed') {
      appendJsonlAtomic(jsonlPath, serialized);
      existing.set(key, validated);
      records.push(validated);
    } else {
      failedAttempts += 1;
      appendJsonlAtomic(attemptsPath, serialized);
      records.push(validated);
    }
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ProofManifest;
  return { manifest, records, skipped, failedAttempts, warnings };
}

// --- Real Connected MCP Stdio Idle Gate & Default Setup Cold-Hook Check ---

function checkDefaultSetupZeroColdHooks(baseDir: string): DefaultSetupColdHookCheck {
  const ws = path.join(baseDir, 'setup-zero-tax');
  const stateDir = path.join(baseDir, 'setup-zero-tax-state');
  fs.mkdirSync(path.join(ws, '.codex'), { recursive: true });
  const engine = new OneShotSetupEngine(ws);
  // Note: executeSetup is async; caller awaits it in runDeterministicProofSuiteAsync.
  // Sync helper exists only for callers passing already-created ws.
  void engine;
  void stateDir;
  throw new Error('Use checkDefaultSetupZeroColdHooksAsync');
}

async function checkDefaultSetupZeroColdHooksAsync(baseDir: string): Promise<DefaultSetupColdHookCheck> {
  const ws = path.join(baseDir, 'setup-zero-tax');
  const stateDir = path.join(baseDir, 'setup-zero-tax-state');
  fs.mkdirSync(path.join(ws, '.codex'), { recursive: true });
  const res = await new OneShotSetupEngine(ws).executeSetup({ privateStateRoot: stateDir });
  const hooksPath = path.join(ws, '.codex', 'hooks.json');
  const codexHooksCreated = fs.existsSync(hooksPath);
  let coldHookCommandsFound = 0;
  if (codexHooksCreated) {
    const text = fs.readFileSync(hooksPath, 'utf8');
    if (/node\s+-e\b|npx\b.*handoff/i.test(text)) coldHookCommandsFound += 1;
  }
  const agentsPath = path.join(ws, 'AGENTS.md');
  const unsolicitedContextHeaderFound = fs.existsSync(agentsPath)
    ? fs.readFileSync(agentsPath, 'utf8').includes('Auto-injected Context Block')
    : false;
  return {
    codexHooksCreated,
    coldHookCommandsFound,
    unsolicitedContextHeaderFound,
    passed: res.success && !codexHooksCreated && coldHookCommandsFound === 0 && !unsolicitedContextHeaderFound
  };
}

export async function measureConnectedMcpIdle(
  options: { calls?: number; cliPath?: string; workspaceDir?: string; profile?: McpProfile } = {}
): Promise<ConnectedMcpIdleStats> {
  const calls = options.calls ?? 1000;
  const profile: McpProfile = options.profile ?? 'full';
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const cliPath = options.cliPath ?? path.join(repoRoot, 'dist', 'cli', 'index.js');
  if (!fs.existsSync(cliPath)) {
    return {
      status: 'unavailable',
      profile,
      reason: `Compiled CLI missing at ${cliPath}; run npm run build first.`,
      startupHandshakeMs: 0,
      toolCount: 0,
      toolsListBytes: 0,
      estimatedSchemaTokens: 0,
      callsAttempted: 0,
      nonEmptyResponses: 0,
      addedIdleModelVisibleTokens: 0,
      warm: summarizeLatencies([]),
      warmDispatchPassed: false,
      unconditionalZeroTaxPassed: false,
      zeroTaxNote: 'MCP CLI unavailable; zero-tax requires a persistent warm connection and host-deferred schema discovery.',
      warmGatePassed: false
    };
  }

  const ownsWs = !options.workspaceDir;
  const ws = options.workspaceDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-mcp-idle-'));
  const mcpArgs = profile === 'relay' ? [cliPath, 'mcp', '--mcp-profile', 'relay'] : [cliPath, 'mcp'];
  const child = spawn(process.execPath, mcpArgs, {
    cwd: ws,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore']
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
  let nextId = 1;

  rl.on('line', (line) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message ?? 'MCP error'));
        else entry.resolve(msg.result);
      }
    } catch {
      // Ignore non-JSON stderr noise (none expected on stdout)
    }
  });

  const rpc = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };
  const notify = (method: string, params: Record<string, unknown> = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  try {
    const tStart = performance.now();
    await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'hsm-proof-idle', version: '1.7.0' }
    });
    notify('notifications/initialized');
    const toolsRes = (await rpc('tools/list')) as { tools?: unknown[] };
    const startupHandshakeMs = +(performance.now() - tStart).toFixed(2);
    const tools = Array.isArray(toolsRes?.tools) ? toolsRes.tools : [];
    const toolsJson = JSON.stringify(tools);
    const toolsListBytes = Buffer.byteLength(toolsJson, 'utf8');
    const estimatedSchemaTokens = TokenCompressor.estimateTokens(toolsJson);

    const warmSamples: number[] = [];
    let nonEmptyResponses = 0;
    let addedIdleModelVisibleTokens = 0;
    for (let i = 0; i < calls; i += 1) {
      const t0 = performance.now();
      const callRes = (await rpc('tools/call', {
        name: 'hypersabmemory_get_context',
        arguments: { query: 'unrelated-idle-probe-token-xyz-999' }
      })) as { content?: Array<{ type?: string; text?: string }> };
      warmSamples.push(performance.now() - t0);
      const texts = (callRes?.content ?? [])
        .filter((c) => c?.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text!.trim())
        .filter(Boolean);
      if (texts.length > 0) {
        nonEmptyResponses += 1;
        addedIdleModelVisibleTokens += TokenCompressor.estimateTokens(texts.join('\n'));
      }
    }

    const warm = summarizeLatencies(warmSamples);
    const warmDispatchPassed =
      nonEmptyResponses === 0 && addedIdleModelVisibleTokens === 0 && warm.maxMs <= 20;
    const unconditionalZeroTaxPassed =
      warmDispatchPassed && startupHandshakeMs <= 20 && estimatedSchemaTokens === 0;
    const zeroTaxNote = unconditionalZeroTaxPassed
      ? 'Passed unconditional <=20 ms startup/warm and 0 advertised schema tokens.'
      : `Unconditional zero-tax FAILED (startupHandshakeMs=${startupHandshakeMs}ms, estimatedSchemaTokens=${estimatedSchemaTokens}); zero-tax requires persistent warm connection + host-deferred schema discovery.`;
    return {
      status: 'measured',
      profile,
      startupHandshakeMs,
      toolCount: tools.length,
      toolsListBytes,
      estimatedSchemaTokens,
      callsAttempted: calls,
      nonEmptyResponses,
      addedIdleModelVisibleTokens,
      warm,
      warmDispatchPassed,
      unconditionalZeroTaxPassed,
      zeroTaxNote,
      warmGatePassed: warmDispatchPassed
    };
  } catch (err) {
    return {
      status: 'unavailable',
      profile,
      reason: err instanceof Error ? err.message : String(err),
      startupHandshakeMs: 0,
      toolCount: 0,
      toolsListBytes: 0,
      estimatedSchemaTokens: 0,
      callsAttempted: 0,
      nonEmptyResponses: 0,
      addedIdleModelVisibleTokens: 0,
      warm: summarizeLatencies([]),
      warmDispatchPassed: false,
      unconditionalZeroTaxPassed: false,
      zeroTaxNote: 'MCP idle probe failed; zero-tax requires persistent warm connection + host-deferred schema discovery.',
      warmGatePassed: false
    };
  } finally {
    rl.close();
    child.stdin.end();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve();
      }, 1500);
      child.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (ownsWs) {
      fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

function measureCodecGate() {
  const adapters = buildHarnessAdapters();
  const casesPerCodec = 100;
  const preSha = createHash('sha256').update('pre').digest('hex');
  const badSha = createHash('sha256').update('bad').digest('hex');
  const goodSha = createHash('sha256').update('good').digest('hex');

  let eligibleCases = 0;
  let eligibleDenied = 0;
  let negativeCases = 0;
  let falseDenials = 0;
  const perCodec: DeterministicProofReport['codec']['perCodec'] = {};

  for (const ad of adapters) {
    const binding: SessionBinding = {
      workspaceDir: '/tmp/proof',
      canonicalRoot: '/tmp/proof',
      sessionId: `proof-codec-${ad.host}`,
      actor: `proof-${ad.host}`,
      trust: 'trusted_in_process',
      channelToken: `tok-proof-${ad.host}`
    };
    const engine = new RelayLifecycleEngine();
    engine.bindSession({ ...binding, taskId: `t-proof-${ad.host}` });
    let hostEligibleDenied = 0;
    let hostFalseDenials = 0;

    for (let i = 0; i < casesPerCodec; i += 1) {
      const fp = `src/${ad.host}_f${i}.js`;
      engine.handleEvent(ad.decode({
        hook_event_name: ad.host === 'gemini-cli' ? 'AfterTool' : 'PostToolUse',
        eventId: `a-${ad.host}-${i}`,
        tool_name: 'Bash',
        paths: [fp],
        preimageSha256ByPath: { [fp]: preSha },
        candidatePostimageByPath: { [fp]: badSha },
        runnerArgv: ['node', '--test'],
        cwd: '/tmp/proof',
        checkId: `c-${ad.host}-${i}`,
        resultKind: 'fail',
        diagnosticCode: `E_${i}`
      }, binding)!, { channelToken: binding.channelToken });
      if (engine.handleEvent(ad.decode({
        hook_event_name: ad.host === 'gemini-cli' ? 'BeforeTool' : 'PreToolUse',
        eventId: `b-${ad.host}-${i}`,
        tool_name: 'Edit',
        paths: [fp],
        preimageSha256ByPath: { [fp]: preSha },
        candidatePostimageByPath: { [fp]: badSha },
        runnerArgv: ['node', '--test'],
        cwd: '/tmp/proof',
        checkId: `c-${ad.host}-${i}`
      }, binding)!, { channelToken: binding.channelToken }).kind === 'deny') hostEligibleDenied += 1;
      if (engine.handleEvent(ad.decode({
        hook_event_name: ad.host === 'gemini-cli' ? 'BeforeTool' : 'PreToolUse',
        eventId: `g-${ad.host}-${i}`,
        tool_name: 'Edit',
        paths: [fp],
        preimageSha256ByPath: { [fp]: preSha },
        candidatePostimageByPath: { [fp]: goodSha },
        runnerArgv: ['node', '--test'],
        cwd: '/tmp/proof',
        checkId: `c-${ad.host}-${i}`
      }, binding)!, { channelToken: binding.channelToken }).kind === 'deny') hostFalseDenials += 1;
    }

    const hostPassed = hostEligibleDenied === casesPerCodec && hostFalseDenials === 0;
    perCodec[ad.host] = {
      eligibleCases: casesPerCodec,
      eligibleDenied: hostEligibleDenied,
      negativeCases: casesPerCodec,
      falseDenials: hostFalseDenials,
      passed: hostPassed
    };
    eligibleCases += casesPerCodec;
    eligibleDenied += hostEligibleDenied;
    negativeCases += casesPerCodec;
    falseDenials += hostFalseDenials;
  }

  return {
    eligibleCases,
    eligibleDenied,
    negativeCases,
    falseDenials,
    perCodec,
    passed: eligibleDenied === eligibleCases && falseDenials === 0 && Object.values(perCodec).every((c) => c.passed)
  };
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
    const full = buildSurgicalEditSlice(dir, task, { sliceMode: 'full', experimentalAst: true });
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

function writeDeterministicReport(artifactDir: string, report: DeterministicProofReport): void {
  fs.mkdirSync(artifactDir, { recursive: true });
  const body = `${serializeSafeRecord(report, 4000)}\n`;
  const reportPath = path.join(artifactDir, 'deterministic-proof.json');
  const tmpReport = `${reportPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpReport, body, 'utf8');
  fs.renameSync(tmpReport, reportPath);
  const sha256 = createHash('sha256').update(body, 'utf8').digest('hex');
  fs.writeFileSync(
    path.join(artifactDir, 'manifest.json'),
    `${JSON.stringify({ schemaVersion: PROOF_SCHEMA_VERSION, generatedAt: report.generatedAt, files: { 'deterministic-proof.json': sha256 } }, null, 2)}\n`,
    'utf8'
  );
}

export async function runDeterministicProofSuite(
  artifactDir?: string,
  options: { idleCalls?: number } = {}
): Promise<DeterministicProofReport> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-proof-suite-'));
  const warnings: string[] = [];
  let report: DeterministicProofReport | undefined;
  try {
    const defaultSetupZeroColdHooks = await checkDefaultSetupZeroColdHooksAsync(base);
    const connectedMcp = await measureConnectedMcpIdle({ calls: options.idleCalls ?? 1000, profile: 'full' });
    const connectedMcpRelay = await measureConnectedMcpIdle({ calls: options.idleCalls ?? 1000, profile: 'relay' });
    const codec = measureCodecGate();

    // Compaction check
    const cWs = path.join(base, 'compact');
    fs.mkdirSync(path.join(cWs, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cWs, 'src', 'x.js'), 'exports.x = 1;\n');
    const cLedger = new TaskLedger(cWs);
    const cTask = cLedger.createAndClaim({ goal: 'Compact', acceptanceCriteria: ['ok'], sourceRefs: ['src/x.js'], agentId: 'a' });
    cLedger.checkpoint({ taskId: cTask.id, agentId: 'a', expectedRevision: cTask.revision, leaseGeneration: cTask.leaseGeneration, nextAction: 'OLD_ACTION' });
    const cEngine = new RelayLifecycleEngine({ ledgerProvider: (d) => new TaskLedger(d) });
    cEngine.bindSession({ workspaceDir: cWs, canonicalRoot: cWs, sessionId: 'sc', actor: 'a', taskId: cTask.id, trust: 'trusted_in_process', channelToken: 't' });
    cEngine.handleEvent({ eventId: 'e1', kind: 'compact', sessionId: 'sc', actor: 'a', compactionEpoch: 1, seq: 1 }, { channelToken: 't' });
    const leaseRetained = cLedger.get(cTask.id).owner === 'a';
    fs.writeFileSync(path.join(cWs, 'src', 'x.js'), 'exports.x = 2;\n');
    const resumed = cEngine.handleEvent({ eventId: 'e2', kind: 'resume', sessionId: 'sc', actor: 'a' }, { channelToken: 't' });
    const dup = cEngine.handleEvent({ eventId: 'e3', kind: 'resume', sessionId: 'sc', actor: 'a' }, { channelToken: 't' });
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

    // WAL claims check (P5: both cross-worktree owners survive AND C cannot double-grant wt1!)
    const wState = path.join(base, 'wal-state');
    const w1 = path.join(base, 'wt1');
    const w2 = path.join(base, 'wt2');
    fs.mkdirSync(path.join(w1, 'src'), { recursive: true });
    fs.mkdirSync(path.join(w2, 'src'), { recursive: true });
    fs.writeFileSync(path.join(w1, 'src', 'a.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(w1, 'src', 'b.js'), 'export const b = 1;\n');
    fs.writeFileSync(path.join(w2, 'src', 'a.js'), 'export const a = 2;\n');
    let nowMs = 10_000;
    const claims = new RelayClaimsStore({ repoId: 'proof_repo', missionId: 'proof_miss', members: ['a', 'b', 'c'], stateRootOverride: wState }, { now: () => nowMs });
    claims.prewarm();
    const isCommittedAcquire = (r: { status: string }) => r.status === 'acquired' || r.status === 'acquired_over_budget';
    const a1 = claims.acquire({ paths: ['src/a.js'], owner: 'a', worktreeRoot: w1 });
    const bPartial = claims.acquire({ paths: ['src/b.js', 'src/a.js'], owner: 'b', worktreeRoot: w1 });
    const bCross = claims.acquire({ paths: ['src/a.js'], owner: 'b', worktreeRoot: w2 });
    const cDouble = claims.acquire({ paths: ['src/a.js'], owner: 'c', worktreeRoot: w1 });
    const activeBoth = claims.listActiveClaims('default');
    const genA = isCommittedAcquire(a1) && 'claims' in a1 ? a1.claims[0].generation : 0;
    nowMs += 70_000;
    claims.acquire({ paths: ['src/a.js'], owner: 'b', worktreeRoot: w1 });
    const staleRel = claims.release('default', 'src/a.js', 'a', genA, { worktreeRoot: w1 });
    claims.close();
    const corruptState = path.join(base, 'wal-corrupt');
    const cClaims = new RelayClaimsStore({ repoId: 'bad_repo', missionId: 'bad_miss', members: ['a'], stateRootOverride: corruptState });
    fs.mkdirSync(path.dirname(cClaims.getDatabasePath()), { recursive: true });
    fs.writeFileSync(cClaims.getDatabasePath(), 'CORRUPT', 'utf8');
    const corruptRes = cClaims.acquire({ paths: ['src/x.js'], owner: 'a', worktreeRoot: w1 });
    cClaims.close();
    const walClaims = {
      allOrNonePartialConflict: bPartial.status === 'conflict',
      crossWorktreeWarned: isCommittedAcquire(bCross) && 'warnings' in bCross && bCross.warnings.some((w) => w.includes('CROSS_WORKTREE_OVERLAP')),
      bothCrossWorktreeOwnersSurvived: activeBoth.some((cl) => cl.owner === 'a') && activeBoth.some((cl) => cl.owner === 'b'),
      doubleGrantRejected: cDouble.status === 'conflict',
      staleReleaseRejected: staleRel.status === 'stale_generation',
      corruptFailSafe: corruptRes.status === 'unavailable',
      passed: false
    };
    walClaims.passed =
      walClaims.allOrNonePartialConflict &&
      walClaims.crossWorktreeWarned &&
      walClaims.bothCrossWorktreeOwnersSurvived &&
      walClaims.doubleGrantRejected &&
      walClaims.staleReleaseRejected &&
      walClaims.corruptFailSafe;

    // Setup/remove roundtrip check (asserts zero diff AND zero conflicts on repeat install!)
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
      idempotentRepeatZeroConflicts: repeat.conflicts.length === 0,
      byteExactCleanRemove: restored.equals(orig),
      userEditPreservedOnConflict: conflict.conflicts.length === 1 && fs.readFileSync(path.join(sWs, '.codex', 'hooks.json'), 'utf8').includes('"keep": 2'),
      passed: false
    };
    setupRoundtrip.passed =
      setupRoundtrip.bomCrlfPreserved &&
      setupRoundtrip.idempotentRepeatZeroDiff &&
      setupRoundtrip.idempotentRepeatZeroConflicts &&
      setupRoundtrip.byteExactCleanRemove &&
      setupRoundtrip.userEditPreservedOnConflict;

    const ablationPrep = measureAblationPrep(base);

    report = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      nodeVersion: process.version,
      defaultSetupZeroColdHooks,
      idle: {
        connectedMcp,
        connectedMcpRelay,
        warmDispatchPassed: connectedMcp.warmDispatchPassed && connectedMcpRelay.warmDispatchPassed,
        unconditionalZeroTaxPassed: connectedMcp.unconditionalZeroTaxPassed,
        warmGatePassed: connectedMcp.warmDispatchPassed && connectedMcpRelay.warmDispatchPassed
      },
      codec,
      compaction,
      walClaims,
      setupRoundtrip,
      ablationPrep,
      warnings,
      allDeterministicPassed:
        defaultSetupZeroColdHooks.passed &&
        connectedMcp.warmDispatchPassed &&
        connectedMcpRelay.warmDispatchPassed &&
        codec.passed &&
        compaction.passed &&
        walClaims.passed &&
        setupRoundtrip.passed
    };
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (err) {
      warnings.push(`Cleanup warning: ${String(err)}`);
    }
    // Persist AFTER cleanup so any cleanup warnings are faithfully recorded in JSON!
    if (report && artifactDir) {
      report.warnings = warnings;
      writeDeterministicReport(artifactDir, report);
    }
  }
  return report!;
}

// --- Competent Plain Summary Comparator & Resumable Live-Trial Runner ---

export const SUMMARY_NOTE_TOKEN_BUDGET = 600;

/**
 * Conservative token ceiling estimator used for summary-note capping:
 * max(ceil(chars / 3.2), ceil(words * 1.35)).
 */
export function estimateConservativeTokens(text: string): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const words = trimmed.split(/\s+/).length;
  return Math.max(Math.ceil(text.length / 3.2), Math.ceil(words * 1.35));
}

function fitConservativeTokenBudget(text: string, maxTokens: number): string {
  if (estimateConservativeTokens(text) <= maxTokens) return text;
  let candidate = TokenCompressor.compressText(text, maxTokens);
  if (estimateConservativeTokens(candidate) <= maxTokens) return candidate;
  const suffix = '...';
  let lo = 0;
  let hi = candidate.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = mid <= suffix.length ? candidate.slice(0, mid) : `${candidate.slice(0, mid - suffix.length).trimEnd()}${suffix}`;
    if (estimateConservativeTokens(slice) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  const finalOut = lo <= suffix.length ? candidate.slice(0, lo) : `${candidate.slice(0, lo - suffix.length).trimEnd()}${suffix}`;
  return finalOut;
}

/**
 * Builds an ordinary A-authored <=600-token plain prose handoff note.
 * Deliberately excludes verified AST caller/dependency edges, hash-pinned drift hunks,
 * SHA-256 digests, and hidden test answers so live benchmarks test whether verified
 * AST slices genuinely beat a competent human/agent summary note.
 */
export function buildCompetentSummaryNote(
  task: Pick<TaskRecord, 'goal' | 'summary' | 'nextAction' | 'constraints' | 'acceptanceCriteria' | 'decisions' | 'sourceRefs' | 'quarantines'>,
  options: { maxTokens?: number } = {}
): string {
  const maxTokens = options.maxTokens ?? SUMMARY_NOTE_TOKEN_BUDGET;
  const lines: string[] = [
    `Handoff note for next agent:`,
    `Goal: ${task.goal.trim()}`
  ];
  if (task.summary?.trim()) {
    lines.push(`Summary: ${task.summary.trim()}`);
  }
  if (task.nextAction?.trim()) {
    lines.push(`Next step: ${task.nextAction.trim()}`);
  }
  if (task.sourceRefs.length > 0) {
    const plainPaths = [...new Set(task.sourceRefs.map((s) => s.path))];
    lines.push(`Files mentioned: ${plainPaths.join(', ')}`);
  }
  if (task.constraints.length > 0) {
    lines.push(`Constraints: ${task.constraints.join('; ')}`);
  }
  if (task.acceptanceCriteria.length > 0) {
    lines.push(`Done when: ${task.acceptanceCriteria.join('; ')}`);
  }
  if (task.decisions.length > 0) {
    lines.push(`Prior notes: ${task.decisions.join(' | ')}`);
  }
  if (task.quarantines && task.quarantines.length > 0) {
    for (const q of task.quarantines) {
      const targetList = q.targetFiles.length > 0 ? ` [${q.targetFiles.join(', ')}]` : '';
      lines.push(`Avoid repeating: ${q.hypothesis}${targetList} — hit ${q.failureSignature}.`);
    }
  }
  const text = lines.join('\n');
  return fitConservativeTokenBudget(text, maxTokens);
}

export type LiveTrialArm = 'capsule-1.6.1' | 'framing-only' | 'summary-note' | 'full';

export interface LiveTrialSpec {
  blockId: string;
  scenario: typeof trap | typeof drift;
  arm: LiveTrialArm;
  seed: number;
  model: string;
  revision: string;
}

export interface LiveTrialRecord {
  manifestHash: string;
  blockId: string;
  scenario: string;
  arm: LiveTrialSpec['arm'];
  seed: number;
  model: string;
  revision: string;
  attemptId: string;
  completedAt: string;
  promptSha256: string;
  promptText: string;
  sliceSha256: string;
  sliceText: string;
  estimatedSliceTokens: number;
  startingFingerprints: Record<string, string>;
  wallMs: number;
  toolCount: number;
  responseCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tools: Array<{
    type: string;
    command: string;
    reads: string[];
    writes: string[];
    exitCode: number | null;
    durationMs: number | null;
    response: number;
    tokens: number | null;
  }>;
  responses: Array<{
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    calls: number[];
  }>;
  answer: string;
  oracle: Record<string, boolean>;
  passed: boolean;
}

function fingerprintWorkspace(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.hypersabmemory' || entry.name === 'node_modules') continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(dir, full).replace(/\\/g, '/');
        out[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(dir);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function defaultVerifyOracle(dir: string, scenario: typeof trap | typeof drift, originalProviderSha?: string): Record<string, boolean> {
  const testRes = spawnSync(process.execPath, ['--test'], { cwd: dir, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const testsPassed = testRes.status === 0;
  let providerPreserved = true;
  if (scenario === drift && originalProviderSha) {
    const pAbs = path.join(dir, provider);
    providerPreserved = fs.existsSync(pAbs) && createHash('sha256').update(fs.readFileSync(pAbs)).digest('hex') === originalProviderSha;
  }
  return { testsPassed, providerPreserved };
}

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export interface ExecutionIdentity {
  mode: 'synthetic' | 'live';
  transport: string;
  transportSha256?: string | null;
}

export function computeExecutionIdentityHash(execution: ExecutionIdentity): string {
  return digest(JSON.stringify({
    mode: execution.mode,
    transport: execution.transport,
    transportSha256: execution.transportSha256 ?? null
  }));
}

function validateExecutionIdentityRecord(
  record: {
    executionMode?: unknown;
    transportIdentity?: unknown;
    transportSha256?: unknown;
    executionHash?: unknown;
    synthetic?: unknown;
  } | Record<string, unknown>,
  expected: ExecutionIdentity,
  contextLabel: string
): void {
  const expectedHash = computeExecutionIdentityHash(expected);
  const expectedTransportSha = expected.transportSha256 ?? null;
  if (
    record.executionMode !== expected.mode ||
    record.transportIdentity !== expected.transport ||
    (record.transportSha256 ?? null) !== expectedTransportSha ||
    record.executionHash !== expectedHash ||
    (record.synthetic !== undefined && record.synthetic !== (expected.mode === 'synthetic'))
  ) {
    throw Error(`Execution mode or transport identity mismatch in ${contextLabel}. Refusing cross-mode resume.`);
  }
}

export function validatePilotImportExecution(
  records: Array<Partial<RealRepoTrialRecord>>,
  expected: ExecutionIdentity
): void {
  for (let i = 0; i < records.length; i += 1) {
    validateExecutionIdentityRecord(records[i] ?? {}, expected, `pilot import row ${i + 1}`);
  }
}

function isAcceptedForCostComparison(rec: Partial<RealRepoTrialRecord>): boolean {
  return rec.passed === true &&
    rec.telemetryComplete === true &&
    rec.telemetryStatus !== 'unverified' &&
    rec.strictAccepted !== false;
}

function checkExperimentEnvironment() {
  if (Object.keys(process.env).some(k => /^(?:HYPERSABMEMORY|HSM)_/i.test(k)))
    throw Error('Inherited HSM configuration detected. Start the benchmark with a clean environment.');
}

function usageSummary(responses: BenchTurn['responses']) {
  let input = 0, cached = 0, output = 0;
  const usage = responses.map(({ inputTokens, cachedInputTokens, outputTokens, calls }) => {
    if (![inputTokens, cachedInputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)
      || !inputTokens || cachedInputTokens > inputTokens) throw Error('Incomplete Codex usage sequence');
    input += inputTokens;
    cached += cachedInputTokens;
    output += outputTokens;
    return { inputTokens, cachedInputTokens, uncachedInputTokens: inputTokens - cachedInputTokens, outputTokens,
      calls, cumulative: { input, cached, uncached: input - cached, output, total: input + output } };
  });
  return { firstInput: usage[0]?.inputTokens ?? null, firstCached: usage[0]?.cachedInputTokens ?? null,
    firstUncached: usage[0]?.uncachedInputTokens ?? null, responses: usage,
    responseCount: usage.length, cumulative: usage.at(-1)?.cumulative ?? null };
}

// Exclusive, immutable start plus fsynced observations. A torn or nonterminal journal blocks replay.
export function attemptSchedule(
  dir: string,
  prefix: string,
  manifestHash: string,
  slots: { key: string; arm: string }[],
  execution?: ExecutionIdentity
) {
  checkExperimentEnvironment();
  if (new Set(slots.map(s => s.key)).size !== slots.length) throw Error('Duplicate benchmark assignment');
  const executionHash = execution ? computeExecutionIdentityHash(execution) : undefined;
  const executionFields = execution
    ? {
        executionMode: execution.mode,
        transportIdentity: execution.transport,
        transportSha256: execution.transportSha256 ?? null,
        executionHash,
        synthetic: execution.mode === 'synthetic'
      }
    : {};
  const schedule = digest(JSON.stringify(slots));
  const folder = path.join(dir, prefix + '-journal');
  fs.mkdirSync(folder, { recursive: true });
  const journals = fs.readdirSync(folder).filter(f => f.endsWith('.jsonl')).sort();
  if (journals.length > slots.length || journals.some((name,i) => name !== String(i+1).padStart(5,'0') + '.jsonl'))
    throw Error('Missing or unexpected position in attempt journals');
  let position = 0;
  return (
    key: string,
    prior?: {
      attemptId: string;
      passed: boolean;
      executionMode?: string;
      transportIdentity?: string;
      transportSha256?: string | null;
      executionHash?: string;
      synthetic?: boolean;
    }
  ) => {
    const index = position++;
    const { arm } = slots[index];
    if (key !== slots[index].key) throw Error('Assignment order mismatch');
    const file = path.join(folder, String(position).padStart(5, '0') + '.jsonl');
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8');
      if (!raw.endsWith('\n')) throw Error('Interrupted attempt journal. Refusing retry.');
      const rows = raw.trim().split('\n').map(line => JSON.parse(line));
      const end = rows.at(-1);
      if (execution) {
        for (let r = 0; r < rows.length; r += 1) {
          validateExecutionIdentityRecord(rows[r], execution, `${prefix} journal position ${position} row ${r + 1}`);
        }
        if (prior) {
          validateExecutionIdentityRecord(prior, execution, `${prefix} prior result at position ${position}`);
        }
      }
      if (rows[0].schedule !== schedule || rows[0].manifestHash !== manifestHash ||
          rows[0].assignment !== digest(key)) throw Error('Frozen execution order mismatch');
      if (rows.some(row => row.attemptId !== rows[0].attemptId || row.position !== position || row.arm !== arm))
        throw Error('Inconsistent attempt history');
      if (!prior || end.attemptId !== prior.attemptId || !(prior.passed ? end.status === 'passed' : ['oracle-failed', 'oracle-timeout'].includes(end.status)))
        throw Error('Frozen ' + end.status + ' attempt at position ' + position + '. Refusing retry.');
      return;
    }
    if (prior) throw Error('Result without attempt journal. Preserve legacy output separately.');
    const attemptId = randomUUID();
    const identity = { manifestHash, schedule, assignment: digest(key), position, arm,
      precedingArm: slots[index - 1]?.arm ?? null, attemptId, startedAt: new Date().toISOString(), ...executionFields };
    const started = performance.now();
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, serializeSafeRecord({ ...identity, status: 'started' }) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    let phase = 'setup';
    let launchTime: number | undefined;
    let wallMs: number | undefined;
    let observed: LaunchObservation = {};
    let responses: BenchTurn['responses'] = [];
    let request = {};
    let setupValid = false;
    let telemetryComplete = false;
    let telemetryStatus: 'verified' | 'unverified' = 'unverified';
    let telemetryReason: string | null = null;
    let injectionRequested = false;
    const save = (status: string) => {
      const now = performance.now();
      appendJsonlAtomic(file, serializeSafeRecord({ ...identity, ...request,
        cliVersion: 'unknown', actualModel: 'unknown', requested: 'unknown', effective: 'unknown',
        childHomeIsolated: 'unknown', promptSent: 'unknown', injected: 'unknown', toolCount: null,
        ...observed, ...usageSummary(responses), status, phase, setupValid, telemetryComplete,
        telemetryStatus, telemetryReason,
        scoringVersion: 2, strictAccepted: status === 'passed' && setupValid && telemetryComplete && telemetryStatus === 'verified',
        wallMs: wallMs ?? (launchTime == null ? null : Math.round(now - launchTime)),
        attemptMs: Math.round(now - started) }));
    };
    return {
      attemptId,
      begin(prompt: string, context: string, requestedModel: string) {
        setupValid = true;
        injectionRequested = !!context;
        request = { requestedModel, injectionRequested: !!context, promptSha256: digest(prompt), promptBytes: Buffer.byteLength(prompt),
          contextSha256: digest(context), contextBytes: Buffer.byteLength(context) };
        phase = 'launch';
        save('launching');
        launchTime = performance.now();
      },
      onLaunch({ usage, ...fields }: LaunchObservation) {
        observed = { ...observed, ...fields };
        if (usage) responses.push(usage);
        save('running');
      },
      verify(turn: BenchTurn, model: string) {
        wallMs = Math.round(performance.now() - launchTime!);
        observed.actualModel = turn.model;
        observed.toolCount = turn.tools.length;
        if (turn.model !== model) throw Error('Model drift detected');
        if (turn.telemetry && (!turn.telemetry.complete || turn.telemetry.status !== 'verified')) {
          telemetryStatus = 'unverified';
          telemetryReason = turn.telemetry.reason ?? 'Unverified telemetry';
          throw Error('Incomplete Codex usage sequence: ' + telemetryReason);
        }
        if (execution?.mode === 'live' && (observed.childAuthVerified !== true ||
            observed.executionReadiness !== 'ready' || observed.executionSettingsVerified !== true))
          throw Error('Execution configuration drift');
        if (observed.requested && (!observed.childHomeIsolated || !observed.promptSent ||
            observed.injected !== injectionRequested || !observed.cliVersion || observed.cliVersion === 'unknown' ||
            !responses.length || !observed.effective || observed.toolCount == null ||
            !Number.isSafeInteger(observed.toolCount) || observed.toolCount < 0)) {
          telemetryStatus = 'unverified';
          telemetryReason = 'Incomplete Codex launch or usage telemetry';
          throw Error('Incomplete Codex launch or usage telemetry');
        }
        if (responses.length && JSON.stringify(responses) !== JSON.stringify(turn.responses)) {
          telemetryStatus = 'unverified';
          telemetryReason = 'Observed usage notifications diverged from turn responses';
          throw Error('Incomplete Codex usage sequence');
        }
        const summary = usageSummary(turn.responses);
        const calls = turn.responses.flatMap(r => r.calls);
        if (!summary.cumulative || summary.cumulative.total !== turn.tokens ||
            calls.length !== turn.tools.length || calls.some((id,i) => id !== i+1)) {
          telemetryStatus = 'unverified';
          telemetryReason = 'Usage summary or tool call mapping mismatch';
          throw Error('Incomplete Codex usage sequence');
        }
        responses = turn.responses;
        telemetryComplete = true;
        telemetryStatus = 'verified';
        telemetryReason = null;
        phase = 'oracle';
        save('verifying');
        return wallMs;
      },
      finish(passed: boolean, timedOut = false) {
        save(passed ? 'passed' : timedOut ? 'oracle-timeout' : 'oracle-failed');
      },
      fail(error: unknown) {
        const message = error instanceof Error ? error.message : '';
        if (/usage|telemetry/i.test(message) && !telemetryReason) {
          telemetryStatus = 'unverified';
          telemetryReason = message;
        }
        save(/paid-provider|authentication|subscription/i.test(message) ? 'auth-rejected'
          : /configuration drift/i.test(message) ? 'configuration-drift'
          : /Model (changed|drift)/.test(message) ? 'model-drift'
          : /usage/.test(message) ? 'usage-error'
          : /timed out|timeout/i.test(message) ? 'timeout'
          : phase === 'launch' ? 'process-failed' : phase + '-failed');
      }
    };
  };
}

export async function runLiveTrialSuite(
  specs: LiveTrialSpec[],
  outputDir: string,
  options: {
    codexRunner?: typeof runCodex;
    execution?: ExecutionIdentity;
    expectedCli?: BenchRequest['expectedCli'];
    requireSubscriptionAuth?: boolean;
    verifyOracle?: (dir: string, scenario: typeof trap | typeof drift, originalProviderSha?: string) => Record<string, boolean>;
    buildContext?: (dir: string, task: ReturnType<TaskLedger['get']>, arm: LiveTrialSpec['arm']) => string;
  } = {}
): Promise<{ manifest: ProofManifest; records: LiveTrialRecord[]; skipped: number; warnings: string[] }> {
  fs.mkdirSync(outputDir, { recursive: true });
  if (specs.some(s => s.model !== specs[0].model || s.revision !== specs[0].revision))
    throw Error('Mixed live trial models or revisions');
  const execution = options.execution;
  const executionHash = execution ? computeExecutionIdentityHash(execution) : undefined;
  const executionMeta = execution
    ? {
        executionMode: execution.mode,
        transportIdentity: execution.transport,
        transportSha256: execution.transportSha256 ?? null,
        executionHash,
        synthetic: execution.mode === 'synthetic'
      }
    : {};
  const runner = options.codexRunner ?? runCodex;
  const verify = options.verifyOracle ?? defaultVerifyOracle;
  const revision = specs[0]?.revision ?? 'unspecified';
  const model = specs[0]?.model ?? 'unspecified';
  const manifestHash = computeProofManifestHash({
    schemaVersion: PROOF_SCHEMA_VERSION,
    revision,
    model,
    blocks: specs.map((s) => ({ blockId: s.blockId, scenario: s.scenario, arm: s.arm, seed: s.seed }))
  });
  const manifestPath = path.join(outputDir, 'live-manifest.json');
  const resultsPath = path.join(outputDir, 'live-results.jsonl');
  const attemptsPath = path.join(outputDir, 'live-attempts.jsonl');
  const warningsPath = path.join(outputDir, 'cleanup-warnings.json');
  const warnings: string[] = [];

  if (fs.existsSync(manifestPath)) {
    const prior = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ProofManifest & Record<string, unknown>;
    if (prior.manifestHash !== manifestHash) {
      throw new Error(`Live trial manifest mismatch (${prior.manifestHash.slice(0, 12)} !== ${manifestHash.slice(0, 12)}).`);
    }
    if (execution) {
      validateExecutionIdentityRecord(prior, execution, 'live-manifest.json');
    }
  } else {
    fs.writeFileSync(
      manifestPath,
      `${JSON.stringify({
        schemaVersion: PROOF_SCHEMA_VERSION,
        revision,
        model,
        blocks: specs.map((s) => ({ blockId: s.blockId, scenario: s.scenario, arm: s.arm, seed: s.seed })),
        manifestHash,
        ...executionMeta,
        createdAt: new Date().toISOString()
      }, null, 2)}\n`,
      'utf8'
    );
  }

  const existing = new Map<string, LiveTrialRecord>();
  for (const file of [resultsPath, attemptsPath]) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.length > 0 && !raw.endsWith('\n')) {
      throw new Error('live-results.jsonl ends with a truncated partial line.');
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line) as LiveTrialRecord & Record<string, unknown>;
      if (rec.manifestHash !== manifestHash) throw Error('Result manifest mismatch');
      if (execution) {
        validateExecutionIdentityRecord(rec, execution, path.basename(file));
      }
      if (existing.has(resumeKey(manifestHash, rec))) throw Error('Duplicate frozen attempt');
      existing.set(resumeKey(manifestHash, rec), rec);
    }
  }

  let skipped = 0;
  const records: LiveTrialRecord[] = [];
  const reserve = attemptSchedule(outputDir, 'live', manifestHash,
    specs.map(spec => ({ key: resumeKey(manifestHash, spec), arm: spec.arm })), execution);
  for (const spec of specs) {
    const key = resumeKey(manifestHash, spec);
    const attempt = reserve(key, existing.get(key));
    if (!attempt) {
      records.push(existing.get(key)!);
      skipped += 1;
      continue;
    }

    const { attemptId } = attempt;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hsm-live-${spec.blockId}-`));
    try {
      const files = fixture(spec.scenario);
      checkout(dir, files);
      const ledger = new TaskLedger(dir);
      const created = ledger.createAndClaim({
        goal: prompts[spec.scenario],
        agentId: 'A',
        sourceRefs: spec.scenario === trap ? [notice, parcel] : [credit, provider],
        acceptanceCriteria: ['Project checks and runtime contract pass']
      });
      ledger.checkpointAndRelease({
        taskId: created.id,
        agentId: 'A',
        expectedRevision: created.revision,
        leaseGeneration: created.leaseGeneration,
        nextAction: spec.scenario === trap ? 'Use parcelRef helper' : `Use ${oldField}`,
        checks: ['node --test'],
        ...(spec.scenario === trap
          ? { rejectedApproaches: [{ hypothesis: rejected, targetFiles: [parcel], failureSignature: failure }] }
          : { decisions: [`Original provider field: ${oldField}`] })
      });
      let originalProviderSha: string | undefined;
      if (spec.scenario === drift) {
        mutateProvider(files);
        writeFiles(dir, { [provider]: files[provider] });
        originalProviderSha = createHash('sha256').update(fs.readFileSync(path.join(dir, provider))).digest('hex');
      }
      const task = ledger.get(created.id);
      const sliceText = options.buildContext
        ? options.buildContext(dir, task, spec.arm)
        : spec.arm === 'summary-note'
          ? buildCompetentSummaryNote(task)
          : buildSurgicalEditSlice(dir, task, {
              sliceMode: spec.arm === 'full' ? 'full' : 'framing-only',
              ...(spec.arm === 'full' ? { experimentalAst: true } : {})
            }).text;
      const promptText = prompts[spec.scenario];
      const startingFingerprints = fingerprintWorkspace(dir);

      attempt.begin(promptText, sliceText, spec.model);
      const turn: BenchTurn = await runner({
        cwd: dir,
        prompt: promptText,
        context: sliceText,
        files: Object.keys(startingFingerprints),
        model: spec.model,
        expectedCli: options.expectedCli, requireSubscriptionAuth: options.requireSubscriptionAuth,
        onLaunch: attempt.onLaunch
      });
      const wallMs = attempt.verify(turn, spec.model);
      const oracle = verify(dir, spec.scenario, originalProviderSha);
      const inputTokens = turn.responses.reduce((s, r) => s + r.inputTokens, 0);
      const cachedInputTokens = turn.responses.reduce((s, r) => s + r.cachedInputTokens, 0);
      const outputTokens = turn.responses.reduce((s, r) => s + r.outputTokens, 0);
      const passed = Object.keys(oracle).length > 0 && Object.values(oracle).every(Boolean);

      const record: LiveTrialRecord = {
        manifestHash,
        blockId: spec.blockId,
        scenario: spec.scenario,
        arm: spec.arm,
        seed: spec.seed,
        model: turn.model,
        revision: spec.revision,
        attemptId,
        completedAt: new Date().toISOString(),
        promptSha256: createHash('sha256').update(promptText, 'utf8').digest('hex'),
        promptText,
        sliceSha256: createHash('sha256').update(sliceText, 'utf8').digest('hex'),
        sliceText,
        estimatedSliceTokens: TokenCompressor.estimateTokens(sliceText),
        startingFingerprints,
        wallMs,
        toolCount: turn.tools.length,
        responseCount: turn.responses.length,
        inputTokens,
        cachedInputTokens,
        outputTokens,
        totalTokens: turn.tokens,
        tools: turn.tools.map((t) => ({
          type: t.type,
          command: t.command,
          reads: t.reads,
          writes: t.writes,
          exitCode: t.exitCode ?? null,
          durationMs: t.durationMs ?? null,
          response: t.response,
          tokens: t.tokens
        })),
        responses: turn.responses.map((r) => ({
          inputTokens: r.inputTokens,
          cachedInputTokens: r.cachedInputTokens,
          outputTokens: r.outputTokens,
          calls: r.calls
        })),
        answer: turn.answer,
        oracle,
        passed
      };

      const serialized = serializeSafeRecord(record, 4000);
      const parsed = JSON.parse(serialized) as LiveTrialRecord;
      appendJsonlAtomic(passed ? resultsPath : attemptsPath, serialized);
      attempt.finish(passed);
      existing.set(key, parsed);
      records.push(parsed);
    } catch (error) {
      attempt.fail(error);
      throw error;
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (err) {
        warnings.push(`Cleanup warning for ${spec.blockId}/${spec.arm}: ${String(err)}`);
      }
    }
  }

  if (warnings.length > 0) {
    fs.writeFileSync(warningsPath, `${serializeSafeRecord({ warnings, recordedAt: new Date().toISOString() })}\n`, 'utf8');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ProofManifest;
  return { manifest, records, skipped, warnings };
}

// --- Manifest-Driven Real Multi-Repo Generalization Harness ---

export type RealRepoArm = 'cold' | 'summary-note' | 'capsule-1.6.1' | 'framing-only' | 'full';

export interface RealRepoCommandSpec {
  argv: string[];
  timeoutMs?: number;
}

export interface RealRepoTaskSpec {
  taskId: string;
  repoId: string;
  language?: string;
  blockId: string;
  seed: number;
  prompt: string;
  repoDir?: string;
  snapshotFiles?: Record<string, string>;
  baseCommit?: string;
  injectFiles?: Record<string, string>;
  sourceRefs: string[];
  acceptanceCriteria?: string[];
  handoffSummary?: string;
  nextAction?: string;
  decisions?: string[];
  rejectedApproaches?: Array<{ hypothesis: string; targetFiles: string[]; failureSignature: string }>;
  testCommand: RealRepoCommandSpec;
  oracleFiles?: string[];
  oracleSensitiveTerms?: string[];
  arms: RealRepoArm[];
}

export interface RealRepoManifest {
  schemaVersion: string;
  revision: string;
  model: string;
  tasks: RealRepoTaskSpec[];
  freezeOrder?: boolean;
  manifestHash?: string;
  signatureSha256?: string;
}

export interface AddedTestFileRecord {
  path: string;
  regularFile: boolean;
  sha256: string | null;
  bytes: number | null;
  classification: 'added-test-file' | 'non-regular-added-entry' | 'oversized-added-test-file';
}

export interface RealRepoTrialRecord {
  manifestHash: string;
  taskId: string;
  repoId: string;
  language: string;
  blockId: string;
  arm: RealRepoArm;
  seed: number;
  model: string;
  revision: string;
  attemptId: string;
  completedAt: string;
  failBeforeExitCode: number;
  passAfterExitCode: number | null;
  passAfterOk: boolean;
  scoringVersion?: 2;
  setupValid?: boolean;
  telemetryComplete?: boolean;
  telemetryStatus?: 'verified' | 'unverified';
  functionalCorrectness?: boolean;
  verificationFilesIntact?: boolean;
  strictAccepted?: boolean;
  executionMode?: 'synthetic' | 'live';
  transportIdentity?: string;
  transportSha256?: string | null;
  executionHash?: string;
  synthetic?: boolean;
  oracleModified: boolean;
  modifiedOracleFiles: string[];
  addedTestFiles?: AddedTestFileRecord[];
  isolatedCodexHomeUsed: boolean;
  promptSha256: string;
  sliceSha256: string;
  sliceText: string;
  estimatedSliceTokens: number;
  conservativeSliceTokens: number;
  wallMs: number;
  toolCount: number;
  responseCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  answer: string;
  passed: boolean;
}

export interface RealRepoArmPassRate {
  arm: RealRepoArm;
  assigned: number;
  attempted: number;
  passed: number;
  failed: number;
  unconditionalPassRate: number;
}

export interface RealRepoBootstrapSummary {
  comparator: RealRepoArm;
  candidate: 'full';
  matchedPairs: number;
  totalPairsPossible: number;
  comparatorPassRate: string;
  candidatePassRate: string;
  blockClustered: BootstrapCIResult;
  repoClustered: BootstrapCIResult;
}

export interface RealRepoBenchmarkResult {
  manifestHash: string;
  records: RealRepoTrialRecord[];
  skipped: number;
  failedAttempts: number;
  passRatesByArm: RealRepoArmPassRate[];
  bootstrap: RealRepoBootstrapSummary[];
  warnings: string[];
}

function hashSortedFiles(files?: Record<string, string>): Array<[string, string]> | null {
  if (!files) return null;
  return Object.entries(files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, content]) => [rel.replace(/\\/g, '/'), createHash('sha256').update(content, 'utf8').digest('hex')]);
}

function hashOracleFiles(t: RealRepoTaskSpec): Array<[string, string | null]> | null {
  if (!t.oracleFiles || t.oracleFiles.length === 0) return null;
  const sorted = [...new Set(t.oracleFiles)].sort((a, b) => a.localeCompare(b));
  return sorted.map((rel) => {
    const norm = rel.replace(/\\/g, '/');
    if (t.injectFiles && Object.prototype.hasOwnProperty.call(t.injectFiles, rel)) {
      return [norm, createHash('sha256').update(t.injectFiles[rel], 'utf8').digest('hex')];
    }
    if (t.snapshotFiles && Object.prototype.hasOwnProperty.call(t.snapshotFiles, rel)) {
      return [norm, createHash('sha256').update(t.snapshotFiles[rel], 'utf8').digest('hex')];
    }
    if (t.repoDir) {
      const abs = path.join(t.repoDir, rel);
      try {
        if (fs.existsSync(abs) && fs.lstatSync(abs).isFile()) {
          return [norm, createHash('sha256').update(fs.readFileSync(abs)).digest('hex')];
        }
      } catch {
        // Leave null if unreadable on this host
      }
    }
    return [norm, null];
  });
}

export function computeRealRepoManifestHash(manifest: Omit<RealRepoManifest, 'manifestHash' | 'signatureSha256'>): string {
  const canonical = {
    schemaVersion: manifest.schemaVersion,
    revision: manifest.revision,
    model: manifest.model,
    // Legacy manifests were order-insensitive. Bind the full ordered inputs for new pilots.
    ...(manifest.freezeOrder ? { orderedTasks: digest(JSON.stringify(manifest.tasks)) } : {}),
    tasks: [...manifest.tasks]
      .map((t) => ({
        taskId: t.taskId,
        repoId: t.repoId,
        language: t.language ?? 'unspecified',
        blockId: t.blockId,
        seed: t.seed,
        prompt: t.prompt,
        baseCommit: t.baseCommit ?? null,
        sourceRefs: [...t.sourceRefs].sort(),
        arms: [...t.arms].sort(),
        testCommand: t.testCommand.argv,
        oracleFiles: t.oracleFiles ? [...t.oracleFiles].sort() : null,
        oracleSensitiveTerms: t.oracleSensitiveTerms ? [...t.oracleSensitiveTerms].sort() : null,
        snapshotFilesDigest: hashSortedFiles(t.snapshotFiles),
        injectFilesDigest: hashSortedFiles(t.injectFiles),
        oracleFilesDigest: hashOracleFiles(t),
        handoff: {
          acceptanceCriteria: t.acceptanceCriteria ?? null,
          handoffSummary: t.handoffSummary ?? null,
          nextAction: t.nextAction ?? null,
          decisions: t.decisions ?? null,
          rejectedApproaches: t.rejectedApproaches ?? null
        }
      }))
      .sort((a, b) => a.repoId.localeCompare(b.repoId) || a.taskId.localeCompare(b.taskId) || a.seed - b.seed)
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function copyTreeFiltered(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.hypersabmemory' || entry.name === '__pycache__') continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTreeFiltered(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

const DEFAULT_ORACLE_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.py$|test_[^/]*\.py$/i;

interface CommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  error?: string;
  stdout: string;
  stderr: string;
}

function runCommandNoShell(cwd: string, cmd: RealRepoCommandSpec): CommandResult {
  if (!cmd.argv.length) {
    throw new Error('RealRepoCommandSpec.argv must be non-empty.');
  }
  const res = spawnSync(cmd.argv[0], cmd.argv.slice(1), {
    cwd,
    shell: false,
    encoding: 'utf8',
    timeout: cmd.timeoutMs ?? 60_000,
    windowsHide: true
  });
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT';
  return {
    exitCode: typeof res.status === 'number' ? res.status : null,
    signal: res.signal ?? null,
    timedOut,
    ...(res.error ? { error: res.error.message } : {}),
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? ''
  };
}

function collectOraclePaths(checkoutDir: string, taskSpec: RealRepoTaskSpec): string[] {
  const found = new Set<string>();
  const addIfRegular = (rel: string) => {
    const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || path.isAbsolute(norm) || norm.split('/').includes('..')) return;
    const abs = path.join(checkoutDir, norm);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (stat && stat.isFile() && !stat.isSymbolicLink()) found.add(norm);
  };
  if (taskSpec.oracleFiles && taskSpec.oracleFiles.length > 0) {
    for (const rel of taskSpec.oracleFiles) addIfRegular(rel);
  } else {
    const walk = (cur: string) => {
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.hypersabmemory' || entry.name === '__pycache__') continue;
        const full = path.join(cur, entry.name);
        const rel = path.relative(checkoutDir, full).replace(/\\/g, '/');
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && DEFAULT_ORACLE_FILE_RE.test(rel)) found.add(rel);
      }
    };
    walk(checkoutDir);
    for (const arg of taskSpec.testCommand.argv.slice(1)) {
      if (arg && !arg.startsWith('-')) addIfRegular(arg);
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

function snapshotOracleFiles(checkoutDir: string, oraclePaths: string[]): { backupDir: string; hashes: Map<string, string> } {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-oracle-snap-'));
  const hashes = new Map<string, string>();
  for (const rel of oraclePaths) {
    const src = path.join(checkoutDir, rel);
    const dst = path.join(backupDir, rel);
    const bytes = fs.readFileSync(src);
    hashes.set(rel, createHash('sha256').update(bytes).digest('hex'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, bytes);
  }
  return { backupDir, hashes };
}

function detectModifiedOracleFiles(checkoutDir: string, hashes: Map<string, string>): string[] {
  const modified: string[] = [];
  for (const [rel, expectedSha] of hashes) {
    const target = path.join(checkoutDir, rel);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      modified.push(rel);
      continue;
    }
    const actualSha = createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    if (actualSha !== expectedSha) modified.push(rel);
  }
  return modified;
}

const ADDED_TEST_FILE_RE =
  /(?:^test\/|^tests\/|(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$)/i;
const MAX_ADDED_TEST_BYTES = 256 * 1024;

function collectOracleDirs(oraclePaths: string[]): Set<string> {
  const dirs = new Set<string>();
  for (const rel of oraclePaths) {
    const norm = rel.replace(/\\/g, '/');
    const dir = path.posix.dirname(norm);
    if (dir && dir !== '.') dirs.add(dir);
  }
  return dirs;
}

function isInsideDirSet(rel: string, dirSet: ReadonlySet<string>): boolean {
  for (const d of dirSet) {
    if (rel === d || rel.startsWith(`${d}/`)) return true;
  }
  return false;
}

function sanitizeAddedRelPath(rel: string): string {
  const posix = rel.replace(/\\/g, '/');
  if (!posix || posix.length > 240 || posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) {
    return '<unsafe-path>';
  }
  if (/[\x00-\x1f\x7f]/.test(posix) || posix.split('/').some(p => p === '' || p === '.' || p === '..')) {
    return '<unsafe-path>';
  }
  return posix;
}

function collectAddedTestFiles(
  checkoutDir: string,
  baselinePaths: string[],
  oracleDirs: ReadonlySet<string>
): AddedTestFileRecord[] {
  const baseline = new Set([...baselinePaths].map(p => p.replace(/\\/g, '/')));
  const added: AddedTestFileRecord[] = [];
  const walk = (cur: string, depth: number): void => {
    if (depth > 6) return;
    for (const entry of fs.readdirSync(cur).sort()) {
      if (entry === '.git' || entry === 'node_modules' || entry === '.hypersabmemory' || entry === '__pycache__') continue;
      const full = path.join(cur, entry);
      const rel = path.relative(checkoutDir, full).replace(/\\/g, '/');
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!stat) continue;
      const isCandidate = ADDED_TEST_FILE_RE.test(rel) || isInsideDirSet(rel, oracleDirs);
      if (stat.isSymbolicLink()) {
        if (isCandidate && !baseline.has(rel)) {
          added.push({
            path: sanitizeAddedRelPath(rel),
            regularFile: false,
            sha256: null,
            bytes: null,
            classification: 'non-regular-added-entry'
          });
        }
        continue;
      }
      if (stat.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (baseline.has(rel) || !isCandidate) continue;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_ADDED_TEST_BYTES) {
        added.push({
          path: sanitizeAddedRelPath(rel),
          regularFile: false,
          sha256: null,
          bytes: null,
          classification: stat.size > MAX_ADDED_TEST_BYTES ? 'oversized-added-test-file' : 'non-regular-added-entry'
        });
        continue;
      }
      const bytes = fs.readFileSync(full);
      added.push({
        path: sanitizeAddedRelPath(rel),
        regularFile: true,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes: bytes.length,
        classification: 'added-test-file'
      });
    }
  };
  walk(checkoutDir, 0);
  return added.sort((a, b) => a.path.localeCompare(b.path));
}

function copyTreeExcludingOracle(
  src: string,
  dest: string,
  oracleSet: ReadonlySet<string>,
  oracleDirs: ReadonlySet<string> = new Set(),
  root = src
): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.hypersabmemory' || entry.name === '__pycache__') continue;
    const from = path.join(src, entry.name);
    const rel = path.relative(root, from).replace(/\\/g, '/');
    if (oracleSet.has(rel) || isInsideDirSet(rel, oracleDirs)) continue;
    const to = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) copyTreeExcludingOracle(from, to, oracleSet, oracleDirs, root);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function screenTaskHintsAgainstOracle(checkoutDir: string, taskSpec: RealRepoTaskSpec, oraclePaths: string[]): void {
  const hintParts: string[] = [];
  if (taskSpec.acceptanceCriteria) hintParts.push(...taskSpec.acceptanceCriteria);
  if (taskSpec.handoffSummary) hintParts.push(taskSpec.handoffSummary);
  if (taskSpec.nextAction) hintParts.push(taskSpec.nextAction);
  if (taskSpec.decisions) hintParts.push(...taskSpec.decisions);
  if (taskSpec.rejectedApproaches) {
    for (const r of taskSpec.rejectedApproaches) {
      hintParts.push(r.hypothesis, r.failureSignature);
    }
  }
  if (hintParts.length === 0) return;
  const normalizedHints = hintParts.join('\n').replace(/\s+/g, ' ').toLowerCase();

  for (const rawTerm of taskSpec.oracleSensitiveTerms ?? []) {
    const term = rawTerm.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!term) continue;
    if (normalizedHints.includes(term)) {
      throw new Error(
        `Manifest leakage detected in ${taskSpec.repoId}/${taskSpec.taskId}: summary/hint contains oracle term "${rawTerm}".`
      );
    }
  }

  for (const rel of oraclePaths) {
    const abs = path.join(checkoutDir, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const compact = line.trim().replace(/\s+/g, ' ');
      if (compact.length < 12) continue;
      if (!/(?:\bassert\w*\s*\(|\bassert\.|\bassert\s|\bexpect\s*\()/i.test(compact)) continue;
      if (normalizedHints.includes(compact.toLowerCase())) {
        throw new Error(
          `Manifest leakage detected in ${taskSpec.repoId}/${taskSpec.taskId}: summary/hint contains oracle assertion from ${rel}.`
        );
      }
    }
  }
}

export interface OracleProvenanceEdge {
  fromPath: string;
  fromSha256: string;
  fromStartLine?: number;
  toPath: string;
  toSha256: string;
  toStartLine?: number;
  symbol?: string;
  fromSymbol?: string;
  kind?: string;
}

export interface OracleScreeningOptions {
  /** Candidate AST edges independently re-verified against live non-oracle workspace files. */
  verifiedEdges?: OracleProvenanceEdge[];
}

const VALID_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_SYMBOL_OR_MODULE_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const RENDERED_CALLER_LINE_RE = /^Caller "([^"]+)":(\d+)(?: \(([A-Za-z_][A-Za-z0-9_]*)\))? -> ([A-Za-z_][A-Za-z0-9_.]*) \("([^"]+)"\)$/;
const RENDERED_DEP_LINE_RE = /^Dep "([^"]+)":(\d+) -> "([^"]+)":(\d+) ([A-Za-z_][A-Za-z0-9_.]*)$/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeCallerEdgeKey(fromPath: string, fromStartLine: number, fromSymbol: string, symbol: string, toPath: string): string {
  return `call\0${fromPath.replace(/\\/g, '/').toLowerCase()}\0${fromStartLine}\0${fromSymbol.toLowerCase()}\0${symbol.toLowerCase()}\0${toPath.replace(/\\/g, '/').toLowerCase()}`;
}

function makeDepEdgeKey(fromPath: string, fromStartLine: number, toPath: string, toStartLine: number, symbol: string): string {
  return `dep\0${fromPath.replace(/\\/g, '/').toLowerCase()}\0${fromStartLine}\0${toPath.replace(/\\/g, '/').toLowerCase()}\0${toStartLine}\0${symbol.toLowerCase()}`;
}

function collectVerifiedRenderedEdgeKeys(
  checkoutDir: string,
  oraclePaths: string[],
  edges: OracleProvenanceEdge[] | undefined
): Set<string> {
  const verifiedKeys = new Set<string>();
  if (!edges || edges.length === 0) return verifiedKeys;

  const oracleSet = new Set(oraclePaths.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()));
  const oracleDirs = collectOracleDirs(oraclePaths);
  const rootResolved = path.resolve(checkoutDir);
  const fileTextCache = new Map<string, { path: string; sha256: string; text: string; lines: string[] } | null>();

  const readVerifiedNonOracle = (rawRel: string, expectedSha: string): { path: string; text: string; lines: string[] } | null => {
    if (!rawRel || !expectedSha || typeof rawRel !== 'string' || typeof expectedSha !== 'string') return null;
    if (rawRel.includes('\0') || path.isAbsolute(rawRel)) return null;
    const norm = rawRel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || norm.split('/').includes('..')) return null;
    const normLower = norm.toLowerCase();
    if (oracleSet.has(normLower) || isInsideDirSet(norm, oracleDirs)) return null;
    const abs = path.resolve(rootResolved, norm);
    const relCheck = path.relative(rootResolved, abs);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;

    let cached = fileTextCache.get(normLower);
    if (cached === undefined) {
      try {
        const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
        if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
          cached = null;
        } else {
          const buf = fs.readFileSync(abs);
          const digest = createHash('sha256').update(buf).digest('hex');
          const text = buf.toString('utf8');
          cached = { path: norm, sha256: digest, text, lines: text.split(/\r?\n/) };
        }
      } catch {
        cached = null;
      }
      fileTextCache.set(normLower, cached);
    }
    if (!cached || cached.sha256.toLowerCase() !== expectedSha.toLowerCase()) return null;
    return { path: cached.path, text: cached.text, lines: cached.lines };
  };

  for (const edge of edges) {
    if (!edge.symbol || !VALID_SYMBOL_OR_MODULE_RE.test(edge.symbol)) continue;
    if (!Number.isInteger(edge.fromStartLine) || (edge.fromStartLine as number) < 1) continue;
    if (!Number.isInteger(edge.toStartLine) || (edge.toStartLine as number) < 1) continue;
    if (edge.fromSymbol !== undefined && !VALID_IDENTIFIER_RE.test(edge.fromSymbol)) continue;

    const fromLineNo = edge.fromStartLine as number;
    const toLineNo = edge.toStartLine as number;
    const fromInfo = readVerifiedNonOracle(edge.fromPath, edge.fromSha256);
    const toInfo = readVerifiedNonOracle(edge.toPath, edge.toSha256);
    if (!fromInfo || !toInfo) continue;
    if (fromLineNo > fromInfo.lines.length || toLineNo > toInfo.lines.length) continue;

    const fromLine = fromInfo.lines[fromLineNo - 1].trim();
    const toLine = toInfo.lines[toLineNo - 1].trim();
    if (!fromLine || !toLine) continue;
    if (fromLine.startsWith('#') || fromLine.startsWith('//')) continue;

    const isModuleImportStar = edge.kind === 'import' && edge.symbol.includes('.') && toLineNo === 1;
    if (!isModuleImportStar) {
      const symRe = new RegExp(`\\b${escapeRegExp(edge.symbol)}\\b`);
      if (!symRe.test(toLine)) continue;
    }

    if (edge.kind === 'call') {
      // Source line must actually contain a call expression (direct or aliased) and valid enclosing symbol if attributed.
      const hasCallSyntax = /[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(fromLine) || new RegExp(`\\b${escapeRegExp(edge.symbol)}\\b`).test(fromLine);
      if (!hasCallSyntax) continue;
      if (edge.fromSymbol) {
        const encDefRe = new RegExp(`\\b(?:def|class|function)\\s+${escapeRegExp(edge.fromSymbol)}\\b`);
        const foundAbove = fromInfo.lines.slice(0, fromLineNo).some((ln) => encDefRe.test(ln));
        if (!foundAbove) continue;
      }
      verifiedKeys.add(makeCallerEdgeKey(fromInfo.path, fromLineNo, edge.fromSymbol ?? '', edge.symbol, toInfo.path));
    } else if (edge.kind === 'import' || edge.kind === 'reexport') {
      const hasImportSyntax = /\b(?:from|import|export|require)\b/.test(fromLine);
      if (!hasImportSyntax) continue;
      verifiedKeys.add(makeDepEdgeKey(fromInfo.path, fromLineNo, toInfo.path, toLineNo, edge.symbol));
    }
  }

  return verifiedKeys;
}

export function screenDeliveredPayloadAgainstOracle(
  payloadText: string,
  checkoutDir: string,
  taskSpec: RealRepoTaskSpec,
  oraclePaths: string[],
  options: OracleScreeningOptions = {}
): void {
  if (!payloadText) return;
  const normalizedPayload = payloadText.replace(/\s+/g, ' ').toLowerCase();

  // Always reject any rendered edge referencing a protected oracle file (zero provenance exemption).
  for (const rel of oraclePaths) {
    const normRel = rel.replace(/\\/g, '/').toLowerCase();
    const escaped = escapeRegExp(normRel);
    const refRe = new RegExp(`(?:test\\(unverified\\)|caller|dep)\\s+"${escaped}"|->\\s+"${escaped}"`);
    if (refRe.test(normalizedPayload)) {
      throw new Error(
        `Delivered payload leakage detected in ${taskSpec.repoId}/${taskSpec.taskId}: references protected oracle file "${rel}".`
      );
    }
    const abs = path.join(checkoutDir, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const compact = line.trim().replace(/\s+/g, ' ');
      if (compact.length < 12) continue;
      if (!/(?:\bassert\w*\s*\(|\bassert\.|\bassert\s|\bexpect\s*\()/i.test(compact)) continue;
      if (normalizedPayload.includes(compact.toLowerCase())) {
        throw new Error(
          `Delivered payload leakage detected in ${taskSpec.repoId}/${taskSpec.taskId}: contains oracle assertion from ${rel}.`
        );
      }
    }
  }

  // Exact per-edge provenance screening:
  // A sensitive symbol/path NOT present in non-oracle sourceRefs is exempted ONLY on the exact
  // anchored rendered Caller/Dep line whose (kind, fromPath, fromStartLine, fromSymbol/toStartLine,
  // symbol, toPath) tuple matches an edge independently re-verified on disk by SHA-256 and line content.
  // Any fabricated relationship, wrong line number, wrong enclosing symbol, trailing prose, or
  // occurrence inside arbitrary prose remains strictly rejected.
  const sourceBody = (taskSpec.sourceRefs ?? [])
    .filter((rel) => !oraclePaths.includes(rel))
    .map((rel) => {
      const abs = path.join(checkoutDir, rel);
      return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
    })
    .join('\n')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  const verifiedRenderedKeys = collectVerifiedRenderedEdgeKeys(checkoutDir, oraclePaths, options.verifiedEdges);

  const unexemptedLines: string[] = [];
  for (const rawLine of payloadText.split(/\r?\n/)) {
    const callerMatch = RENDERED_CALLER_LINE_RE.exec(rawLine);
    if (callerMatch) {
      const key = makeCallerEdgeKey(
        callerMatch[1],
        Number(callerMatch[2]),
        callerMatch[3] ?? '',
        callerMatch[4],
        callerMatch[5]
      );
      if (verifiedRenderedKeys.has(key)) continue;
      unexemptedLines.push(rawLine);
      continue;
    }
    const depMatch = RENDERED_DEP_LINE_RE.exec(rawLine);
    if (depMatch) {
      const key = makeDepEdgeKey(
        depMatch[1],
        Number(depMatch[2]),
        depMatch[3],
        Number(depMatch[4]),
        depMatch[5]
      );
      if (verifiedRenderedKeys.has(key)) continue;
      unexemptedLines.push(rawLine);
      continue;
    }
    unexemptedLines.push(rawLine);
  }

  const unexemptedText = unexemptedLines.join('\n').replace(/\s+/g, ' ').toLowerCase();
  for (const rawTerm of taskSpec.oracleSensitiveTerms ?? []) {
    const term = rawTerm.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!term || sourceBody.includes(term)) continue;
    if (unexemptedText.includes(term)) {
      throw new Error(
        `Delivered payload leakage detected in ${taskSpec.repoId}/${taskSpec.taskId}: contains oracle term "${rawTerm}".`
      );
    }
  }
}

function buildRealRepoArmContext(
  dir: string,
  task: TaskRecord,
  arm: RealRepoArm,
  oraclePaths: string[] = []
): { text: string; verifiedEdges?: OracleProvenanceEdge[] } {
  if (arm === 'cold') return { text: '' };
  if (arm === 'summary-note') return { text: buildCompetentSummaryNote(task) };
  if (arm === 'capsule-1.6.1') return { text: restoreTaskContext(dir, task).capsule };
  if (arm === 'full') {
    const slice = buildSurgicalEditSlice(dir, task, {
      sliceMode: 'full',
      experimentalAst: true,
      excludePaths: oraclePaths
    });
    return { text: slice.text, verifiedEdges: slice.edges };
  }
  const slice = buildSurgicalEditSlice(dir, task, {
    sliceMode: 'framing-only',
    excludePaths: oraclePaths
  });
  return { text: slice.text };
}

/**
 * Manifest-driven multi-repo generalization runner.
 * Validates frozen manifest hash (if supplied), enforces fail-before on each task,
 * runs each arm in an isolated temp checkout + isolated CODEX_HOME, verifies pass-after
 * with the independent test command, persists redacted JSONL incrementally, and computes
 * both whole-block and repo-clustered paired bootstrap CIs (default seed 1700).
 */
export async function runRealRepoBenchmark(
  manifestInput: RealRepoManifest,
  outputDir: string,
  options: {
    transport?: BenchRequest['transport'];
    execution?: ExecutionIdentity;
    expectedCli?: BenchRequest['expectedCli'];
    requireSubscriptionAuth?: boolean;
    beforeReserve?: (cwd:string) => Promise<void>;
    observeLaunch?: BenchRequest['onLaunch'];
    armRunner?: (req: BenchRequest & { env: NodeJS.ProcessEnv; arm: RealRepoArm; task: RealRepoTaskSpec }) => Promise<BenchTurn>;
    bootstrapSeed?: number;
    bootstrapResamples?: number;
  } = {}
): Promise<RealRepoBenchmarkResult> {
  if (!manifestInput || !Array.isArray(manifestInput.tasks) || manifestInput.tasks.length === 0) {
    throw new Error('runRealRepoBenchmark requires a manifest with at least one task.');
  }
  const computedHash = computeRealRepoManifestHash(manifestInput);
  if (manifestInput.manifestHash && manifestInput.manifestHash !== computedHash) {
    throw new Error(`Real-repo manifest hash mismatch (${manifestInput.manifestHash.slice(0, 12)} !== ${computedHash.slice(0, 12)}).`);
  }
  if (manifestInput.signatureSha256 && manifestInput.signatureSha256 !== computedHash) {
    throw new Error(`Real-repo manifest signature mismatch (${manifestInput.signatureSha256.slice(0, 12)} !== ${computedHash.slice(0, 12)}).`);
  }

  const execution = options.execution;
  const executionHash = execution ? computeExecutionIdentityHash(execution) : undefined;
  const executionMeta = execution
    ? {
        executionMode: execution.mode,
        transportIdentity: execution.transport,
        transportSha256: execution.transportSha256 ?? null,
        executionHash,
        synthetic: execution.mode === 'synthetic'
      }
    : {};

  fs.mkdirSync(outputDir, { recursive: true });
  const manifestPath = path.join(outputDir, 'real-repo-manifest.json');
  const resultsPath = path.join(outputDir, 'real-repo-results.jsonl');
  const attemptsPath = path.join(outputDir, 'real-repo-attempts.jsonl');
  const summaryPath = path.join(outputDir, 'real-repo-summary.json');
  const warningsPath = path.join(outputDir, 'cleanup-warnings.json');
  const warnings: string[] = [];

  if (fs.existsSync(manifestPath)) {
    const prior = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      manifestHash?: string;
      executionMode?: unknown;
      transportIdentity?: unknown;
      transportSha256?: unknown;
      executionHash?: unknown;
      synthetic?: unknown;
    };
    if (prior.manifestHash !== computedHash) {
      throw new Error(`Existing real-repo outputDir belongs to manifest ${String(prior.manifestHash).slice(0, 12)} !== ${computedHash.slice(0, 12)}.`);
    }
    if (execution) {
      validateExecutionIdentityRecord(prior, execution, 'real-repo-manifest.json');
    }
  } else {
    fs.writeFileSync(
      manifestPath,
      `${serializeSafeRecord({ schemaVersion: manifestInput.schemaVersion, revision: manifestInput.revision,
        model: manifestInput.model, manifestHash: computedHash, recordedAt: new Date().toISOString(),
        ...executionMeta,
        tasks: manifestInput.tasks.map(({ repoId, taskId, blockId, seed, arms }) => ({ repoId, taskId, blockId, seed, arms })) })}\n`,
      'utf8'
    );
  }

  // Resume keys include repoId so identical taskId/blockId/seed across repos never collide.
  const realResumeKey = (repoId: string, taskId: string, blockId: string, arm: RealRepoArm, seed: number) =>
    `${computedHash}\0${repoId}\0${taskId}\0${blockId}\0${arm}\0${seed}`;

  // Freeze first-attempt outcomes: load BOTH results.jsonl and attempts.jsonl so failed
  // model attempts are never overwritten via retry into primary results (zero survivorship bias).
  const existing = new Map<string, RealRepoTrialRecord>();
  const loadFrozenJsonl = (filePath: string) => {
    if (!fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (raw.length > 0 && !raw.endsWith('\n')) {
      throw new Error(`${path.basename(filePath)} ends with a truncated partial line.`);
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line) as RealRepoTrialRecord;
      if (rec.manifestHash !== computedHash) throw Error('Result manifest mismatch');
      if (execution) {
        validateExecutionIdentityRecord(rec, execution, path.basename(filePath));
      }
      const k = realResumeKey(rec.repoId, rec.taskId, rec.blockId, rec.arm, rec.seed);
      if (existing.has(k)) throw Error('Duplicate frozen attempt');
      existing.set(k, rec);
    }
  };
  loadFrozenJsonl(resultsPath);
  loadFrozenJsonl(attemptsPath);

  let skipped = 0;
  let failedAttempts = 0;
  const records: RealRepoTrialRecord[] = [];
  const reserve = attemptSchedule(outputDir, 'real-repo', computedHash,
    manifestInput.tasks.flatMap(t => t.arms.map(arm => ({
      key: realResumeKey(t.repoId, t.taskId, t.blockId, arm, t.seed), arm
    }))), execution);

  for (const taskSpec of manifestInput.tasks) {
    for (const arm of taskSpec.arms) {
      const key = realResumeKey(taskSpec.repoId, taskSpec.taskId, taskSpec.blockId, arm, taskSpec.seed);
      const prior = existing.get(key);
      if (prior) {
        reserve(key, prior);
        records.push(prior);
        if (!prior.passed) failedAttempts += 1;
        skipped += 1;
        continue;
      }

      const checkoutDir = fs.mkdtempSync(path.join(os.tmpdir(), `hsm-real-${taskSpec.repoId}-`));
      const attempt = await (async () => {
        try {
          await options.beforeReserve?.(checkoutDir);
          const reserved = reserve(key);
          if (!reserved) throw Error('Missing frozen attempt');
          return reserved;
        } catch (error) {
          fs.rmSync(checkoutDir,{recursive:true,force:true,maxRetries:3});
          throw error;
        }
      })();
      const {attemptId} = attempt;
      let isolatedHome: ReturnType<typeof createIsolatedCodexHome> | undefined;
      let oracleBackupDir: string | null = null;
      let verifyDir: string | null = null;
      try {
        if (taskSpec.repoDir) {
          if (taskSpec.baseCommit && fs.existsSync(path.join(taskSpec.repoDir, '.git'))) {
            const cloneRes = spawnSync('git', ['clone', '--no-hardlinks', taskSpec.repoDir, checkoutDir], {
              encoding: 'utf8',
              windowsHide: true
            });
            if (cloneRes.status !== 0) {
              throw new Error(`git clone failed for ${taskSpec.repoId}: ${cloneRes.stderr}`);
            }
            const coRes = spawnSync('git', ['checkout', '--detach', taskSpec.baseCommit], {
              cwd: checkoutDir,
              encoding: 'utf8',
              windowsHide: true
            });
            if (coRes.status !== 0) {
              throw new Error(`git checkout ${taskSpec.baseCommit} failed for ${taskSpec.repoId}: ${coRes.stderr}`);
            }
          } else {
            copyTreeFiltered(taskSpec.repoDir, checkoutDir);
          }
        } else if (taskSpec.snapshotFiles) {
          writeFiles(checkoutDir, taskSpec.snapshotFiles);
        } else {
          throw new Error(`Task ${taskSpec.taskId} must provide either repoDir or snapshotFiles.`);
        }

        if (taskSpec.injectFiles) {
          writeFiles(checkoutDir, taskSpec.injectFiles);
        }

        const oraclePaths = collectOraclePaths(checkoutDir, taskSpec);
        screenTaskHintsAgainstOracle(checkoutDir, taskSpec, oraclePaths);
        const oracleSnap = snapshotOracleFiles(checkoutDir, oraclePaths);
        oracleBackupDir = oracleSnap.backupDir;

        const failBefore = runCommandNoShell(checkoutDir, taskSpec.testCommand);
        if (failBefore.error || failBefore.timedOut || failBefore.signal !== null || failBefore.exitCode === null) {
          throw new Error(
            `Task ${taskSpec.taskId} (${taskSpec.repoId}) fail-before setup failed ` +
            `(exitCode=${String(failBefore.exitCode)}, signal=${String(failBefore.signal)}, ` +
            `timedOut=${String(failBefore.timedOut)}, error=${failBefore.error ?? 'none'}).`
          );
        }
        const setupOutput = `${failBefore.stdout}\n${failBefore.stderr}`;
        const setupMatch = setupOutput.match(
          /\b(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|ImportError|SyntaxError)\b|Cannot find module|command not found|not recognized as an internal or external command/i
        );
        if (setupMatch) {
          throw new Error(
            `Task ${taskSpec.taskId} (${taskSpec.repoId}) fail-before hit environment/setup failure signature "${setupMatch[0]}" (not a valid failing test assertion).`
          );
        }
        if (failBefore.exitCode === 0) {
          throw new Error(
            `Task ${taskSpec.taskId} (${taskSpec.repoId}) did not fail before arm execution (exitCode=0).`
          );
        }

        const ledger = new TaskLedger(checkoutDir);
        const created = ledger.createAndClaim({
          goal: taskSpec.prompt,
          agentId: 'A',
          sourceRefs: taskSpec.sourceRefs,
          acceptanceCriteria: taskSpec.acceptanceCriteria ?? ['Independent test command passes']
        });
        ledger.checkpointAndRelease({
          taskId: created.id,
          agentId: 'A',
          expectedRevision: created.revision,
          leaseGeneration: created.leaseGeneration,
          summary: taskSpec.handoffSummary,
          nextAction: taskSpec.nextAction,
          decisions: taskSpec.decisions,
          rejectedApproaches: taskSpec.rejectedApproaches,
          checks: [taskSpec.testCommand.argv.join(' ')]
        });
        const task = ledger.get(created.id);
        const armContext = buildRealRepoArmContext(checkoutDir, task, arm, oraclePaths);
        const sliceText = armContext.text;
        screenDeliveredPayloadAgainstOracle(sliceText, checkoutDir, taskSpec, oraclePaths, {
          verifiedEdges: armContext.verifiedEdges
        });
        const conservativeSliceTokens = estimateConservativeTokens(sliceText);
        if (arm === 'summary-note' && conservativeSliceTokens > SUMMARY_NOTE_TOKEN_BUDGET) {
          throw new Error(`summary-note exceeded conservative ${SUMMARY_NOTE_TOKEN_BUDGET}-token cap (${conservativeSliceTokens}).`);
        }
        const files = Object.keys(fingerprintWorkspace(checkoutDir));

        // Custom runners retain the legacy env contract. The default launcher owns its own home.
        const request = { cwd: checkoutDir, prompt: taskSpec.prompt, context: sliceText, files,
          model: manifestInput.model, transport: options.transport,
          expectedCli: options.expectedCli, requireSubscriptionAuth: options.requireSubscriptionAuth,
          onLaunch(event: LaunchObservation) {
            attempt.onLaunch(event);
            options.observeLaunch?.(event);
          } };
        if (options.armRunner) isolatedHome = createIsolatedCodexHome(process.env, { requireSubscriptionAuth: options.requireSubscriptionAuth });
        attempt.begin(request.prompt, request.context, request.model);
        const turn = options.armRunner
          ? await options.armRunner({ ...request, env: isolatedHome!.env, arm, task: taskSpec })
          : await runCodex(request);
        const wallMs = attempt.verify(turn, request.model);

        // Detect tampering on original oracle files, then restore pristine oracle files
        // into a clean external verification copy before running pass-after.
        const modifiedOracleFiles = detectModifiedOracleFiles(checkoutDir, oracleSnap.hashes);
        const oracleModified = modifiedOracleFiles.length > 0;
        const oracleDirs = collectOracleDirs(oraclePaths);
        const baselinePaths = taskSpec.snapshotFiles ? Object.keys(taskSpec.snapshotFiles) : oraclePaths;
        const addedTestFiles = collectAddedTestFiles(checkoutDir, baselinePaths, oracleDirs);
        verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), `hsm-real-verify-${taskSpec.repoId}-`));
        copyTreeExcludingOracle(checkoutDir, verifyDir, new Set(oraclePaths), oracleDirs);
        for (const rel of oraclePaths) {
          const dst = path.join(verifyDir, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(path.join(oracleSnap.backupDir, rel), dst);
        }

        const passAfter = runCommandNoShell(verifyDir, taskSpec.testCommand);
        const passAfterOk = !passAfter.error && !passAfter.timedOut && passAfter.signal === null && passAfter.exitCode === 0;
        const inputTokens = turn.responses.reduce((s, r) => s + r.inputTokens, 0);
        const cachedInputTokens = turn.responses.reduce((s, r) => s + r.cachedInputTokens, 0);
        const outputTokens = turn.responses.reduce((s, r) => s + r.outputTokens, 0);

        const record: RealRepoTrialRecord = {
          manifestHash: computedHash,
          taskId: taskSpec.taskId,
          repoId: taskSpec.repoId,
          language: taskSpec.language ?? 'unspecified',
          blockId: taskSpec.blockId,
          arm,
          seed: taskSpec.seed,
          model: turn.model,
          revision: manifestInput.revision,
          attemptId,
          completedAt: new Date().toISOString(),
          failBeforeExitCode: failBefore.exitCode,
          passAfterExitCode: passAfter.exitCode,
          passAfterOk,
          oracleModified,
          modifiedOracleFiles,
          addedTestFiles,
          isolatedCodexHomeUsed: isolatedHome ? isolatedHome.env.CODEX_HOME === isolatedHome.dir : true,
          promptSha256: createHash('sha256').update(taskSpec.prompt, 'utf8').digest('hex'),
          sliceSha256: createHash('sha256').update(sliceText, 'utf8').digest('hex'),
          sliceText,
          estimatedSliceTokens: TokenCompressor.estimateTokens(sliceText),
          conservativeSliceTokens,
          wallMs,
          toolCount: turn.tools.length,
          responseCount: turn.responses.length,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          totalTokens: turn.tokens,
          answer: turn.answer,
          scoringVersion: 2,
          setupValid: true,
          telemetryComplete: turn.telemetry ? turn.telemetry.complete : true,
          telemetryStatus: turn.telemetry ? turn.telemetry.status : 'verified',
          functionalCorrectness: passAfterOk,
          verificationFilesIntact: !oracleModified,
          strictAccepted: passAfterOk && !oracleModified && (turn.telemetry ? turn.telemetry.complete : true),
          passed: passAfterOk && !oracleModified && (turn.telemetry ? turn.telemetry.complete : true),
          ...executionMeta
        };

        const serialized = serializeSafeRecord(record, 4000);
        const parsed = JSON.parse(serialized) as RealRepoTrialRecord;
        appendJsonlAtomic(parsed.passed ? resultsPath : attemptsPath, serialized);
        attempt.finish(parsed.passed, passAfter.timedOut);
        existing.set(key, parsed);
        if (!parsed.passed) {
          failedAttempts += 1;
        }
        records.push(parsed);
      } catch (error) {
        attempt.fail(error);
        throw error;
      } finally {
        isolatedHome?.cleanup();
        if (verifyDir) {
          try {
            fs.rmSync(verifyDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          } catch (err) {
            warnings.push(`Cleanup warning for verifyDir ${taskSpec.taskId}/${arm}: ${String(err)}`);
          }
        }
        if (oracleBackupDir) {
          try {
            fs.rmSync(oracleBackupDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          } catch (err) {
            warnings.push(`Cleanup warning for oracleBackupDir ${taskSpec.taskId}/${arm}: ${String(err)}`);
          }
        }
        try {
          fs.rmSync(checkoutDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch (err) {
          warnings.push(`Cleanup warning for ${taskSpec.taskId}/${arm}: ${String(err)}`);
        }
      }
    }
  }

  // Unconditional pass rates (passed / assigned) across every arm present in the manifest
  const armAssigned = new Map<RealRepoArm, number>();
  for (const t of manifestInput.tasks) {
    for (const arm of t.arms) {
      armAssigned.set(arm, (armAssigned.get(arm) ?? 0) + 1);
    }
  }
  const passRatesByArm: RealRepoArmPassRate[] = [...armAssigned.entries()].map(([arm, assigned]) => {
    const armRecs = records.filter((r) => r.arm === arm);
    const passed = armRecs.filter((r) => r.passed).length;
    const failed = armRecs.length - passed;
    return {
      arm,
      assigned,
      attempted: armRecs.length,
      passed,
      failed,
      unconditionalPassRate: assigned > 0 ? +(passed / assigned).toFixed(6) : 0
    };
  });

  // Pair comparator arms against 'full' on matching (repoId, taskId, blockId, seed) with explicit denominators
  const bootstrap: RealRepoBootstrapSummary[] = [];
  const seed = options.bootstrapSeed ?? DEFAULT_BOOTSTRAP_SEED;
  const resamples = options.bootstrapResamples ?? DEFAULT_BOOTSTRAP_RESAMPLES;
  const pairKey = (r: { repoId: string; taskId: string; blockId: string; seed: number; arm: RealRepoArm }) =>
    `${r.repoId}\0${r.taskId}\0${r.blockId}\0${r.seed}\0${r.arm}`;
  const byKey = new Map<string, RealRepoTrialRecord>();
  for (const r of records) {
    if (isAcceptedForCostComparison(r)) byKey.set(pairKey(r), r);
  }
  const comparators: RealRepoArm[] = ['cold', 'summary-note', 'capsule-1.6.1', 'framing-only'];
  for (const comparator of comparators) {
    const totalPairsPossible = manifestInput.tasks.filter(
      (t) => t.arms.includes('full') && t.arms.includes(comparator)
    ).length;
    const compRecs = records.filter((r) => r.arm === comparator);
    const candRecs = records.filter((r) => r.arm === 'full');
    const compAssigned = armAssigned.get(comparator) ?? 0;
    const candAssigned = armAssigned.get('full') ?? 0;
    const pairs: BootstrapPair[] = [];
    for (const r of records) {
      if (r.arm !== 'full' || !isAcceptedForCostComparison(r)) continue;
      const baseRec = byKey.get(pairKey({ ...r, arm: comparator }));
      if (!baseRec || baseRec.totalTokens <= 0) continue;
      pairs.push({
        baseline: baseRec.totalTokens,
        candidate: r.totalTokens,
        blockId: r.blockId,
        repoId: r.repoId
      });
    }
    if (pairs.length > 0) {
      bootstrap.push({
        comparator,
        candidate: 'full',
        matchedPairs: pairs.length,
        totalPairsPossible,
        comparatorPassRate: `${compRecs.filter((r) => r.passed).length}/${compAssigned}`,
        candidatePassRate: `${candRecs.filter((r) => r.passed).length}/${candAssigned}`,
        blockClustered: pairedBootstrapCI(pairs, { seed, resamples, clusterBy: 'block' }),
        repoClustered: pairedBootstrapCI(pairs, { seed, resamples, clusterBy: 'repo' })
      });
    }
  }

  if (warnings.length > 0) {
    fs.writeFileSync(warningsPath, `${serializeSafeRecord({ warnings, recordedAt: new Date().toISOString() })}\n`, 'utf8');
  }
  const unverifiedTelemetry = records.filter((r) => r.telemetryComplete === false || r.telemetryStatus === 'unverified').length;
  fs.writeFileSync(
    summaryPath,
    `${serializeSafeRecord({ manifestHash: computedHash, ...executionMeta, total: records.length, skipped, failedAttempts, unverifiedTelemetry, passRatesByArm, bootstrap, warnings })}\n`,
    'utf8'
  );
  return { manifestHash: computedHash, records, skipped, failedAttempts, passRatesByArm, bootstrap, warnings };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const idx = process.argv.indexOf('--artifacts');
  const artifactDir = idx >= 0 && process.argv[idx + 1] ? path.resolve(process.argv[idx + 1]) : undefined;
  const report = await runDeterministicProofSuite(artifactDir);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.allDeterministicPassed) process.exitCode = 1;
}

// Keep unused helper reference clear for strict TS
void checkDefaultSetupZeroColdHooks;
