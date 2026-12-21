import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  pairedBootstrapCI,
  PROOF_SCHEMA_VERSION,
  redactArtifactText,
  runDeterministicProofSuite,
  runLiveTrialSuite,
  runResumableProofManifest,
  serializeSafeRecord
} from '../src/eval/relayProof.js';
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
});
