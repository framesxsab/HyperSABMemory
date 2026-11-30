import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ts from 'typescript';
import { createRequire } from 'node:module';

const scratch = path.resolve('scratch/adaptive');
const outputPath = path.join(scratch, 'results.json');
const tarball = path.join(scratch, 'hypersabmemory-1.5.0.tgz');
const sha256 = createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
assert.equal(sha256, '02e0509dbfc022adf06d2ae2c7c9326ffb8cc40ddf201fa9b573171e15b20de0');
const baseline = path.join(scratch, 'published/node_modules/hypersabmemory/dist/cli/index.js');
const candidate = path.resolve('dist/cli/index.js');
const pathe = ['README.md', 'package.json', 'build.config.ts', 'src/index.ts', 'src/_path.ts',
  'src/utils.ts', 'test/index.spec.ts', 'test/utils.spec.ts'];
const packaging = ['README.rst', 'pyproject.toml', 'docs/specifiers.rst', 'docs/version.rst',
  'src/packaging/specifiers.py', 'tests/test_specifiers.py', 'src/packaging/version.py', 'tests/test_version.py'];
const cases = [
  { id: 'debug-alias-cycle', repo: 'pathe', focus: 'debug utils alias defect and test regression',
    wanted: ['src/utils.ts', 'test/utils.spec.ts'], scenario: 'Reproduce cyclic alias normalization producing a self-alias despite the documented guarantee.' },
  { id: 'resume-version-work', repo: 'packaging', focus: 'resume version implementation and regression test',
    wanted: ['src/packaging/version.py', 'tests/test_version.py'], change: 'src/packaging/version.py',
    scenario: 'Finish a partially implemented version formatting helper and run the normalization suite.' },
  { id: 'review-build-config', repo: 'pathe', focus: 'review build config',
    wanted: ['build.config.ts', 'package.json'], change: 'build.config.ts',
    scenario: 'Review the draft removal of a build entry that is still in the package exports.' },
  { id: 'recover-failed-approach', repo: 'pathe', focus: 'review utils alias regression test',
    wanted: ['src/utils.ts', 'test/utils.spec.ts'], experience: true,
    scenario: 'Recover a reported failed raw-prefix approach and locate the separator regression.' },
  { id: 'reject-stale-doc', repo: 'packaging', focus: 'review architecture assumption in docs version',
    wanted: ['docs/version.rst'], change: 'docs/version.rst',
    scenario: 'Detect that a previously captured version documentation source was rewritten.' }
];

async function connect(cli, cwd) {
  const client = new Client({ name: 'adaptive-workflow-probe', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], cwd, stderr: 'pipe' }));
  return client;
}

async function call(client, tool, args = {}) {
  const start = performance.now();
  const response = await client.callTool({ name: 'hypersabmemory_' + tool, arguments: args });
  const ms = performance.now() - start;
  assert.ok(!response.isError, JSON.stringify(response));
  return { body: response.structuredContent, ms, bytes: Buffer.byteLength(response.content[0].text, 'utf8') };
}

function storage(dir) {
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir, { withFileTypes: true }).reduce((total, item) => {
    const file = path.join(dir, item.name);
    return total + (item.isDirectory() ? storage(file) : fs.statSync(file).size);
  }, 0);
}

