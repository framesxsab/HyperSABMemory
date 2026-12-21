import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { restoreTaskContext } from '../src/harness/taskContext.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

const makeTask = (root: string, input: Parameters<TaskLedger['create']>[0]) => {
  for (const file of input.sourceRefs ?? []) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), file + '\n');
  }
  return new TaskLedger(root).create(input);
};

it('keeps the Click implementation and matching regression when explicit focus only names the project', () => {
  const root = mkdtempSync(join(tmpdir(), 'hm-intent-click-'));
  try {
    const paths = ['src/click/_textwrap.py', 'src/click/formatting.py', 'tests/test_formatting.py',
      'tests/test_compat.py', 'src/click/_compat.py', 'src/click/core.py', 'src/click/utils.py', 'src/click/__init__.py'];
    const task = makeTask(root, {
      goal: 'Keep hyphenated words intact by default in Click help and wrapped text',
      nextAction: 'Review the source diff and add regression tests for fitting hyphenated tokens in public wrapping and help descriptions.',
      summary: 'Core Click wrapping fix is in src/click/formatting.py. Regression tests are pending.',
      constraints: ['Keep existing long-word and ANSI handling'],
      decisions: ['Set break_on_hyphens at the shared wrapping entry point'],
      acceptanceCriteria: ['Rerun formatting and compatibility tests'],
      sourceRefs: paths
    });
    const context = restoreTaskContext(root, task, { adaptiveContext: true, selection: 'lightweight', focus: 'Click help' });
    expect(context).toMatchObject({
      selection: 'lightweight', nextAction: task.nextAction, decisions: task.decisions, constraints: task.constraints,
      sources: expect.arrayContaining([
        expect.objectContaining({ path: paths[1], role: 'implementation' }),
        expect.objectContaining({ path: paths[2], role: 'test', reasons: expect.arrayContaining(['matching_implementation_stem']) })
      ])
    });
    expect('sources' in context && context.sources.slice(0, 2).map(source => source.path).sort()).toEqual([paths[1], paths[2]].sort());
    expect(context).not.toHaveProperty('git');
    expect(JSON.stringify(context)).not.toContain(paths[7]);
    expect(restoreTaskContext(root, task, { adaptiveContext: true, focus: 'Click help' })).toMatchObject({
      sources: expect.arrayContaining([expect.objectContaining({ path: paths[2] })])
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('ranks a real barrel and relevant configuration when their roles are requested', () => {
  const root = mkdtempSync(join(tmpdir(), 'hm-intent-entry-'));
  try {
    const task = makeTask(root, {
      goal: 'Inspect public API exports and the package manifest',
      nextAction: 'Review the index barrel and configuration',
      acceptanceCriteria: ['Locate the entry point'],
      sourceRefs: ['src/implementation.ts', 'src/value.ts', 'src/index.ts', 'package.json', 'docs/notes.md']
    });
    const result = restoreTaskContext(root, task, { adaptiveContext: true, selection: 'lightweight' });
    expect(result).toMatchObject({ sources: [
      expect.objectContaining({ path: 'src/index.ts', reasons: expect.arrayContaining(['entry_point_intent']) }),
      expect.objectContaining({ path: 'package.json', role: 'configuration' }),
      expect.anything(), expect.anything()
    ] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('compresses reversible source paths and carries missing and stale identities with unfinished state', () => {
  const root = mkdtempSync(join(tmpdir(), 'hm-intent-budget-'));
  try {
    const prefix = 'packages/long-component-name/src/engineering/implementation/';
    const files = ['render', 'render_helpers', 'render_types', 'render_options', 'old', 'missing'].map(name => prefix + name + '.ts');
    const task = makeTask(root, {
      goal: 'Review render implementation',
      nextAction: 'Resolve renderer compatibility blocker before extending behavior.',
      blockers: ['The old behavior needs an explicit compatibility decision.'],
      decisions: ['Retain the existing parser for supported inputs.'],
      constraints: ['Keep existing behavior'],
      acceptanceCriteria: ['Find the relevant paths'],
      sourceRefs: files
    });
    writeFileSync(join(root, files[4]), 'modified\n');
    unlinkSync(join(root, files[5]));
    const result = restoreTaskContext(root, task, { adaptiveContext: true, selection: 'lightweight' });
    expect(result).toMatchObject({
      sourceRoot: prefix, sources: expect.arrayContaining([expect.objectContaining({ path: './render.ts' })]),
      warnings: expect.arrayContaining([
        { path: files[4], freshness: 'modified' }, { path: files[5], freshness: 'missing' }
      ]),
      followUp: 'compact', blockers: task.blockers, nextAction: task.nextAction,
      decisions: task.decisions, attribution: 'agent_reported'
    });
    expect(TokenCompressor.estimateTokens(JSON.stringify(result))).toBeLessThanOrEqual(600);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('recommends compact context when requested evidence is absent and Git only for ambiguous change review', () => {
  const root = mkdtempSync(join(tmpdir(), 'hm-intent-follow-up-'));
  try {
    const task = makeTask(root, {
      goal: 'Review change to adapter implementation',
      nextAction: 'Inspect the diff',
      acceptanceCriteria: ['Find the evidence'],
      sourceRefs: ['r/a.ts', 'r/b.ts', 'r/c.ts', 'r/d.ts', 'r/e.ts']
    });
    const restore = (nextAction: string) => restoreTaskContext(root, { ...task, nextAction },
      { adaptiveContext: true, selection: 'lightweight' });
    expect(restore(task.nextAction)).toMatchObject({ followUp: 'git' });
    expect(restore('Find regression tests')).toMatchObject({ followUp: 'compact' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
