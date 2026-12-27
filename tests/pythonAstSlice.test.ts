import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { writeFiles } from '../src/eval/relayFixture.js';
import { screenDeliveredPayloadAgainstOracle, type RealRepoTaskSpec } from '../src/eval/relayProof.js';
import { clearPythonAstCacheForTests, parsePythonModulesBatch, resolvePythonModulePath } from '../src/harness/pythonAst.js';
import { buildSurgicalEditSlice } from '../src/harness/surgicalSlice.js';
import { TASK_CAPSULE_TOKEN_BUDGET } from '../src/harness/tokenCompressor.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function loadPilotTask(repoId: string): RealRepoTaskSpec {
  const manifestPath = path.resolve(process.cwd(), 'tests/fixtures/pythonAstPilotFixtures.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { tasks: RealRepoTaskSpec[] };
  const task = manifest.tasks.find((t) => t.repoId === repoId);
  if (!task) throw new Error(`Missing fixture task for ${repoId}`);
  return task;
}

function createCheckpointedTask(dir: string, spec: RealRepoTaskSpec) {
  const ledger = new TaskLedger(dir, { now: () => new Date('2026-01-01T00:00:00Z') });
  const created = ledger.createAndClaim({
    goal: spec.prompt,
    agentId: 'A',
    sourceRefs: spec.sourceRefs,
    acceptanceCriteria: spec.acceptanceCriteria ?? ['Tests pass']
  });
  ledger.checkpointAndRelease({
    taskId: created.id,
    agentId: 'A',
    expectedRevision: created.revision,
    leaseGeneration: created.leaseGeneration,
    summary: spec.handoffSummary,
    nextAction: spec.nextAction,
    decisions: spec.decisions,
    rejectedApproaches: spec.rejectedApproaches,
    checks: [spec.testCommand.argv.join(' ')]
  });
  return ledger.get(created.id)!;
}

