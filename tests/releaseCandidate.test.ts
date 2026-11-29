import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildNpmPublishArgs,
  checkRegistry,
  expectedReleaseEnvironment,
  invokeNpm,
  isolatedNpmEnv,
  releaseChannel,
  runIsolatedNpmPublish,
  validateReleaseEnvironment,
  validateScopedDeltaGitDiff
} from '../scripts/release-candidate.mjs';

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
});
