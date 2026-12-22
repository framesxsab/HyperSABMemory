import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { collectImplementationEvidence, parseModuleForSurgicalSlice, resolveRelativeModulePath, SURGICAL_SLICE_LIMITS } from '../src/memory/implementationEvidence.js';
import { buildSurgicalEditSlice, normalizeHostCommand } from '../src/harness/surgicalSlice.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

const source = (path: string, content: string) => ({
  path, content, status: 'current' as const,
  sha256: createHash('sha256').update(content).digest('hex'),
  currentSha256: createHash('sha256').update(content).digest('hex')
});
const implementation = source('src/shipment.ts', 'export function totalPallets() { return 6; }');
function links(imports: string, body = "check('counts pallets', () => verify(tally()).toBe(6));") {
  const spec = source('spec/shipments.spec.ts', imports + '\n' + body);
  return collectImplementationEvidence('Where is totalPallets implemented and which tests exercise it?', [implementation, spec]).tests;
}
const helpers = "import { it as check, expect as verify } from 'vitest';";
const target = "import { totalPallets as tally } from '../src/shipment.js';";

describe('runtime bindings for implementation evidence', () => {
  it('keeps current value-import links and reports execution as unverified', () => {
    expect(links(helpers + '\n' + target)).toMatchObject([{
      symbol: 'totalPallets', execution: 'unverified',
      source: { path: 'spec/shipments.spec.ts', freshness: 'current', startLine: 3 },
      target: { path: implementation.path, sha256: implementation.sha256, freshness: 'current' }
    }]);
  });

  it.each([
    helpers + "\nimport type { totalPallets as tally } from '../src/shipment.js';",
    helpers + "\nimport { type totalPallets as tally } from '../src/shipment.js';",
    "import type { it as check, expect as verify } from 'vitest';\n" + target,
    "import { it as check, type expect as verify } from 'vitest';\n" + target,
    "import { type it as check, expect as verify } from 'vitest';\n" + target,
    helpers + "\nimport { type it as check } from 'vitest';\n" + target,
    helpers + "\nimport { totalPallets as tally } from '../src/unrelated.js';"
  ])('does not link erased, ambiguous, or unrelated imports: %s', imports => {
    expect(links(imports)).toEqual([]);
  });

  it('does not resolve a shadowed name to the imported declaration', () => {
    expect(links(helpers + '\n' + target,
      "check('shadow', () => { const tally = () => 6; verify(tally()).toBe(6); });")).toEqual([]);
  });

  it('isolates valid and shadowed imports across batched test files and invalidates same-size changes', () => {
    const validSpec = source('spec/valid.test.ts', `${helpers}\n${target}\ncheck('valid counts', () => verify(tally()).toBe(6));`);
    const shadowedSpec = source('spec/shadow.test.ts', `${helpers}\n${target}\ncheck('shadow counts', () => { const tally = () => 6; verify(tally()).toBe(6); });`);
    const erasedSpec = source('spec/erased.test.ts', `${helpers}\nimport type { totalPallets as tally } from '../src/shipment.js';\ncheck('erased counts', () => verify(tally()).toBe(6));`);
    const query = 'Where is totalPallets implemented and which tests exercise it?';

    const first = collectImplementationEvidence(query, [implementation, shadowedSpec, erasedSpec, validSpec]);
    expect(first.tests.map(item => ({ name: item.name, path: item.source.path }))).toEqual([
      { name: 'valid counts', path: 'spec/valid.test.ts' }
    ]);

    const sameSizeEditedSpec = source(
      'spec/valid.test.ts',
      `${helpers}\n${target}\ncheck('still counts', () => verify(tally()).toBe(6));`
    );
    expect(sameSizeEditedSpec.content.length).toBe(validSpec.content.length);
    const second = collectImplementationEvidence(query, [implementation, shadowedSpec, erasedSpec, sameSizeEditedSpec]);
    expect(second.tests.map(item => ({ name: item.name, path: item.source.path }))).toEqual([
      { name: 'still counts', path: 'spec/valid.test.ts' }
    ]);
  });
});