afterEach(() => {
  clearPythonAstCacheForTests();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 1F.1 / 1F.2 Native Python AST support & correctness hardening', () => {
  beforeAll(() => {
    // Warm the OS page cache for python.exe on loaded Windows CI runners without touching pythonAstCache.
    for (const exe of ['python', 'python3']) {
      const probe = spawnSync(exe, ['-I', '-B', '-S', '-c', 'pass'], { timeout: 10_000, windowsHide: true, stdio: 'ignore' });
      if (!probe.error && probe.status === 0) break;
    }
  });

  it('extracts def, async def, class, absolute/relative/aliased imports, calls, and assertions safely', () => {
    const sample = [
      'import os as operating_system',
      'import pkg.submod as sm',
      'from pkg.helpers import helper as h',
      'from .utils import clean_text as ct',
      'from ..shared import base_fn',
      'from . import leaf',
      '',
      'class Worker:',
      '    def run(self):',
      '        return h(ct("ok"))',
      '',
      'async def fetch_all(items):',
      '    return [base_fn(x) for x in items]',
      '',
      'def helper_entry():',
      '    return sm.compute(1)',
      '',
      'def test_sample():',
      '    assert helper_entry() == 1'
    ].join('\n');

    const res = parsePythonModulesBatch([{ path: 'pkg/sub/mod.py', content: sample, sha256: 'abc123' }], { timeoutMs: 2000 });
    expect(res.available).toBe(true);
    const mod = res.modules.get('pkg/sub/mod.py');
    expect(mod).toBeDefined();

    expect(mod!.exports.map((e) => [e.name, e.kind])).toEqual([
      ['Worker', 'class'],
      ['fetch_all', 'async_def'],
      ['helper_entry', 'def'],
      ['test_sample', 'def']
    ]);

    expect(mod!.imports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'py_import', module: 'pkg.submod', localName: 'sm', importedName: '*', level: 0 }),
        expect.objectContaining({ kind: 'py_from', module: 'pkg.helpers', importedName: 'helper', localName: 'h', level: 0 }),
        expect.objectContaining({ kind: 'py_from', module: 'utils', importedName: 'clean_text', localName: 'ct', level: 1 }),
        expect.objectContaining({ kind: 'py_from', module: 'shared', importedName: 'base_fn', localName: 'base_fn', level: 2 }),
        expect.objectContaining({ kind: 'py_from', module: '', importedName: 'leaf', localName: 'leaf', level: 1 })
      ])
    );

    const available = new Set(['pkg/helpers.py', 'pkg/sub/utils.py', 'pkg/shared.py', 'pkg/sub/leaf.py', 'pkg/submod.py']);
    expect(resolvePythonModulePath('pkg/sub/mod.py', { module: 'utils', level: 1, importedName: 'clean_text' }, available)?.resolved).toBe('pkg/sub/utils.py');
    expect(resolvePythonModulePath('pkg/sub/mod.py', { module: 'shared', level: 2, importedName: 'base_fn' }, available)?.resolved).toBe('pkg/shared.py');
    expect(resolvePythonModulePath('pkg/sub/mod.py', { module: '', level: 1, importedName: 'leaf' }, available)?.resolved).toBe('pkg/sub/leaf.py');
    expect(resolvePythonModulePath('pkg/sub/mod.py', { module: 'pkg.helpers', level: 0, importedName: 'helper' }, available)?.resolved).toBe('pkg/helpers.py');
    expect(resolvePythonModulePath('pkg/sub/mod.py', { module: 'os', level: 0, importedName: '*' }, available)).toBeNull();
  });

  it('preserves production ShiftGrid test discovery and resolves can_schedule -> find_conflicts -> overlaps deterministically', () => {
    const spec = loadPilotTask('shiftgrid-python');
    const dir = makeTempDir('hsm-f2-shiftgrid-prod-');
    writeFiles(dir, spec.snapshotFiles!);
    const task = createCheckpointedTask(dir, spec);

    const cold = buildSurgicalEditSlice(dir, task, { sliceMode: 'full' });
    const warm = buildSurgicalEditSlice(dir, task, { sliceMode: 'full' });

    expect(cold.coverage.candidatesConsidered).toBe(6);
    expect(cold.coverage.filesParsed).toBe(6);
    expect(cold.coverage.syntaxErrorCount).toBeUndefined();
    expect(cold.estimatedTokens).toBeLessThanOrEqual(TASK_CAPSULE_TOKEN_BUDGET);
    expect(cold.drifted).toBe(false);
    expect(cold.incomplete).toBe(false);
    expect(cold.text).toBe(warm.text);

    expect(cold.text).toContain('Caller "shiftgrid/planner.py":13 (can_schedule) -> find_conflicts ("shiftgrid/conflict.py")');
    expect(cold.text).toContain('Caller "shiftgrid/conflict.py":21 (find_conflicts) -> overlaps ("shiftgrid/windows.py")');
    // Normal production test discovery remains intact:
    expect(cold.edges.some((e) => e.kind === 'assertion' && e.fromPath === 'tests/test_shiftgrid.py')).toBe(true);
    expect(cold.text).toContain('Test(unverified) "tests/test_shiftgrid.py":');
  });

  it('Issue 1: excludes protected oracle assertions from benchmark handoffs and screens delivered payloads', () => {
    const pySpec = loadPilotTask('shiftgrid-python');
    const pyDir = makeTempDir('hsm-f2-py-oracle-');
    writeFiles(pyDir, pySpec.snapshotFiles!);
    const pyTask = createCheckpointedTask(pyDir, pySpec);

    const pyBenchSlice = buildSurgicalEditSlice(pyDir, pyTask, {
      sliceMode: 'full',
      excludePaths: pySpec.oracleFiles
    });
    expect(pyBenchSlice.coverage.candidatesConsidered).toBe(5);
    expect(pyBenchSlice.coverage.filesParsed).toBe(5);
    expect(pyBenchSlice.estimatedTokens).toBeLessThanOrEqual(TASK_CAPSULE_TOKEN_BUDGET);
    expect(pyBenchSlice.edges.some((e) => e.fromPath === 'tests/test_shiftgrid.py' || e.toPath === 'tests/test_shiftgrid.py')).toBe(false);
    expect(pyBenchSlice.text).not.toContain('Test(unverified) "tests/test_shiftgrid.py"');
    expect(pyBenchSlice.text).not.toContain('self.assertEqual(find_conflicts');
    // Call chain still resolved & rendered!
    expect(pyBenchSlice.text).toContain('Caller "shiftgrid/planner.py":13 (can_schedule) -> find_conflicts ("shiftgrid/conflict.py")');
    expect(pyBenchSlice.text).toContain('Caller "shiftgrid/conflict.py":21 (find_conflicts) -> overlaps ("shiftgrid/windows.py")');

    // Clean delivered payload passes final oracle screening with verified non-oracle source provenance.
    expect(() => screenDeliveredPayloadAgainstOracle(pyBenchSlice.text, pyDir, pySpec, pySpec.oracleFiles!, { verifiedEdges: pyBenchSlice.edges })).not.toThrow();

    // Poisoned delivered payloads are strictly rejected.
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        `${pyBenchSlice.text}\nTest(unverified) "tests/test_shiftgrid.py":16-16 "ok"`,
        pyDir, pySpec, pySpec.oracleFiles!
      )
    ).toThrow(/references protected oracle file/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        `${pyBenchSlice.text}\nself.assertEqual(find_conflicts(items, min_rest_min=0), [])`,
        pyDir, pySpec, pySpec.oracleFiles!
      )
    ).toThrow(/contains oracle assertion/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        `${pyBenchSlice.text}\nexpected total is 150`,
        pyDir, pySpec, pySpec.oracleFiles!
      )
    ).toThrow(/contains oracle term/i);

    // InvoiceKit benchmark mode also excludes protected oracle file and rejects leaked terms.
    const tsSpec = loadPilotTask('invoicekit-ts-esm');
    const tsDir = makeTempDir('hsm-f2-ts-oracle-');
    writeFiles(tsDir, tsSpec.snapshotFiles!);
    const tsTask = createCheckpointedTask(tsDir, tsSpec);
    const tsBenchSlice = buildSurgicalEditSlice(tsDir, tsTask, {
      sliceMode: 'full',
      excludePaths: tsSpec.oracleFiles
    });
    expect(tsBenchSlice.edges.some((e) => e.fromPath === 'test/invoice.test.ts')).toBe(false);
    expect(() => screenDeliveredPayloadAgainstOracle(tsBenchSlice.text, tsDir, tsSpec, tsSpec.oracleFiles!)).not.toThrow();
    expect(() =>
      screenDeliveredPayloadAgainstOracle(`${tsBenchSlice.text}\nexpected 4601`, tsDir, tsSpec, tsSpec.oracleFiles!)
    ).toThrow(/contains oracle term/i);
  }, 15_000);

  it('Issue 2: validates module-qualified calls against exports, rejects nonexistent symbols, handles shadowing, and keeps multiple calls per import', () => {
    const dir = makeTempDir('hsm-f2-qual-shadow-');
    writeFiles(dir, {
      'pkg/__init__.py': '',
      'pkg/core.py': [
        'def first_fn(x):',
        '    return x + 1',
        '',
        'def second_fn(x):',
        '    return x + 2',
        '',
        'def third_fn(x):',
        '    return x + 3'
      ].join('\n'),
      'pkg/client.py': [
        'import pkg.core as m',
        'from .core import first_fn as ff',
        'from .core import second_fn as sf',
        '',
        'def use_module():',
        '    a = m.first_fn(1)',
        '    b = m.second_fn(2)',
        '    c = m.nonexistent_sym(3)',
        '    return a + b + c',
        '',
        'def use_multi_bare_one():',
        '    return ff(10)',
        '',
        'def use_multi_bare_two():',
        '    return ff(20)',
        '',
        'def shadowed_param(ff):',
        '    return ff(30)',
        '',
        'def shadowed_local():',
        '    ff = lambda v: v',
        '    return ff(40)',
        '',
        'def shadowed_mod_param(m):',
        '    return m.first_fn(50)',
        '',
        'class Holder:',
        '    def method_ok(self):',
        '        return ff(60)',
        '    def method_shadowed(self, m):',
        '        return m.second_fn(70)',
        '',
        'sf = lambda v: v',
        'def calls_rebound():',
        '    return sf(80)'
      ].join('\n')
    });

    const ledger = new TaskLedger(dir, { now: () => new Date('2026-01-01T00:00:00Z') });
    const created = ledger.createAndClaim({
      goal: 'Analyze pkg/core.py callers',
      agentId: 'A',
      sourceRefs: ['pkg/core.py'],
      acceptanceCriteria: ['No fabricated edges']
    });
    ledger.checkpointAndRelease({
      taskId: created.id,
      agentId: 'A',
      expectedRevision: created.revision,
      leaseGeneration: created.leaseGeneration,
      nextAction: 'Check pkg/core.py'
    });
    const res = buildSurgicalEditSlice(dir, ledger.get(created.id)!, { sliceMode: 'full' });

    const callEdges = res.edges.filter((e) => e.kind === 'call' && e.fromPath === 'pkg/client.py');

    // Module-qualified calls point to ACTUAL definition lines (1 and 4), never nonexistent_sym!
    expect(callEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fromSymbol: 'use_module', symbol: 'first_fn', toPath: 'pkg/core.py', toStartLine: 1 }),
        expect.objectContaining({ fromSymbol: 'use_module', symbol: 'second_fn', toPath: 'pkg/core.py', toStartLine: 4 })
      ])
    );
    expect(callEdges.some((e) => e.symbol === 'nonexistent_sym')).toBe(false);
    expect(res.unresolved).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'pkg/client.py', specifier: 'm.nonexistent_sym', reason: 'missing_target' })
      ])
    );

    // Multiple non-shadowed bare calls per import are ALL preserved (use_multi_bare_one, use_multi_bare_two, Holder.method_ok).
    const ffCallers = callEdges.filter((e) => e.symbol === 'first_fn' && ['use_multi_bare_one', 'use_multi_bare_two', 'Holder'].includes(e.fromSymbol ?? ''));
    expect(ffCallers.length).toBe(3);

    // Shadowed calls (param, local assign, module param, method param, module-level rebound) NEVER emit resolved edges!
    expect(callEdges.some((e) => e.fromSymbol === 'shadowed_param')).toBe(false);
    expect(callEdges.some((e) => e.fromSymbol === 'shadowed_local')).toBe(false);
    expect(callEdges.some((e) => e.fromSymbol === 'shadowed_mod_param')).toBe(false);
    expect(callEdges.some((e) => e.fromSymbol === 'calls_rebound')).toBe(false);
    expect(callEdges.some((e) => e.fromSymbol === 'Holder' && e.fromStartLine === 31)).toBe(false);

    expect(res.unresolved.filter((u) => u.reason === 'shadowed_or_reassigned').length).toBeGreaterThanOrEqual(5);
  });

  it('Issue 3: reports syntax-error files separately from filesParsed with sanitized warnings and never executes repo code', () => {
    const dir = makeTempDir('hsm-f2-syntax-safe-');
    const trapMarker = path.join(dir, 'PWNED.txt');
    const marker = 'INTERNAL_BROKEN_SOURCE_SENTINEL_XYZ';
    writeFiles(dir, {
      'pkg/__init__.py': '',
      'pkg/core.py': [
        `open(${JSON.stringify(trapMarker)}, "w").write("executed")`,
        'raise RuntimeError("must never execute")',
        'def target_fn(x):',
        '    return x + 1'
      ].join('\n'),
      'pkg/caller.py': [
        'from .core import target_fn as tf',
        'def run_it():',
        '    return tf(41)'
      ].join('\n'),
      'pkg/broken.py': `def oops(: ${marker}\n    pass\n`
    });

    const ledger = new TaskLedger(dir, { now: () => new Date('2026-01-01T00:00:00Z') });
    const created = ledger.createAndClaim({
      goal: 'Inspect target_fn safely',
      agentId: 'A',
      sourceRefs: ['pkg/core.py'],
      acceptanceCriteria: ['Syntax error isolated']
    });
    ledger.checkpointAndRelease({
      taskId: created.id,
      agentId: 'A',
      expectedRevision: created.revision,
      leaseGeneration: created.leaseGeneration,
      nextAction: 'Check target_fn'
    });
    const res = buildSurgicalEditSlice(dir, ledger.get(created.id)!, { sliceMode: 'full' });

    expect(fs.existsSync(trapMarker)).toBe(false);
    // 3 valid files (__init__.py, core.py, caller.py); 1 broken file reported separately!
    expect(res.coverage.filesParsed).toBe(3);
    expect(res.coverage.syntaxErrorCount).toBe(1);
    expect(res.coverage.syntaxErrorFiles).toEqual([{ path: 'pkg/broken.py', error: 'SyntaxError' }]);
    expect(res.warnings).toContain('Python AST skipped "pkg/broken.py" (SyntaxError).');
    // Sanitized warning & coverage must NEVER leak source secrets or temp absolute paths.
    const serialized = JSON.stringify({ warnings: res.warnings, syntaxErrorFiles: res.coverage.syntaxErrorFiles });
    expect(serialized).not.toContain(marker);
    expect(serialized).not.toContain(dir);
    expect(res.edges.some((e) => e.kind === 'call' && e.fromPath === 'pkg/caller.py' && e.toPath === 'pkg/core.py' && e.symbol === 'target_fn')).toBe(true);
  });

  it('gracefully falls back when Python is unavailable without crashing', () => {
    const spec = loadPilotTask('shiftgrid-python');
    const dir = makeTempDir('hsm-f2-fallback-');
    writeFiles(dir, spec.snapshotFiles!);
    const task = createCheckpointedTask(dir, spec);

    for (const exe of [null, 'nonexistent-python-binary-hsm-test']) {
      clearPythonAstCacheForTests();
      const res = buildSurgicalEditSlice(dir, task, { sliceMode: 'full', pythonExecutable: exe });
      expect(res.edges.length).toBe(0);
      expect(res.estimatedTokens).toBeLessThanOrEqual(TASK_CAPSULE_TOKEN_BUDGET);
      expect(res.text).toContain('Excerpt "shiftgrid/windows.py":');
      expect(res.warnings.some((w) => /Python AST unavailable/i.test(w))).toBe(true);
    }
  });

  it('preserves existing JS/TS behavior on InvoiceKit without invoking Python', () => {
    const spec = loadPilotTask('invoicekit-ts-esm');
    const dir = makeTempDir('hsm-f2-invoicekit-');
    writeFiles(dir, spec.snapshotFiles!);
    const task = createCheckpointedTask(dir, spec);

    const res = buildSurgicalEditSlice(dir, task, { sliceMode: 'full', pythonExecutable: null });
    expect(res.coverage.candidatesConsidered).toBe(8);
    expect(res.coverage.filesParsed).toBe(8);
    expect(res.coverage.syntaxErrorCount).toBeUndefined();
    expect(res.edges.length).toBe(11);
    expect(res.estimatedTokens).toBeLessThanOrEqual(TASK_CAPSULE_TOKEN_BUDGET);
    expect(res.warnings.some((w) => /Python AST/i.test(w))).toBe(false);
    expect(res.text).toContain('Caller "src/invoices/export.ts":10 -> summarizeInvoice ("src/invoices/summary.ts")');
  });

  it('Phase 1G.2: pythonExecutable:null disables AST extraction before cold, warm, partial, and empty cache lookups without manual clearing', () => {
    const uniq = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const makePyFile = (name: string, content: string) => ({
      path: `cache_probe_${uniq}/${name}`,
      content,
      sha256: createHash('sha256').update(content).digest('hex')
    });
    const fileA = makePyFile('mod_a.py', 'def alpha(x):\n    return x + 1\n');
    const fileB = makePyFile('mod_b.py', 'from .mod_a import alpha\ndef beta(x):\n    return alpha(x) + 1\n');
    const fileC = makePyFile('mod_c.py', 'from .mod_b import beta\ndef gamma(x):\n    return beta(x) + 1\n');
    const allFiles = [fileA, fileB, fileC];

    // 1. Empty input with pythonExecutable:null must still return python-disabled.
    const emptyDisabled = parsePythonModulesBatch([], { pythonExecutable: null });
    expect(emptyDisabled).toMatchObject({
      available: false,
      timedOut: false,
      reason: 'python-disabled',
      subprocessMs: 0,
      cacheHits: 0,
      parsedCount: 0
    });
    expect(emptyDisabled.modules.size).toBe(0);

    // 2. Cold cache with pythonExecutable:null: zero hits, zero parses, empty module map.
    const coldDisabled = parsePythonModulesBatch(allFiles, { pythonExecutable: null });
    expect(coldDisabled).toMatchObject({
      available: false,
      timedOut: false,
      reason: 'python-disabled',
      subprocessMs: 0,
      cacheHits: 0,
      parsedCount: 0
    });
    expect(coldDisabled.modules.size).toBe(0);

    // 3. Populate partial cache (only fileA).
    const seedPartial = parsePythonModulesBatch([fileA]);
    expect(seedPartial.available).toBe(true);
    expect(seedPartial.cacheHits).toBe(0);
    expect(seedPartial.parsedCount).toBe(1);
    expect(seedPartial.modules.size).toBe(1);

    // Partial cache with pythonExecutable:null: must NOT return cached fileA or parse fileB/fileC.
    const partialDisabled = parsePythonModulesBatch(allFiles, { pythonExecutable: null });
    expect(partialDisabled).toMatchObject({
      available: false,
      timedOut: false,
      reason: 'python-disabled',
      subprocessMs: 0,
      cacheHits: 0,
      parsedCount: 0
    });
    expect(partialDisabled.modules.size).toBe(0);

    // Confirm fileA stayed cached and fileB/fileC stayed uncached (not mutated by disabled call).
    const warmUpRest = parsePythonModulesBatch(allFiles);
    expect(warmUpRest.available).toBe(true);
    expect(warmUpRest.cacheHits).toBe(1);
    expect(warmUpRest.parsedCount).toBe(2);
    expect(warmUpRest.modules.size).toBe(3);

    // 4. Full warm cache confirmed, then bypassed when pythonExecutable:null.
    const warmConfirm = parsePythonModulesBatch(allFiles);
    expect(warmConfirm.available).toBe(true);
    expect(warmConfirm.cacheHits).toBe(3);
    expect(warmConfirm.parsedCount).toBe(0);
    expect(warmConfirm.modules.size).toBe(3);

    const warmDisabled = parsePythonModulesBatch(allFiles, { pythonExecutable: null });
    expect(warmDisabled).toMatchObject({
      available: false,
      timedOut: false,
      reason: 'python-disabled',
      subprocessMs: 0,
      cacheHits: 0,
      parsedCount: 0
    });
    expect(warmDisabled.modules.size).toBe(0);

    // Warm entries remain intact after disabled call.
    const warmStillIntact = parsePythonModulesBatch(allFiles);
    expect(warmStillIntact.available).toBe(true);
    expect(warmStillIntact.cacheHits).toBe(3);
    expect(warmStillIntact.parsedCount).toBe(0);
    expect(warmStillIntact.modules.size).toBe(3);
  });

  it('Phase 1G.2: ShiftGrid C -> B -> C buildSurgicalEditSlice isolates arm B without manual cache clearing', () => {
    const spec = loadPilotTask('shiftgrid-python');
    const oracleFiles = spec.oracleFiles ?? [];
    const frozenId = 'task_1e100002-0000-4000-8000-000000000002';
    const makeFrozenTask = (dir: string) => {
      const ledger = new TaskLedger(dir, { now: () => new Date('2026-01-01T00:00:00Z') });
      const created = ledger.createAndClaim({
        goal: spec.prompt,
        agentId: 'A',
        sourceRefs: spec.sourceRefs,
        acceptanceCriteria: spec.acceptanceCriteria ?? ['Tests pass']
      });
      ledger.checkpointAndRelease({
        taskId: created.id,
        agentId: 'A',
        expectedRevision: created.revision,
        leaseGeneration: created.leaseGeneration,
        summary: spec.handoffSummary,
        nextAction: spec.nextAction,
        decisions: spec.decisions,
        rejectedApproaches: spec.rejectedApproaches,
        checks: [spec.testCommand.argv.join(' ')]
      });
      for (const name of ['tasks.json', 'tasks.json.bak']) {
        const p = path.join(dir, '.hypersabmemory', name);
        fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replaceAll(created.id, frozenId), 'utf8');
      }
      return ledger.get(frozenId)!;
    };

    const dirC1 = makeTempDir('hsm-g2-c1-');
    const dirB = makeTempDir('hsm-g2-b-');
    const dirC2 = makeTempDir('hsm-g2-c2-');
    for (const d of [dirC1, dirB, dirC2]) writeFiles(d, spec.snapshotFiles!);

    // Run C -> B -> C with NO clearPythonAstCacheForTests() call anywhere.
    const resC1 = buildSurgicalEditSlice(dirC1, makeFrozenTask(dirC1), {
      sliceMode: 'full',
      experimentalAst: true,
      excludePaths: oracleFiles
    });
    const resB = buildSurgicalEditSlice(dirB, makeFrozenTask(dirB), {
      sliceMode: 'full',
      experimentalAst: true,
      excludePaths: oracleFiles,
      pythonExecutable: null
    });
    const resC2 = buildSurgicalEditSlice(dirC2, makeFrozenTask(dirC2), {
      sliceMode: 'full',
      experimentalAst: true,
      excludePaths: oracleFiles
    });

    expect(resC1.coverage.filesParsed).toBe(5);
    expect(resC1.edges.length).toBe(11);
    expect(resB.coverage.filesParsed).toBe(0);
    expect(resB.edges.length).toBe(0);
    expect(resB.warnings.some((w) => /python-disabled/.test(w))).toBe(true);
    expect(resB.text).not.toContain('Caller "shiftgrid/planner.py"');
    expect(createHash('sha256').update(resB.text).digest('hex')).toBe(
      'fd34e9c002c5ea4e03a956cf00471ca187dfedf9b2c116334d458aaa15b3f3c4'
    );
    expect(resC2.coverage.filesParsed).toBe(5);
    expect(resC2.edges.length).toBe(11);
    expect(resC1.incomplete).toBe(false);
    expect(resC2.incomplete).toBe(false);
    expect(resC2.text).toBe(resC1.text);
    // Phase 1H.2 (f5): ranked multi-hop chain edges + deduplicated rendering (f4 keeps prior 1G.2 hash untouched).
    expect(createHash('sha256').update(resC1.text).digest('hex')).toBe(
      'd6bd07c5f97d0194c44273ba86f16738b3f18e3a8434cc9cc944a0904a550954'
    );
  }, 15_000);

  it('Phase 1H.2: bounded 4-hop bidirectional traversal enforces hop cap, handles cycles, and resolves __all__ alias re-exports', () => {
    const dir = makeTempDir('hsm-h2-multihop-');
    writeFiles(dir, {
      'chain/__init__.py': '',
      'chain/m0.py': 'from chain.m1 import fn1\ndef fn0(x):\n    return fn1(x)\n',
      'chain/m1.py': 'from chain.m2 import fn2\ndef fn1(x):\n    return fn2(x)\n',
      'chain/m2.py': 'from chain.m3 import fn3\ndef fn2(x):\n    return fn3(x)\n',
      'chain/m3.py': 'from chain.m4 import fn4\ndef fn3(x):\n    return fn4(x)\n',
      'chain/m4.py': 'from chain.m5 import fn5\ndef fn4(x):\n    return fn5(x)\n',
      'chain/m5.py': 'def fn5(x):\n    return x + 1\n'
    });
    const makeTask = (seedFile: string) => {
      const ledger = new TaskLedger(dir, { now: () => new Date('2026-01-01T00:00:00Z') });
      const created = ledger.createAndClaim({ goal: 'Trace chain', agentId: 'A', sourceRefs: [seedFile], acceptanceCriteria: ['ok'] });
      ledger.checkpointAndRelease({ taskId: created.id, agentId: 'A', expectedRevision: created.revision, leaseGeneration: created.leaseGeneration, nextAction: 'trace' });
      return ledger.get(created.id)!;
    };

    // Forward 4 hops from m0: includes m0->m1->m2->m3->m4, excludes m4->m5.
    const fwd = buildSurgicalEditSlice(dir, makeTask('chain/m0.py'), { sliceMode: 'full' });
    expect(fwd.edges.some((e) => e.fromPath === 'chain/m3.py' && e.toPath === 'chain/m4.py')).toBe(true);
    expect(fwd.edges.some((e) => e.fromPath === 'chain/m4.py' && e.toPath === 'chain/m5.py')).toBe(false);

    // Reverse 4 hops from m5: includes m1->m2->m3->m4->m5, excludes m0->m1.
    const rev = buildSurgicalEditSlice(dir, makeTask('chain/m5.py'), { sliceMode: 'full' });
    expect(rev.edges.some((e) => e.fromPath === 'chain/m1.py' && e.toPath === 'chain/m2.py')).toBe(true);
    expect(rev.edges.some((e) => e.fromPath === 'chain/m0.py' && e.toPath === 'chain/m1.py')).toBe(false);

    // Cycles (direct call cycle + explicit __all__ re-export cycle) terminate cleanly.
    const cycDir = makeTempDir('hsm-h2-cycles-');
    writeFiles(cycDir, {
      'cyc/__init__.py': '',
      'cyc/a.py': 'from cyc.b import fb\ndef fa(n):\n    return fb(n - 1) if n > 0 else 0\n',
      'cyc/b.py': 'from cyc.a import fa\ndef fb(n):\n    return fa(n - 1) if n > 0 else 1\n',
      'cyc/r1.py': 'from cyc.r2 import loop_sym\n__all__ = ["loop_sym"]\n',
      'cyc/r2.py': 'from cyc.r1 import loop_sym\n__all__ = ["loop_sym"]\n',
      'cyc/user.py': 'from cyc.r1 import loop_sym\ndef use():\n    return loop_sym()\n'
    });
    const cycLedger = new TaskLedger(cycDir, { now: () => new Date('2026-01-01T00:00:00Z') });
    const cc = cycLedger.createAndClaim({ goal: 'Inspect cycle', agentId: 'A', sourceRefs: ['cyc/a.py'], acceptanceCriteria: ['terminates'] });
    cycLedger.checkpointAndRelease({ taskId: cc.id, agentId: 'A', expectedRevision: cc.revision, leaseGeneration: cc.leaseGeneration, nextAction: 'check' });
    const cycSlice = buildSurgicalEditSlice(cycDir, cycLedger.get(cc.id)!, { sliceMode: 'full' });
    expect(cycSlice.estimatedTokens).toBeLessThanOrEqual(TASK_CAPSULE_TOKEN_BUDGET);
    expect(cycSlice.edges.some((e) => e.fromPath === 'cyc/a.py' && e.toPath === 'cyc/b.py' && e.symbol === 'fb')).toBe(true);
    expect(cycSlice.edges.some((e) => e.fromPath === 'cyc/b.py' && e.toPath === 'cyc/a.py' && e.symbol === 'fa')).toBe(true);
  });

  it('Phase 1H.2 / 1H.3: exact per-edge provenance binds exemptions to source, target, symbol, and line attribution', () => {
    const dir = makeTempDir('hsm-h3-prov-');
    writeFiles(dir, {
      'pkg/__init__.py': '',
      'pkg/entry.py': 'from pkg.mid import mid_step\ndef run(x):\n    return mid_step(x)\n',
      'pkg/mid.py': 'from pkg.deep import deep_calc\ndef mid_step(x):\n    return deep_calc(x)\n',
      'pkg/deep.py': '# header comment\ndef deep_calc(x):\n    return x * 1000\n',
      'tests/test_pkg.py': 'import unittest\nfrom pkg.entry import run\nclass T(unittest.TestCase):\n    def test_v(self):\n        self.assertEqual(run(7), 7000)\n'
    });
    const spec: RealRepoTaskSpec = {
      taskId: 'prov-test',
      repoId: 'prov-repo',
      language: 'python',
      blockId: 'b1',
      seed: 1,
      prompt: 'Fix pkg',
      sourceRefs: ['pkg/entry.py'],
      oracleFiles: ['tests/test_pkg.py'],
      oracleSensitiveTerms: ['deep_calc', 'pkg/deep.py', '7000', '1000'],
      acceptanceCriteria: ['ok'],
      testCommand: { argv: ['python', '-m', 'unittest'], timeoutMs: 5000 }
    };
    const entrySha = createHash('sha256').update(fs.readFileSync(path.join(dir, 'pkg/entry.py'))).digest('hex');
    const midSha = createHash('sha256').update(fs.readFileSync(path.join(dir, 'pkg/mid.py'))).digest('hex');
    const deepSha = createHash('sha256').update(fs.readFileSync(path.join(dir, 'pkg/deep.py'))).digest('hex');
    const oracleSha = createHash('sha256').update(fs.readFileSync(path.join(dir, 'tests/test_pkg.py'))).digest('hex');

    const callEdge = {
      kind: 'call' as const,
      fromPath: 'pkg/mid.py', fromSha256: midSha, fromStartLine: 3, fromSymbol: 'mid_step',
      toPath: 'pkg/deep.py', toSha256: deepSha, toStartLine: 2, symbol: 'deep_calc'
    };
    const depEdge = {
      kind: 'import' as const,
      fromPath: 'pkg/mid.py', fromSha256: midSha, fromStartLine: 1,
      toPath: 'pkg/deep.py', toSha256: deepSha, toStartLine: 2, symbol: 'deep_calc'
    };
    const verifiedEdges = [callEdge, depEdge];
    const validCallerLine = 'Caller "pkg/mid.py":3 (mid_step) -> deep_calc ("pkg/deep.py")';
    const validDepLine = 'Dep "pkg/mid.py":1 -> "pkg/deep.py":2 deep_calc';

    // Exact rendered Caller and Dep lines pass when independently re-verified on disk.
    expect(() =>
      screenDeliveredPayloadAgainstOracle(`${validCallerLine}\n${validDepLine}`, dir, spec, ['tests/test_pkg.py'], { verifiedEdges })
    ).not.toThrow();

    // Without provenance (e.g. Arm A/B), non-sourceRef sensitive symbol and path are rejected.
    expect(() =>
      screenDeliveredPayloadAgainstOracle(validCallerLine, dir, spec, ['tests/test_pkg.py'])
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle('check pkg/deep.py', dir, spec, ['tests/test_pkg.py'])
    ).toThrow(/contains oracle term/i);

    // Phase 1H.3: fabricated relationship (wrong source/target/symbol pairing) is rejected.
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        'Caller "pkg/entry.py":3 (run) -> deep_calc ("pkg/deep.py")',
        dir, spec, ['tests/test_pkg.py'], { verifiedEdges }
      )
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        'Dep "pkg/entry.py":1 -> "pkg/deep.py":2 deep_calc',
        dir, spec, ['tests/test_pkg.py'], { verifiedEdges }
      )
    ).toThrow(/contains oracle term/i);

    // Phase 1H.3: incorrect line numbers or enclosing symbol are rejected.
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        'Caller "pkg/mid.py":999 (mid_step) -> deep_calc ("pkg/deep.py")',
        dir, spec, ['tests/test_pkg.py'], { verifiedEdges }
      )
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        'Caller "pkg/mid.py":3 (wrong_fn) -> deep_calc ("pkg/deep.py")',
        dir, spec, ['tests/test_pkg.py'], { verifiedEdges }
      )
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        'Dep "pkg/mid.py":2 -> "pkg/deep.py":2 deep_calc',
        dir, spec, ['tests/test_pkg.py'], { verifiedEdges }
      )
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        'Dep "pkg/mid.py":1 -> "pkg/deep.py":1 deep_calc',
        dir, spec, ['tests/test_pkg.py'], { verifiedEdges }
      )
    ).toThrow(/contains oracle term/i);

    // Phase 1H.3: sensitive symbol/path inserted into arbitrary prose alongside a valid rendered edge is rejected.
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        `${validCallerLine}\nNext(data): "Fix deep_calc now"`,
        dir, spec, ['tests/test_pkg.py'], { verifiedEdges }
      )
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        `${validCallerLine}\nPrior notes(data): "Inspect pkg/deep.py"`,
        dir, spec, ['tests/test_pkg.py'], { verifiedEdges }
      )
    ).toThrow(/contains oracle term/i);
    // Trailing text appended to an otherwise valid rendered edge line is rejected.
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        `${validCallerLine} # hint: deep_calc`,
        dir, spec, ['tests/test_pkg.py'], { verifiedEdges }
      )
    ).toThrow(/contains oracle term/i);
    // Valid verifiedEdges entry NOT rendered cannot exempt prose.
    expect(() =>
      screenDeliveredPayloadAgainstOracle('edit deep_calc directly', dir, spec, ['tests/test_pkg.py'], { verifiedEdges })
    ).toThrow(/contains oracle term/i);

    // Forged SHA-256, oracle provenance, wrong live line content, or missing line/kind fields are rejected (fail-closed).
    expect(() =>
      screenDeliveredPayloadAgainstOracle(validCallerLine, dir, spec, ['tests/test_pkg.py'], {
        verifiedEdges: [{ ...callEdge, toSha256: 'f'.repeat(64) }]
      })
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        'Caller "tests/test_pkg.py":1 -> deep_calc ("tests/test_pkg.py")',
        dir, spec, ['tests/test_pkg.py'], {
          verifiedEdges: [{ kind: 'call', fromPath: 'tests/test_pkg.py', fromSha256: oracleSha, fromStartLine: 1, toPath: 'tests/test_pkg.py', toSha256: oracleSha, toStartLine: 1, symbol: 'deep_calc' }]
        }
      )
    ).toThrow(/references protected oracle file/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        'Dep "pkg/mid.py":1 -> "pkg/deep.py":1 deep_calc',
        dir, spec, ['tests/test_pkg.py'], {
          verifiedEdges: [{ ...depEdge, toStartLine: 1 }] // line 1 is `# header comment`, does NOT contain deep_calc!
        }
      )
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(
        'Caller "pkg/entry.py":1 -> deep_calc ("pkg/deep.py")',
        dir, spec, ['tests/test_pkg.py'], {
          verifiedEdges: [{ kind: 'call', fromPath: 'pkg/entry.py', fromSha256: entrySha, fromStartLine: 1, toPath: 'pkg/deep.py', toSha256: deepSha, toStartLine: 2, symbol: 'deep_calc' }]
        }
      )
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(validCallerLine, dir, spec, ['tests/test_pkg.py'], {
        verifiedEdges: [{ fromPath: 'pkg/mid.py', fromSha256: midSha, toPath: 'pkg/deep.py', toSha256: deepSha, symbol: 'deep_calc' }]
      })
    ).toThrow(/contains oracle term/i);

    // Numeric expected values & source literals remain strictly rejected even with valid provenance.
    expect(() =>
      screenDeliveredPayloadAgainstOracle(`${validCallerLine}\nexpected 7000`, dir, spec, ['tests/test_pkg.py'], { verifiedEdges })
    ).toThrow(/contains oracle term/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(`${validCallerLine}\ndivide by 1000`, dir, spec, ['tests/test_pkg.py'], { verifiedEdges })
    ).toThrow(/contains oracle term/i);

    // Protected assertion & oracle path references remain strictly rejected even with valid provenance.
    expect(() =>
      screenDeliveredPayloadAgainstOracle('Caller "tests/test_pkg.py":1 -> run ("pkg/entry.py")', dir, spec, ['tests/test_pkg.py'], { verifiedEdges })
    ).toThrow(/references protected oracle file/i);
    expect(() =>
      screenDeliveredPayloadAgainstOracle(`${validCallerLine}\nself.assertEqual(run(7), 7000)`, dir, spec, ['tests/test_pkg.py'], { verifiedEdges })
    ).toThrow(/contains oracle assertion/i);
  });
});
