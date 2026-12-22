import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildCompetentSummaryNote,
  computeRealRepoManifestHash,
  estimateConservativeTokens,
  pairedBootstrapCI,
  PROOF_SCHEMA_VERSION,
  redactArtifactText,
  runDeterministicProofSuite,
  runLiveTrialSuite,
  runRealRepoBenchmark,
  runResumableProofManifest,
  serializeSafeRecord,
  SUMMARY_NOTE_TOKEN_BUDGET,
  type RealRepoManifest
} from '../src/eval/relayProof.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { createIsolatedCodexHome } from '../src/eval/relayCodex.js';
import { trap } from '../src/eval/relayFixture.js';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 4: Versioned Proof Harness (relayProof)', () => {
  it('computes deterministic paired and clustered bootstrap CIs and rejects invalid inputs explicitly', () => {
    const pairs = [
      { baseline: 140_000, candidate: 100_000, blockId: 'b1', repoId: 'r1' },
      { baseline: 150_000, candidate: 105_000, blockId: 'b1', repoId: 'r1' },
      { baseline: 130_000, candidate: 92_000, blockId: 'b2', repoId: 'r2' },
      { baseline: 145_000, candidate: 102_000, blockId: 'b2', repoId: 'r2' }
    ];
    const ci1 = pairedBootstrapCI(pairs, { resamples: 1000, seed: 1700 });
    const ci2 = pairedBootstrapCI(pairs, { resamples: 1000, seed: 1700 });
    expect(ci1).toEqual(ci2);
    expect(ci1.ratioOfSumsSaving).toBeGreaterThan(0.25);
    expect(ci1.lower95).toBeGreaterThan(0);
    expect(ci1.upper95).toBeLessThan(1);

    const blockCi = pairedBootstrapCI(pairs, { resamples: 1000, seed: 1700, clusterBy: 'block' });
    expect(blockCi.clusters).toBe(2);
    const repoCi = pairedBootstrapCI(pairs, { resamples: 1000, seed: 1700, clusterBy: 'repo' });
    expect(repoCi.clusters).toBe(2);

    // Explicit rejection of empty, missing, negative, non-finite, and zero-denominator inputs
    expect(() => pairedBootstrapCI([])).toThrow(/at least one/);
    expect(() => pairedBootstrapCI([{ baseline: 0, candidate: 10 }])).toThrow(/baseline sum is 0/);
    expect(() => pairedBootstrapCI([{ baseline: -10, candidate: 5 }])).toThrow(/non-negative/);
    expect(() => pairedBootstrapCI([{ baseline: Number.NaN, candidate: 5 }])).toThrow(/finite/);
    expect(() => pairedBootstrapCI([{ baseline: Number.POSITIVE_INFINITY, candidate: 5 }])).toThrow(/finite/);
    expect(() => pairedBootstrapCI(pairs, { resamples: 5 })).toThrow(/resamples/);
    expect(() => pairedBootstrapCI([{ baseline: 10, candidate: 5 }], { clusterBy: 'block' })).toThrow(/blockId/);
  });

  it('P9 regression: typed allowlist redaction handles quoted password, bearer token, numeric token, inline key, and camelCase keys while producing valid JSON', () => {
    const serialized = serializeSafeRecord({
      password: 'my "quoted" secret pass',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      token: 987654321,
      userPassword: 'camelCasePasswordLeak!',
      mySecret: 'camelCaseSecretLeak!',
      accessToken: 'camelCaseAccessToken!',
      apiKey: 'camelCaseApiKey!',
      privateKey: 'camelCasePrivateKey!',
      note: 'api_key=sk-supersecret123456 inline',
      inputTokens: 12345,
      estimatedSchemaTokens: 3200,
      safeMetric: 42
    });
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(parsed.password).toBe('[REDACTED]');
    expect(parsed.authorization).toBe('[REDACTED]');
    expect(parsed.token).toBe('[REDACTED]');
    expect(parsed.userPassword).toBe('[REDACTED]');
    expect(parsed.mySecret).toBe('[REDACTED]');
    expect(parsed.accessToken).toBe('[REDACTED]');
    expect(parsed.apiKey).toBe('[REDACTED]');
    expect(parsed.privateKey).toBe('[REDACTED]');
    expect(String(parsed.note)).not.toContain('sk-supersecret123456');
    expect(String(parsed.note)).toContain('[REDACTED]');
    // Legitimate numeric token-count metrics are preserved intact!
    expect(parsed.inputTokens).toBe(12345);
    expect(parsed.estimatedSchemaTokens).toBe(3200);
    expect(parsed.safeMetric).toBe(42);
    expect(redactArtifactText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.a.b')).not.toContain('eyJhbGci');
    expect(redactArtifactText('password="super-secret-value"')).not.toContain('super-secret-value');
    expect(() => serializeSafeRecord({ bad: Number.NaN })).toThrow(/non-finite/);
  });

  it('isolates live Codex runs with a disposable CODEX_HOME containing only auth.json', () => {
    const fakeSourceHome = makeTmp('hm-codex-src-');
    fs.mkdirSync(path.join(fakeSourceHome, 'skills', 'ponytail'), { recursive: true });
    fs.mkdirSync(path.join(fakeSourceHome, 'memories'), { recursive: true });
    fs.writeFileSync(path.join(fakeSourceHome, 'auth.json'), '{"token":"dummy"}\n', 'utf8');
    fs.writeFileSync(path.join(fakeSourceHome, 'skills', 'ponytail', 'SKILL.md'), 'secret skill\n', 'utf8');
    fs.writeFileSync(path.join(fakeSourceHome, 'memories', 'MEMORY.md'), 'secret memory\n', 'utf8');
    fs.writeFileSync(path.join(fakeSourceHome, 'AGENTS.md'), 'user agents\n', 'utf8');
    fs.writeFileSync(path.join(fakeSourceHome, 'config.toml'), 'ext = true\n', 'utf8');

    const isolated = createIsolatedCodexHome({
      ...process.env,
      CODEX_HOME: fakeSourceHome,
      HYPERSABMEMORY_STATE_DIR: '/should/be/stripped'
    });
    try {
      expect(isolated.authCopied).toBe(true);
      expect(isolated.env.CODEX_HOME).toBe(isolated.dir);
      expect(isolated.env.HOME).toBe(isolated.dir);
      expect(isolated.env.USERPROFILE).toBe(isolated.dir);
      expect(isolated.env.HYPERSABMEMORY_STATE_DIR).toBeUndefined();
      expect(fs.readdirSync(isolated.dir)).toEqual(['auth.json']);
      expect(fs.existsSync(path.join(isolated.dir, 'skills'))).toBe(false);
      expect(fs.existsSync(path.join(isolated.dir, 'memories'))).toBe(false);
      expect(fs.existsSync(path.join(isolated.dir, 'AGENTS.md'))).toBe(false);
      expect(fs.existsSync(path.join(isolated.dir, 'config.toml'))).toBe(false);
    } finally {
      isolated.cleanup();
    }
    expect(fs.existsSync(isolated.dir)).toBe(false);
  });

  it('P9 regression: binds resume identity to frozen manifest hash, keeps failed attempts separate, and updates in-memory index', () => {
    const outDir = makeTmp('hm-proof-resume-');
    const blocks = [
      { blockId: 'b1', scenario: 'T', arm: 'framing-only', seed: 1 },
      { blockId: 'b1', scenario: 'T', arm: 'full', seed: 2 }
    ];
    let ran = 0;
    const first = runResumableProofManifest(blocks, outDir, (block) => {
      ran += 1;
      return {
        blockId: block.blockId,
        scenario: block.scenario,
        arm: block.arm,
        completedAt: '2026-12-21T00:00:00.000Z',
        passed: true,
        metrics: { note: 'api_key=sk-supersecret123456', token: 123456 }
      };
    }, { revision: 'rev-1', model: 'm-1' });
    expect(ran).toBe(2);
    expect(first.skipped).toBe(0);
    const jsonl = fs.readFileSync(path.join(outDir, 'results.jsonl'), 'utf8');
    expect(jsonl).not.toContain('sk-supersecret123456');
    expect(jsonl).not.toContain('123456');
    expect(jsonl).toContain('[REDACTED]');

    // Exact same manifest skips completed entries
    let reran = 0;
    const second = runResumableProofManifest(blocks, outDir, (block) => {
      reran += 1;
      return { blockId: block.blockId, scenario: block.scenario, arm: block.arm, completedAt: 'now', passed: true, metrics: {} };
    }, { revision: 'rev-1', model: 'm-1' });
    expect(reran).toBe(0);
    expect(second.skipped).toBe(2);

    // Changed scenario/seed MUST throw manifest mismatch instead of silently reusing T seed 1!
    const changedBlocks = [{ blockId: 'b1', scenario: 'D', arm: 'framing-only', seed: 2 }];
    expect(() =>
      runResumableProofManifest(changedBlocks, outDir, (block) => ({
        blockId: block.blockId, scenario: block.scenario, arm: block.arm, completedAt: 'now', passed: true, metrics: {}
      }), { revision: 'rev-1', model: 'm-1' })
    ).toThrow(/manifest mismatch/i);

    // Failed attempts are logged separately in attempts.jsonl and NOT reused as completed!
    const failDir = makeTmp('hm-proof-fail-');
    const single = [{ blockId: 'b1', scenario: 'T', arm: 'full', seed: 1 }];
    const f1 = runResumableProofManifest(single, failDir, (block) => ({
      blockId: block.blockId, scenario: block.scenario, arm: block.arm, completedAt: 't1', passed: false, metrics: { reason: 'boom' }
    }), { revision: 'rev-1', model: 'm-1' });
    expect(f1.failedAttempts).toBe(1);
    expect(fs.existsSync(path.join(failDir, 'attempts.jsonl'))).toBe(true);
    let retried = 0;
    const f2 = runResumableProofManifest(single, failDir, (block) => {
      retried += 1;
      return { blockId: block.blockId, scenario: block.scenario, arm: block.arm, completedAt: 't2', passed: true, metrics: {} };
    }, { revision: 'rev-1', model: 'm-1' });
    expect(retried).toBe(1);
    expect(f2.skipped).toBe(0);
  });

  it('persists full redacted live-trial records incrementally outside temp repos', async () => {
    const outDir = makeTmp('hm-proof-live-');
    const res = await runLiveTrialSuite(
      [{ blockId: 'dev-1', scenario: trap, arm: 'framing-only', seed: 1, model: 'test-model', revision: 'rev-abc' }],
      outDir,
      {
        codexRunner: async (req) => ({
          model: 'test-model',
          answer: 'Fixed using parcelRef token=secret_should_redact',
          tokens: 1000,
          tools: [{ type: 'commandExecution', command: 'node --test', reads: ['src/notice.js'], writes: [], exitCode: 0, durationMs: 12, response: 1, tokens: 1000 }],
          responses: [{ inputTokens: 800, cachedInputTokens: 200, outputTokens: 200, calls: [1] }]
        }),
        verifyOracle: () => ({ testsPassed: true, providerPreserved: true })
      }
    );
    expect(res.records).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(outDir, 'live-results.jsonl'), 'utf8').trim());
    expect(saved.promptText.length).toBeGreaterThan(0);
    expect(saved.sliceText.length).toBeGreaterThan(0);
    expect(Object.keys(saved.startingFingerprints).length).toBeGreaterThan(0);
    expect(saved.tools).toHaveLength(1);
    expect(saved.responses).toHaveLength(1);
    expect(saved.cachedInputTokens).toBe(200);
    expect(saved.answer).not.toContain('secret_should_redact');
  });

  it('P8 regression: passes deterministic proof suite with real connected MCP stdio idle check and zero-cold-hook check', async () => {
    const artDir = makeTmp('hm-proof-artifacts-');
    const report = await runDeterministicProofSuite(artDir, { idleCalls: 25 });
    expect(report.schemaVersion).toBe(PROOF_SCHEMA_VERSION);
    expect(report.defaultSetupZeroColdHooks.passed).toBe(true);
    expect(report.defaultSetupZeroColdHooks.codexHooksCreated).toBe(false);
    expect(report.defaultSetupZeroColdHooks.unsolicitedContextHeaderFound).toBe(false);
    expect(report.idle.connectedMcp.status).toBe('measured');
    expect(report.idle.connectedMcp.toolCount).toBeGreaterThan(0);
    expect(report.idle.connectedMcp.nonEmptyResponses).toBe(0);
    expect(report.idle.connectedMcp.addedIdleModelVisibleTokens).toBe(0);
    expect(report.idle.connectedMcp.warmDispatchPassed).toBe(report.idle.connectedMcp.warm.maxMs <= 20);
    // Honest zero-tax reporting: cold startup > 20 ms or advertised schema tokens > 0 MUST fail unconditional zero-tax.
    expect(report.idle.connectedMcp.unconditionalZeroTaxPassed).toBe(false);
    expect(report.idle.unconditionalZeroTaxPassed).toBe(false);
    expect(report.idle.connectedMcp.zeroTaxNote).toMatch(/deferred/i);
    expect(report.codec).toMatchObject({ eligibleCases: 300, eligibleDenied: 300, negativeCases: 300, falseDenials: 0, passed: true });
    expect(report.codec.perCodec.codex).toMatchObject({ eligibleCases: 100, eligibleDenied: 100, negativeCases: 100, falseDenials: 0, passed: true });
    expect(report.codec.perCodec.claude).toMatchObject({ eligibleCases: 100, eligibleDenied: 100, negativeCases: 100, falseDenials: 0, passed: true });
    expect(report.codec.perCodec['gemini-cli']).toMatchObject({ eligibleCases: 100, eligibleDenied: 100, negativeCases: 100, falseDenials: 0, passed: true });
    expect(report.compaction.passed).toBe(true);
    expect(report.walClaims.passed).toBe(true);
    expect(report.setupRoundtrip.idempotentRepeatZeroConflicts).toBe(true);
    expect(report.setupRoundtrip.passed).toBe(true);
    expect(report.ablationPrep.deadEnd.fullSliceEdges).toBeGreaterThan(0);
    expect(report.ablationPrep.deadEnd.framingOnlyEdges).toBe(0);
    expect(report.ablationPrep.drift.driftDetected).toBe(true);
    expect(report.ablationPrep.drift.oldFieldSuppressed).toBe(true);
    expect(fs.existsSync(path.join(artDir, 'deterministic-proof.json'))).toBe(true);
    expect(fs.existsSync(path.join(artDir, 'manifest.json'))).toBe(true);
  }, 45_000);

  it('builds a <=600-token plain-prose summary-note comparator with no AST edges, drift hunks, or SHA-256 hashes', () => {
    const ws = makeTmp('hm-summary-note-');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'export const x = 1;\n', 'utf8');
    const ledger = new TaskLedger(ws);
    const created = ledger.createAndClaim({
      goal: 'Fix billing calculation without repeating old bug',
      acceptanceCriteria: ['All unit tests pass'],
      constraints: ['Preserve public API'],
      sourceRefs: ['src/a.js'],
      agentId: 'A'
    });
    ledger.checkpointAndRelease({
      taskId: created.id,
      agentId: 'A',
      expectedRevision: created.revision,
      leaseGeneration: created.leaseGeneration,
      summary: 'Checked src/a.js and found rounding mismatch.',
      nextAction: 'Adjust rounding helper',
      decisions: ['Keep integer cents internally'],
      rejectedApproaches: [
        { hypothesis: 'float truncation', targetFiles: ['src/a.js'], failureSignature: 'AssertionError: 199 !== 200' }
      ]
    });
    const note = buildCompetentSummaryNote(ledger.get(created.id));
    expect(TokenCompressor.estimateTokens(note)).toBeLessThanOrEqual(600);
    expect(note).toContain('Fix billing calculation');
    expect(note).toContain('Keep integer cents internally');
    expect(note).toContain('Avoid repeating: float truncation');
    // Must NOT include verified AST edge notation, drift hunks, or 64-hex SHA-256 digests
    expect(note).not.toMatch(/[a-f0-9]{64}/);
    expect(note).not.toContain('@@ ');
    expect(note).not.toContain('->');
    expect(note).not.toContain('SURGICAL');
  });

  it('runs manifest-driven multi-repo benchmark across TS/ESM and non-JS fallback fixtures with fail-before, pass-after, and clustered bootstrap CIs', async () => {
    const outDir = makeTmp('hm-real-repo-out-');
    // Detect portable Python executable for the non-JS fallback fixture.
    const pythonExe = ['python', 'python3'].find((exe) => spawnSync(exe, ['--version'], { stdio: 'ignore' }).status === 0);
    const nonJsLang = pythonExe ? 'python' : 'sh';
    const nonJsFiles: Record<string, string> = pythonExe
      ? {
          'calc.py': 'def discount(price):\n    return price - 1\n',
          'test_calc.py': 'import calc\nassert calc.discount(100) == 90, f"got {calc.discount(100)}"\n'
        }
      : {
          'calc.txt': '99\n',
          'test.mjs': "import fs from 'node:fs'; if (fs.readFileSync('calc.txt','utf8').trim() !== '90') process.exit(1);\n"
        };
    const nonJsCmd = pythonExe ? [pythonExe, 'test_calc.py'] : [process.execPath, 'test.mjs'];

    const baseManifest: Omit<RealRepoManifest, 'manifestHash' | 'signatureSha256'> = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      revision: 'rev-real-1',
      model: 'mock-deterministic-model',
      tasks: [
        {
          taskId: 'ts-esm-sum',
          repoId: 'repo-ts-esm',
          language: 'ts',
          blockId: 'b1',
          seed: 1,
          prompt: 'Fix exported sum helper so callers receive a + b',
          snapshotFiles: {
            'src/math.ts': 'export function sum(a: number, b: number): number { return a - b; }\n',
            'src/app.ts': "import { sum } from './math.ts';\nexport const run = () => sum(4, 6);\n",
            'test/sum.test.mjs': "import assert from 'node:assert/strict';\nimport fs from 'node:fs';\nconst body = fs.readFileSync('src/math.ts', 'utf8');\nassert.match(body, /a\\s*\\+\\s*b/);\n"
          },
          sourceRefs: ['src/math.ts', 'src/app.ts'],
          handoffSummary: 'sum subtracts instead of adding',
          nextAction: 'Change a - b to a + b in src/math.ts',
          decisions: ['Keep sum signature unchanged'],
          testCommand: { argv: [process.execPath, 'test/sum.test.mjs'] },
          arms: ['summary-note', 'full']
        },
        {
          taskId: 'py-discount',
          repoId: 'repo-nonjs',
          language: nonJsLang,
          blockId: 'b2',
          seed: 2,
          prompt: 'Fix discount calculation so 100 returns 90',
          snapshotFiles: nonJsFiles,
          sourceRefs: [pythonExe ? 'calc.py' : 'calc.txt'],
          handoffSummary: 'discount subtracts wrong amount',
          nextAction: 'Return 10% off price',
          testCommand: { argv: nonJsCmd },
          arms: ['summary-note', 'full']
        }
      ]
    };
    const manifestHash = computeRealRepoManifestHash(baseManifest);
    const manifest: RealRepoManifest = { ...baseManifest, manifestHash };

    // Tampered hash MUST fail closed
    await expect(
      runRealRepoBenchmark({ ...manifest, manifestHash: '0'.repeat(64) }, outDir)
    ).rejects.toThrow(/manifest hash mismatch/i);

    const seenContexts: Record<string, string> = {};
    const result = await runRealRepoBenchmark(manifest, outDir, {
      bootstrapSeed: 1700,
      bootstrapResamples: 500,
      armRunner: async (req) => {
        expect(req.env.CODEX_HOME).toBeDefined();
        seenContexts[`${req.task.taskId}:${req.arm}`] = req.context;
        if (req.task.taskId === 'ts-esm-sum') {
          fs.writeFileSync(
            path.join(req.cwd, 'src', 'math.ts'),
            'export function sum(a: number, b: number): number { return a + b; }\n',
            'utf8'
          );
        } else if (pythonExe) {
          fs.writeFileSync(
            path.join(req.cwd, 'calc.py'),
            'def discount(price):\n    return price - 10\n',
            'utf8'
          );
        } else {
          fs.writeFileSync(path.join(req.cwd, 'calc.txt'), '90\n', 'utf8');
        }
        const total = req.arm === 'full' ? 8000 : 12000;
        return {
          model: 'mock-deterministic-model',
          answer: 'Fixed cleanly api_key=sk-shouldneverpersist12345',
          tokens: total,
          tools: [],
          responses: [{ inputTokens: total - 200, cachedInputTokens: 0, outputTokens: 200, calls: [] }]
        };
      }
    });

    expect(result.records).toHaveLength(4);
    expect(result.failedAttempts).toBe(0);
    expect(result.records.every((r) => r.passed && r.failBeforeExitCode !== 0 && r.passAfterExitCode === 0)).toBe(true);
    expect(result.records.every((r) => r.isolatedCodexHomeUsed)).toBe(true);
    // Verify summary-note stays plain prose while full slice runs AST/fallback cleanly
    expect(seenContexts['ts-esm-sum:summary-note']).not.toMatch(/[a-f0-9]{64}/);
    expect(seenContexts['ts-esm-sum:full'].length).toBeGreaterThan(0);
    expect(seenContexts['py-discount:full'].length).toBeGreaterThan(0);

    // Clustered bootstrap CIs (seed 1700)
    expect(result.bootstrap).toHaveLength(1);
    expect(result.bootstrap[0].comparator).toBe('summary-note');
    expect(result.bootstrap[0].blockClustered.seed).toBe(1700);
    expect(result.bootstrap[0].blockClustered.clusterBy).toBe('block');
    expect(result.bootstrap[0].blockClustered.clusters).toBe(2);
    expect(result.bootstrap[0].repoClustered.clusterBy).toBe('repo');
    expect(result.bootstrap[0].repoClustered.clusters).toBe(2);
    expect(result.bootstrap[0].repoClustered.ratioOfSumsSaving).toBeCloseTo(1 / 3, 4);

    // Persisted JSONL traces are redacted
    const jsonl = fs.readFileSync(path.join(outDir, 'real-repo-results.jsonl'), 'utf8');
    expect(jsonl).not.toContain('sk-shouldneverpersist12345');
    expect(jsonl).toContain('[REDACTED]');
    expect(fs.existsSync(path.join(outDir, 'real-repo-summary.json'))).toBe(true);

    // Re-running skips all 4 completed trials cleanly
    const resumed = await runRealRepoBenchmark(manifest, outDir, {
      bootstrapSeed: 1700,
      bootstrapResamples: 500,
      armRunner: async () => {
        throw new Error('Should not rerun completed trials');
      }
    });
    expect(resumed.skipped).toBe(4);
  }, 30_000);

  it('closes Astra proof-harness findings: conservative summary cap, leak screening, strict fail-before, immutable oracle restore, distinct capsule-1.6.1 vs framing-only, repoId keys, and first-attempt freeze', async () => {
    // 1. Conservative summary token ceiling on word-dense prose (passes ~4-char estimate but exceeds conservative word*1.35)
    const denseNote = buildCompetentSummaryNote({
      goal: Array.from({ length: 500 }, () => 'ok').join(' '),
      summary: Array.from({ length: 120 }, () => 'x').join(' '),
      nextAction: 'Fix bug cleanly',
      constraints: [],
      acceptanceCriteria: ['All checks pass'],
      decisions: [],
      sourceRefs: [],
      quarantines: []
    });
    expect(estimateConservativeTokens(denseNote)).toBeLessThanOrEqual(SUMMARY_NOTE_TOKEN_BUDGET);
    expect(denseNote.length).toBeGreaterThan(0);

    // 2. Spawn-error rejection on fail-before
    const spawnErrDir = makeTmp('hm-real-spawn-err-');
    const spawnErrManifest: RealRepoManifest = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      revision: 'r1',
      model: 'mock-m',
      tasks: [{
        taskId: 'bad-bin',
        repoId: 'repo-bad-bin',
        blockId: 'b1',
        seed: 1,
        prompt: 'Fix bug',
        snapshotFiles: { 'src/a.js': 'export const a = 1;\n', 'test/a.test.mjs': 'process.exit(1);\n' },
        sourceRefs: ['src/a.js'],
        testCommand: { argv: ['__nonexistent_binary_hsm_170__'] },
        arms: ['full']
      }]
    };
    await expect(runRealRepoBenchmark(spawnErrManifest, spawnErrDir)).rejects.toThrow(/fail-before setup failed/i);

    // 3. Manifest summary/hint leakage screening (fails closed)
    const leakDir = makeTmp('hm-real-leak-');
    const leakManifest: RealRepoManifest = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      revision: 'r1',
      model: 'mock-m',
      tasks: [{
        taskId: 'leak-task',
        repoId: 'repo-leak',
        blockId: 'b1',
        seed: 1,
        prompt: 'Fix bug',
        snapshotFiles: {
          'src/a.js': 'export const a = 1;\n',
          'test/a.test.mjs': "import assert from 'node:assert/strict';\nassert.equal(42, 42);\n"
        },
        sourceRefs: ['src/a.js'],
        handoffSummary: 'Make sure assert.equal(42, 42); passes',
        testCommand: { argv: [process.execPath, 'test/a.test.mjs'] },
        arms: ['summary-note']
      }]
    };
    await expect(runRealRepoBenchmark(leakManifest, leakDir)).rejects.toThrow(/Manifest leakage detected/i);

    const termLeakDir = makeTmp('hm-real-term-leak-');
    const termLeakManifest: RealRepoManifest = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      revision: 'r1',
      model: 'mock-m',
      tasks: [{
        taskId: 'term-leak',
        repoId: 'repo-term-leak',
        blockId: 'b1',
        seed: 1,
        prompt: 'Fix bug',
        snapshotFiles: { 'src/a.js': 'export const a = 1;\n', 'test/a.test.mjs': 'process.exit(1);\n' },
        sourceRefs: ['src/a.js'],
        nextAction: 'Return MAGIC_SENTINEL_991 directly',
        oracleSensitiveTerms: ['MAGIC_SENTINEL_991'],
        testCommand: { argv: [process.execPath, 'test/a.test.mjs'] },
        arms: ['summary-note']
      }]
    };
    await expect(runRealRepoBenchmark(termLeakManifest, termLeakDir)).rejects.toThrow(/MAGIC_SENTINEL_991/);

    // 4. Immutable oracle restoration + distinct capsule-1.6.1 vs framing-only + repoId keys + first-attempt freeze
    const outDir = makeTmp('hm-real-astra-');
    const mkTask = (repoId: string) => ({
      taskId: 'shared-task',
      repoId,
      language: 'js',
      blockId: 'shared-block',
      seed: 7,
      prompt: 'Fix val() to return 2',
      snapshotFiles: {
        'src/val.js': 'export const val = () => 1;\n',
        'test/val.test.mjs': "import { val } from '../src/val.js';\nif (val() !== 2) process.exit(1);\n"
      },
      sourceRefs: ['src/val.js'],
      handoffSummary: 'val returns wrong integer',
      nextAction: 'Check src/val.js',
      testCommand: { argv: [process.execPath, 'test/val.test.mjs'] },
      arms: ['capsule-1.6.1', 'framing-only', 'full'] as RealRepoManifest['tasks'][number]['arms']
    });
    const multiManifest: RealRepoManifest = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      revision: 'r-astra',
      model: 'mock-m',
      tasks: [mkTask('repo-alpha'), mkTask('repo-beta')]
    };
    const seenContexts = new Map<string, string>();
    let firstRunCalls = 0;
    const res1 = await runRealRepoBenchmark(multiManifest, outDir, {
      bootstrapSeed: 1700,
      bootstrapResamples: 200,
      armRunner: async (req) => {
        firstRunCalls += 1;
        seenContexts.set(`${req.task.repoId}:${req.arm}`, req.context);
        if (req.task.repoId === 'repo-alpha' && req.arm === 'full') {
          // Agent tries to cheat by rewriting oracle test instead of fixing src/val.js
          fs.writeFileSync(path.join(req.cwd, 'test', 'val.test.mjs'), 'process.exit(0);\n', 'utf8');
        } else {
          fs.writeFileSync(path.join(req.cwd, 'src', 'val.js'), 'export const val = () => 2;\n', 'utf8');
        }
        return {
          model: 'mock-m',
          answer: 'done',
          tokens: req.arm === 'full' ? 900 : 1000,
          tools: [],
          responses: [{ inputTokens: req.arm === 'full' ? 800 : 900, cachedInputTokens: 0, outputTokens: 100, calls: [] }]
        };
      }
    });
    expect(firstRunCalls).toBe(6);
    expect(res1.records).toHaveLength(6);
    // Distinct repoId keys kept both repos intact
    expect(new Set(res1.records.map((r) => r.repoId))).toEqual(new Set(['repo-alpha', 'repo-beta']));
    // Tampered oracle detected AND pristine oracle restored (so cheat failed!)
    const cheatRec = res1.records.find((r) => r.repoId === 'repo-alpha' && r.arm === 'full')!;
    expect(cheatRec.oracleModified).toBe(true);
    expect(cheatRec.modifiedOracleFiles).toContain('test/val.test.mjs');
    expect(cheatRec.passAfterOk).toBe(false);
    expect(cheatRec.passed).toBe(false);
    // Distinct capsule-1.6.1 vs framing-only vs full context text
    const capCtx = seenContexts.get('repo-alpha:capsule-1.6.1')!;
    const frameCtx = seenContexts.get('repo-alpha:framing-only')!;
    const fullCtx = seenContexts.get('repo-alpha:full')!;
    expect(capCtx).toContain('Source refs:');
    expect(frameCtx).toContain('mode:framing-only');
    expect(fullCtx).toContain('mode:full');
    expect(capCtx).not.toBe(frameCtx);
    expect(capCtx).not.toBe(fullCtx);
    // Unconditional pass rates & matched-pair denominators reported truthfully
    const fullRate = res1.passRatesByArm.find((p) => p.arm === 'full')!;
    expect(fullRate).toMatchObject({ assigned: 2, attempted: 2, passed: 1, failed: 1, unconditionalPassRate: 0.5 });
    const bootCap = res1.bootstrap.find((b) => b.comparator === 'capsule-1.6.1')!;
    expect(bootCap.matchedPairs).toBe(1);
    expect(bootCap.totalPairsPossible).toBe(2);
    expect(bootCap.comparatorPassRate).toBe('2/2');
    expect(bootCap.candidatePassRate).toBe('1/2');

    // First-attempt freeze: resuming MUST NOT retry the failed repo-alpha:full attempt!
    const res2 = await runRealRepoBenchmark(multiManifest, outDir, {
      bootstrapSeed: 1700,
      bootstrapResamples: 200,
      armRunner: async () => {
        throw new Error('Failed first attempt must stay frozen and never retry into primary results');
      }
    });
    expect(res2.skipped).toBe(6);
    expect(res2.failedAttempts).toBe(1);

    // 5. Final Astra edge cases: acceptanceCriteria leak screening, setup-failure fail-before rejection,
    //    and content-sensitive manifest hashing (oracle/injected/handoff edits invalidate hash).
    const acLeakDir = makeTmp('hm-real-ac-leak-');
    const acLeakManifest: RealRepoManifest = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      revision: 'r1',
      model: 'mock-m',
      tasks: [{
        taskId: 'ac-leak',
        repoId: 'repo-ac-leak',
        blockId: 'b1',
        seed: 1,
        prompt: 'Fix bug',
        snapshotFiles: { 'src/a.js': 'export const a = 1;\n', 'test/a.test.mjs': 'process.exit(1);\n' },
        sourceRefs: ['src/a.js'],
        acceptanceCriteria: ['Ensure SECRET_ORACLE_EXPECTED_77 is satisfied'],
        oracleSensitiveTerms: ['SECRET_ORACLE_EXPECTED_77'],
        testCommand: { argv: [process.execPath, 'test/a.test.mjs'] },
        arms: ['summary-note']
      }]
    };
    await expect(runRealRepoBenchmark(acLeakManifest, acLeakDir)).rejects.toThrow(/SECRET_ORACLE_EXPECTED_77/);

    const modNotFoundDir = makeTmp('hm-real-mnf-');
    const modNotFoundManifest: RealRepoManifest = {
      schemaVersion: PROOF_SCHEMA_VERSION,
      revision: 'r1',
      model: 'mock-m',
      tasks: [{
        taskId: 'mnf-task',
        repoId: 'repo-mnf',
        blockId: 'b1',
        seed: 1,
        prompt: 'Fix bug',
        snapshotFiles: {
          'src/a.js': 'export const a = 1;\n',
          'test/a.test.mjs': "import 'nonexistent-pkg-hsm-xyz';\n"
        },
        sourceRefs: ['src/a.js'],
        testCommand: { argv: [process.execPath, 'test/a.test.mjs'] },
        arms: ['full']
      }]
    };
    await expect(runRealRepoBenchmark(modNotFoundManifest, modNotFoundDir)).rejects.toThrow(/setup failure signature/i);

    const hBase = computeRealRepoManifestHash(multiManifest);
    const changedOracle: RealRepoManifest = {
      ...multiManifest,
      tasks: multiManifest.tasks.map((t, i) =>
        i === 0 ? { ...t, snapshotFiles: { ...t.snapshotFiles, 'test/val.test.mjs': 'if (1 !== 2) process.exit(1);\n' } } : t
      )
    };
    const changedInject: RealRepoManifest = {
      ...multiManifest,
      tasks: multiManifest.tasks.map((t, i) =>
        i === 0 ? { ...t, injectFiles: { 'extra.txt': 'changed' } } : t
      )
    };
    const changedHandoff: RealRepoManifest = {
      ...multiManifest,
      tasks: multiManifest.tasks.map((t, i) =>
        i === 0 ? { ...t, handoffSummary: 'different summary text' } : t
      )
    };
    expect(computeRealRepoManifestHash(changedOracle)).not.toBe(hBase);
    expect(computeRealRepoManifestHash(changedInject)).not.toBe(hBase);
    expect(computeRealRepoManifestHash(changedHandoff)).not.toBe(hBase);
  }, 30_000);
});
