import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TaskLedger } from '../dist/memory/taskLedger.js';
import { gitStatusExecutable } from '../dist/harness/gitWorktree.js';
import { experienceSourceFingerprint } from '../dist/harness/adaptiveTaskContext.js';

const root = process.cwd();
const scratch = path.resolve('scratch/adaptive');
const output = fs.mkdtempSync(path.join(scratch, 'readiness/run-'));
const accepted = 'd305ef5c8728cc3cd4bf7f4760c08de7051d8be2';
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const tarballHash = sha256(path.join(scratch, 'hypersabmemory-1.5.0.tgz'));
assert.equal(tarballHash, '02e0509dbfc022adf06d2ae2c7c9326ffb8cc40ddf201fa9b573171e15b20de0');
const preservedReplayHash = sha256(path.join(scratch, 'results.json'));
const published = path.join(scratch, 'published/node_modules/hypersabmemory/dist/cli/index.js');
const candidate = path.resolve('dist/cli/index.js');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const cases = [
  ['Pathe glob semantics', 'pathe', 'review glob matching tests', ['src/_glob.ts', 'test/node-glob.spec.ts']],
  ['Pathe build wiring', 'pathe', 'review build configuration', ['build.config.ts', 'vite.config.ts']],
  ['Packaging requirement parser', 'packaging', 'debug requirements test', ['src/packaging/requirements.py', 'tests/test_requirements.py']],
  ['Packaging tracked implementation change', 'packaging', 'review implementation and tests after a change',
    ['src/packaging/markers.py', 'tests/test_markers.py'], 'src/packaging/markers.py']
];
const repoRefs = {
  pathe: ['README.md', 'build.config.ts', 'package.json', 'src/_glob.ts', 'src/_path.ts', 'src/index.ts', 'src/utils.ts',
    'test/glob.spec.ts', 'test/node-glob.spec.ts', 'test/utils.spec.ts', 'tsconfig.json', 'vite.config.ts'],
  packaging: ['docs/specifiers.rst', 'docs/version.rst', 'pyproject.toml', 'src/packaging/markers.py', 'src/packaging/requirements.py',
    'src/packaging/specifiers.py', 'src/packaging/version.py', 'tests/test_markers.py', 'tests/test_requirements.py',
    'tests/test_specifiers.py', 'tests/test_version.py']
};
const pins = { pathe: 'bc7477a01f0bd60ada017add8142c9f9d69ccdc5', packaging: 'd8e3b31b734926ebbcaff654279f6855a73e052f' };

function replace(source, anchor, text) {
  assert.ok(source.includes(anchor), 'Profile anchor missing: ' + anchor);
  return source.replace(anchor, text);
}

function compile(name, source) {
  const directory = path.resolve('dist/harness');
  const body = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext
  } }).outputText.replace(/from (['"])(\.[^'"]+)\1/g, (_all, _quote, specifier) => {
    const url = specifier === './taskSources.js' ? pathToFileURL(path.join(output, 'sources.mjs'))
      : pathToFileURL(path.resolve(directory, specifier));
    return 'from ' + JSON.stringify(url.href);
  });
  const filename = path.join(output, name + '.mjs');
  fs.writeFileSync(filename, body);
  return import(pathToFileURL(filename).href);
}

const sources = fs.readFileSync('src/harness/taskSources.ts', 'utf8');
await compile('sources', replace(sources, 'const inspect = createTaskSourceContentInspector(workspaceDir);',
  'const inspect = createTaskSourceContentInspector(workspaceDir, globalThis.freshnessTiming);'));

function instrument(source) {
  for (const [anchor, replacement] of [
    ['const changed = new Set<string>();', 'const startGitSetup = performance.now(); const changed = new Set<string>();'],
    ['const [header, ...entries] = git(', 'globalThis.timing.gitSetupMs = performance.now() - startGitSetup; const startGit = performance.now(); const [header, ...entries] = git('],
    ['const branch = header.match(', 'globalThis.timing.gitCommandMs = performance.now() - startGit; const branch = header.match('],
    ['const groups = new Map<string, TaskSource[]>();', 'const started = performance.now(); const groups = new Map<string, TaskSource[]>();'],
    ['const { changed, ...git } = trackedChanges(workspace, refs);', 'globalThis.timing.candidatesMs = performance.now() - started; const { changed, ...git } = trackedChanges(workspace, refs); const rankStarted = performance.now();'],
    ['const checked = new Map(inspectTaskSources(', 'globalThis.timing.rankingMs = performance.now() - rankStarted; const freshnessStarted = performance.now(); const checked = new Map(inspectTaskSources('],
    ['const current = [...checked.values()]', 'globalThis.timing.freshnessMs = performance.now() - freshnessStarted; const current = [...checked.values()]']
  ]) source = replace(source, anchor, replacement);
  return source.replace(/const fits = \(extra: object = \{\}\) => ([^;\r\n]+);/,
    'const fits = (extra: object = {}) => { const t = performance.now(); const ok = $1; globalThis.timing.budgetMs += performance.now() - t; return ok; };');
}

