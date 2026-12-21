import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adaptiveTaskContext, experienceSourceFingerprint } from '../src/harness/adaptiveTaskContext.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { gitStatusExecutable, resolveLocalGitWorktree } from '../src/harness/gitWorktree.js';
import { restoreTaskContext } from '../src/harness/taskContext.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';

let workspace: string;
beforeEach(() => { workspace = mkdtempSync(join(tmpdir(), 'adaptive-context-')); });
afterEach(() => { rmSync(workspace, { recursive: true, force: true }); });

function fixture() {
  writeFileSync(join(workspace, 'test_versions.py'), 'assert True\n');
  writeFileSync(join(workspace, 'versions.py'), 'current\n');
  writeFileSync(join(workspace, 'Architecture.md'), 'Current design\n');
  const ledger = new TaskLedger(workspace);
  const task = ledger.create({
    goal: 'Review versions and tests', acceptanceCriteria: ['Check normalization'],
    constraints: ['Keep Python support'],
    sourceRefs: ['Architecture.md', 'versions.py', 'test_versions.py']
  });
  return { ledger, task };
}

it('ranks role and path signals and rechecks captured bytes while preserving the stock view', () => {
  const { task, ledger } = fixture();
  const run = (args: Record<string, unknown>) =>
    executeTaskTool(workspace, ledger, 'hypersabmemory_task_context', { taskId: task.id, ...args })!;
  // Compare the entire response, including the receipt, at the same elapsed time.
  const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
  try {
    const stock = run({ compact: true });
    expect(run({ compact: true, adaptive: false })).toEqual(stock);
  } finally { clock.mockRestore(); }
  expect(run({ focus: 'test' }).isError).toBe(true);
  expect(run({ adaptive: 'true' }).isError).toBe(true);
  const args = { adaptive: true, focus: 'review versions test' };
  const first = run(args);
  expect(first.structuredContent).toMatchObject({
    constraints: ['Keep Python support'], acceptanceCriteria: ['Check normalization'],
    git: { status: 'unavailable' },
    sources: [expect.objectContaining({ path: 'test_versions.py', role: 'test',
      freshness: 'current', reasons: expect.arrayContaining(['intent_role', 'path_terms']) }),
    expect.anything(), expect.anything()]
  });
  expect(TokenCompressor.estimateTokens(first.content[0].text)).toBeLessThanOrEqual(600);
  writeFileSync(join(workspace, 'versions.py'), 'changed\n');
  expect(run(args).structuredContent.sources).toContainEqual(expect.objectContaining({ path: 'versions.py', freshness: 'modified' }));
});

it('fails closed on stale experience support, conflicting hashes and unsupported versions', () => {
  const { task, ledger } = fixture();
  const claim = ledger.claim({ taskId: task.id, agentId: 'reviewer' });
  mkdirSync(join(workspace, '.hypersabmemory/experience'), { recursive: true });
  const file = '.hypersabmemory/experience/' + task.id + '.json';
  const source = task.sourceRefs.find(ref => ref.path === 'versions.py')!;
  const sourceFingerprints = [experienceSourceFingerprint(source)];
  const details = { version: 2, intent: 'fix_defect', approach: 'raw_prefix_match', outcome: 'regression_observed',
    applicability: 'overlapping_identifiers', nextAction: 'check_boundary', sourceFingerprints };
  writeFileSync(join(workspace, file), JSON.stringify(details));
  const checkpoint = (revision: number) => ledger.checkpoint({ taskId: task.id, agentId: 'reviewer',
    expectedRevision: revision, leaseGeneration: claim.leaseGeneration, evidencePaths: [file] });
  const saved = checkpoint(claim.revision);
  const restore = (record = saved) => adaptiveTaskContext(workspace, record, 'review versions', () => [], true);
  const fresh = restore() as ReturnType<typeof restore> & { experience?: object };
  expect(fresh.experience).toMatchObject({ status: 'current', attribution: 'agent_reported_unverified',
    support: [{ path: 'versions.py', sha256: expect.any(String) }] });
  const conflicting = { ...saved, evidenceRefs: [...saved.evidenceRefs, { path: 'versions.py', sha256: '0'.repeat(64) }] };
  expect(restore(conflicting)).toMatchObject({ experience: { status: 'stale_or_unavailable' },
    sources: expect.arrayContaining([expect.objectContaining({ path: 'versions.py', freshness: 'conflicting_capture' })]) });
  writeFileSync(join(workspace, 'versions.py'), 'changed\n');
  expect(restore()).toMatchObject({ experience: { status: 'stale_or_unavailable' } });
  writeFileSync(join(workspace, 'versions.py'), 'current\n');
  const ordinary = executeTaskTool(workspace, ledger, 'hypersabmemory_task_context', { taskId: task.id, adaptive: true })!;
  expect(ordinary.structuredContent.experience).toBeUndefined();
  expect(restore({ ...saved, state: 'reported_complete' })).not.toHaveProperty('experience');
  expect(restore({ ...saved, evidenceRefs: [] })).not.toHaveProperty('experience');
  const outOfScope = { ...saved, sourceRefs: saved.sourceRefs.filter(ref => ref.path !== 'versions.py') };
  expect(restore(outOfScope)).toMatchObject({ experience: { status: 'stale_or_unavailable' } });
  writeFileSync(join(workspace, 'alias.py'), 'current\n');
  expect(restore({ ...outOfScope, sourceRefs: [...outOfScope.sourceRefs, { ...source, path: 'alias.py' }] }))
    .toMatchObject({ experience: { status: 'stale_or_unavailable' } });
  unlinkSync(join(workspace, file));
  expect(restore()).toMatchObject({ experience: { status: 'stale_or_unavailable' } });
  let revision = saved.revision;
  for (const invalid of [{ ...details, version: 1 }, { ...details, approach: 'tool --token test-value' },
    { ...details, transcript: 'raw diagnostic' }, { ...details, outcome: 'X'.repeat(5000) }]) {
    writeFileSync(join(workspace, file), JSON.stringify(invalid));
    const record = checkpoint(revision);
    revision = record.revision;
    if (invalid.outcome.length > 4096) expect(record.evidenceRefs[0].sha256).toBe('');
    expect(restore(record)).toMatchObject({ experience: { status: 'stale_or_unavailable' } });
  }
});