describe('parameterized curried and tagged-template test attribution (Sprint 4.3)', () => {
  it('links antfu/ni style extensionless relative it.each tests to isVerbatimSpec with unverified execution', () => {
    const specImpl = source(
      'src/catalog/spec.ts',
      [
        'const SEMVER_RANGE_RE = /^\\s*(?:v?\\d)/;',
        'export function isVerbatimSpec(spec: string): boolean {',
        '  if (spec === "*") return true;',
        '  if (spec.includes(":")) return true;',
        '  return SEMVER_RANGE_RE.test(spec);',
        '}'
      ].join('\n')
    );
    const niSpecTest = source(
      'test/programmatic/catalog-spec.spec.ts',
      [
        "import { describe, expect, it } from 'vitest'",
        "import { isVerbatimSpec } from '../../src/catalog/spec'",
        '',
        "describe('isVerbatimSpec', () => {",
        "  const verbatim = ['0.28.1', 'v1.2.3', '*', 'workspace:*']",
        "  it.each(verbatim)('keeps %s as typed', (spec) => {",
        '    expect(isVerbatimSpec(spec)).toBe(true)',
        '  })',
        '',
        "  it.each(['latest', 'next'])('resolves the dist-tag %s', (spec) => {",
        '    expect(isVerbatimSpec(spec)).toBe(false)',
        '  })',
        '})'
      ].join('\n')
    );

    const evidence = collectImplementationEvidence(
      'Where is isVerbatimSpec implemented and which tests call it?',
      [specImpl, niSpecTest]
    );

    expect(evidence.code).toHaveLength(1);
    expect(evidence.code[0].symbol).toBe('isVerbatimSpec');
    expect(evidence.tests.map(item => ({
      symbol: item.symbol,
      name: item.name,
      execution: item.execution,
      path: item.source.path,
      startLine: item.source.startLine,
      targetSha: item.target.sha256
    }))).toEqual([
      {
        symbol: 'isVerbatimSpec',
        name: 'keeps %s as typed',
        execution: 'unverified',
        path: 'test/programmatic/catalog-spec.spec.ts',
        startLine: 7,
        targetSha: specImpl.sha256
      },
      {
        symbol: 'isVerbatimSpec',
        name: 'resolves the dist-tag %s',
        execution: 'unverified',
        path: 'test/programmatic/catalog-spec.spec.ts',
        startLine: 11,
        targetSha: specImpl.sha256
      }
    ]);
  });

  it('links aliased test.each, tagged-template it.each, and class method calls inside parameterized callbacks', () => {
    const calcImpl = source(
      'src/pricing/calc.ts',
      'export function totalPallets(n: number) { return n + 6; }\nexport class RateTable { rate(v: number) { return v * 2; } }'
    );
    const paramSpec = source(
      'spec/pricing/calc.spec.ts',
      [
        "import { it as check, test as runCase, expect as verify } from 'vitest';",
        "import { totalPallets as tally, RateTable } from '../../src/pricing/calc.js';",
        'const table = new RateTable();',
        "check.each([1, 2])('aliased it.each %s', (n) => verify(tally(n)).toBe(n + 6));",
        "runCase.each([3])('test.each %s', (n) => verify(tally(n)).toBe(9));",
        'check.each`input\\n${1}`(`template each $input`, ({ input }) => verify(tally(input)).toBe(7));',
        "runCase.each([4])('class method %s', (v) => verify(table.rate(v)).toBe(8));"
      ].join('\n')
    );

    const fnEvidence = collectImplementationEvidence(
      'Where is totalPallets implemented and which tests call it?',
      [calcImpl, paramSpec]
    );
    expect(fnEvidence.tests.map(item => [item.name, item.source.startLine, item.execution])).toEqual([
      ['aliased it.each %s', 4, 'unverified'],
      ['test.each %s', 5, 'unverified'],
      ['template each $input', 6, 'unverified']
    ]);

    const methodEvidence = collectImplementationEvidence(
      'Where is rate implemented and which tests call it?',
      [calcImpl, paramSpec]
    );
    expect(methodEvidence.tests).toMatchObject([
      { symbol: 'RateTable.rate', name: 'class method %s', execution: 'unverified', source: { startLine: 7 } }
    ]);
  });

  it.each([
    [
      'shadowed callback parameter hides imported symbol',
      "import { it as check, expect as verify } from 'vitest';\nimport { totalPallets as tally } from '../src/shipment.js';\ncheck.each([() => 6])('shadow param', (tally) => verify(tally()).toBe(6));"
    ],
    [
      'shadowed block variable hides imported symbol',
      "import { it, expect } from 'vitest';\nimport { totalPallets } from '../src/shipment.js';\nit.each([1])('shadow local', () => { const totalPallets = () => 6; expect(totalPallets()).toBe(6); });"
    ],
    [
      'shadowed it object is ignored',
      "import { expect } from 'vitest';\nimport { totalPallets } from '../src/shipment.js';\nconst it = { each: (_rows: unknown[]) => (_name: string, _fn: () => void) => {} };\nit.each([1])('shadow it', () => expect(totalPallets()).toBe(6));"
    ],
    [
      'shadowed expect helper is ignored',
      "import { it } from 'vitest';\nimport { totalPallets } from '../src/shipment.js';\nconst expect = (_v: unknown) => ({ toBe: (_e: unknown) => {} });\nit.each([1])('shadow expect', () => expect(totalPallets()).toBe(6));"
    ],
    [
      'type-only target import is ignored',
      "import { it, expect } from 'vitest';\nimport type { totalPallets } from '../src/shipment.js';\nit.each([1])('type target', () => expect(totalPallets()).toBe(6));"
    ],
    [
      'type-only vitest it import is ignored',
      "import { type it, expect } from 'vitest';\nimport { totalPallets } from '../src/shipment.js';\nit.each([1])('type it', () => expect(totalPallets()).toBe(6));"
    ],
    [
      'unrelated imported helper call does not link totalPallets',
      "import { it, expect } from 'vitest';\nimport { totalPallets } from '../src/shipment.js';\nimport { helperFn } from '../src/helper.js';\nit.each([1])('unrelated call', () => expect(helperFn()).toBe(6));"
    ],
    [
      'node:test test.each is not falsely recognized as vitest parameterized helper',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { totalPallets } from '../src/shipment.js';\ntest.each([1])('node test each', () => assert.equal(totalPallets(), 6));"
    ],
    [
      'it.skip.each and zero-arg it.each() and comments/strings do not link',
      "import { it, expect } from 'vitest';\nimport { totalPallets } from '../src/shipment.js';\n// it.each([1])('comment', () => expect(totalPallets()).toBe(6));\nconst doc = \"it.each([1])('str', () => expect(totalPallets()).toBe(6))\";\nit.skip.each([1])('skipped', () => expect(totalPallets()).toBe(6));\nit.each()('empty', () => expect(totalPallets()).toBe(6));"
    ]
  ])('rejects false parameterized links: %s', (_label, specContent) => {
    const helper = source('src/helper.js', 'export function helperFn() { return 6; }');
    const spec = source('spec/shipments.spec.ts', specContent);
    expect(
      collectImplementationEvidence('Where is totalPallets implemented and which tests exercise it?', [implementation, helper, spec]).tests
    ).toEqual([]);
  });
});

