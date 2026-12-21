import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  assertMatchesAcceptanceArtifact,
  buildNpmPublishArgs,
  CANONICAL_PREPARE_RECEIPT,
  checkRegistry,
  expectedReleaseEnvironment,
  invokeNpm,
  isolatedNpmEnv,
  receiptFilenameForMode,
  releaseChannel,
  runIsolatedNpmPublish,
  validateReleaseEnvironment,
  validateScopedDeltaGitDiff,
  verifyCandidateReceipt
} from '../scripts/release-candidate.mjs';
import { createHash } from 'node:crypto';
import { computeTarballManifestDigest } from '../scripts/release-preflight.mjs';

const preview = { version: '1.5.0-preview.1', tag: 'preview', latestBefore: '1.4.1', integrity: 'sha512-candidate' };
const metadata = () => ({
  name: 'hypersabmemory',
  versions: { '1.4.1': {} } as Record<string, { dist?: { integrity: string } }>,
  'dist-tags': { latest: '1.4.1' } as Record<string, string>
});
const changelog = (version: string) => '# Changelog\n## [Unreleased]\n\n## [' + version + '] - 2026-11-26\r\n';

describe('release candidate policy', () => {
  it('derives channels from the full version and requires the current changelog and exact tag', () => {
    expect(releaseChannel(preview.version, changelog(preview.version), 'v' + preview.version)).toBe('preview');
    expect(releaseChannel('1.5.0', changelog('1.5.0'))).toBe('latest');
    expect(() => releaseChannel(preview.version, changelog('1.4.1'))).toThrow('changelog');
    expect(() => releaseChannel(preview.version, changelog(preview.version).repeat(2))).toThrow('duplicate');
    expect(() => releaseChannel(preview.version, changelog(preview.version), 'v1.5.0')).toThrow('tag');
  });

  it.each(['01.5.0', '1.5.0-preview.01', '1.5.0-rc.1', '1.5.0+local', ' 1.5.0', '1.5.0\n'])('rejects %j', (version) => {
    expect(() => releaseChannel(version, changelog(version))).toThrow('canonical');
  });

  it('rejects incomplete metadata, duplicates and decreasing tag versions', () => {
    const data = metadata();
    expect(() => checkRegistry(data, preview)).not.toThrow();
    expect(() => checkRegistry({ name: 'hypersabmemory' }, preview)).toThrow('incomplete');
    data.versions[preview.version] = {};
    expect(() => checkRegistry(data, preview)).toThrow('already published');
    delete data.versions[preview.version];
    data.versions['1.5.0-preview.10'] = {};
    data['dist-tags'].preview = '1.5.0-preview.10';
    expect(() => checkRegistry(data, preview)).toThrow('backwards');
    expect(() => checkRegistry(data, { version: '1.4.0', tag: 'latest' })).toThrow('backwards');
  });

  it('requires registry bytes and the intended tag while preserving latest and preview', () => {
    const data = metadata();
    data.versions[preview.version] = { dist: { integrity: preview.integrity } };
    expect(() => checkRegistry(data, preview, true)).toThrow('tag mismatch');
    data['dist-tags'].preview = preview.version;
    expect(() => checkRegistry(data, { ...preview, integrity: 'other' }, true)).toThrow('integrity');
    expect(() => checkRegistry(data, preview, true)).not.toThrow();
    data.versions['1.4.2'] = {};
    data['dist-tags'].latest = '1.4.2';
    expect(() => checkRegistry(data, preview, true)).toThrow('changed latest');

    // Stable publication advances latest to 1.5.0 while preserving preview at 1.5.0-preview.3
    const preStable = metadata();
    preStable.versions['1.5.0-preview.3'] = { dist: { integrity: 'sha512-p3' } };
    preStable['dist-tags'].preview = '1.5.0-preview.3';
    const stable = {
      version: '1.5.0',
      tag: 'latest',
      latestBefore: '1.4.1',
      previewBefore: '1.5.0-preview.3',
      integrity: 'sha512-stable'
    };
    expect(() => checkRegistry(preStable, stable, false)).not.toThrow();
    expect(() => checkRegistry(preStable, { ...stable, version: '1.4.1' }, false)).toThrow('already published');
    expect(() => checkRegistry(preStable, { ...stable, version: '1.4.0' }, false)).toThrow('backwards');

    const postStable = metadata();
    postStable.versions['1.5.0-preview.3'] = { dist: { integrity: 'sha512-p3' } };
    postStable.versions['1.5.0'] = { dist: { integrity: 'sha512-stable' } };
    postStable['dist-tags'].latest = '1.5.0';
    postStable['dist-tags'].preview = '1.5.0-preview.3';
    expect(() => checkRegistry(postStable, stable, true)).not.toThrow();

    postStable['dist-tags'].preview = '1.5.0';
    expect(() => checkRegistry(postStable, stable, true)).toThrow('modified preview');
  });

  it('enforces OIDC environment parity and rejects legacy tokens', () => {
    expect(expectedReleaseEnvironment('preview')).toBe('npm-preview');
    expect(expectedReleaseEnvironment('latest')).toBe('npm-stable');
    expect(() => expectedReleaseEnvironment('next')).toThrow('unsupported release dist-tag');

    expect(validateReleaseEnvironment('preview', { RELEASE_ENVIRONMENT: 'npm-preview' })).toBe('npm-preview');
    expect(validateReleaseEnvironment('latest', { RELEASE_ENVIRONMENT: 'npm-stable' })).toBe('npm-stable');
    expect(() => validateReleaseEnvironment('latest', { RELEASE_ENVIRONMENT: 'npm-preview' })).toThrow('environment mismatch');
    expect(() => validateReleaseEnvironment('preview', { RELEASE_ENVIRONMENT: 'npm-stable' })).toThrow('environment mismatch');
    expect(() => validateReleaseEnvironment('latest', {})).toThrow('environment mismatch');
    expect(() =>
      validateReleaseEnvironment('latest', { RELEASE_ENVIRONMENT: 'npm-stable', NODE_AUTH_TOKEN: 'legacy-token' })
    ).toThrow('forbidden');
    expect(() =>
      validateReleaseEnvironment('preview', { RELEASE_ENVIRONMENT: 'npm-preview', NPM_TOKEN: 'legacy-token' })
    ).toThrow('forbidden');
  });

  it('rejects unapproved src changes in scoped_delta candidate validation', () => {
    const base = 'a'.repeat(40);
    const cand = 'b'.repeat(40);
    const allowed = ['src/cli/index.ts'];
    const mockGit = (...args: string[]) => (args[0] === 'diff' ? 'src/cli/index.ts\nsrc/memory/hybridSearch.ts\n' : '');
    expect(() => validateScopedDeltaGitDiff(base, cand, cand, allowed, mockGit)).toThrow('unapproved scoped_delta src change: src/memory/hybridSearch.ts');
    expect(() =>
      validateScopedDeltaGitDiff(base, cand, cand, allowed, (...args: string[]) => (args[0] === 'diff' ? 'src/cli/index.ts\n' : ''))
    ).not.toThrow();
  });

  it('constructs equivalent isolated npm publish arguments for preview and latest while rejecting invalid tags or shared config paths', () => {
    expect(() => buildNpmPublishArgs('/tmp/pkg.tgz', 'preview', '/tmp/same.npmrc', '/tmp/same.npmrc', true)).toThrow('distinct paths');
    expect(() => buildNpmPublishArgs('/tmp/pkg.tgz', 'next', '/tmp/user.npmrc', '/tmp/global.npmrc', false)).toThrow('preview or latest');
    const stableDryArgs = buildNpmPublishArgs('/tmp/pkg.tgz', 'latest', '/tmp/user.npmrc', '/tmp/global.npmrc', true);
    const stableLiveArgs = buildNpmPublishArgs('/tmp/pkg.tgz', 'latest', '/tmp/user.npmrc', '/tmp/global.npmrc', false);
    expect(stableDryArgs).toContain('--tag');
    expect(stableDryArgs).toContain('latest');
    expect(stableLiveArgs).toEqual(stableDryArgs.filter((arg) => arg !== '--dry-run'));
    const dryArgs = buildNpmPublishArgs('/tmp/pkg.tgz', 'preview', '/tmp/user.npmrc', '/tmp/global.npmrc', true);
    const liveArgs = buildNpmPublishArgs('/tmp/pkg.tgz', 'preview', '/tmp/user.npmrc', '/tmp/global.npmrc', false);
    expect(dryArgs).toEqual([
      'publish',
      '/tmp/pkg.tgz',
      '--dry-run',
      '--tag',
      'preview',
      '--registry',
      'https://registry.npmjs.org',
      '--ignore-scripts',
      '--userconfig',
      '/tmp/user.npmrc',
      '--globalconfig',
      '/tmp/global.npmrc'
    ]);
    expect(liveArgs).toEqual(dryArgs.filter((arg) => arg !== '--dry-run'));
  });

  it('exercises npm publish --dry-run with distinct empty temp configs and detects shared-config double-loading', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-npm-dryrun-test-'));
    try {
      const pkgDir = path.join(tmpDir, 'pkg');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'hm-dryrun-probe', version: '0.0.1-preview.1' }), 'utf8');
      const packed = invokeNpm(['pack', '--ignore-scripts', '--pack-destination', tmpDir], {
        cwd: pkgDir,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 30_000
      });
      expect(packed.status).toBe(0);
      const tgz = path.join(tmpDir, 'hm-dryrun-probe-0.0.1-preview.1.tgz');
      const sharedCfg = path.join(tmpDir, 'shared.npmrc');
      fs.writeFileSync(sharedCfg, '', 'utf8');

      const sharedRes = invokeNpm([
        'publish',
        tgz,
        '--dry-run',
        '--tag',
        'preview',
        '--registry',
        'https://registry.npmjs.org',
        '--ignore-scripts',
        '--userconfig',
        sharedCfg,
        '--globalconfig',
        sharedCfg
      ], {
        cwd: tmpDir,
        env: isolatedNpmEnv(),
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 30_000
      });
      expect(sharedRes.status).not.toBe(0);
      expect(sharedRes.stderr + sharedRes.stdout).toContain('double-loading config');

      const distinctRes = runIsolatedNpmPublish(tgz, 'preview', {
        dryRun: true,
        cwd: tmpDir,
        captureOutput: true
      });
      expect(distinctRes.status).toBe(0);
      expect(distinctRes.stderr + distinctRes.stdout).toContain('Publishing to https://registry.npmjs.org/ with tag preview');

      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'hm-dryrun-probe', version: '1.5.0' }), 'utf8');
      const stablePacked = invokeNpm(['pack', '--ignore-scripts', '--pack-destination', tmpDir], {
        cwd: pkgDir,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 30_000
      });
      expect(stablePacked.status).toBe(0);
      const stableTgz = path.join(tmpDir, 'hm-dryrun-probe-1.5.0.tgz');
      const stableDryRes = runIsolatedNpmPublish(stableTgz, 'latest', {
        dryRun: true,
        cwd: tmpDir,
        captureOutput: true
      });
      expect(stableDryRes.status).toBe(0);
      expect(stableDryRes.stderr + stableDryRes.stdout).toContain('Publishing to https://registry.npmjs.org/ with tag latest');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('strictly enforces canonical tarball SHA-256, SHA-512 integrity, manifest version/digest, and legacy mismatch rejection', () => {
    const validHashes = {
      sha256: '1'.repeat(64),
      integrity: 'sha512-' + Buffer.from('canonical-bytes').toString('base64'),
      contentManifestSha256: '2'.repeat(64),
      contentManifestVersion: 2
    };
    const fullIdentity = {
      evaluatedTarballSha256: validHashes.sha256,
      evaluatedTarballIntegrity: validHashes.integrity,
      evaluatedContentManifestSha256: validHashes.contentManifestSha256,
      evaluatedContentManifestVersion: 2
    };

    // Exact canonical match passes
    expect(() => assertMatchesAcceptanceArtifact(validHashes, fullIdentity)).not.toThrow();

    // Legacy ledger (no manifest) passes ONLY on exact raw SHA-256 equality
    expect(() =>
      assertMatchesAcceptanceArtifact(validHashes, { evaluatedTarballSha256: validHashes.sha256 })
    ).not.toThrow();

    // Legacy mismatch MUST throw (never warn through)
    expect(() =>
      assertMatchesAcceptanceArtifact(validHashes, { evaluatedTarballSha256: '9'.repeat(64) })
    ).toThrow(/SHA-256/);

    // Swapped tarball (matching manifest, different raw SHA-256) MUST throw
    expect(() =>
      assertMatchesAcceptanceArtifact({ ...validHashes, sha256: '3'.repeat(64) }, fullIdentity)
    ).toThrow(/SHA-256/);

    // Wrong SHA-512 integrity MUST throw
    expect(() =>
      assertMatchesAcceptanceArtifact(
        { ...validHashes, integrity: 'sha512-' + Buffer.from('tampered').toString('base64') },
        fullIdentity
      )
    ).toThrow(/SHA-512 integrity/);

    // Invalid or absent manifest digest MUST throw
    expect(() =>
      assertMatchesAcceptanceArtifact({ ...validHashes, contentManifestSha256: '' }, fullIdentity)
    ).toThrow(/contentManifestSha256/);
    expect(() =>
      assertMatchesAcceptanceArtifact(validHashes, { ...fullIdentity, evaluatedContentManifestSha256: 'bad' })
    ).toThrow(/invalid/);
    expect(() =>
      assertMatchesAcceptanceArtifact(validHashes, { ...fullIdentity, evaluatedContentManifestSha256: '4'.repeat(64) })
    ).toThrow(/manifest/);

    // Manifest version mismatch MUST throw
    expect(() =>
      assertMatchesAcceptanceArtifact(validHashes, { ...fullIdentity, evaluatedContentManifestVersion: 1 })
    ).toThrow(/version/);
  });

  it('verifies canonical prepare.json receipt across prepare-from-artifact and downstream verify/publish/published selection', () => {
    expect(receiptFilenameForMode('prepare')).toBe(CANONICAL_PREPARE_RECEIPT);
    expect(receiptFilenameForMode('prepare-from-artifact')).toBe(CANONICAL_PREPARE_RECEIPT);
    expect(receiptFilenameForMode('verify')).toBe('verify.json');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-artifact-receipt-'));
    try {
      const pkgDir = path.join(tmp, 'pkg');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'hypersabmemory', version: '1.7.0' }), 'utf8');
      const packed = invokeNpm(['pack', '--ignore-scripts', '--pack-destination', tmp], {
        cwd: pkgDir,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 30_000
      });
      expect(packed.status).toBe(0);
      const tgz = path.join(tmp, 'hypersabmemory-1.7.0.tgz');
      const raw = fs.readFileSync(tgz);
      const sha256 = createHash('sha256').update(raw).digest('hex');
      const artifactId = 'sha256:' + sha256;
      const integrity = 'sha512-' + createHash('sha512').update(raw).digest('base64');
      const manifest = computeTarballManifestDigest(tgz);
      const identity = {
        name: 'hypersabmemory',
        version: '1.7.0',
        tag: 'latest',
        commit: 'a'.repeat(40),
        evaluatedCommit: 'a'.repeat(40),
        evaluatedTarballSha256: sha256,
        evaluatedTarballIntegrity: integrity,
        evaluatedContentManifestSha256: manifest.sha256,
        evaluatedContentManifestVersion: manifest.version
      };
      const receipt = {
        schemaVersion: 1,
        mode: 'prepare',
        preparationMode: 'prepare-from-artifact',
        artifactId,
        passed: true,
        preflight: { eligible: true },
        candidate: {
          ...identity,
          artifactId,
          artifactSource: 'canonical-prebuilt',
          sha256,
          integrity,
          contentManifestSha256: manifest.sha256,
          contentManifestVersion: manifest.version,
          contentManifestFormat: manifest.format
        }
      };
      // Downstream verify/publish-dry-run/published ALL read canonical prepare.json!
      const receiptPath = path.join(tmp, CANONICAL_PREPARE_RECEIPT);
      fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');
      const verified = verifyCandidateReceipt(tmp, tgz, identity, 'prepare');
      expect(verified.sha256).toBe(sha256);
      expect(verified.artifactId).toBe(artifactId);

      // Mismatched artifactId MUST fail verification
      fs.writeFileSync(
        receiptPath,
        JSON.stringify({ ...receipt, artifactId: 'sha256:' + '0'.repeat(64), candidate: { ...receipt.candidate, artifactId: 'sha256:' + '0'.repeat(64) } }, null, 2),
        'utf8'
      );
      expect(() => verifyCandidateReceipt(tmp, tgz, identity, 'prepare')).toThrow(/artifactId/);

      // Tampering with a single byte in the tarball must fail receipt verification
      fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');
      const tampered = path.join(tmp, 'tampered.tgz');
      const mutated = Buffer.from(raw);
      mutated[mutated.length - 1] ^= 0xff;
      fs.writeFileSync(tampered, mutated);
      expect(() => verifyCandidateReceipt(tmp, tampered, identity, 'prepare')).toThrow();

      // Failing preflight in canonical prepare receipt must fail verification
      fs.writeFileSync(
        receiptPath,
        JSON.stringify({ ...receipt, preflight: { eligible: false } }, null, 2),
        'utf8'
      );
      expect(() => verifyCandidateReceipt(tmp, tgz, identity, 'prepare')).toThrow(/passing preflight/);

      // Release workflow consumes canonical npm-candidate and supports prepare-from-artifact without repacking in tag jobs
      const workflow = fs.readFileSync(path.resolve(process.cwd(), '.github', 'workflows', 'release.yml'), 'utf8');
      expect(workflow).toContain('prepare-from-artifact');
      expect(workflow).toContain('RELEASE_ARTIFACT_ID');
      expect(workflow).toContain('expected_artifact_id');
      const previewJob = workflow.split('publish-preview:')[1]?.split('publish-stable:')[0] ?? '';
      const stableJob = workflow.split('publish-stable:')[1]?.split('smoke-published:')[0] ?? '';
      expect(previewJob).not.toContain('npm pack');
      expect(stableJob).not.toContain('npm pack');
      expect(previewJob).toContain('download-artifact@v4');
      expect(stableJob).toContain('download-artifact@v4');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
