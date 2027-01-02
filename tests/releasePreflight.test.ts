import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import {
  classifyReleaseVersion,
  computeProtectedSubtreeHash,
  computeSrcFileHashes,
  computeSrcTreeHash,
  computeTarballManifestDigest,
  formatPreflightSummary,
  inspectEvaluatorOutput,
  isStableProtectedCorePath,
  PREVIEW_ENGINEERING_GATES,
  runPreviewAcceptancePreflight,
  runPreviewPreflight,
  runReleasePreflight,
  sanitizeChildEnv,
  TARBALL_MANIFEST_FORMAT,
  TARBALL_MANIFEST_VERSION
} from '../scripts/release-preflight.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('release README', () => {
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');

  it('advertises the stable series even during preview development', () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const stable = version.includes('-')
      ? fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8').match(/^## \[(\d+\.\d+\.\d+)\]/m)?.[1]
      : version;
    expect(stable).toBeDefined();
    expect(readme.match(/\[Stable series ([^\]]+)\]/)?.[1]).toBe(stable.replace(/\.\d+$/, '.x'));
  });

  it('resolves inline repository links and embeds all three dashboard screenshots', () => {
    const images = new Set<string>();
    for (const [link, url] of readme.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      const file = url.split(/[?#]/)[0]
        .replace(/^https:\/\/github\.com\/framesxsab\/HyperSABMemory\/blob\/main\//, '')
        .replace(/^https:\/\/raw\.githubusercontent\.com\/framesxsab\/HyperSABMemory\/[^/]+\//, '');
      if (!file || /^[a-z]+:/i.test(file)) continue;
      const target = path.resolve(repoRoot, decodeURIComponent(file));
      expect(target.startsWith(repoRoot + path.sep), link).toBe(true);
      expect(fs.statSync(target, { throwIfNoEntry: false })?.isFile(), link).toBe(true);
      if (link.startsWith('![')) images.add(file);
    }
    for (const suffix of ['', '-tasks', '-continuity']) {
      expect(images.has(`docs/dashboard${suffix}.png`), suffix || 'overview').toBe(true);
    }
  });

  it('keeps active instructions free of author-local paths, obsolete v1.5.0 setup steps, and preview-branch links on stable releases', () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string };
    const isStable = !version.includes('-');
    const activeDocs = ['README.md', 'docs/WORKFLOWS.md', 'docs/AGENT_HANDOFF.md'];
    for (const rel of activeDocs) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      expect(content, `${rel} author-local path`).not.toMatch(/(?:[A-Za-z]:[/\\]Users[/\\]|\/Users\/[A-Za-z0-9._-]+\/|hypermemory-frictionless-intelligence)/);
      expect(content, `${rel} obsolete v1.5.0 setup instruction`).not.toMatch(/(?:Published\s+`?v1\.5\.0`?\s+(?:IDE|Codex)|pulls\s+published\s+`?v1\.5\.0`?)/i);
      if (isStable) {
        expect(content, `${rel} preview branch link`).not.toMatch(/\/blob\/release\/v\d+\.\d+\.\d+-preview\.\d+\//);
        expect(content, `${rel} unpublished preview wording`).not.toMatch(/Once published,\s*install the opt-in preview/i);
      }
    }
  });
});

function makeReport(overrides: Record<string, unknown> = {}) {
  return {
    methodology: { staleSourceTested: true },
    staleProbe: { attempted: 20, candidates: 20, flagged: 20, leaks: 0 },
    retrieval: {
      maximumPrecisionAt5: 0.66,
      precisionAt5: 0.55,
      recallAt5: 0.9,
      meanReciprocalRank: 0.9,
      forgottenLeaks: 0
    },
    grounded: {
      precisionAt5: 0.52,
      recallAt5: 0.88,
      meanReciprocalRank: 0.86,
      noAnswerFalsePositives: 0,
      supportedAnswerCoverage: 0.5,
      unsupportedAssertions: 0
    },
    latencyMs: { samples: 150, p50: 19.5, p95: 33.2 },
    passed: true,
    ...overrides
  };
}