describe('surgical edit slice (Phase 1 / Pillar 1)', () => {
  const makeTempRepo = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-surgical-slice-'));
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    return dir;
  };

  it('resolves static CJS exports, destructured require, literal property access, and local index.js re-exports while rejecting dynamic/ambiguous forms', () => {
    const available = new Set(['src/index.js', 'src/jobs/ship.js', 'src/dispatch/notice.js', 'src/ambig.js', 'src/ambig.ts']);
    expect(resolveRelativeModulePath('test/dispatch.test.js', '../src', available)).toEqual({ resolved: 'src/index.js' });
    expect(resolveRelativeModulePath('src/index.js', './ambig', available)).toEqual({ unresolved: 'ambiguous_extension' });

    const mod = parseModuleForSurgicalSlice(
      'src/index.js',
      [
        "exports.ship = require('./jobs/ship').ship;",
        "const { notice } = require('./dispatch/notice');",
        'const dyn = require(moduleName);',
        'exports[key] = 1;',
        "// require('./fake').shouldBeIgnored();"
      ].join('\n'),
      'a'.repeat(64)
    );
    expect(mod.exports.map(e => e.name)).toContain('ship');
    expect(mod.imports.some(i => i.specifier === './jobs/ship' && i.importedName === 'ship')).toBe(true);
    expect(mod.imports.some(i => i.specifier === './dispatch/notice' && i.importedName === 'notice' && i.kind === 'cjs_destructured')).toBe(true);
    expect(mod.imports.some(i => i.specifier === './fake')).toBe(false);
    expect(mod.unresolved.some(u => u.reason === 'dynamic_require')).toBe(true);
    expect(mod.unresolved.some(u => u.reason === 'computed_export')).toBe(true);
    expect(SURGICAL_SLICE_LIMITS.maxCandidatePaths).toBe(64);
    expect(SURGICAL_SLICE_LIMITS.maxParsedFiles).toBe(20);
    expect(SURGICAL_SLICE_LIMITS.maxImportDepth).toBe(2);
    expect(SURGICAL_SLICE_LIMITS.deadlineMs).toBe(150);
  });

  it('builds verified slice with full SHA-256 edges, caller, assertion (unverified), README constraints, check plan, and framing-only ablation toggle', () => {
    const dir = makeTempRepo({
      'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node --test test/*.test.js' } }),
      'README.md': '# Demo\n\nRun npm test with Node 22+.\nKeep the public entry points intact.\n',
      'src/dispatch/notice.js': "const { helper } = require('./helper');\nexports.notice = msg => helper(msg.key);\n",
      'src/dispatch/helper.js': 'exports.helper = k => String(k);\n',
      'src/jobs/ship.js': "const { notice } = require('../dispatch/notice');\nexports.ship = msg => notice(msg);\n",
      'src/index.js': "exports.ship = require('./jobs/ship').ship;\n",
      'test/dispatch.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert/strict');",
        "const { ship } = require('../src');",
        "test('sends once', () => { assert.equal(ship({ key: 'a' }), 'a'); });"
      ].join('\n') + '\n',
      // Excluded test via .gitignore
      '.gitignore': 'ignored-tests/\n',
      'ignored-tests/secret.test.js': "const { notice } = require('../src/dispatch/notice');\n// api_key=sk-1234567890abcdef\n"
    });
    try {
      const ledger = new TaskLedger(dir);
      const created = ledger.createAndClaim({
        goal: 'Fix duplicate shipment emails',
        acceptanceCriteria: ['All checks pass'],
        sourceRefs: ['src/dispatch/notice.js'],
        agentId: 'agent-a'
      });
      ledger.checkpointAndRelease({
        taskId: created.id,
        agentId: 'agent-a',
        expectedRevision: created.revision,
        leaseGeneration: created.leaseGeneration,
        checks: ['node --test'],
        nextAction: 'Adjust key derivation'
      });

      const task = ledger.get(created.id);
      const fullSlice = buildSurgicalEditSlice(dir, task); // default is full (verified AST slice)
      const framingOnly = buildSurgicalEditSlice(dir, task, { sliceMode: 'framing-only' });
      const compatSlice = buildSurgicalEditSlice(dir, task, { sliceMode: 'full', experimentalAst: true });

      expect(fullSlice.sliceMode).toBe('full');
      expect(compatSlice.text).toBe(fullSlice.text);
      expect(fullSlice.estimatedTokens).toBeLessThanOrEqual(600);
      expect(TokenCompressor.estimateTokens(fullSlice.text)).toBeLessThanOrEqual(600);
      expect(fullSlice.edges.every(e => /^[a-f0-9]{64}$/.test(e.fromSha256) && /^[a-f0-9]{64}$/.test(e.toSha256))).toBe(true);
      expect(fullSlice.edges.some(e => e.fromPath === 'src/jobs/ship.js' && e.toPath === 'src/dispatch/notice.js')).toBe(true);
      expect(fullSlice.edges.some(e => e.kind === 'assertion' && e.execution === 'unverified')).toBe(true);
      expect(fullSlice.edges.some(e => e.fromPath.includes('ignored-tests'))).toBe(false);
      expect(fullSlice.checkPlan.scriptCommand).toBe('node --test test/*.test.js');
      expect(fullSlice.checkPlan.equivalenceNote).toContain('distinct discovery semantics');
      expect(fullSlice.readmeConstraints.some(line => line.includes('npm test'))).toBe(true);
      expect(fullSlice.dirtyStatus.status).toBe('clean');

      // Explicit framing-only ablation omits AST edges while preserving excerpt + check plan + framing
      expect(framingOnly.sliceMode).toBe('framing-only');
      expect(framingOnly.edges).toEqual([]);
      expect(framingOnly.checkPlan.scriptCommand).toBe('node --test test/*.test.js');
      expect(framingOnly.text).not.toContain('Caller ');
      expect(framingOnly.text).toContain('Excerpt ');
      expect(fullSlice.text).toContain('Caller "src/jobs/ship.js"');

      // MCP surgical: true defaults to full (verified AST slice), does NOT duplicate slice text or dump edges into structuredContent!
      const mcpRes = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: task.id, surgical: true });
      expect(mcpRes?.isError).not.toBe(true);
      expect(mcpRes?.content[0].text).toContain('mode:full');
      expect(mcpRes?.structuredContent?.slice).toBeUndefined();
      expect(mcpRes?.structuredContent?.edges).toBeUndefined();
      expect((mcpRes?.structuredContent?.edgeCount as number)).toBeGreaterThan(0);

      const mcpFraming = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: task.id, surgical: true, sliceMode: 'framing-only' });
      expect(mcpFraming?.isError).not.toBe(true);
      expect(mcpFraming?.content[0].text).toContain('mode:framing-only');
      expect(mcpFraming?.structuredContent?.edgeCount).toBe(0);

      const mcpFull = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: task.id, surgical: true, sliceMode: 'full', experimentalAst: true });
      expect(mcpFull?.isError).not.toBe(true);
      expect(mcpFull?.content[0].text).toContain('mode:full');
      expect(mcpFull?.structuredContent?.slice).toBeUndefined();
      expect(mcpFull?.structuredContent?.edges).toBeUndefined();
      expect((mcpFull?.structuredContent?.edgeCount as number)).toBeGreaterThan(0);

      const conflict = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: task.id, surgical: true, brief: true });
      expect(conflict?.isError).toBe(true);
      expect(conflict?.structuredContent?.error).toMatchObject({ code: 'INVALID_ARGUMENT' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('suppresses drifted nextAction, discloses multi-hunk diffs, handles non-ASCII paths, and emits bounded incomplete notice on mandatory overflow', () => {
    const nonAsciiFile = 'src/café/helper.js';
    const dir = makeTempRepo({
      'package.json': JSON.stringify({ name: 'drift-demo', scripts: { test: 'node --test test/*.test.js' } }),
      'src/provider.js': Array.from({ length: 20 }, (_, i) => `const line${i} = ${i};`).join('\n') + '\n',
      [nonAsciiFile]: 'exports.val = () => 1;\n'
    });
    try {
      const ledger = new TaskLedger(dir);
      const created = ledger.createAndClaim({
        goal: 'Honor provider contract',
        acceptanceCriteria: ['No stale field usage'],
        sourceRefs: ['src/provider.js', nonAsciiFile],
        agentId: 'a'
      });
      ledger.checkpointAndRelease({
        taskId: created.id,
        agentId: 'a',
        expectedRevision: created.revision,
        leaseGeneration: created.leaseGeneration,
        nextAction: 'OBSOLETE_PLAN_USE_NET_MINOR',
        checks: ['node --test']
      });

      // Mutate TWO separated hunks in src/provider.js
      const updated = Array.from({ length: 20 }, (_, i) => {
        if (i === 1) return `const line${i} = 111;`;
        if (i === 17) return `const line${i} = 999;`;
        return `const line${i} = ${i};`;
      }).join('\n') + '\n';
      fs.writeFileSync(path.join(dir, 'src/provider.js'), updated, 'utf8');

      const task = ledger.get(created.id);
      const driftedSlice = buildSurgicalEditSlice(dir, task);
      expect(driftedSlice.drifted).toBe(true);
      expect(driftedSlice.text).not.toContain('OBSOLETE_PLAN_USE_NET_MINOR');
      expect(driftedSlice.text).toContain('Prior plan suppressed due to drift');
      expect(driftedSlice.text).toContain('more hunk(s); incomplete');
      expect(driftedSlice.text).toContain(nonAsciiFile);
      expect(driftedSlice.dirtyStatus).toEqual({ status: 'dirty', paths: ['src/provider.js'] });
      // Original ledger record remains intact
      expect(ledger.get(created.id).nextAction).toBe('OBSOLETE_PLAN_USE_NET_MINOR');

      // Mandatory overflow (via wrapper overhead) emits incomplete notice <= 600 tokens with INCOMPLETE preserved
      const overflowSlice = buildSurgicalEditSlice(dir, task, { extraWrapperChars: 2100 });
      expect(overflowSlice.incomplete).toBe(true);
      expect(overflowSlice.estimatedTokens).toBeLessThanOrEqual(600);
      expect(overflowSlice.readTarget).toBeTruthy();
      expect(overflowSlice.text).toContain('INCOMPLETE:');
      expect(overflowSlice.text).toContain('Read target:');
      expect(overflowSlice.text).not.toMatch(/patch directly/i);

      // Extreme wrapper overhead (2350 and 2400 chars) MUST stay strictly <= 600 estimated tokens!
      const wrap2350 = buildSurgicalEditSlice(dir, task, { extraWrapperChars: 2350 });
      expect(wrap2350.incomplete).toBe(true);
      expect(wrap2350.estimatedTokens).toBeLessThanOrEqual(600);
      expect(wrap2350.text).toContain('INCOMPLETE');

      const wrap2400 = buildSurgicalEditSlice(dir, task, { extraWrapperChars: 2400 });
      expect(wrap2400.incomplete).toBe(true);
      expect(wrap2400.estimatedTokens).toBeLessThanOrEqual(600);
      expect(wrap2400.text).toBe('');

      // Verified target excerpt is RETAINED when only a dependency drifted (non-ASCII helper is current).
      expect(driftedSlice.text).toContain(`Excerpt ${JSON.stringify(nonAsciiFile)}:`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles identically named helpers across files and changed package.json scripts without false linking', () => {
    const dir = makeTempRepo({
      'package.json': JSON.stringify({ name: 'dup-helpers', scripts: { test: 'node --test custom/*.test.js' } }),
      'src/a/format.js': 'exports.format = v => `a:${v}`;\n',
      'src/b/format.js': 'exports.format = v => `b:${v}`;\n',
      'src/useA.js': "const { format } = require('./a/format');\nexports.run = () => format(1);\n",
      'src/useB.js': "const { format } = require('./b/format');\nexports.run = () => format(2);\n"
    });
    try {
      const ledger = new TaskLedger(dir);
      const task = ledger.create({
        goal: 'Update formatter A',
        acceptanceCriteria: ['Only touches A'],
        sourceRefs: ['src/a/format.js']
      });
      const slice = buildSurgicalEditSlice(dir, task, { sliceMode: 'full', experimentalAst: true });
      expect(slice.edges.some(e => e.fromPath === 'src/useA.js' && e.toPath === 'src/a/format.js')).toBe(true);
      expect(slice.edges.some(e => e.fromPath === 'src/useB.js')).toBe(false);
      expect(slice.checkPlan.scriptCommand).toBe('node --test custom/*.test.js');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P6 regression: blocks shadowed params, unrelated assertions, ignored package.json, superseded seeds, dropped hazards, and undercounted byte budgets', () => {
    const dir = makeTempRepo({
      '.gitignore': 'package.json\n',
      'package.json': JSON.stringify({ name: 'p6-ignored', scripts: { test: 'node --test secret/*.test.js' } }),
      'src/target.js': 'exports.f = x => x + 1;\n',
      'src/superseded.js': 'exports.oldFn = () => 0;\n',
      'src/shadow.js': [
        "const { f } = require('./target');",
        'exports.run = function(f) { return f(1); };'
      ].join('\n') + '\n',
      'test/unrelated.test.js': [
        "const test = require('node:test');",
        "const assert = require('node:assert/strict');",
        "const { f } = require('../src/target');",
        "test('unrelated', () => { assert.equal(1, 1); });"
      ].join('\n') + '\n',
      'src/p1.js': 'exports.p1 = 1;\n',
      'src/p2.js': 'exports.p2 = 2;\n',
      'src/p3.js': 'exports.p3 = 3;\n',
      'src/p4.js': 'exports.p4 = 4;\n',
      'src/p5.js': 'exports.p5 = 5;\n'
    });
    try {
      const ledger = new TaskLedger(dir);
      const task = ledger.create({
        goal: 'P6 guard test',
        acceptanceCriteria: ['All hazards retained'],
        constraints: ['CONSTRAINT_ONE', 'CONSTRAINT_TWO', 'CONSTRAINT_THREE'],
        sourceRefs: ['src/target.js', 'src/superseded.js', 'src/p1.js', 'src/p2.js', 'src/p3.js', 'src/p4.js', 'src/p5.js']
      });
      // Mark superseded.js superseded and mutate p5.js (the 5th pin!)
      const rec = ledger.get(task.id);
      const claimed = ledger.claim({ taskId: rec.id, agentId: 'a' });
      ledger.checkpoint({
        taskId: claimed.id,
        agentId: 'a',
        expectedRevision: claimed.revision,
        leaseGeneration: claimed.leaseGeneration,
        supersededPaths: ['src/superseded.js']
      });
      fs.writeFileSync(path.join(dir, 'src/p5.js'), 'exports.p5 = 999;\n', 'utf8');

      const slice = buildSurgicalEditSlice(dir, ledger.get(task.id), { sliceMode: 'full', experimentalAst: true });
      // Ignored package.json script MUST NOT leak!
      expect(slice.checkPlan.scriptCommand).toBeUndefined();
      // Shadowed parameter `f` MUST NOT produce a call edge!
      expect(slice.edges.some(e => e.fromPath === 'src/shadow.js' && e.kind === 'call')).toBe(false);
      // Unrelated assert.equal(1, 1) MUST NOT produce an assertion edge!
      expect(slice.edges.some(e => e.fromPath === 'test/unrelated.test.js' && e.kind === 'assertion')).toBe(false);
      // Superseded ref MUST NOT seed graph discovery!
      expect(slice.edges.some(e => e.fromPath === 'src/superseded.js' || e.toPath === 'src/superseded.js')).toBe(false);
      // ALL 3 constraints AND 5th drifted pin MUST appear (never sliced off)!
      expect(slice.drifted).toBe(true);
      expect(slice.text).toContain('CONSTRAINT_THREE');
      expect(slice.text).toContain('src/p5.js');
      // Bytes read charges ALL actual reads including pins & candidates!
      expect(slice.coverage.totalBytesRead).toBeGreaterThan(100);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P6 regression: enforces totalBytesRead cap across candidate scans and reports true elapsed time', () => {
    const bigFiles: Record<string, string> = {
      'src/seed.js': 'exports.s = () => 1;\n'
    };
    for (let i = 0; i < 9; i += 1) {
      bigFiles[`src/big_${i}.js`] = `exports.b${i} = "${'x'.repeat(195_000)}";\n`;
    }
    const dir = makeTempRepo(bigFiles);
    try {
      const ledger = new TaskLedger(dir);
      const task = ledger.create({
        goal: 'Byte cap check',
        acceptanceCriteria: ['Caps reads'],
        sourceRefs: ['src/seed.js']
      });
      const slice = buildSurgicalEditSlice(dir, task, { sliceMode: 'full', experimentalAst: true });
      expect(slice.coverage.totalBytesRead).toBeLessThanOrEqual(SURGICAL_SLICE_LIMITS.maxTotalBytes);
      expect(slice.coverage.truncated || slice.coverage.deadlineExceeded).toBe(true);
      expect(slice.incomplete).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('v1.7.0 polish: shows body lines past imports, preserves decisions, drops stubby README labels, normalizes host paths, and holds <=600 CLI/MCP caps', () => {
    expect(normalizeHostCommand('C:\\nvm4w\\nodejs\\node.exe --experimental-strip-types --test test/invoice.test.ts'))
      .toBe('node --experimental-strip-types --test test/invoice.test.ts');
    expect(normalizeHostCommand('"C:\\Python314\\python.exe" -m unittest discover -s tests'))
      .toBe('python -m unittest discover -s tests');
    expect(normalizeHostCommand('/usr/local/bin/node --test')).toBe('node --test');
    expect(normalizeHostCommand('/usr/bin/python3 -m pytest')).toBe('python3 -m pytest');
    expect(normalizeHostCommand('npx vitest run')).toBe('npx vitest run');
    expect(normalizeHostCommand('node --test /Users/alice/dev/app/test/a.test.js /opt/tools/runner.mjs', '/Users/alice/dev/app'))
      .toBe('node --test <repo>/test/a.test.js runner.mjs');
    expect(normalizeHostCommand('python -m unittest D:\\work\\proj\\tests\\t.py C:\\Users\\alice\\cfg.ini', 'D:\\work\\proj'))
      .toBe('python -m unittest <repo>/tests/t.py cfg.ini');
    expect(normalizeHostCommand('node --test /home/dev/repo/test/x.test.js /usr/share/foo.js'))
      .toBe('node --test x.test.js foo.js');

    const dir = makeTempRepo({
      'package.json': JSON.stringify({ name: 'polish-demo', scripts: { test: 'C:\\nvm4w\\nodejs\\node.exe --test test/*.test.js' } }),
      'README.md': [
        '# Demo',
        'Contract:',
        'Preserve integer minor-unit invariants across all settlement callers.'
      ].join('\n') + '\n',
      'src/credit.js': [
        "const { quote } = require('./clearing');",
        "const { entry } = require('./entry');",
        'exports.credit = claim => {',
        '  const result = quote(claim);',
        '  return entry(result.reference, claim.grossMinor);',
        '};'
      ].join('\n') + '\n',
      'src/clearing.js': 'exports.quote = claim => ({ reference: claim.id, total: claim.grossMinor });\n',
      'src/entry.js': 'exports.entry = (ref, amt) => ({ ref, amt });\n'
    });
    try {
      const ledger = new TaskLedger(dir);
      const created = ledger.createAndClaim({
        goal: 'Fix credit rounding path',
        acceptanceCriteria: ['Checks pass'],
        sourceRefs: ['src/credit.js'],
        agentId: 'a'
      });
      ledger.checkpointAndRelease({
        taskId: created.id,
        agentId: 'a',
        expectedRevision: created.revision,
        leaseGeneration: created.leaseGeneration,
        decisions: ['Apply discount before tax using integer minor units.'],
        checks: ['C:\\nvm4w\\nodejs\\node.exe --test test/*.test.js']
      });
      const task = ledger.get(created.id);
      const slice = buildSurgicalEditSlice(dir, task, { sliceMode: 'full' });
      expect(slice.estimatedTokens).toBeLessThanOrEqual(600);
      const sliceWords = slice.text.trim() ? slice.text.trim().split(/\s+/).length : 0;
      expect(Math.max(Math.ceil(slice.text.length / 3.2), Math.ceil(sliceWords * 1.35))).toBeLessThanOrEqual(600);
      // Body lines past leading require boilerplate (shows buggy L5!)
      expect(slice.text).toContain('L5: return entry(result.reference, claim.grossMinor);');
      expect(slice.text).not.toContain('L1: const { quote } = require');
      // Decisions preserved ahead of filler
      expect(slice.text).toContain('Prior notes(data): "Apply discount before tax using integer minor units."');
      // Degenerate "Contract:" README stub omitted; substantive constraint kept
      expect(slice.text).not.toContain('README(data): "Contract:"');
      expect(slice.text).toContain('Preserve integer minor-unit invariants');
      // Host executable path normalized cleanly
      expect(slice.text).not.toMatch(/nvm4w|node\.exe/i);
      expect(slice.text).toContain('Reported check: npm test ("node --test test/*.test.js")');

      // Extreme wrapper caps remain strictly <= 600 tokens
      const wrap2350 = buildSurgicalEditSlice(dir, task, { extraWrapperChars: 2350 });
      expect(wrap2350.estimatedTokens).toBeLessThanOrEqual(600);
      const wrap2400 = buildSurgicalEditSlice(dir, task, { extraWrapperChars: 2400 });
      expect(wrap2400.estimatedTokens).toBeLessThanOrEqual(600);

      // MCP wrapper parity check
      const mcpRes = executeTaskTool(dir, ledger, 'hypersabmemory_task_context', { taskId: task.id, surgical: true, sliceMode: 'full' });
      expect(mcpRes?.isError).not.toBe(true);
      expect((mcpRes?.structuredContent?.estimatedTokens as number)).toBeLessThanOrEqual(600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
