import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeTarballManifestDigest, runReleasePreflight } from './release-preflight.mjs';

const name = 'hypersabmemory';
const registry = 'https://registry.npmjs.org';
const releasePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-preview\.(0|[1-9]\d*))?$/;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

export function releaseChannel(version, changelog, ref) {
  const match = typeof version === 'string' && releasePattern.exec(version);
  assert.ok(match && match[0] === version, 'expected a canonical stable or preview version');
  if (ref !== undefined) assert.equal(ref, 'v' + version, 'tag/package version mismatch');
  const headings = [...changelog.matchAll(/^## \[([^\]]+)\][ \t]+-[ \t]+\d{4}-\d{2}-\d{2}[ \t]*\r?$/gm)];
  assert.equal(headings[0]?.[1], version, 'top dated changelog release must match package version');
  assert.equal(headings.filter((heading) => heading[1] === version).length, 1, 'duplicate changelog release');
  return match[4] === undefined ? 'latest' : 'preview';
}

export function expectedReleaseEnvironment(tag) {
  if (tag === 'preview') return 'npm-preview';
  if (tag === 'latest') return 'npm-stable';
  throw new Error('unsupported release dist-tag: ' + String(tag));
}

export function validateReleaseEnvironment(tag, env = process.env) {
  const expected = expectedReleaseEnvironment(tag);
  assert.equal(env.RELEASE_ENVIRONMENT, expected, 'release environment mismatch for dist-tag ' + tag);
  assert.ok(!env.NODE_AUTH_TOKEN && !env.NPM_TOKEN, 'long-lived npm credentials are forbidden');
  return expected;
}

export function checkRegistry(metadata, candidate, published = false) {
  const tags = metadata?.['dist-tags'];
  const versions = metadata?.versions;
  assert.equal(metadata?.name, name, 'registry package identity mismatch');
  assert.ok(tags && versions && Object.hasOwn(versions, tags.latest), 'registry metadata is incomplete');
  assert.ok(releasePattern.test(tags.latest) && !tags.latest.includes('-'), 'registry latest must point to a stable version');
  if (published) {
    assert.equal(tags[candidate.tag], candidate.version, 'published distribution tag mismatch');
    assert.equal(versions[candidate.version]?.dist?.integrity, candidate.integrity, 'published integrity mismatch');
    if (candidate.tag === 'preview') assert.equal(tags.latest, candidate.latestBefore, 'preview changed latest');
    if (candidate.tag === 'latest') {
      if (candidate.latestBefore !== undefined) {
        assert.notEqual(candidate.version, candidate.latestBefore, 'latest did not advance');
      }
      if (candidate.previewBefore !== undefined) {
        assert.equal(tags.preview, candidate.previewBefore, 'stable publication modified preview dist-tag');
      }
    }
    return;
  }
  assert.ok(!Object.hasOwn(versions, candidate.version), 'version already published');
  if (candidate.tag === 'latest' && tags.preview !== undefined) {
    assert.ok(Object.hasOwn(versions, tags.preview), 'preview distribution tag points to a missing version');
  }
  const current = tags[candidate.tag];
  if (current === undefined) return;
  assert.ok(Object.hasOwn(versions, current), 'distribution tag points to a missing version');
  const from = releasePattern.exec(current);
  const to = releasePattern.exec(candidate.version);
  assert.ok(from && (from[4] === undefined) === (to[4] === undefined), 'distribution tag has an unexpected release channel');
  for (let i = 1; i <= (candidate.tag === 'preview' ? 4 : 3); i++) {
    if (BigInt(to[i]) > BigInt(from[i])) return;
    if (BigInt(to[i]) < BigInt(from[i])) break;
  }
  throw new Error('distribution tag would move backwards');
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

export const CANONICAL_PREPARE_RECEIPT = 'prepare.json';

function inspectTarball(file) {
  const bytes = readFileSync(file);
  const contentManifest = computeTarballManifestDigest(file);
  const sha256 = digest(bytes);
  return {
    artifactId: 'sha256:' + sha256,
    sha256,
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    contentManifestSha256: contentManifest.sha256,
    contentManifestVersion: contentManifest.version,
    contentManifestFormat: contentManifest.format
  };
}

export function receiptFilenameForMode(mode) {
  if (mode === 'prepare' || mode === 'prepare-from-artifact') {
    return CANONICAL_PREPARE_RECEIPT;
  }
  return mode + '.json';
}

async function registryMetadata() {
  const response = await fetch(registry + '/' + name, {
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
    headers: { 'cache-control': 'no-cache', pragma: 'no-cache' }
  });
  assert.ok(response.ok, 'npm registry metadata returned HTTP ' + response.status);
  return response.json();
}

export function buildNpmPublishArgs(tarball, tag, userConfig, globalConfig, dryRun = false) {
  assert.ok(typeof tarball === 'string' && tarball.length > 0, 'tarball path is required');
  assert.ok(tag === 'preview' || tag === 'latest', 'isolated npm publish only supports preview or latest dist-tag');
  assert.ok(typeof userConfig === 'string' && userConfig.length > 0, 'userconfig path is required');
  assert.ok(typeof globalConfig === 'string' && globalConfig.length > 0, 'globalconfig path is required');
  assert.notEqual(path.resolve(userConfig), path.resolve(globalConfig), 'userconfig and globalconfig must be distinct paths');
  return [
    'publish',
    tarball,
    ...(dryRun ? ['--dry-run'] : []),
    '--tag',
    tag,
    '--registry',
    registry,
    '--ignore-scripts',
    '--userconfig',
    userConfig,
    '--globalconfig',
    globalConfig
  ];
}

export function invokeNpm(args, options = {}) {
  const npmCli = process.env.npm_execpath;
  if (npmCli && npmCli.endsWith('.js')) {
    return spawnSync(process.execPath, [npmCli, ...args], options);
  }
  if (process.platform === 'win32') {
    return spawnSync('cmd.exe', ['/d', '/c', 'npm', ...args], options);
  }
  return spawnSync('npm', args, options);
}

export function isolatedNpmEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!/^npm_config_(userconfig|globalconfig)$/i.test(key)) {
      env[key] = value;
    }
  }
  return env;
}