function runCheck(item, cwd) {
  if (item.repo === 'packaging') {
    if (item.change === 'docs/version.rst') return 'Same-length rewrite was applied to captured bytes';
    const options = { cwd, encoding: 'utf8', env: {
      ...process.env, PYTHONPATH: [path.join(cwd, 'src'), path.join(scratch, 'python-deps')].join(path.delimiter),
      PYTHONDONTWRITEBYTECODE: '1'
    } };
    const check = (expected) => execFileSync('python', ['-c',
      "from packaging.version import normalized_version_text; assert normalized_version_text('v1.0RC1') == '" + expected + "'"], options);
    check('v1.0RC1');
    const file = path.join(cwd, item.change);
    const draft = fs.readFileSync(file, 'utf8').replace('return value  # pending normalization', 'return str(Version(value))');
    fs.writeFileSync(file, draft);
    check('1.0rc1');
    const output = execFileSync('python', ['-m', 'pytest', '-q', 'tests/test_version.py'], options);
    return 'Finished normalization in the disposable draft; ' + output.trim().split(/\r?\n/).at(-1);
  }
  const outputDir = fs.mkdtempSync(path.join(scratch, 'compiled-'));
  fs.writeFileSync(path.join(outputDir, 'package.json'), '{"type":"commonjs"}');
  for (const file of fs.readdirSync(path.join(cwd, 'src')).filter(name => name.endsWith('.ts'))) {
    const input = fs.readFileSync(path.join(cwd, 'src', file), 'utf8');
    const output = ts.transpileModule(input, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    fs.writeFileSync(path.join(outputDir, file.replace(/\.ts$/, '.js')), output);
  }
  const { resolveAlias, normalizeAliases } = createRequire(import.meta.url)(path.join(outputDir, 'utils.js'));
  if (item.experience) {
    assert.equal(resolveAlias('~assets2/pic.jpg', { '~assets': '/src/assets' }), '~assets2/pic.jpg');
    return 'Raw startsWith would match; real separator guard leaves the unrelated path unchanged';
  }
  if (item.id === 'review-build-config') {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    const config = fs.readFileSync(path.join(cwd, 'build.config.ts'), 'utf8');
    assert.ok(pkg.exports['./utils']);
    assert.ok(!config.includes('src/utils'));
    assert.ok(fs.readFileSync(path.join(cwd, 'test/utils.spec.ts'), 'utf8').includes('../src/utils'));
    return 'Package exports and existing utility tests still depend on the removed build entry';
  }
  assert.equal(resolveAlias('~assets', { '~assets': '/src/assets' }), '/src/assets');
  assert.equal(normalizeAliases({ a: 'b', b: 'a' }).a, 'a');
  return 'Cyclic alias becomes a self-alias; exact ordinary alias expands (earlier defect hypothesis rejected)';
}

const results = [];
for (const item of cases) {
  const cwd = path.join(scratch, item.repo);
  const pinned = { pathe: 'bc7477a01f0bd60ada017add8142c9f9d69ccdc5', packaging: 'd8e3b31b734926ebbcaff654279f6855a73e052f' }[item.repo];
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim(), pinned);
  const seed = await connect(baseline, cwd);
  let taskId;
  let experiencePath;
  try {
    const created = await call(seed, 'task_create', {
      goal: item.scenario, sourceRefs: item.repo === 'pathe' ? pathe : packaging,
      constraints: ['Keep existing behavior outside the scoped question'],
      acceptanceCriteria: ['Confirm from current source and run the relevant check'],
      nextAction: item.experience ? 'Recover prior attempt before opening the test'
        : item.id === 'resume-version-work' ? 'Use the current Version parser to finish draft normalization'
        : 'Inspect the most relevant references'
    });
    taskId = created.body.taskId;
    if (item.experience) {
      const { body: claim } = await call(seed, 'task_claim', { taskId, agentId: 'replay' });
      experiencePath = '.hypersabmemory/experience/' + taskId + '.json';
      fs.mkdirSync(path.dirname(path.join(cwd, experiencePath)), { recursive: true });
      fs.writeFileSync(path.join(cwd, experiencePath), JSON.stringify({
        version: 1, intent: 'Resolve alias prefixes', approach: 'Treat any raw prefix match as an alias',
        outcome: 'Reported false match on a different alias', applicability: 'Aliases sharing a prefix',
        nextAction: 'Keep separator boundary check', sourcePaths: ['src/utils.ts']
      }));
      const ownership = { taskId, agentId: 'replay', leaseGeneration: claim.leaseGeneration };
      const { body: saved } = await call(seed, 'task_checkpoint', {
        ...ownership, expectedRevision: claim.revision, evidencePaths: [experiencePath], blockers: ['Prior approach produced a false alias match']
      });
      await call(seed, 'task_checkpoint', { ...ownership, expectedRevision: saved.revision, checks: ['Existing check list replaced by published writer'] });
    }
  } finally {
    await seed.close();
  }
  let original;
  if (item.change) {
    original = fs.readFileSync(path.join(cwd, item.change));
    const modified = Buffer.from(original);
    modified[0] = modified[0] === 32 ? 9 : 32;
    if (item.id === 'resume-version-work') {
      fs.appendFileSync(path.join(cwd, item.change), '\n\ndef normalized_version_text(value: str) -> str:\n    return value  # pending normalization\n');
    } else if (item.id === 'review-build-config') {
      fs.writeFileSync(path.join(cwd, item.change), original.toString('utf8').replace('"./src/utils.ts"', ''));
      assert.notDeepEqual(fs.readFileSync(path.join(cwd, item.change)), original);
    } else {
      fs.writeFileSync(path.join(cwd, item.change), modified);
    }
  }
  try {
    const before = storage(path.join(cwd, '.hypersabmemory'));
    const arms = {};
    for (const [arm, cli] of (results.length % 2
      ? [['adaptive', candidate], ['stable', baseline]] : [['stable', baseline], ['adaptive', candidate]])) {
      const client = await connect(cli, cwd);
      try {
        const args = arm === 'adaptive' ? { taskId, adaptive: true, focus: item.focus } : { taskId, compact: true };
        const [cold, ...warm] = await (async () => {
          const samples = [];
          for (let i = 0; i < 6; i++) samples.push(await call(client, 'task_context', args));
          return samples;
        })();
        const sources = cold.body.sources;
        assert.ok(Array.isArray(sources), JSON.stringify(cold.body));
        assert.deepEqual(warm[0].body, cold.body);
        // Same four-reference reading budget in both arms.
        const first = sources.slice(0, 4);
        const found = first.filter(source => item.wanted.includes(source.path));
        const missing = item.wanted.filter(wanted => !found.some(source => source.path === wanted));
        const extraReads = missing.length + Number(Boolean(item.experience) && cold.body.experience?.status !== 'current');
        const old = sources.find(source => source.path === item.change);
        const status = old?.freshness ?? old?.status;
        if (arm === 'adaptive') {
          assert.ok(cold.body.adaptive);
          assert.ok(cold.bytes <= 3000);
          if (item.change) {
            assert.equal(status, 'modified');
            assert.ok(old.reasons.includes('tracked_change'));
          }
          if (item.experience) assert.equal(cold.body.experience.status, 'current');
          const stock = await call(client, 'task_context', { taskId, compact: true });
          arms.candidateDefault = stock.body;
        }
        arms[arm] = { coldMs: cold.ms, warmMs: warm.map(row => row.ms), bytes: cold.bytes,
          found: found.map(source => source.path), otherFirstPaths: first.filter(source => !found.includes(source)).map(source => source.path),
          missing, extraReads, status, response: cold.body };
      } finally {
        await client.close();
      }
    }
    assert.deepEqual(arms.candidateDefault, arms.stable.response);
    delete arms.candidateDefault;
    const probe = runCheck(item, cwd);
    results.push({ ...item, pinned, arms, probe, retrievalStorageDeltaBytes: storage(path.join(cwd, '.hypersabmemory')) - before,
      experienceFileBytes: experiencePath ? fs.statSync(path.join(cwd, experiencePath)).size : 0 });
    fs.writeFileSync(outputPath, JSON.stringify({ sha256, node: process.version, results }, null, 2));
  } finally {
    if (original) fs.writeFileSync(path.join(cwd, item.change), original);
  }
}
console.log(JSON.stringify(results.map(({ id, arms, probe }) => ({ id, probe,
  stable: [arms.stable.bytes, arms.stable.found.length, arms.stable.extraReads],
  adaptive: [arms.adaptive.bytes, arms.adaptive.found.length, arms.adaptive.extraReads] })), null, 2));
