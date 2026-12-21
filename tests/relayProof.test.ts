import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  pairedBootstrapCI,
  PROOF_SCHEMA_VERSION,
  redactArtifactText,
  runDeterministicProofSuite,
  runResumableProofManifest
} from '../src/eval/relayProof.js';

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
  it('computes deterministic paired bootstrap CIs with fixed seed 1700', () => {
    const pairs = [
      { baseline: 140_000, candidate: 100_000 },
      { baseline: 150_000, candidate: 105_000 },
      { baseline: 130_000, candidate: 92_000 },
      { baseline: 145_000, candidate: 102_000 }
    ];
    const ci1 = pairedBootstrapCI(pairs, { resamples: 1000, seed: 1700 });
    const ci2 = pairedBootstrapCI(pairs, { resamples: 1000, seed: 1700 });
    expect(ci1).toEqual(ci2);
    expect(ci1.ratioOfSumsSaving).toBeGreaterThan(0.25);
    expect(ci1.lower95).toBeGreaterThan(0);
    expect(ci1.upper95).toBeLessThan(1);
  });

  it('resumes manifest-driven proof blocks without rerunning completed entries and redacts secrets', () => {
    const outDir = makeTmp('hm-proof-resume-');
    const blocks = [
      { blockId: 'b1', scenario: 'T', arm: 'framing-only', seed: 1 },
      { blockId: 'b1', scenario: 'T', arm: 'full', seed: 2 }
    ];
    let ran = 0;
    const first = runResumableProofManifest(blocks, outDir, block => {
      ran += 1;
      return {
        blockId: block.blockId,
        scenario: block.scenario,
        arm: block.arm,
        completedAt: '2026-12-21T00:00:00.000Z',
        passed: true,
        metrics: { note: 'api_key=sk-supersecret123456' }
      };
    });
    expect(ran).toBe(2);
    expect(first.skipped).toBe(0);
    const jsonl = fs.readFileSync(path.join(outDir, 'results.jsonl'), 'utf8');
    expect(jsonl).not.toContain('sk-supersecret123456');
    expect(jsonl).toContain('[REDACTED]');

    // Re-running skips already-completed entries
    let reran = 0;
    const second = runResumableProofManifest(blocks, outDir, block => {
      reran += 1;
      return { blockId: block.blockId, scenario: block.scenario, arm: block.arm, completedAt: 'now', passed: true, metrics: {} };
    });
    expect(reran).toBe(0);
    expect(second.skipped).toBe(2);

    expect(redactArtifactText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.a.b')).toContain('[REDACTED]');
  });

  it('passes deterministic proof suite and writes hashed artifacts outside repo', () => {
    const artDir = makeTmp('hm-proof-artifacts-');
    const report = runDeterministicProofSuite(artDir);
    expect(report.schemaVersion).toBe(PROOF_SCHEMA_VERSION);
    expect(report.allDeterministicPassed).toBe(true);
    expect(report.idle.warmInjectedTokens).toBe(0);
    expect(report.idle.warmGatePassed).toBe(true);
    expect(report.codec).toMatchObject({ eligibleCases: 100, eligibleDenied: 100, negativeCases: 100, falseDenials: 0, passed: true });
    expect(report.compaction.passed).toBe(true);
    expect(report.walClaims.passed).toBe(true);
    expect(report.setupRoundtrip.passed).toBe(true);
    expect(report.ablationPrep.deadEnd.fullSliceEdges).toBeGreaterThan(0);
    expect(report.ablationPrep.deadEnd.framingOnlyEdges).toBe(0);
    expect(report.ablationPrep.drift.driftDetected).toBe(true);
    expect(report.ablationPrep.drift.oldFieldSuppressed).toBe(true);
    expect(fs.existsSync(path.join(artDir, 'deterministic-proof.json'))).toBe(true);
    expect(fs.existsSync(path.join(artDir, 'manifest.json'))).toBe(true);
  }, 45_000);
});