export function runIsolatedNpmPublish(tarball, tag, { dryRun = false, cwd, captureOutput = false } = {}) {
  const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'hm-npm-publish-cfg-'));
  try {
    const userConfig = path.join(cfgDir, 'user.npmrc');
    const globalConfig = path.join(cfgDir, 'global.npmrc');
    writeFileSync(userConfig, '', 'utf8');
    writeFileSync(globalConfig, '', 'utf8');
    const args = buildNpmPublishArgs(path.resolve(tarball), tag, userConfig, globalConfig, dryRun);
    const result = invokeNpm(args, {
      cwd: cwd ?? cfgDir,
      env: isolatedNpmEnv(),
      encoding: 'utf8',
      stdio: captureOutput ? 'pipe' : 'inherit',
      timeout: 120_000
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      const stderrPreview = typeof result.stderr === 'string' && result.stderr.trim()
        ? ': ' + result.stderr.trim().slice(0, 400)
        : '';
      throw new Error('npm publish' + (dryRun ? ' --dry-run' : '') + ' exited with code ' + String(result.status) + stderrPreview);
    }
    return {
      args,
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? ''
    };
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
  }
}

export function validateScopedDeltaGitDiff(baselineCommit, candidateCommit, commit, allowed, runGit = git) {
  assert.match(String(baselineCommit ?? ''), /^[a-f0-9]{40}$/, 'scoped_delta requires baseline evaluatedCommit');
  assert.ok(Array.isArray(allowed) && allowed.length > 0, 'scoped_delta requires allowedChangedSrcPaths');
  runGit('merge-base', '--is-ancestor', baselineCommit, candidateCommit);
  const changed = runGit('diff', '--name-only', baselineCommit, commit, '--', 'src')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const allowedSet = new Set(allowed);
  for (const rel of changed) {
    assert.ok(allowedSet.has(rel), 'unapproved scoped_delta src change: ' + rel);
  }
}