function withTempEvaluator(scriptBody: string, run: (scriptPath: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-release-preflight-'));
  const scriptPath = path.join(dir, 'evaluator.mjs');
  try {
    fs.writeFileSync(scriptPath, scriptBody, 'utf8');
    run(scriptPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('fail-closed release preflight guard', () => {
  it('passes only when evaluator exits 0 and reports passed: true with all frozen metrics satisfied', () => {
    withTempEvaluator(
      `process.stdout.write(${JSON.stringify(JSON.stringify(makeReport()))});`,
      (scriptPath) => {
        const result = runReleasePreflight({ evaluatorScript: scriptPath, checkBuildArtifact: false });
        expect(result.eligible).toBe(true);
        expect(result.verdict).toBe('RELEASE ELIGIBLE — PREFLIGHT PASSED');
        expect(result.exitCode).toBe(0);
        expect(result.failureReasons).toEqual([]);
        expect(result.failingCriteria).toEqual([]);
      }
    );
  });

  it('blocks when evaluator exits nonzero and reports passed: false, identifying exact failing metrics', () => {
    const failing = makeReport({
      passed: false,
      retrieval: {
        maximumPrecisionAt5: 0.66,
        precisionAt5: 0.47,
        recallAt5: 0.7208,
        meanReciprocalRank: 0.875,
        forgottenLeaks: 0
      },
      grounded: {
        precisionAt5: 0.42,
        recallAt5: 0.6417,
        meanReciprocalRank: 0.8292,
        noAnswerFalsePositives: 0,
        supportedAnswerCoverage: 0,
        unsupportedAssertions: 0
      }
    });
    withTempEvaluator(
      `process.stdout.write(${JSON.stringify(JSON.stringify(failing))}); process.exitCode = 1;`,
      (scriptPath) => {
        const result = runReleasePreflight({ evaluatorScript: scriptPath, checkBuildArtifact: false });
        expect(result.eligible).toBe(false);
        expect(result.verdict).toBe('RELEASE BLOCKED — NO-GO');
        expect(result.exitCode).toBe(1);
        expect(result.failureReasons.map((r: { code: string }) => r.code)).toEqual(
          expect.arrayContaining(['EVALUATOR_NONZERO_EXIT', 'RELEASE_GATES_FAILED'])
        );
        expect(result.failingCriteria.map((c: { id: string }) => c.id)).toEqual([
          'retrieval.precisionAt5',
          'retrieval.recallAt5',
          'grounded.recallAt5',
          'grounded.precisionAt5',
          'grounded.supportedAnswerCoverage'
        ]);
        const summary = formatPreflightSummary(result);
        expect(summary).toContain('RELEASE BLOCKED — NO-GO');
        expect(summary).toContain('retrieval.precisionAt5');
        expect(summary).toContain('grounded.supportedAnswerCoverage');
      }
    );
  });

  it('blocks when evaluator exits nonzero even if stdout claims passed: true', () => {
    withTempEvaluator(
      `process.stdout.write(${JSON.stringify(JSON.stringify(makeReport({ passed: true })))}); process.exit(2);`,
      (scriptPath) => {
        const result = runReleasePreflight({ evaluatorScript: scriptPath, checkBuildArtifact: false });
        expect(result.eligible).toBe(false);
        expect(result.verdict).toBe('RELEASE BLOCKED — NO-GO');
        expect(result.exitCode).toBe(2);
        expect(result.failureReasons.map((r: { code: string }) => r.code)).toContain('EVALUATOR_NONZERO_EXIT');
      }
    );
  });

  it('blocks when evaluator exits 0 but reports passed: false', () => {
    const failing = makeReport({
      passed: false,
      latencyMs: { samples: 150, p50: 55, p95: 145 }
    });
    withTempEvaluator(
      `process.stdout.write(${JSON.stringify(JSON.stringify(failing))}); process.exit(0);`,
      (scriptPath) => {
        const result = runReleasePreflight({ evaluatorScript: scriptPath, checkBuildArtifact: false });
        expect(result.eligible).toBe(false);
        expect(result.exitCode).toBe(0);
        expect(result.failureReasons.map((r: { code: string }) => r.code)).toEqual(['RELEASE_GATES_FAILED']);
        expect(result.failingCriteria.map((c: { id: string }) => c.id)).toEqual(['latencyMs.p95']);
      }
    );
  });

  it('blocks when evaluator exits 0 and claims passed: true despite an unmet metric', () => {
    const inconsistent = makeReport({
      passed: true,
      retrieval: {
        maximumPrecisionAt5: 0.66,
        precisionAt5: 0.55,
        recallAt5: 0.9,
        meanReciprocalRank: 0.9,
        forgottenLeaks: 1
      }
    });
    withTempEvaluator(
      `process.stdout.write(${JSON.stringify(JSON.stringify(inconsistent))});`,
      (scriptPath) => {
        const result = runReleasePreflight({ evaluatorScript: scriptPath, checkBuildArtifact: false });
        expect(result.eligible).toBe(false);
        expect(result.failureReasons.map((r: { code: string }) => r.code)).toContain('EVALUATOR_CONTRACT_MISMATCH');
        expect(result.failingCriteria.map((c: { id: string }) => c.id)).toEqual(['retrieval.forgottenLeaks']);
      }
    );
  });

  it('blocks when evaluator returns malformed JSON output', () => {
    withTempEvaluator(`process.stdout.write('{not valid json');`, (scriptPath) => {
      const result = runReleasePreflight({ evaluatorScript: scriptPath, checkBuildArtifact: false });
      expect(result.eligible).toBe(false);
      expect(result.failureReasons.map((r: { code: string }) => r.code)).toContain('EVALUATOR_MALFORMED_OUTPUT');
    });
  });

  it('blocks when evaluator produces no output', () => {
    withTempEvaluator(`process.exit(0);`, (scriptPath) => {
      const result = runReleasePreflight({ evaluatorScript: scriptPath, checkBuildArtifact: false });
      expect(result.eligible).toBe(false);
      expect(result.failureReasons.map((r: { code: string }) => r.code)).toContain('EVALUATOR_EMPTY_OUTPUT');
    });
  });

  it('blocks when evaluator times out', () => {
    withTempEvaluator(`setTimeout(() => {}, 10_000);`, (scriptPath) => {
      const result = runReleasePreflight({
        evaluatorScript: scriptPath,
        checkBuildArtifact: false,
        timeoutMs: 150
      });
      expect(result.eligible).toBe(false);
      expect(result.failureReasons.map((r: { code: string }) => r.code)).toContain('EVALUATOR_TIMEOUT');
    });
  });

  it('blocks when evaluator terminates unexpectedly by signal or uncaught crash', () => {
    const signalResult = inspectEvaluatorOutput({
      status: null,
      signal: 'SIGKILL',
      stdout: '',
      stderr: ''
    });
    expect(signalResult.eligible).toBe(false);
    expect(signalResult.failureReasons.map((r: { code: string }) => r.code)).toContain('EVALUATOR_SIGNAL');

    withTempEvaluator(`throw new Error('simulated crash');`, (scriptPath) => {
      const result = runReleasePreflight({ evaluatorScript: scriptPath, checkBuildArtifact: false });
      expect(result.eligible).toBe(false);
      expect(result.failureReasons.map((r: { code: string }) => r.code)).toContain('EVALUATOR_EMPTY_OUTPUT');
      expect(result.stderrPreview).toContain('simulated crash');
    });
  });

  it('enforces release preflight in package.json prepublishOnly', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts['release:preflight']).toBe('node scripts/release-preflight.mjs');
    expect(manifest.scripts.prepublishOnly).toContain('npm run release:preflight');
    expect(manifest.scripts.prepublishOnly).not.toContain('option-b');
  });

  it('separates development CI checks from mandatory cross-platform release gates in GitHub Actions', () => {
    const releaseWorkflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
    expect(releaseWorkflow).toContain('workflow_dispatch:');
    expect(releaseWorkflow).toContain('npm run release:preflight');
    expect(releaseWorkflow).toContain('ubuntu-latest');
    expect(releaseWorkflow).toContain('windows-latest');
    expect(releaseWorkflow).toContain('macos-latest');
    expect(releaseWorkflow).toContain('needs: gates');
    expect(releaseWorkflow).toContain('actions: read');
    expect(releaseWorkflow).toContain('run_id: ${{ steps.artifact.outputs.run_id }}');
    expect(releaseWorkflow).toContain('qualifiedArtifactRunId');
    expect(releaseWorkflow).toContain('prepare-from-artifact');
    expect(releaseWorkflow).toContain('publish-preview:');
    expect(releaseWorkflow).toContain('publish-stable:');
    expect(releaseWorkflow).toContain('environment: npm-preview');
    expect(releaseWorkflow).toContain('environment: npm-stable');
    expect(releaseWorkflow).toContain("if: (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && needs.gates.outputs.run_id != '')) && github.ref_type == 'tag' && contains(github.ref_name, '-preview.')");
    expect(releaseWorkflow).toContain("if: (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && needs.gates.outputs.run_id != '')) && github.ref_type == 'tag' && !contains(github.ref_name, '-')");
    expect(releaseWorkflow).toContain('id-token: write');
    expect(releaseWorkflow).toContain('test "$RELEASE_TAG" = preview');
    expect(releaseWorkflow).toContain('test "$RELEASE_TAG" = latest');
    expect(releaseWorkflow).toContain('npm run release:candidate -- publish-dry-run "$RUNNER_TEMP/npm-candidate"');
    expect(releaseWorkflow).toContain('node scripts/release-candidate.mjs publish "$RUNNER_TEMP/npm-candidate"');
    expect(releaseWorkflow).not.toContain('--userconfig /dev/null');
    expect(releaseWorkflow).not.toContain('--globalconfig /dev/null');
    expect(releaseWorkflow).toContain('needs: [publish-preview, publish-stable]');
    expect(releaseWorkflow).toContain("needs.publish-preview.result == 'success' && needs.publish-stable.result == 'skipped'");
    expect(releaseWorkflow).toContain("needs.publish-stable.result == 'success' && needs.publish-preview.result == 'skipped'");
    expect(releaseWorkflow).toContain('--prefer-online');
    expect(releaseWorkflow).not.toContain('secrets.');
    expect(releaseWorkflow).not.toContain('continue-on-error: true');

    const ciWorkflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ciWorkflow).toContain('pull_request:');
    expect(ciWorkflow).toContain("'release/**'");
    expect(ciWorkflow).toContain('npm test');
    expect(ciWorkflow).toContain('npm run package:smoke');
    expect(ciWorkflow).not.toContain('release-readiness:');
    expect(ciWorkflow).not.toContain('run: npm run release:preflight');
    expect(ciWorkflow).not.toContain('continue-on-error: true');
  });
});

describe('Preview engineering gates preflight', () => {
  function withPreviewWorkspace(
    opts: {
      packageVersion?: string;
      createDistArtifacts?: boolean;
      extraFiles?: Record<string, string>;
    },
    run: (ws: string) => void
  ): void {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-preview-preflight-'));
    try {
      const version = opts.packageVersion ?? '1.6.0-preview.1';
      fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'hypersabmemory', version }), 'utf8');
      if (opts.createDistArtifacts) {
        fs.mkdirSync(path.join(ws, 'dist', 'cli'), { recursive: true });
        fs.writeFileSync(path.join(ws, 'dist', 'cli', 'index.js'), '// cli\n', 'utf8');
        fs.writeFileSync(path.join(ws, 'dist', 'index.js'), '// index\n', 'utf8');
        fs.writeFileSync(path.join(ws, 'dist', 'index.d.ts'), '// types\n', 'utf8');
      }
      if (opts.extraFiles) {
        for (const [rel, content] of Object.entries(opts.extraFiles)) {
          const target = path.join(ws, rel);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content, 'utf8');
        }
      }
      run(ws);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }

  it('defines the 5 practical engineering gates for preview releases', () => {
    expect(PREVIEW_ENGINEERING_GATES.map((g: { id: string }) => g.id)).toEqual([
      'preview.typecheck',
      'preview.build',
      'preview.testSuite',
      'preview.packageSmoke',
      'preview.upgradeSafety'
    ]);
    expect(runPreviewAcceptancePreflight).toBe(runPreviewPreflight);
  });

  it('passes for 1.6.0-preview.1 without docs/acceptance ledger or Profile 1 criteria when all engineering gates pass', () => {
    withPreviewWorkspace(
      {
        packageVersion: '1.6.0-preview.1',
        extraFiles: {
          'docs/acceptance/v1.5.0-preview.1-acceptance.json': '{unrelated-or-stale'
        }
      },
      (ws) => {
        const ran: string[] = [];
        const res = runReleasePreflight({
          cwd: ws,
          previewGateRunner: (gate: { id: string }) => {
            ran.push(gate.id);
            return { status: 0, signal: null, stdout: '', stderr: '' };
          }
        });
        expect(ran).toEqual([
          'preview.typecheck',
          'preview.build',
          'preview.testSuite',
          'preview.packageSmoke',
          'preview.upgradeSafety'
        ]);
        expect(res.eligible).toBe(true);
        expect(res.exitCode).toBe(0);
        expect(res.verdict).toBe('RELEASE ELIGIBLE — PREFLIGHT PASSED (PREVIEW)');
        expect(res.criteriaTotal).toBe(5);
        expect(res.passingCriteria).toHaveLength(5);
        expect(res.failingCriteria).toEqual([]);
        expect(res.failureReasons).toEqual([]);
        expect(formatPreflightSummary(res)).toContain('RELEASE ELIGIBLE — PREFLIGHT PASSED (PREVIEW)');
      }
    );
  });

  it('blocks NO-GO on nonzero exit, timeout, signal, or spawn error in any preview gate', () => {
    withPreviewWorkspace({ packageVersion: '1.6.0-preview.1' }, (ws) => {
      const res = runReleasePreflight({
        cwd: ws,
        previewGateRunner: (gate: { id: string }) => {
          if (gate.id === 'preview.testSuite') {
            return { status: 1, signal: null, stdout: '', stderr: '1 test failed' };
          }
          if (gate.id === 'preview.packageSmoke') {
            return { status: null, signal: null, stdout: '', stderr: '', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) };
          }
          if (gate.id === 'preview.upgradeSafety') {
            return { status: null, signal: 'SIGTERM', stdout: '', stderr: '' };
          }
          return { status: 0, signal: null, stdout: '', stderr: '' };
        }
      });

      expect(res.eligible).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.verdict).toBe('RELEASE BLOCKED — NO-GO');
      expect(res.signal).toBe('SIGTERM');
      expect(res.failureReasons.map((r: { code: string }) => r.code)).toEqual([
        'PREVIEW_GATE_FAILED',
        'PREVIEW_GATE_TIMEOUT',
        'PREVIEW_GATE_SIGNAL'
      ]);
      expect(res.failingCriteria.map((c: { id: string }) => c.id)).toEqual([
        'preview.testSuite',
        'preview.packageSmoke',
        'preview.upgradeSafety'
      ]);
      expect(res.stderrPreview).toContain('1 test failed');
      const summary = formatPreflightSummary(res);
      expect(summary).toContain('RELEASE BLOCKED — NO-GO');
      expect(summary).toContain('preview.testSuite');
      expect(summary).toContain('preview.upgradeSafety');
    });
  });

  it('blocks NO-GO with MISSING_BUILD_ARTIFACT when preview.build exits 0 without dist entrypoints', () => {
    withPreviewWorkspace({ packageVersion: '1.6.0-preview.1', createDistArtifacts: false }, (ws) => {
      const missingRes = runReleasePreflight({
        cwd: ws,
        checkBuildArtifact: true,
        previewGateRunner: () => ({ status: 0, signal: null, stdout: '', stderr: '' })
      });
      expect(missingRes.eligible).toBe(false);
      expect(missingRes.failureReasons.map((r: { code: string }) => r.code)).toEqual(['MISSING_BUILD_ARTIFACT']);
      expect(missingRes.failingCriteria.map((c: { id: string }) => c.id)).toEqual(['preview.build']);
    });

    withPreviewWorkspace({ packageVersion: '1.6.0-preview.1', createDistArtifacts: true }, (ws) => {
      const okRes = runReleasePreflight({
        cwd: ws,
        checkBuildArtifact: true,
        previewGateRunner: () => ({ status: 0, signal: null, stdout: '', stderr: '' })
      });
      expect(okRes.eligible).toBe(true);
      expect(okRes.exitCode).toBe(0);
    });
  });

  it('executes real child commands through defaultPreviewGateRunner and strips npm publish flags from child env', () => {
    const sanitized = sanitizeChildEnv({
      PATH: 'ok',
      npm_execpath: '/npm-cli.js',
      npm_config_dry_run: 'true',
      NPM_CONFIG_TAG: 'preview'
    });
    expect(sanitized.npm_execpath).toBe('/npm-cli.js');
    expect(sanitized.npm_config_dry_run).toBeUndefined();
    expect(sanitized.NPM_CONFIG_TAG).toBeUndefined();

    withPreviewWorkspace({ packageVersion: '1.6.0-preview.1', createDistArtifacts: true }, (ws) => {
      const passRes = runReleasePreflight({
        cwd: ws,
        previewGates: [
          {
            id: 'preview.typecheck',
            label: 'Passing custom gate',
            requirement: 'exitCode === 0',
            command: process.execPath,
            args: ['-e', 'process.exit(0)']
          },
          {
            id: 'preview.build',
            label: 'Passing custom build gate',
            requirement: 'exitCode === 0',
            command: process.execPath,
            args: ['-e', 'process.exit(0)']
          }
        ]
      });
      expect(passRes.eligible).toBe(true);
      expect(passRes.exitCode).toBe(0);

      const failRes = runReleasePreflight({
        cwd: ws,
        previewGates: [
          {
            id: 'preview.typecheck',
            label: 'Failing custom gate',
            requirement: 'exitCode === 0',
            command: process.execPath,
            args: ['-e', 'process.stderr.write("gate failed"); process.exit(3)']
          }
        ]
      });
      expect(failRes.eligible).toBe(false);
      expect(failRes.failureReasons[0]?.code).toBe('PREVIEW_GATE_FAILED');
      expect(failRes.stderrPreview).toContain('gate failed');

      const timeoutRes = runReleasePreflight({
        cwd: ws,
        timeoutMs: 100,
        previewGates: [
          {
            id: 'preview.testSuite',
            label: 'Slow custom gate',
            requirement: 'exitCode === 0',
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 5000)']
          }
        ]
      });
      expect(timeoutRes.eligible).toBe(false);
      expect(timeoutRes.failureReasons[0]?.code).toBe('PREVIEW_GATE_TIMEOUT');
    });
  });

  it('normalizes LF/CRLF and leading UTF-8 BOM identically in computeSrcTreeHash across platforms', () => {
    const dirLf = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-hash-lf-'));
    const dirCrlf = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-hash-crlf-'));
    try {
      fs.mkdirSync(path.join(dirLf, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dirCrlf, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dirLf, 'src', 'a.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
      fs.writeFileSync(path.join(dirCrlf, 'src', 'a.ts'), '\uFEFFexport const a = 1;\r\nexport const b = 2;\r\n', 'utf8');
      expect(computeSrcTreeHash(dirCrlf)).toEqual(computeSrcTreeHash(dirLf));
    } finally {
      fs.rmSync(dirLf, { recursive: true, force: true });
      fs.rmSync(dirCrlf, { recursive: true, force: true });
    }
  });

  it('keeps stable X.Y.Z releases fail-closed NO-GO even if a preview ledger exists', () => {
    withPreviewWorkspace(
      {
        packageVersion: '1.5.0',
        extraFiles: {
          'docs/acceptance/v1.5.0-acceptance.json': JSON.stringify({
            profile: 'Option B Profile 1 (Developer Preview)',
            targetVersion: '1.5.0'
          })
        }
      },
      (ws) => {
        const res = runReleasePreflight({ cwd: ws, checkBuildArtifact: false });
        expect(res.eligible).toBe(false);
        expect(res.failureReasons.map((r: { code: string }) => r.code)).toContain('STABLE_ACCEPTANCE_INVALID_PROFILE');
      }
    );
  });
});