const acceptedSource = git(root, 'show', accepted + ':src/harness/adaptiveTaskContext.ts');
const optimizedSource = fs.readFileSync('src/harness/adaptiveTaskContext.ts', 'utf8');
const pathOnlySource = optimizedSource
  .replace(/function trackedChanges\([\s\S]+?(?=\nconst experienceVocabulary)/,
    "function trackedChanges() { return { changed: new Set(), branch: null, status: 'unused' }; }\n")
  .replace('Number(requested) * 4 + Math.min(matched, 4) * 3 + Number(dirty) * 5', 'matched');
assert.notEqual(pathOnlySource, optimizedSource);
const pathOnly = (await compile('path-only', pathOnlySource)).adaptiveTaskContext;
const oldAdaptive = (await compile('accepted', instrument(acceptedSource))).adaptiveTaskContext;
const newAdaptive = (await compile('optimized', instrument(optimizedSource))).adaptiveTaskContext;

async function connect(cli, cwd) {
  const client = new Client({ name: 'adaptive-readiness', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], cwd, stderr: 'pipe' }));
  return client;
}
async function call(client, suffix, args) {
  const start = performance.now();
  const result = await client.callTool({ name: 'hypersabmemory_task_' + suffix, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result));
  return { ms: performance.now() - start, bytes: Buffer.byteLength(result.content[0].text), body: result.structuredContent };
}

const workspaces = {};
for (const repo of Object.keys(pins)) {
  const source = path.join(scratch, repo);
  const target = path.join(output, repo);
  assert.equal(git(source, 'rev-parse', 'HEAD'), pins[repo]);
  git(root, 'clone', '--shared', '--no-checkout', source, target);
  git(target, 'checkout', '--detach', pins[repo]);
  workspaces[repo] = target;
}

const results = [];
for (const [name, repo, focus, expected, changed] of cases) {
  const cwd = workspaces[repo];
  const stable = await connect(published, cwd);
  const { body: { taskId } } = await call(stable, 'create', {
    goal: focus, acceptanceCriteria: ['Locate the implementation, check or configuration described'],
    sourceRefs: [...repoRefs[repo]].sort()
  });
  const task = new TaskLedger(cwd).get(taskId);
  if (changed) fs.appendFileSync(path.join(cwd, changed), '\n# Disposable review change\n');
  const profile = fn => {
    globalThis.timing = { budgetMs: 0 };
    globalThis.freshnessTiming = { pathMs: 0, readMs: 0, hashMs: 0 };
    const start = performance.now();
    const value = fn(cwd, task, focus, () => []);
    const t = performance.now();
    const bytes = Buffer.byteLength(JSON.stringify(value));
    return { ...globalThis.timing, ...globalThis.freshnessTiming,
      projectionJsonMs: performance.now() - t, totalMs: performance.now() - start, bytes, value };
  };
  const baseline = await call(stable, 'context', { taskId, compact: true });
  await stable.close();
  const client = await connect(candidate, cwd);
  let cold;
  const warm = [];
  try {
    cold = await call(client, 'context', { taskId, adaptive: true, focus });
    for (let n = 0; n < 6; n++) warm.push(await call(client, 'context', { taskId, adaptive: true, focus }));
  } finally { await client.close(); }
  const acceptedSamples = [];
  const optimizedSamples = [];
  const pathOnlyValue = pathOnly(cwd, task, focus, () => []);
  for (let n = 0; n < 8; n++) {
    for (const [fn, samples] of n % 2 === 0
      ? [[oldAdaptive, acceptedSamples], [newAdaptive, optimizedSamples]] : [[newAdaptive, optimizedSamples], [oldAdaptive, acceptedSamples]]) {
      const { value, ...sample } = profile(fn);
      samples.push(sample);
      if (fn === newAdaptive) assert.deepEqual(value.sources, cold.body.sources);
    }
  }
  const score = body => {
    const first = body.sources.slice(0, 4);
    return { first, hits: first.filter(item => expected.includes(item.path)).map(item => item.path) };
  };
  results.push({ name, repo, focus, expected, changed, published: score(baseline.body), lexical: score(pathOnlyValue),
    adaptive: score(cold.body), acceptedSamples, optimizedSamples, coldMs: cold.ms, warmMs: warm.map(item => item.ms) });
}