function candidateIdentity(bindAcceptance = true) {
  const manifest = json('package.json');
  const lock = json('package-lock.json');
  assert.equal(manifest.name, name, 'unexpected package name');
  for (const entry of [lock, lock.packages?.['']]) {
    assert.equal(entry?.name, name, 'lockfile package name mismatch');
    assert.equal(entry.version, manifest.version, 'lockfile version mismatch');
  }
  assert.equal(manifest.publishConfig, undefined, 'publishConfig could override release policy');
  const version = manifest.version;
  const ref = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined;
  if (process.env.GITHUB_REF_TYPE === 'tag') assert.ok(ref, 'missing release tag');
  const tag = releaseChannel(version, readFileSync('CHANGELOG.md', 'utf8'), ref);
  const commit = git('rev-parse', 'HEAD');
  if (process.env.GITHUB_SHA) assert.equal(commit, process.env.GITHUB_SHA, 'runner SHA mismatch');
  const identity = { name, version, tag, commit };
  if (!bindAcceptance) return identity;
  assert.ok(tag === 'preview' || tag === 'latest', 'unsupported release channel');
  const ledgerPath = 'docs/acceptance/v' + version + '-acceptance.json';
  const ledger = json(ledgerPath);
  assert.match(ledger.candidateCommit, /^[a-f0-9]{40}$/);
  assert.match(ledger.tarballSha256, /^[a-f0-9]{64}$/, 'acceptance ledger must identify its evaluated tarball');
  git('merge-base', '--is-ancestor', ledger.candidateCommit, commit);
  git('diff', '--exit-code', ledger.candidateCommit, commit, '--', 'src');
  if (tag === 'preview' && ledger.acceptanceMode === 'scoped_delta') {
    validateScopedDeltaGitDiff(
      ledger.baselineAcceptance?.evaluatedCommit,
      ledger.candidateCommit,
      commit,
      ledger.scopedDelta?.allowedChangedSrcPaths
    );
  } else if (tag === 'latest') {
    assert.equal(ledger.profile, 'HyperSABMemory Stable Release', 'stable acceptance profile mismatch');
    assert.equal(ledger.releaseChannel, 'latest', 'stable acceptance channel mismatch');
    if (ledger.schemaVersion === 2) {
      assert.equal(ledger.previewBaseline?.verified, true, 'schemaVersion 2 stable ledger requires verified previewBaseline');
      assert.equal(ledger.previewBaseline?.npmDistTag, 'preview', 'previewBaseline npmDistTag must be preview');
      assert.match(String(ledger.previewBaseline?.commit ?? ''), /^[a-f0-9]{40}$/, 'previewBaseline commit must be 40-char SHA');
      git('merge-base', '--is-ancestor', ledger.previewBaseline.commit, commit);
      if (ledger.previewBaseline.srcChangedFromPreview === false) {
        git('diff', '--exit-code', ledger.previewBaseline.commit, commit, '--', 'src');
      }
    } else {
      assert.equal(ledger.historicalGate55Baseline?.historicalWaiverInherited, false, 'historical preview.1 waiver cannot be inherited by stable');
      assert.equal(ledger.historicalGate55Baseline?.reExecutedForStable, false, 'historical Gate 5.5 evidence cannot be marked re-executed for stable');
      validateScopedDeltaGitDiff(
        ledger.historicalGate55Baseline?.evaluatedCommit,
        ledger.candidateCommit,
        commit,
        ledger.historicalGate55Baseline?.changedSrcPathsFromBaseline
      );
    }
  }
  return {
    ...identity, ledgerSha256: digest(readFileSync(ledgerPath)),
    evaluatedCommit: ledger.candidateCommit, evaluatedTarballSha256: ledger.tarballSha256,
    ...(typeof ledger.tarballIntegrity === 'string'
      ? { evaluatedTarballIntegrity: ledger.tarballIntegrity }
      : {}),
    ...(typeof ledger.contentManifestSha256 === 'string'
      ? { evaluatedContentManifestSha256: ledger.contentManifestSha256 }
      : {}),
    ...(ledger.contentManifestVersion !== undefined
      ? { evaluatedContentManifestVersion: ledger.contentManifestVersion }
      : {})
  };
}

