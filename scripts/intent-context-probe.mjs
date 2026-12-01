import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { restoreTaskContext } from '../dist/harness/taskContext.js';
import { captureTaskSources } from '../dist/harness/taskSources.js';
import { TokenCompressor } from '../dist/harness/tokenCompressor.js';

const scratch = path.resolve('scratch/intent');
const archived = JSON.parse(fs.readFileSync(path.join(scratch, 'click-task.json'), 'utf8').replace(/^\uFEFF/, '')).tasks[0];
const holdouts = [
  {
    name: 'ufo-public-wiring', folder: 'ufo', sha: '7959de5b49f52e7eb2919a33a9bfe30911e05712',
    goal: 'Review public query exports and package configuration.',
    nextAction: 'Find the entry point, query implementation and regression tests.',
    focus: 'UFO public query API',
    refs: ['src/parse.ts', 'src/url.ts', 'src/utils.ts', 'test/url.test.ts', 'src/index.ts', 'src/query.ts',
      'test/query.test.ts', 'package.json', 'tsconfig.json'],
    relevant: ['src/index.ts', 'src/query.ts', 'test/query.test.ts', 'package.json']
  },
  {
    name: 'packaging-compatibility', folder: 'packaging', sha: 'd8e3b31b734926ebbcaff654279f6855a73e052f',
    goal: 'Review the implementation of arbitrary equality version specifiers.',
    nextAction: 'Check specifier behavior and existing regression tests.',
    focus: 'Python Packaging',
    refs: ['src/packaging/utils.py', 'src/packaging/version.py', 'src/packaging/tags.py', 'tests/test_version.py',
      'docs/version.rst', 'src/packaging/specifiers.py', 'tests/test_specifiers.py', 'pyproject.toml'],
    relevant: ['src/packaging/specifiers.py', 'tests/test_specifiers.py']
  }
];

const cases = [{
  name: 'click-archived', folder: 'click', sha: '8abb77a8432e03ed14a95f972b44f905279415a7',
  focus: 'Click help', task: archived, relevant: ['src/click/formatting.py', 'tests/test_formatting.py']
}, ...holdouts.map((entry) => ({
  ...entry,
  task: {
    ...archived, id: 'holdout-' + entry.name, revision: 1, goal: entry.goal, nextAction: entry.nextAction,
    sourceRefs: captureTaskSources(path.join(scratch, entry.folder), entry.refs),
    evidenceRefs: [], constraints: [], acceptanceCriteria: ['Identify the applicable source references'],
    summary: '', decisions: [], openIssues: [], blockers: [], checks: [], completedWork: []
  }
}))];

function sample(workspace, task, focus, mode) {
  const start = performance.now();
  const value = mode === 'compact'
    ? restoreTaskContext(workspace, task)
    : restoreTaskContext(workspace, task, { adaptiveContext: true, selection: mode, focus });
  const presentation = mode === 'compact' ? [value.capsule, ...value.warnings].join('\n') : JSON.stringify(value);
  const ms = performance.now() - start;
  const filenames = value.sources?.map(source => source.path.startsWith('./') && value.sourceRoot
    ? value.sourceRoot + source.path.slice(2) : source.path) ?? [];
  return { ms, presentation, value, filenames };
}
function percentile(samples, p) {
  return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1];
}
const results = [];
for (const item of cases) {
  const workspace = path.join(scratch, item.folder);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim(), item.sha);
  const identity = restoreTaskContext(workspace, item.task);
  assert.equal(identity.sources.length, item.task.sourceRefs.length);
  assert.ok(identity.sources.every(source => source.status === 'current'), JSON.stringify(identity.sources));
  const modes = ['compact', 'lightweight', 'git'];
  const perMode = Object.fromEntries(modes.map(mode => [mode, []]));
  for (let round = 0; round < 8; round++) {
    for (const mode of modes.slice(round % 3).concat(modes.slice(0, round % 3))) {
      perMode[mode].push(sample(workspace, item.task, item.focus, mode));
    }
  }
  const stats = {};
  for (const mode of modes) {
    const [first, ...warm] = perMode[mode];
    const top = first.filenames.slice(0, 4);
    stats[mode] = {
      firstMs: first.ms, warmMedianMs: percentile(warm.map(row => row.ms), 0.5),
      warmP95Ms: percentile(warm.map(row => row.ms), 0.95), samples: perMode[mode].map(row => row.ms),
      bytes: Buffer.byteLength(first.presentation), estimatedTokens: TokenCompressor.estimateTokens(first.presentation),
      hitsAt4: top.filter(filename => item.relevant.includes(filename)), allPaths: first.filenames,
      otherAt4: top.filter(filename => !item.relevant.includes(filename)), response: first.value
    };
    assert.ok(stats[mode].estimatedTokens <= 600);
  }
  results.push({ name: item.name, sha: item.sha, focus: item.focus, relevant: item.relevant, sourceRefs: item.task.sourceRefs, stats });
}
const report = { node: process.version, platform: process.platform, samplesPerModePerCase: 8,
  originalClick: JSON.parse(fs.readFileSync(path.join(scratch, 'click-original.json'), 'utf8').replace(/^\uFEFF/, '')), holdouts, results };
const output = fs.mkdtempSync(path.join(scratch, 'run-'));
fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
for (const row of results) console.log(row.name, ...Object.entries(row.stats).map(([mode, stats]) =>
  [mode, stats.hitsAt4.length, stats.bytes, stats.estimatedTokens,
    stats.firstMs.toFixed(2), stats.warmMedianMs.toFixed(2), stats.warmP95Ms.toFixed(2), stats.response.followUp]));
console.log(path.join(output, 'results.json'));