it('only surfaces active temporal memory selected through a current captured source', () => {
  const { task, ledger } = fixture();
  const memory = new TemporalMemoryEngine(workspace);
  const saved = memory.remember('decision', 'Use normalized versions', [], { artifacts: ['versions.py'] });
  const restore = () => executeTaskTool(workspace, ledger, 'hypersabmemory_task_context',
    { taskId: task.id, adaptive: true, focus: 'debug versions' })!.structuredContent;
  expect(restore().relatedMemory).toMatchObject({ id: saved.id, freshness: 'statement_unverified' });
  memory.forget(saved.id);
  expect(restore().relatedMemory).toBeUndefined();
});

it('rejects a linked Git pointer without its matching worktree backlink', () => {
  const worktree = join(workspace, 'worktree');
  const metadata = join(workspace, 'metadata');
  mkdirSync(worktree);
  mkdirSync(metadata);
  writeFileSync(join(worktree, '.git'), 'gitdir: ../metadata\n');
  writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/main\n');
  expect(resolveLocalGitWorktree(worktree).status).toBe('invalid');
  writeFileSync(join(metadata, 'gitdir'), '../worktree/.git\n');
  writeFileSync(join(metadata, 'commondir'), '.\n');
  expect(resolveLocalGitWorktree(worktree).status).toBe('valid');
});

it('keeps the restore callback overload and opts into focused review explicitly', () => {
  const { task } = fixture();
  const paths: string[] = [];
  const callback = (source: { path: string }) => { paths.push(source.path); };
  expect(restoreTaskContext(workspace, task, callback).capsule).toBe(restoreTaskContext(workspace, task, { onContent: callback }).capsule);
  paths.length = 0;
  const reviewed = restoreTaskContext(workspace, task, { mode: 'review', focusPaths: ['test_versions.py'],
    adaptiveContext: true, onContent: callback });
  expect(reviewed).toMatchObject({ adaptive: true, sources: [expect.objectContaining({ path: 'test_versions.py' }),
    expect.anything(), expect.anything()] });
  expect(paths).toContain('test_versions.py');
  expect(reviewed).not.toHaveProperty('experience');
});

it.skipIf(process.platform !== 'win32')('chooses a native Git peer only for the first PATH Git installation', () => {
  const previous = process.env.PATH;
  try {
    const installed = join(workspace, 'Git');
    mkdirSync(join(installed, 'cmd'), { recursive: true });
    mkdirSync(join(installed, 'mingw64', 'bin'), { recursive: true });
    writeFileSync(join(installed, 'cmd', 'git.exe'), '');
    const native = join(installed, 'mingw64', 'bin', 'git.exe');
    writeFileSync(native, '');
    process.env.PATH = ';' + join(installed, 'cmd');
    expect(gitStatusExecutable()).toBe(native);
    writeFileSync(join(workspace, 'git.exe'), '');
    process.env.PATH = workspace + ';' + join(installed, 'cmd');
    expect(gitStatusExecutable()).toBe('git');
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});