export function assertMatchesAcceptanceArtifact(hashes, identity) {
  assert.match(String(hashes?.sha256 ?? ''), /^[a-f0-9]{64}$/, 'invalid tarball sha256 digest');
  assert.match(String(hashes?.integrity ?? ''), /^sha512-[A-Za-z0-9+/=]+$/, 'invalid tarball sha512 integrity');
  assert.match(String(hashes?.contentManifestSha256 ?? ''), /^[a-f0-9]{64}$/, 'invalid contentManifestSha256 digest');

  // Strict canonical acceptance binding: raw SHA-256 and SHA-512 integrity must always match.
  // Never warn through a mismatch on legacy or modern ledgers.
  assert.equal(
    hashes.sha256,
    identity.evaluatedTarballSha256,
    'tarball SHA-256 does not match the evaluated acceptance ledger'
  );
  if (identity.evaluatedTarballIntegrity !== undefined) {
    assert.equal(
      hashes.integrity,
      identity.evaluatedTarballIntegrity,
      'tarball SHA-512 integrity does not match the evaluated acceptance ledger'
    );
  }
  if (identity.evaluatedContentManifestSha256 !== undefined) {
    assert.match(
      String(identity.evaluatedContentManifestSha256),
      /^[a-f0-9]{64}$/,
      'acceptance ledger contentManifestSha256 is invalid'
    );
    assert.equal(
      hashes.contentManifestSha256,
      identity.evaluatedContentManifestSha256,
      'packed content manifest does not match the evaluated acceptance ledger'
    );
  }
  if (identity.evaluatedContentManifestVersion !== undefined) {
    assert.equal(
      hashes.contentManifestVersion,
      identity.evaluatedContentManifestVersion,
      'packed content manifest version does not match the evaluated acceptance ledger'
    );
  }
}

export function verifyCandidateReceipt(directory, file, identity, sourceMode = 'prepare') {
  const receiptFile = receiptFilenameForMode(sourceMode);
  const receipt = json(path.join(directory, receiptFile));
  assert.equal(receipt.schemaVersion, 1);
  if (sourceMode === 'prepare' || sourceMode === 'prepare-from-artifact') {
    assert.ok(
      receipt.mode === 'prepare' || receipt.mode === 'prepare-from-artifact',
      'canonical prepare receipt mode mismatch: ' + String(receipt.mode)
    );
    assert.equal(receipt.preflight?.eligible, true, 'candidate has no passing preflight');
  } else {
    assert.equal(receipt.mode, sourceMode);
  }
  assert.equal(receipt.passed, true, 'candidate ' + sourceMode + ' did not pass');
  const hashes = inspectTarball(file);
  assertMatchesAcceptanceArtifact(hashes, identity);
  if (receipt.candidate?.artifactId !== undefined) {
    assert.equal(receipt.candidate.artifactId, hashes.artifactId, 'candidate artifactId mismatch');
  } else if (receipt.artifactId !== undefined) {
    assert.equal(receipt.artifactId, hashes.artifactId, 'receipt artifactId mismatch');
  }
  for (const [key, value] of Object.entries({ ...identity, ...hashes })) {
    assert.equal(receipt.candidate[key], value, 'candidate binding mismatch: ' + key);
  }
  return receipt.candidate;
}

function pack(directory, file, identity) {
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, 'run pack or prepare through npm run release:candidate');
  assert.equal(git('ls-files', '--others', '--ignored', '--exclude-standard', '--', 'src', 'scripts', 'docs'), '', 'ignored files in release inputs');
  execFileSync(process.execPath, ['scripts/build.mjs'], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000 });
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '', 'build modified committed-source inputs');
  const [packed] = JSON.parse(execFileSync(process.execPath, [
    npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', directory
  ], { encoding: 'utf8', timeout: 60_000 }));
  assert.equal(packed.name, name);
  assert.equal(packed.version, identity.version);
  const files = new Set(packed.files.map((entry) => entry.path));
  for (const required of ['package.json', 'dist/cli/index.js', 'dist/index.js', 'dist/index.d.ts', 'docs/AGENT_HANDOFF.md']) {
    assert.ok(files.has(required), 'required package file missing: ' + required);
  }
  const hashes = inspectTarball(file);
  assert.equal(hashes.integrity, packed.integrity, 'npm package integrity mismatch');
  return hashes;
}