const launchProxy = {};
for (const [name, exe] of [['launcher', 'git'], ['nativeOrFallback', gitStatusExecutable()]]) {
  launchProxy[name] = Array.from({ length: 12 }, () => {
    const start = performance.now();
    execFileSync(exe, ['--version'], { cwd: workspaces.pathe, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    return performance.now() - start;
  });
}

const cwd = workspaces.pathe;
const old = await connect(published, cwd);
const current = await connect(candidate, cwd);
let lifecycle;
try {
  const { body: { taskId } } = await call(old, 'create', {
    goal: 'Review failed glob attempt', acceptanceCriteria: ['Recover bounded report'], sourceRefs: ['src/_glob.ts']
  });
  const agentId = 'readiness-probe';
  const { body: claim } = await call(old, 'claim', { taskId, agentId });
  const ownership = { taskId, agentId, leaseGeneration: claim.leaseGeneration };
  const artifact = '.hypersabmemory/experience/' + taskId + '.json';
  fs.mkdirSync(path.dirname(path.join(cwd, artifact)), { recursive: true });
  const attempt = { version: 2, intent: 'fix_defect', approach: 'raw_prefix_match', outcome: 'regression_observed',
    applicability: 'overlapping_identifiers', nextAction: 'check_boundary', sourceFingerprints: [experienceSourceFingerprint(new TaskLedger(cwd).get(taskId).sourceRefs[0])] };
  fs.writeFileSync(path.join(cwd, artifact), JSON.stringify(attempt));
  const checkpoint = (revision, fields) => call(old, 'checkpoint', { ...ownership, expectedRevision: revision, ...fields });
  const restore = async () => (await call(current, 'context', { taskId, adaptive: true, includeExperience: true })).body.experience;
  const { body: saved } = await checkpoint(claim.revision, { evidencePaths: [artifact] });
  const { body: checks } = await checkpoint(saved.revision, { checks: ['Checks replaced by stable writer'] });
  assert.equal((await restore()).attribution, 'agent_reported_unverified');
  const { body: replaced } = await checkpoint(checks.revision, { evidencePaths: ['src/_glob.ts'] });
  assert.equal(await restore(), undefined);
  assert.ok(fs.existsSync(path.join(cwd, artifact)));
  const { body: relinked } = await checkpoint(replaced.revision, { evidencePaths: [artifact] });
  fs.writeFileSync(path.join(cwd, artifact), JSON.stringify({ ...attempt, approach: 'change_configuration' }));
  assert.equal((await restore()).status, 'stale_or_unavailable');
  const { body: replacement } = await checkpoint(relinked.revision, { evidencePaths: [artifact] });
  assert.equal((await restore()).approach, 'change_configuration');
  await checkpoint(replacement.revision, { state: 'reported_complete', evidencePaths: [artifact, 'src/_glob.ts'] });
  assert.equal(await restore(), undefined);
  lifecycle = ['legacy_checks_replaced', 'legacy_evidence_unlinked', 'changed_artifact_suppressed',
    'explicit_replacement_visible', 'completion_suppressed'];
} finally {
  await current.close();
  await old.close();
}

assert.equal(sha256(path.join(scratch, 'results.json')), preservedReplayHash);
const data = { pins, accepted, tarballHash, preservedReplayHash, results, launchProxy, lifecycle };
fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(data, null, 2));
const percentile = (values, p) => values.sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
for (const arm of ['acceptedSamples', 'optimizedSamples']) {
  const samples = results.flatMap(result => result[arm]);
  const summary = Object.fromEntries(Object.keys(samples[0]).map(key => [key, [0.5, 0.95].map(p => percentile(samples.map(s => s[key]), p))]));
  console.log(arm, JSON.stringify(summary));
}
console.log('cold/warm p95', percentile(results.map(result => result.coldMs), 0.95),
  percentile(results.flatMap(result => result.warmMs), 0.95));
console.log(JSON.stringify(results.map(result =>
  [result.name, ...['published', 'lexical', 'adaptive'].map(arm => result[arm].hits.length)])));
console.log(path.join(output, 'results.json'));