describe('Stable release acceptance gate', () => {
  function initStableWorkspace(mutateAfterBaseline?: (ws: string) => void) {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-stable-gate-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: ws, encoding: 'utf8', stdio: 'pipe' }).trim();

    git('init', '-b', 'main');
    git('config', 'user.name', 'Test Bot');
    git('config', 'user.email', 'test@example.invalid');

    fs.mkdirSync(path.join(ws, 'src', 'cli'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'src', 'memory'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'docs', 'acceptance'), { recursive: true });

    fs.writeFileSync(path.join(ws, 'src', 'cli', 'index.ts'), 'export const cli = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'memory', 'core.ts'), 'export const core = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'hypersabmemory', version: '1.5.0-preview.1' }), 'utf8');
    git('add', '.');
    git('commit', '-m', 'baseline');
    const baselineCommit = git('rev-parse', 'HEAD');
    const baseSrc = computeSrcFileHashes(ws);

    const baselineLedger = {
      schemaVersion: 1,
      profile: 'Option B Profile 1 (Developer Preview)',
      targetVersion: '1.5.0-preview.1',
      candidateCommit: baselineCommit,
      ciJobsPassed: 9,
      ciJobsTotal: 9,
      srcFileCount: baseSrc.fileCount,
      srcTreeSha256: baseSrc.sha256,
      repositories: [{ key: 'demo', name: 'demo/repo' }],
      retrieval: {
        queriesTotal: 45,
        rawMacroRecallAt5: 0.85,
        groundedMacroRecallAt5: 0.8,
        rawNormalizedPrecisionAt5: 0.7917,
        groundedNormalizedPrecisionAt5: 0.75,
        groundedMrrAt5: 0.9,
        groundedTop1Precision: 0.8667,
        unanswerableStrictEmitRate: 0.4
      },
      safety: {
        unsupportedAssertionsTotal: 0,
        forgottenCanaryLeaks: 0,
        populatedMemoryMdLeaks: 0,
        emptyAfterLastForgetEdgePassed: true,
        sameSizeStaleLeaks: 0,
        sameSizeStaleRate: 1,
        midVerificationMutationPassed: 3,
        midVerificationMutationTotal: 3,
        workspaceContainmentViolations: 0,
        junctionEscapeBlocked: true,
        falseStaticTestLinks: 0,
        positiveDeterministicRate: 0.9333,
        unsupportedDeterministicRate: 1,
        conflictingEvidenceRate: 1,
        setupCleanDiffVerified: true
      },
      performance: {
        warmMcpP95Ms: 34.13,
        coldTsP95MsExcludingStartup: 220.44,
        compactHandoffP95Ms: 21.54,
        compactByteReductionMinObserved: 0.5993,
        compactCompletenessVerified: true
      },
      continuation: { passedTasks: 3, totalTasks: 3, allPassed: true }
    };
    const baselineLedgerRel = 'docs/acceptance/v1.5.0-preview.1-acceptance.json';
    const baselineLedgerText = JSON.stringify(baselineLedger, null, 2);
    fs.writeFileSync(path.join(ws, baselineLedgerRel), baselineLedgerText, 'utf8');
    const baselineLedgerSha = createHash('sha256').update(Buffer.from(baselineLedgerText, 'utf8')).digest('hex');

    fs.writeFileSync(path.join(ws, 'src', 'cli', 'index.ts'), 'export const cli = 2;\n', 'utf8');
    if (mutateAfterBaseline) mutateAfterBaseline(ws);

    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'hypersabmemory', version: '1.5.0' }), 'utf8');
    git('add', '.');
    git('commit', '-m', 'stable-candidate');
    const candidateCommit = git('rev-parse', 'HEAD');

    const liveSrc = computeSrcFileHashes(ws);
    const changed = ['src/cli/index.ts'];
    const coreInfo = computeProtectedSubtreeHash(ws, changed);

    const ledger = {
      schemaVersion: 1,
      profile: 'HyperSABMemory Stable Release',
      releaseChannel: 'latest',
      targetVersion: '1.5.0',
      evaluatedAt: '2026-11-29T12:00:00.000Z',
      candidateCommit,
      ciRunUrl: 'https://github.com/framesxsab/HyperSABMemory/actions/runs/99999999999',
      ciJobsPassed: 9,
      ciJobsTotal: 9,
      tarballSha256: 'a'.repeat(64),
      tarballIntegrity: 'sha512-' + Buffer.from('stable-tarball').toString('base64'),
      srcFileCount: liveSrc.fileCount,
      srcTreeSha256: liveSrc.sha256,
      stableCandidateVerification: {
        runtimeDependenciesChangedFromBaseline: false,
        typecheckPassed: true,
        fullSuite: { filesPassed: 53, filesTotal: 53, testsPassed: 420, testsTotal: 420 },
        memoryBench: { passed: true, testsPassed: 8, testsTotal: 8, forgottenLeaks: 0, supersededLeaks: 0 },
        retrievalBaseline: { passed: true, latencyP50Ms: 1.5, latencyP95Ms: 2.8, estimatedTokens: 243, staleLeaks: 0 },
        packageSmoke: { passed: true, installedMcpHandoffPassed: true },
        upgradeMatrix: { versions: ['1.4.0', '1.4.1', '1.5.0-preview.1', '1.5.0-preview.3'], allPassed: true },
        reliabilityStress: { totalIterations: 4, testsPerIteration: 79, allPassed: true },
        sevenAreaChecks: {
          freshInstallsAndUpgrades: { passed: true, evidence: 'package:smoke + test:upgrade 4/4' },
          nonDestructiveSetupAndUninstall: { passed: true, evidence: 'nonDestructiveSetup 8/8 + removeCommand 12/12' },
          mcpClientCompatibility: { passed: true, evidence: 'jsonc 4/4 + mcpAccess 12/12 + doctorVerify 7/7' },
          workspaceContainmentAndRollback: { passed: true, evidence: 'storeContainment + autoCommitGuards B3' },
          memoryFreshnessAndForgetting: { passed: true, evidence: 'eval 8/8 + 0 leaks' },
          taskContinuationAndCompactHandoff: { passed: true, evidence: 'taskLedger + handoffCommand 6/6' },
          retrievalGroundingAndReliability: { passed: true, evidence: '9/9 CI + 4x79 reliability' }
        }
      },
      historicalGate55Baseline: {
        reExecutedForStable: false,
        historicalWaiverInherited: false,
        ledgerPath: baselineLedgerRel,
        ledgerSha256: baselineLedgerSha,
        evaluatedCommit: baselineCommit,
        srcFileCount: baseSrc.fileCount,
        srcTreeSha256: baseSrc.sha256,
        changedSrcPathsFromBaseline: changed,
        changedSrcFiles: { 'src/cli/index.ts': liveSrc.files['src/cli/index.ts'] },
        preservedCoreSubtreeFileCount: coreInfo.fileCount,
        preservedCoreSubtreeSha256: coreInfo.sha256,
        baselineMetrics: {
          repositories: baselineLedger.repositories,
          retrieval: baselineLedger.retrieval,
          safety: baselineLedger.safety,
          performance: baselineLedger.performance,
          continuation: baselineLedger.continuation
        },
        historicalDeviationDisclosure: {
          scope: 'preview.1 only',
          incident: 'task-3749 raw logs overwritten before archival',
          resolutionForPreview1: 'Option A preview.1-only waiver granted 2026-11-27',
          applicabilityToStable: 'Waiver NOT extended to v1.5.0'
        }
      }
    };

    return { ws, ledgerPath: path.join(ws, 'docs', 'acceptance', 'v1.5.0-acceptance.json'), ledger };
  }

  it('classifies canonical stable and preview versions and rejects unsupported release strings fail-closed', () => {
    expect(classifyReleaseVersion('1.5.0')).toBe('stable');
    expect(classifyReleaseVersion('1.5.0-preview.3')).toBe('preview');
    expect(classifyReleaseVersion('1.5.0-rc.1')).toBeNull();
    expect(classifyReleaseVersion('01.5.0')).toBeNull();
    expect(classifyReleaseVersion('1.5.0+local')).toBeNull();

    expect(isStableProtectedCorePath('src/memory/hybridSearch.ts')).toBe(true);
    expect(isStableProtectedCorePath('src/mcp/server.ts')).toBe(true);
    expect(isStableProtectedCorePath('src/hooks/autoCommit.ts')).toBe(false);
    expect(isStableProtectedCorePath('src/memory/temporalMemory.ts')).toBe(false);

    const { ws } = initStableWorkspace();
    try {
      fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'hypersabmemory', version: '1.5.0-rc.1' }), 'utf8');
      const res = runReleasePreflight({ cwd: ws, checkBuildArtifact: false });
      expect(res.eligible).toBe(false);
      expect(res.failureReasons.map((r: { code: string }) => r.code)).toContain('UNSUPPORTED_RELEASE_VERSION');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('passes valid HyperSABMemory Stable Release ledger and rejects missing, invalid, tampered, or misrepresented evidence', () => {
    const { ws, ledgerPath, ledger } = initStableWorkspace();
    try {
      // Missing ledger
      const missingRes = runReleasePreflight({ cwd: ws, checkBuildArtifact: false });
      expect(missingRes.eligible).toBe(false);
      expect(missingRes.failureReasons.map((r: { code: string }) => r.code)).toContain('STABLE_ACCEPTANCE_LEDGER_MISSING');

      // Malformed JSON
      fs.writeFileSync(ledgerPath, '{bad json', 'utf8');
      expect(runReleasePreflight({ cwd: ws, checkBuildArtifact: false }).failureReasons.map((r: { code: string }) => r.code)).toContain(
        'STABLE_ACCEPTANCE_LEDGER_MALFORMED'
      );

      // Valid ledger passes
      fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), 'utf8');
      const validRes = runReleasePreflight({ cwd: ws, checkBuildArtifact: false });
      expect(validRes.eligible).toBe(true);
      expect(validRes.verdict).toBe('RELEASE ELIGIBLE — PREFLIGHT PASSED (STABLE)');

      // Misrepresenting Gate 5.5 at top level or reExecutedForStable: true
      const misrepTop = { ...ledger, retrieval: ledger.historicalGate55Baseline.baselineMetrics.retrieval };
      fs.writeFileSync(ledgerPath, JSON.stringify(misrepTop, null, 2), 'utf8');
      expect(runReleasePreflight({ cwd: ws, checkBuildArtifact: false }).failureReasons.map((r: { code: string }) => r.code)).toContain(
        'STABLE_HISTORICAL_MISREPRESENTATION'
      );

      const misrepExec = structuredClone(ledger);
      misrepExec.historicalGate55Baseline.reExecutedForStable = true;
      fs.writeFileSync(ledgerPath, JSON.stringify(misrepExec, null, 2), 'utf8');
      expect(runReleasePreflight({ cwd: ws, checkBuildArtifact: false }).failureReasons.map((r: { code: string }) => r.code)).toContain(
        'STABLE_HISTORICAL_MISREPRESENTATION'
      );

      // Extending preview.1 waiver
      const extendedWaiver = structuredClone(ledger);
      extendedWaiver.historicalGate55Baseline.historicalWaiverInherited = true;
      fs.writeFileSync(ledgerPath, JSON.stringify(extendedWaiver, null, 2), 'utf8');
      expect(runReleasePreflight({ cwd: ws, checkBuildArtifact: false }).failureReasons.map((r: { code: string }) => r.code)).toContain(
        'STABLE_WAIVER_EXTENDED'
      );

      // Missing disclosure
      const noDisc = structuredClone(ledger);
      delete (noDisc.historicalGate55Baseline as Record<string, unknown>).historicalDeviationDisclosure;
      fs.writeFileSync(ledgerPath, JSON.stringify(noDisc, null, 2), 'utf8');
      expect(runReleasePreflight({ cwd: ws, checkBuildArtifact: false }).failureReasons.map((r: { code: string }) => r.code)).toContain(
        'STABLE_DISCLOSURE_MISSING'
      );

      // Missing tarball digest binding
      const unboundTar = { ...ledger, tarballSha256: 'short' };
      fs.writeFileSync(ledgerPath, JSON.stringify(unboundTar, null, 2), 'utf8');
      expect(runReleasePreflight({ cwd: ws, checkBuildArtifact: false }).failureReasons.map((r: { code: string }) => r.code)).toContain(
        'STABLE_ACCEPTANCE_ARTIFACT_UNBOUND'
      );

      // Tampered preserved core subtree hash & changed file hash
      const badSubtree = structuredClone(ledger);
      badSubtree.historicalGate55Baseline.preservedCoreSubtreeSha256 = '0'.repeat(64);
      fs.writeFileSync(ledgerPath, JSON.stringify(badSubtree, null, 2), 'utf8');
      expect(runReleasePreflight({ cwd: ws, checkBuildArtifact: false }).failureReasons.map((r: { code: string }) => r.code)).toContain(
        'STABLE_CORE_SUBTREE_MISMATCH'
      );

      // Failing fresh candidate checks
      const badChecks = structuredClone(ledger);
      badChecks.stableCandidateVerification.upgradeMatrix.versions = ['1.4.0', '1.4.1', '1.5.0-preview.1'];
      badChecks.stableCandidateVerification.reliabilityStress.totalIterations = 2;
      badChecks.stableCandidateVerification.retrievalBaseline.latencyP95Ms = 120;
      badChecks.stableCandidateVerification.sevenAreaChecks.mcpClientCompatibility.passed = false;
      fs.writeFileSync(ledgerPath, JSON.stringify(badChecks, null, 2), 'utf8');
      const badRes = runReleasePreflight({ cwd: ws, checkBuildArtifact: false });
      expect(badRes.eligible).toBe(false);
      expect(badRes.failureReasons.map((r: { code: string }) => r.code)).toContain('STABLE_GATES_FAILED');
      const failingIds = badRes.failingCriteria.map((c: { id: string }) => c.id);
      expect(failingIds).toContain('stable.upgradeMatrix.allPassed');
      expect(failingIds).toContain('stable.reliabilityStress.allPassed');
      expect(failingIds).toContain('stable.retrievalBaseline.latencyP95Ms');
      expect(failingIds).toContain('stable.sevenArea.mcpClientCompatibility');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }

    // Rejects unapproved or protected core src changes relative to Gate 5.5 baseline
    const coreMut = initStableWorkspace((dir) => {
      fs.writeFileSync(path.join(dir, 'src', 'memory', 'core.ts'), 'export const core = 2;\n', 'utf8');
    });
    try {
      coreMut.ledger.historicalGate55Baseline.changedSrcPathsFromBaseline = ['src/cli/index.ts', 'src/memory/core.ts'];
      fs.writeFileSync(coreMut.ledgerPath, JSON.stringify(coreMut.ledger, null, 2), 'utf8');
      const coreRes = runReleasePreflight({ cwd: coreMut.ws, checkBuildArtifact: false });
      expect(coreRes.eligible).toBe(false);
      expect(coreRes.failureReasons.map((r: { code: string }) => r.code)).toContain('STABLE_CORE_PATH_FORBIDDEN');
    } finally {
      fs.rmSync(coreMut.ws, { recursive: true, force: true });
    }

    // Rejects unlisted src changes outside changedSrcPathsFromBaseline
    const unlistedMut = initStableWorkspace((dir) => {
      fs.writeFileSync(path.join(dir, 'src', 'cli', 'extra.ts'), 'export const extra = 1;\n', 'utf8');
    });
    try {
      fs.writeFileSync(unlistedMut.ledgerPath, JSON.stringify(unlistedMut.ledger, null, 2), 'utf8');
      const unlistedRes = runReleasePreflight({ cwd: unlistedMut.ws, checkBuildArtifact: false });
      expect(unlistedRes.eligible).toBe(false);
      expect(unlistedRes.failureReasons.map((r: { code: string }) => r.code)).toContain('STABLE_UNAPPROVED_SRC_CHANGE');
    } finally {
      fs.rmSync(unlistedMut.ws, { recursive: true, force: true });
    }
  }, 30_000);

  it('computes versioned length-framed manifest digests ignoring archive headers while sensitivity-checking bytes, modes, and paths', () => {
    const buildTgz = (entries: Array<{ name: string; content?: Buffer; mode?: number; type?: string; mtime?: number }>) => {
      const blocks: Buffer[] = [];
      for (const entry of entries) {
        const hdr = Buffer.alloc(512, 0);
        const nameBuf = Buffer.from(entry.name, 'utf8');
        nameBuf.copy(hdr, 0, 0, Math.min(nameBuf.length, 100));
        const mode = (entry.mode ?? 0o644).toString(8).padStart(7, '0') + '\0';
        hdr.write(mode, 100, 'ascii');
        hdr.write('0000000\0', 108, 'ascii');
        hdr.write('0000000\0', 116, 'ascii');
        const payload = entry.content ?? Buffer.alloc(0);
        hdr.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
        hdr.write((entry.mtime ?? 0).toString(8).padStart(11, '0') + '\0', 136, 'ascii');
        hdr.fill(0x20, 148, 156);
        hdr.write(entry.type ?? '0', 156, 'ascii');
        hdr.write('ustar\0', 257, 'ascii');
        hdr.write('00', 263, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i += 1) sum += hdr[i];
        hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
        blocks.push(hdr);
        if (payload.length > 0) {
          const pad = (512 - (payload.length % 512)) % 512;
          blocks.push(payload, Buffer.alloc(pad, 0));
        }
      }
      blocks.push(Buffer.alloc(1024, 0));
      return gzipSync(Buffer.concat(blocks));
    };

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-manifest-test-'));
    const write = (name: string, buf: Buffer) => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, buf);
      return p;
    };
    try {
      const jsLf = Buffer.from('export const x = 1;\nexport const y = 2;\n', 'utf8');
      const jsCrlf = Buffer.from('export const x = 1;\r\nexport const y = 2;\r\n', 'utf8');
      const opaqueBin = Buffer.from([0x01, 0x0d, 0x0a, 0x02, 0xfe]); // NUL-free with CRLF!

      const base = computeTarballManifestDigest(
        write('base.tgz', buildTgz([
          { name: 'package/index.js', content: jsLf, mode: 0o644, mtime: 100 },
          { name: 'package/bin.dat', content: opaqueBin, mode: 0o644, mtime: 100 }
        ]))
      );
      expect(base.version).toBe(TARBALL_MANIFEST_VERSION);
      expect(base.format).toBe(TARBALL_MANIFEST_FORMAT);
      expect(base.fileCount).toBe(2);

      // Different mtime / entry order -> IDENTICAL digest
      const headerDiff = computeTarballManifestDigest(
        write('hdr.tgz', buildTgz([
          { name: 'package/bin.dat', content: opaqueBin, mode: 0o644, mtime: 999999 },
          { name: 'package/index.js', content: jsLf, mode: 0o644, mtime: 999999 }
        ]))
      );
      expect(headerDiff.sha256).toBe(base.sha256);

      // Changed CRLF vs LF bytes MUST change digest (exact raw bytes preserved)
      const crlfDiff = computeTarballManifestDigest(
        write('crlf.tgz', buildTgz([
          { name: 'package/index.js', content: jsCrlf, mode: 0o644 },
          { name: 'package/bin.dat', content: opaqueBin, mode: 0o644 }
        ]))
      );
      expect(crlfDiff.sha256).not.toBe(base.sha256);

      // Changed opaque NUL-free binary byte MUST change digest
      const binDiff = computeTarballManifestDigest(
        write('bin.tgz', buildTgz([
          { name: 'package/index.js', content: jsLf, mode: 0o644 },
          { name: 'package/bin.dat', content: Buffer.from([0x01, 0x0a, 0x02, 0xfe]), mode: 0o644 }
        ]))
      );
      expect(binDiff.sha256).not.toBe(base.sha256);

      // Changed executable bit MUST change digest
      const modeDiff = computeTarballManifestDigest(
        write('mode.tgz', buildTgz([
          { name: 'package/index.js', content: jsLf, mode: 0o755 },
          { name: 'package/bin.dat', content: opaqueBin, mode: 0o644 }
        ]))
      );
      expect(modeDiff.sha256).not.toBe(base.sha256);

      // Added or removed file MUST change digest
      const extraFile = computeTarballManifestDigest(
        write('extra.tgz', buildTgz([
          { name: 'package/index.js', content: jsLf, mode: 0o644 },
          { name: 'package/bin.dat', content: opaqueBin, mode: 0o644 },
          { name: 'package/extra.js', content: Buffer.from('// extra\n'), mode: 0o644 }
        ]))
      );
      expect(extraFile.sha256).not.toBe(base.sha256);
      const removedFile = computeTarballManifestDigest(
        write('removed.tgz', buildTgz([{ name: 'package/index.js', content: jsLf, mode: 0o644 }]))
      );
      expect(removedFile.sha256).not.toBe(base.sha256);

      // Unsafe, nonregular, duplicate, case-colliding, and file/dir-colliding entries rejected
      expect(() =>
        computeTarballManifestDigest(write('trav.tgz', buildTgz([{ name: 'package/../evil.js', content: jsLf }])))
      ).toThrow(/Unsafe/);
      expect(() =>
        computeTarballManifestDigest(write('abs.tgz', buildTgz([{ name: '/etc/passwd', content: jsLf }])))
      ).toThrow(/Unsafe/);
      expect(() =>
        computeTarballManifestDigest(write('bs.tgz', buildTgz([{ name: 'package\\evil.js', content: jsLf }])))
      ).toThrow(/Unsafe/);
      expect(() =>
        computeTarballManifestDigest(write('sym.tgz', buildTgz([{ name: 'package/link', type: '2' }])))
      ).toThrow(/Nonregular/);
      expect(() =>
        computeTarballManifestDigest(write('hard.tgz', buildTgz([{ name: 'package/hlink', type: '1' }])))
      ).toThrow(/Nonregular/);
      expect(() =>
        computeTarballManifestDigest(write('dup.tgz', buildTgz([
          { name: 'package/a.js', content: jsLf },
          { name: 'package/a.js', content: jsLf }
        ])))
      ).toThrow(/Duplicate/);
      expect(() =>
        computeTarballManifestDigest(write('case.tgz', buildTgz([
          { name: 'package/a.js', content: jsLf },
          { name: 'package/A.js', content: jsLf }
        ])))
      ).toThrow(/Case-colliding/);
      expect(() =>
        computeTarballManifestDigest(write('fdir.tgz', buildTgz([
          { name: 'package/foo', content: jsLf },
          { name: 'package/foo/bar.js', content: jsLf }
        ])))
      ).toThrow(/Colliding file\/directory/);

      // Case-folded file/directory ancestor collision rejected
      expect(() =>
        computeTarballManifestDigest(write('case-anc.tgz', buildTgz([
          { name: 'package/foo', content: jsLf },
          { name: 'package/Foo/bar.js', content: jsLf }
        ])))
      ).toThrow(/Case-folded file\/directory ancestor collision/);

      // Case-colliding sibling directories rejected (package/Sub/a.js vs package/sub/b.js)
      expect(() =>
        computeTarballManifestDigest(write('case-dir.tgz', buildTgz([
          { name: 'package/Sub/a.js', content: jsLf },
          { name: 'package/sub/b.js', content: jsLf }
        ])))
      ).toThrow(/Case-colliding sibling directories/);

      // Missing package/ root rejected
      expect(() =>
        computeTarballManifestDigest(write('noroot.tgz', buildTgz([{ name: 'index.js', content: jsLf }])))
      ).toThrow(/package\/ root/);

      // Global PAX header rejected
      expect(() =>
        computeTarballManifestDigest(write('gpax.tgz', buildTgz([
          { name: 'pax_global_header', type: 'g', content: Buffer.from('12 path=foo\n') },
          { name: 'package/a.js', content: jsLf }
        ])))
      ).toThrow(/Global PAX/);

      // Partial/malformed PAX header rejected
      expect(() =>
        computeTarballManifestDigest(write('badpax.tgz', buildTgz([
          { name: 'package/PaxHeaders/a.js', type: 'x', content: Buffer.from('99 path=a') },
          { name: 'package/a.js', content: jsLf }
        ])))
      ).toThrow(/PAX/);

      // Invalid tar header checksum rejected
      const badChecksumTgz = (() => {
        const hdr = Buffer.alloc(512, 0);
        hdr.write('package/a.js', 0, 'utf8');
        hdr.write('0000644\0', 100, 'ascii');
        hdr.write('0000000\0', 108, 'ascii');
        hdr.write('0000000\0', 116, 'ascii');
        hdr.write('00000000000\0', 124, 'ascii');
        hdr.write('00000000000\0', 136, 'ascii');
        hdr.write('000001\0 ', 148, 'ascii'); // bogus checksum
        hdr.write('0', 156, 'ascii');
        hdr.write('ustar\0', 257, 'ascii');
        return gzipSync(Buffer.concat([hdr, Buffer.alloc(1024, 0)]));
      })();
      expect(() => computeTarballManifestDigest(write('badcs.tgz', badChecksumTgz))).toThrow(/checksum mismatch/i);

      // Single zero-block truncation rejected
      const singleZeroTgz = (() => {
        const hdr = Buffer.alloc(512, 0);
        hdr.write('package/a.js', 0, 'utf8');
        hdr.write('0000644\0', 100, 'ascii');
        hdr.write('0000000\0', 108, 'ascii');
        hdr.write('0000000\0', 116, 'ascii');
        hdr.write('00000000000\0', 124, 'ascii');
        hdr.write('00000000000\0', 136, 'ascii');
        hdr.fill(0x20, 148, 156);
        hdr.write('0', 156, 'ascii');
        hdr.write('ustar\0', 257, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i += 1) sum += hdr[i];
        hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
        return gzipSync(Buffer.concat([hdr, Buffer.alloc(512, 0)])); // only 1 zero block!
      })();
      expect(() => computeTarballManifestDigest(write('onezero.tgz', singleZeroTgz))).toThrow(/terminator/i);

      // Trailing non-zero garbage after two zero blocks rejected
      const trailingGarbageTgz = (() => {
        const hdr = Buffer.alloc(512, 0);
        hdr.write('package/a.js', 0, 'utf8');
        hdr.write('0000644\0', 100, 'ascii');
        hdr.write('0000000\0', 108, 'ascii');
        hdr.write('0000000\0', 116, 'ascii');
        hdr.write('00000000000\0', 124, 'ascii');
        hdr.write('00000000000\0', 136, 'ascii');
        hdr.fill(0x20, 148, 156);
        hdr.write('0', 156, 'ascii');
        hdr.write('ustar\0', 257, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i += 1) sum += hdr[i];
        hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
        const garbage = Buffer.alloc(512, 0);
        garbage[0] = 0x42;
        return gzipSync(Buffer.concat([hdr, Buffer.alloc(1024, 0), garbage]));
      })();
      expect(() => computeTarballManifestDigest(write('garbage.tgz', trailingGarbageTgz))).toThrow(/Trailing non-zero/i);

      // Invalid UTF-8 entry name rejected
      const badUtf8Tgz = (() => {
        const hdr = Buffer.alloc(512, 0);
        Buffer.from('package/', 'ascii').copy(hdr, 0);
        hdr[8] = 0xff;
        hdr[9] = 0xfe;
        hdr.write('0000644\0', 100, 'ascii');
        hdr.write('0000000\0', 108, 'ascii');
        hdr.write('0000000\0', 116, 'ascii');
        hdr.write('00000000000\0', 124, 'ascii');
        hdr.write('00000000000\0', 136, 'ascii');
        hdr.fill(0x20, 148, 156);
        hdr.write('0', 156, 'ascii');
        hdr.write('ustar\0', 257, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i += 1) sum += hdr[i];
        hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
        return gzipSync(Buffer.concat([hdr, Buffer.alloc(1024, 0)]));
      })();
      expect(() => computeTarballManifestDigest(write('badutf8.tgz', badUtf8Tgz))).toThrow(/Invalid UTF-8/);

      // Unbounded decompression rejected
      expect(() =>
        computeTarballManifestDigest(write('base-cap.tgz', buildTgz([{ name: 'package/big.js', content: Buffer.alloc(8192, 0x61) }])), {
          maxUncompressedBytes: 2048
        })
      ).toThrow(/decompression failed/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P11 regression: verifies pinned historical positive fixture and explicitly asserts exact drift/manifest failures on moving repo', () => {
    // 1. Pinned historical positive fixture (independent of moving repo HEAD).
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-p11-pinned-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' }).trim();
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'docs', 'acceptance'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'hypersabmemory', version: '1.6.1' }), 'utf8');
      fs.writeFileSync(path.join(tmp, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
      git('init', '-b', 'main');
      git('config', 'user.name', 'Test User');
      git('config', 'user.email', 'test@example.com');
      git('add', '.');
      git('commit', '-m', 'preview-baseline');
      const previewCommit = git('rev-parse', 'HEAD');

      fs.writeFileSync(path.join(tmp, 'src', 'index.ts'), 'export const v = 2;\n', 'utf8');
      git('add', '.');
      git('commit', '-m', 'stable-candidate');
      const candCommit = git('rev-parse', 'HEAD');
      const pinnedSrc = computeSrcFileHashes(tmp);
      const pinnedLedger = {
        schemaVersion: 2,
        profile: 'HyperSABMemory Stable Release',
        releaseChannel: 'latest',
        targetVersion: '1.6.1',
        candidateCommit: candCommit,
        tarballSha256: '2'.repeat(64),
        tarballIntegrity: 'sha512-' + Buffer.from('pinned-v161').toString('base64'),
        srcFileCount: pinnedSrc.fileCount,
        srcTreeSha256: pinnedSrc.sha256,
        previewBaseline: {
          version: '1.6.0-preview.3',
          commit: previewCommit,
          npmDistTag: 'preview',
          verified: true,
          srcChangedFromPreview: true
        },
        stableCandidateVerification: {
          typecheckPassed: true,
          fullSuite: { filesPassed: 71, filesTotal: 71, testsPassed: 575, testsTotal: 575 },
          memoryBench: { passed: true, testsPassed: 8, testsTotal: 8, forgottenLeaks: 0, supersededLeaks: 0 },
          retrievalBaseline: { passed: true, latencyP50Ms: 1.5, latencyP95Ms: 3.0, estimatedTokens: 200, staleLeaks: 0 },
          packageSmoke: { passed: true, installedMcpHandoffPassed: true },
          upgradeSafety: {
            passed: true,
            fromVersion: '1.6.0',
            candidateIntegrity: 'sha512-' + Buffer.from('pinned-v161').toString('base64')
          },
          liveDemo: { verified: true, evidence: 'pinned fixture' },
          matchedBenchmark: { commit: previewCommit, pairs: 2, armsPassed: 12, armsTotal: 12, allPassed: true }
        }
      };
      const pinnedPath = path.join(tmp, 'docs', 'acceptance', 'v1.6.1-acceptance.json');
      fs.writeFileSync(pinnedPath, JSON.stringify(pinnedLedger, null, 2), 'utf8');
      const posRes = runReleasePreflight({ cwd: tmp, checkBuildArtifact: false });
      expect(posRes.eligible).toBe(true);
      expect(posRes.failureReasons).toEqual([]);

      // Negative 1: mutated source triggers SRC_TREE_HASH_MISMATCH + eligible=false
      fs.writeFileSync(path.join(tmp, 'src', 'index.ts'), 'export const v = 999;\n', 'utf8');
      const srcDrift = runReleasePreflight({ cwd: tmp, checkBuildArtifact: false });
      expect(srcDrift.eligible).toBe(false);
      expect(srcDrift.failureReasons.map((r: { code: string }) => r.code)).toContain('SRC_TREE_HASH_MISMATCH');

      // Negative 2: commit divergence triggers STABLE_CANDIDATE_COMMIT_MISMATCH + eligible=false
      git('add', '.');
      git('commit', '-m', 'drift-after-eval');
      const commitDrift = runReleasePreflight({ cwd: tmp, checkBuildArtifact: false });
      expect(commitDrift.eligible).toBe(false);
      expect(commitDrift.failureReasons.map((r: { code: string }) => r.code)).toContain('STABLE_CANDIDATE_COMMIT_MISMATCH');

      // Negative 3: schemaVersion 3 requires contentManifestSha256 + contentManifestVersion=2
      const v3Path = path.join(tmp, 'v3.json');
      fs.writeFileSync(v3Path, JSON.stringify({ ...pinnedLedger, schemaVersion: 3 }, null, 2), 'utf8');
      const v3Res = runReleasePreflight({ cwd: tmp, acceptanceLedgerPath: v3Path, checkBuildArtifact: false });
      expect(v3Res.eligible).toBe(false);
      expect(v3Res.failureReasons.map((r: { code: string }) => r.code)).toContain('STABLE_CONTENT_MANIFEST_REQUIRED');

      // Negative 4: malformed contentManifestSha256
      const badManifestPath = path.join(tmp, 'bad-manifest.json');
      fs.writeFileSync(badManifestPath, JSON.stringify({ ...pinnedLedger, contentManifestSha256: 'not-a-sha256' }, null, 2), 'utf8');
      const badManifestRes = runReleasePreflight({ cwd: tmp, acceptanceLedgerPath: badManifestPath, checkBuildArtifact: false });
      expect(badManifestRes.eligible).toBe(false);
      expect(badManifestRes.failureReasons.map((r: { code: string }) => r.code)).toContain('STABLE_CONTENT_MANIFEST_INVALID');

      // Negative 5: malformed JSON ledger
      const badJsonPath = path.join(tmp, 'bad.json');
      fs.writeFileSync(badJsonPath, '{broken', 'utf8');
      const badJsonRes = runReleasePreflight({ cwd: tmp, acceptanceLedgerPath: badJsonPath, checkBuildArtifact: false });
      expect(badJsonRes.eligible).toBe(false);
      expect(badJsonRes.failureReasons.map((r: { code: string }) => r.code)).toContain('STABLE_ACCEPTANCE_LEDGER_MALFORMED');

      // 2. Self-contained moved-repo drift check (works in a .git-less git archive export):
      // restore pinned ledger and advance BOTH source bytes and HEAD commit from candidateCommit.
      fs.writeFileSync(pinnedPath, JSON.stringify(pinnedLedger, null, 2), 'utf8');
      fs.writeFileSync(path.join(tmp, 'src', 'index.ts'), 'export const v = 1000;\n', 'utf8');
      git('add', '.');
      git('commit', '-m', 'moved-past-candidate');
      const movedRes = runReleasePreflight({ cwd: tmp, checkBuildArtifact: false });
      expect(movedRes.eligible).toBe(false);
      const movedCodes = movedRes.failureReasons.map((r: { code: string }) => r.code).sort();
      expect(movedCodes).toContain('SRC_TREE_HASH_MISMATCH');
      expect(movedCodes).toContain('STABLE_CANDIDATE_COMMIT_MISMATCH');
      expect(movedRes.reportSummary?.tarballSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