async function main(mode, directory) {
  assert.ok(
    ['pack', 'prepare', 'prepare-from-artifact', 'publish-dry-run', 'verify', 'publish', 'published'].includes(mode) && directory,
    'usage: release-candidate.mjs pack|prepare|prepare-from-artifact|publish-dry-run|verify|publish|published DIRECTORY'
  );
  const receiptMode = (mode === 'prepare-from-artifact') ? 'prepare' : mode;
  const receiptFilename = receiptFilenameForMode(mode);
  const report = {
    schemaVersion: 1,
    mode: receiptMode,
    ...(mode === 'prepare-from-artifact' ? { preparationMode: 'prepare-from-artifact' } : {}),
    passed: false
  };
  mkdirSync(directory, { recursive: true });
  try {
    assert.equal(git('status', '--porcelain', '--untracked-files=all'), '', 'release checkout must be clean');
    const identity = candidateIdentity(mode !== 'pack');
    report.candidate = identity;
    const file = path.join(directory, name + '-' + identity.version + '.tgz');
    if (mode === 'pack') {
      const hashes = pack(directory, file, identity);
      report.artifactId = hashes.artifactId;
      Object.assign(report.candidate, hashes);
    } else if (mode === 'prepare-from-artifact') {
      // Strictly bind an already-packed canonical artifact (never repack locally).
      report.preflight = runReleasePreflight();
      assert.equal(report.preflight.eligible, true, 'release preflight denied publication');
      const metadata = await registryMetadata();
      checkRegistry(metadata, identity);
      const hashes = inspectTarball(file);
      assertMatchesAcceptanceArtifact(hashes, identity);
      if (process.env.EXPECTED_ARTIFACT_ID) {
        assert.equal(hashes.artifactId, process.env.EXPECTED_ARTIFACT_ID, 'artifactId does not match EXPECTED_ARTIFACT_ID');
      }
      report.artifactId = hashes.artifactId;
      Object.assign(report.candidate, hashes, {
        artifactSource: 'canonical-prebuilt',
        latestBefore: metadata['dist-tags'].latest,
        ...(metadata['dist-tags'].preview !== undefined ? { previewBefore: metadata['dist-tags'].preview } : {})
      });
    } else if (mode === 'prepare') {
      report.preflight = runReleasePreflight();
      assert.equal(report.preflight.eligible, true, 'release preflight denied publication');
      const metadata = await registryMetadata();
      checkRegistry(metadata, identity);
      const hashes = pack(directory, file, identity);
      report.artifactId = hashes.artifactId;
      Object.assign(report.candidate, hashes, {
        artifactSource: 'canonical-ubuntu-pack',
        latestBefore: metadata['dist-tags'].latest,
        ...(metadata['dist-tags'].preview !== undefined ? { previewBefore: metadata['dist-tags'].preview } : {})
      });
      assertMatchesAcceptanceArtifact(hashes, identity);
    } else if (mode === 'publish-dry-run') {
      report.candidate = verifyCandidateReceipt(directory, file, identity, 'prepare');
      report.artifactId = report.candidate.artifactId;
      report.dryRun = true;
      runIsolatedNpmPublish(file, report.candidate.tag, { dryRun: true });
    } else if (mode === 'publish') {
      assert.equal(process.env.GITHUB_REF_TYPE, 'tag', 'publication requires a release tag');
      report.candidate = verifyCandidateReceipt(directory, file, identity, 'verify');
      report.artifactId = report.candidate.artifactId;
      validateReleaseEnvironment(report.candidate.tag);
      assert.ok(process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'GitHub OIDC is unavailable');
      report.dryRun = false;
      runIsolatedNpmPublish(file, report.candidate.tag, { dryRun: false });
    } else {
      assert.equal(process.env.GITHUB_REF_TYPE, 'tag', 'publication requires a release tag');
      if (mode === 'verify') {
        validateReleaseEnvironment(identity.tag);
      }
      report.candidate = verifyCandidateReceipt(directory, file, identity, 'prepare');
      report.artifactId = report.candidate.artifactId;
      const metadata = await registryMetadata();
      checkRegistry(metadata, report.candidate, mode === 'published');
      if (mode === 'verify') {
        assert.equal(metadata['dist-tags'].latest, report.candidate.latestBefore, 'latest changed after candidate preparation');
        if (report.candidate.previewBefore !== undefined) {
          assert.equal(metadata['dist-tags'].preview, report.candidate.previewBefore, 'preview changed after candidate preparation');
        }
        assert.ok(process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'GitHub OIDC is unavailable');
        writeFileSync(
          process.env.GITHUB_OUTPUT,
          'tarball=' + file + '\ntag=' + identity.tag + '\nenvironment=' + expectedReleaseEnvironment(identity.tag) + '\nartifact_id=' + report.candidate.artifactId + '\n',
          { flag: 'a' }
        );
      }
    }
    report.passed = true;
  } catch (error) {
    report.error = error.message;
    process.exitCode = 1;
  } finally {
    const output = JSON.stringify(report, null, 2) + '\n';
    writeFileSync(path.join(directory, receiptFilename), output);
    process.stdout.write(output);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv[2], process.argv[3]);
}
