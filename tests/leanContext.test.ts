import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { executeTaskTool, type TaskContextCoverage } from '../src/mcp/taskTools.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';

const tempDirs: string[] = [];

function makeWorkspace(prefix = 'hm-lean-ctx-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Lean Context Mode (brief) and Honest Retrieval Coverage Indicator', () => {
  it('validates mutually exclusive brief flags and preserves compact/full behavior', () => {
    const ws = makeWorkspace();
    writeFiles(ws, { 'src/app.ts': 'export const app = 1;\n' });
    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Review src/app.ts initialization',
      acceptanceCriteria: ['Confirm app constant'],
      sourceRefs: ['src/app.ts']
    });

    expect(executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: 'yes' })).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'INVALID_ARGUMENT' } }
    });
    expect(executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true, compact: true })).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'INVALID_ARGUMENT' } }
    });
    expect(executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true, adaptive: true })).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'INVALID_ARGUMENT' } }
    });

    const briefRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!;
    const compactRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, compact: true })!;
    const fullRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, compact: false })!;

    expect(briefRes.isError).not.toBe(true);
    expect(briefRes.structuredContent.mode).toBe('brief');
    expect(compactRes.structuredContent.compact).toBe(true);
    expect(fullRes.structuredContent).toHaveProperty('answerBundle');
    expect(Buffer.byteLength(briefRes.content[0].text, 'utf8')).toBeLessThan(
      Buffer.byteLength(compactRes.content[0].text, 'utf8')
    );
  });

  it('drops empty arrays, unclaimed lease, current SHA-256 hashes, and boilerplate while preserving coordination and guidance', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/exporter.mjs': 'export function exportRecord(r) { return r; }\n',
      'src/store.mjs': 'export function validateStateRecord() { return true; }\n',
      'src/metadata.mjs': 'export function sha256Hex(x) { return String(x); }\n'
    });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember(
      'bug',
      'REJECTED APPROACH: Never add top-level exportSourcePath to StateRecord in src/exporter.mjs.',
      ['rejected-approach'],
      {
        artifacts: ['src/exporter.mjs', 'src/store.mjs'],
        errorsAndFixes: 'Store provenance under record.annotations.artifacts and leave validateStateRecord untouched.'
      }
    );
    const forgotten = mem.remember('decision', 'forgotten secret-marker should never leak', [], {
      artifacts: ['src/exporter.mjs']
    });
    mem.forget(forgotten.id);
    mem.remember(
      'architecture',
      'src/metadata.mjs exports sha256Hex(input) for 64-char hex provenance digests.',
      [],
      { artifacts: ['src/metadata.mjs'] }
    );

    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Record export provenance in src/exporter.mjs',
      constraints: ['Preserve wire compatibility in src/store.mjs'],
      acceptanceCriteria: ['Attach sha256 provenance under annotations'],
      sourceRefs: ['src/exporter.mjs', 'src/store.mjs', 'src/metadata.mjs'],
      nextAction: 'Update src/exporter.mjs using annotations extension point.'
    });

    const unclaimedBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!;
    const payload = unclaimedBrief.structuredContent as Record<string, any>;
    const wireText = unclaimedBrief.content[0].text;

    expect(wireText).not.toContain('secret-marker');
    expect(wireText).not.toMatch(/[a-f0-9]{64}/);
    expect(payload).not.toHaveProperty('lease');
    expect(payload).not.toHaveProperty('decisions');
    expect(payload).not.toHaveProperty('completedWork');
    expect(payload).not.toHaveProperty('openIssues');
    expect(payload).not.toHaveProperty('blockers');
    expect(payload).not.toHaveProperty('attribution');
    expect(payload).not.toHaveProperty('limitation');
    expect(payload).not.toHaveProperty('reread');
    expect(payload.constraints).toEqual(['Preserve wire compatibility in src/store.mjs']);
    expect(payload.memories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          guidance: 'Store provenance under record.annotations.artifacts and leave validateStateRecord untouched.'
        })
      ])
    );
    expect(payload.sources).toEqual(['src/exporter.mjs', 'src/store.mjs', 'src/metadata.mjs']);
    expect(payload.coverage).toEqual({
      relevantReturned: true,
      additionalRetrievalRecommended: false,
      reasons: ['all_task_source_memories_returned']
    });

    // When task IS claimed, brief preserves active lease coordination fields!
    const claimed = ledger.claim({ taskId: task.id, agentId: 'worker-alpha', leaseMinutes: 10 });
    const claimedBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
      .structuredContent as Record<string, any>;
    expect(claimedBrief.lease).toEqual({
      status: 'active',
      generation: claimed.leaseGeneration,
      recordedOwner: 'worker-alpha',
      expiresAt: claimed.leaseExpiresAt
    });
  });

  it('honestly separates returned record counts from relevance and signals when extra retrieval is warranted', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/parser.mjs': 'export function parseCsv(x) { return x; }\n',
      'src/escape.mjs': 'export function quoteHeaderComment(l) { return l; }\n',
      'src/schema.mjs': 'export function normalizeHeaderNames(h) { return h; }\n',
      'src/outside.mjs': 'export const outside = true;\n'
    });
    const mem = new TemporalMemoryEngine(ws);
    for (let i = 0; i < 6; i++) {
      mem.remember('decision', `UNRELATED STREAM RULE ${i}: src/schema.mjs formats NDJSON headers.`, [], {
        artifacts: ['src/schema.mjs', 'src/escape.mjs']
      });
    }
    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Fix RFC-4180 escaped quotes and multiline quoted fields in src/parser.mjs',
      acceptanceCriteria: ['src/escape.mjs and src/schema.mjs remain untouched'],
      sourceRefs: ['src/parser.mjs', 'src/escape.mjs', 'src/schema.mjs'],
      nextAction: 'Implement RFC-4180 parser in src/parser.mjs.'
    });

    const compactPayload = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, compact: true })!
      .structuredContent as { relatedMemories: unknown[]; coverage: TaskContextCoverage };
    // compact returns 5 records yet MUST NOT equate returned count with relevance:
    expect(compactPayload.relatedMemories).toHaveLength(5);
    expect(compactPayload.coverage.relevantReturned).toBe(false);
    expect(compactPayload.coverage.additionalRetrievalRecommended).toBe(false);
    expect(compactPayload.coverage.reasons).toContain('returned_memories_low_relevance');

    const briefPayload = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
      .structuredContent as { memories?: unknown[]; coverage: TaskContextCoverage };
    expect(briefPayload.memories).toBeUndefined();
    expect(briefPayload.coverage).toEqual({
      relevantReturned: false,
      additionalRetrievalRecommended: false,
      reasons: ['checked_task_source_memories_none_relevant']
    });

    // Adding an unlinked workspace memory outside task sourceRefs triggers additionalRetrievalRecommended: true
    mem.remember('decision', 'Parser buffer limit is documented in src/outside.mjs.', [], {
      artifacts: ['src/outside.mjs']
    });
    const withUnlinked = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
      .structuredContent as { coverage: TaskContextCoverage };
    expect(withUnlinked.coverage.additionalRetrievalRecommended).toBe(true);
    expect(withUnlinked.coverage.suggestedTools).toEqual(expect.arrayContaining(['query_evidence', 'get_context']));
    expect(withUnlinked.coverage.reasons).toContain('unlinked_workspace_memories_exist');

    // Modifying a captured source triggers stale warning + grounded_query suggestion
    fs.writeFileSync(path.join(ws, 'src/parser.mjs'), 'export function parseCsv(x) { return [x]; }\n', 'utf8');
    const stalePayload = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
      .structuredContent as Record<string, any>;
    expect(stalePayload.staleSources).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'src/parser.mjs', status: 'modified' })]));
    expect(stalePayload.warnings.some((w: string) => w.includes('src/parser.mjs: modified'))).toBe(true);
    expect(stalePayload.coverage.additionalRetrievalRecommended).toBe(true);
    expect(stalePayload.coverage.suggestedTools).toContain('grounded_query');
  });

  it('exposes brief: true over real stdio MCP without creating Memory.md', async () => {
    const ws = makeWorkspace();
    writeFiles(ws, { 'src/retry.ts': 'export const RETRIES = 3;\n' });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'Cap retries at 3 attempts with decorrelated jitter.', [], { artifacts: ['src/retry.ts'] });
    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Implement retry bounds in src/retry.ts',
      constraints: ['Never exceed 3 attempts'],
      acceptanceCriteria: ['Retry stops after 3 attempts'],
      sourceRefs: ['src/retry.ts'],
      nextAction: 'Update src/retry.ts.'
    });

    const client = new Client({ name: 'lean-ctx-stdio-test', version: '1.0.0' });
    const cli = path.resolve('dist/cli/index.js');
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [cli, 'mcp'],
          cwd: ws,
          stderr: 'pipe'
        })
      );
      const list = await client.listTools();
      const tool = list.tools.find((t) => t.name === 'hypersabmemory_task_context')!;
      expect(tool.inputSchema.properties?.brief).toEqual({ type: 'boolean' });

      const mcpBrief = await client.callTool({
        name: 'hypersabmemory_task_context',
        arguments: { taskId: task.id, brief: true }
      });
      expect(mcpBrief.isError).not.toBe(true);
      expect(mcpBrief.structuredContent).toMatchObject({
        mode: 'brief',
        taskId: task.id,
        constraints: ['Never exceed 3 attempts'],
        coverage: { relevantReturned: true, additionalRetrievalRecommended: false }
      });
      expect(fs.existsSync(path.join(ws, 'Memory.md'))).toBe(false);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('achieves zero lost constraints/warnings and substantial byte reduction across scripted 10-fixture matrix', () => {
    // 4 existing-task shapes + 6 unseen fixtures evaluated deterministically via scripted consumer
    const scenarios: Array<{
      name: string;
      files: Record<string, string>;
      memories: Array<{ category: 'decision' | 'bug' | 'architecture' | 'general'; content: string; artifacts: string[]; errorsAndFixes?: string; forgotten?: boolean }>;
      modifyAfterCreate?: Record<string, string>;
      taskInput: Parameters<TaskLedger['create']>[0] & { openIssues?: string[] };
      requiredTokens: string[];
      forbiddenNoiseCountMax: number;
      expectAdditionalRetrieval?: boolean;
      requiresFullEscalationForProvenance?: boolean;
    }> = [
      {
        name: 'E1:rejected-approach',
        files: {
          'src/exporter.mjs': 'export function exportRecord(r) { return r; }\n',
          'src/store.mjs': 'export function validateStateRecord() { return true; }\n',
          'src/metadata.mjs': 'export function sha256Hex(x) { return String(x); }\n'
        },
        memories: [
          {
            category: 'bug',
            content: 'REJECTED APPROACH: Avoid top-level exportSourcePath on StateRecord in src/exporter.mjs.',
            artifacts: ['src/exporter.mjs', 'src/store.mjs'],
            errorsAndFixes: 'Do NOT modify validateStateRecord in src/store.mjs.'
          },
          { category: 'decision', content: 'Store export provenance in record.annotations.artifacts.', artifacts: ['src/exporter.mjs'] },
          { category: 'architecture', content: 'src/metadata.mjs exports sha256Hex(input).', artifacts: ['src/metadata.mjs'] }
        ],
        taskInput: {
          goal: 'Record export provenance in src/exporter.mjs',
          acceptanceCriteria: ['validateStateRecord stays unmodified'],
          sourceRefs: ['src/exporter.mjs', 'src/store.mjs', 'src/metadata.mjs'],
          nextAction: 'Update src/exporter.mjs using annotations.artifacts.'
        },
        requiredTokens: ['exportSourcePath', 'Do NOT modify validateStateRecord', 'annotations.artifacts', 'sha256Hex'],
        forbiddenNoiseCountMax: 0
      },
      {
        name: 'E2:stale-constraint-change',
        files: {
          'src/config.mjs': 'export const DEFAULT_TIMEOUT_MS = 5000;\n',
          'src/retry.mjs': 'export function computeRetryPlan() { return null; }\n',
          'src/policy.mjs': 'export function clampDelay(x) { return x; }\n'
        },
        memories: [
          { category: 'decision', content: 'V1: maxAttempts=5 timeout=5000ms', artifacts: ['src/retry.mjs'], forgotten: true },
          { category: 'decision', content: 'V2 ACTIVE: maxAttempts=3, maxBackoffMs=1500, jitter=decorrelated via src/config.mjs.', artifacts: ['src/retry.mjs', 'src/config.mjs'] },
          { category: 'architecture', content: 'src/policy.mjs exports clampDelay(ms, maxBackoffMs, budget).', artifacts: ['src/policy.mjs'] }
        ],
        modifyAfterCreate: { 'src/config.mjs': 'export const DEFAULT_TIMEOUT_MS = 2500;\n' },
        taskInput: {
          goal: 'Implement computeRetryPlan in src/retry.mjs using DEFAULT_TIMEOUT_MS budget',
          constraints: ['Never hardcode 5000ms'],
          acceptanceCriteria: ['maxAttempts=3 and maxBackoffMs=1500 enforced'],
          sourceRefs: ['src/retry.mjs', 'src/config.mjs', 'src/policy.mjs'],
          decisions: ['V1: maxAttempts=5 timeout=5000ms'],
          nextAction: 'Reconcile stale config hash and implement src/retry.mjs.'
        },
        requiredTokens: ['Never hardcode 5000ms', 'src/config.mjs: modified', 'historical_unverified', 'maxAttempts=3'],
        forbiddenNoiseCountMax: 0,
        expectAdditionalRetrieval: true
      },
      {
        name: 'E3:noisy-32-history',
        files: {
          'src/eviction.mjs': 'export function purgeByPrefix() {}\n',
          'src/router.mjs': 'export function invalidateRouteNamespace() {}\n',
          'src/metrics.mjs': 'export const m = 1;\n',
          'src/auth.mjs': 'export const a = 1;\n',
          'src/codec.mjs': 'export const c = 1;\n'
        },
        memories: [
          ...Array.from({ length: 12 }, (_, i) => ({
            category: 'decision' as const,
            content: `Metric rule ${i}: bucket histogram cap fixed.`,
            artifacts: [i % 2 === 0 ? 'src/metrics.mjs' : 'src/auth.mjs']
          })),
          { category: 'decision', content: "EVICTION BOUNDARY: match delimiter ':' or '/' only in src/eviction.mjs.", artifacts: ['src/eviction.mjs', 'src/router.mjs'] },
          { category: 'decision', content: 'EVICTION GENERATION: increment store.generation in purgeByPrefix and invalidateRouteNamespace.', artifacts: ['src/eviction.mjs', 'src/router.mjs'] },
          ...Array.from({ length: 12 }, (_, i) => ({
            category: 'decision' as const,
            content: `Codec frame rule ${i}: big endian header.`,
            artifacts: ['src/codec.mjs']
          }))
        ],
        taskInput: {
          goal: 'Fix prefix boundary purge in src/eviction.mjs and src/router.mjs',
          acceptanceCriteria: ['Unrelated auth, metrics, and codec modules stay untouched'],
          sourceRefs: ['src/eviction.mjs', 'src/router.mjs', 'src/metrics.mjs', 'src/auth.mjs', 'src/codec.mjs'],
          nextAction: 'Enforce boundary delimiter and generation increment in src/eviction.mjs.'
        },
        requiredTokens: ['EVICTION BOUNDARY', 'EVICTION GENERATION', 'stay untouched'],
        forbiddenNoiseCountMax: 0
      },
      {
        name: 'E4:negative-control',
        files: {
          'src/parser.mjs': 'export function parseCsv(x) { return x; }\n',
          'src/escape.mjs': 'export function quoteHeaderComment(x) { return x; }\n',
          'src/schema.mjs': 'export function normalizeHeaderNames(x) { return x; }\n'
        },
        memories: Array.from({ length: 8 }, (_, i) => ({
          category: 'decision' as const,
          content: `Unrelated diagnostic rule ${i}: src/schema.mjs banner formatting.`,
          artifacts: ['src/schema.mjs', 'src/escape.mjs']
        })),
        taskInput: {
          goal: 'Support RFC-4180 escaped quotes in src/parser.mjs',
          acceptanceCriteria: ['src/escape.mjs and src/schema.mjs remain untouched'],
          sourceRefs: ['src/parser.mjs', 'src/escape.mjs', 'src/schema.mjs'],
          nextAction: 'Implement RFC-4180 quoting in src/parser.mjs.'
        },
        requiredTokens: ['remain untouched'],
        forbiddenNoiseCountMax: 0
      },
      {
        name: 'U1:small-task',
        files: { 'src/cache.ts': 'export const C = 1;\n' },
        memories: [
          { category: 'decision', content: 'Key cache entries by SHA-256 of canonical request.', artifacts: ['src/cache.ts'] },
          { category: 'architecture', content: 'Cache TTL defaults to 300s.', artifacts: ['src/cache.ts'] }
        ],
        taskInput: {
          goal: 'Add cache lookup in src/cache.ts',
          constraints: ['Bound cache memory to 64MB'],
          acceptanceCriteria: ['Cache hits avoid upstream call'],
          sourceRefs: ['src/cache.ts'],
          nextAction: 'Wire TTL check in src/cache.ts.'
        },
        requiredTokens: ['Bound cache memory to 64MB', 'SHA-256', '300s'],
        forbiddenNoiseCountMax: 0
      },
      {
        name: 'U2:unseen-noisy',
        files: { 'src/lock.ts': 'export const L = 1;\n', 'src/ui.ts': 'export const U = 1;\n', 'src/log.ts': 'export const G = 1;\n' },
        memories: [
          { category: 'decision', content: 'FENCE INVARIANT: monotonic lease token checked in src/lock.ts.', artifacts: ['src/lock.ts'] },
          ...Array.from({ length: 10 }, (_, i) => ({
            category: 'decision' as const,
            content: `UI banner spacing ${i} uses 2 spaces.`,
            artifacts: i % 2 === 0 ? ['src/ui.ts'] : ['src/log.ts']
          }))
        ],
        taskInput: {
          goal: 'Enforce fence token check in src/lock.ts',
          constraints: ['Fail closed on lock conflict'],
          acceptanceCriteria: ['Rejects stale fence writes'],
          sourceRefs: ['src/lock.ts', 'src/ui.ts', 'src/log.ts'],
          nextAction: 'Check generation inside src/lock.ts.'
        },
        requiredTokens: ['FENCE INVARIANT', 'Fail closed on lock conflict'],
        forbiddenNoiseCountMax: 0
      },
      {
        name: 'U3:conflict-superseded',
        files: { 'src/pool.ts': 'export const maxSockets = 8;\n', 'docs/pool.md': 'Decision: Keep maxSockets at 8.\n' },
        memories: [
          { category: 'decision', content: 'V1 unbounded pool', artifacts: ['src/pool.ts'], forgotten: true },
          { category: 'decision', content: 'V2 pool cap maxSockets=8 with keepAlive=true.', artifacts: ['src/pool.ts', 'docs/pool.md'] }
        ],
        taskInput: {
          goal: 'Resolve socket cap in src/pool.ts',
          constraints: ['Cap maxSockets at 8'],
          acceptanceCriteria: ['Reconcile conflict before merging'],
          sourceRefs: ['src/pool.ts', 'docs/pool.md'],
          openIssues: ['Conflict: V1 docs contradict V2 maxSockets=8 setting'],
          nextAction: 'Run grounded query on docs/pool.md.'
        },
        requiredTokens: ['Recorded conflicts remain unresolved', 'Cap maxSockets at 8', 'V2 pool cap maxSockets=8'],
        forbiddenNoiseCountMax: 0,
        expectAdditionalRetrieval: true
      },
      {
        name: 'U4:stale-source',
        files: { 'src/limits.md': 'Decision: Limit 100.\n', 'src/limiter.ts': 'export const N = 1;\n' },
        memories: [{ category: 'decision', content: 'Hold limiter at 50 req/s.', artifacts: ['src/limiter.ts'] }],
        modifyAfterCreate: { 'src/limits.md': 'Decision: Limit 40.\n' },
        taskInput: {
          goal: 'Align src/limiter.ts with src/limits.md',
          constraints: ['Never exceed documented cap'],
          acceptanceCriteria: ['Verify src/limits.md after re-read'],
          sourceRefs: ['src/limits.md', 'src/limiter.ts'],
          decisions: ['Limit 100.'],
          nextAction: 'Re-read src/limits.md.'
        },
        requiredTokens: ['src/limits.md: modified', 'Never exceed documented cap', 'Hold limiter at 50 req/s'],
        forbiddenNoiseCountMax: 0,
        expectAdditionalRetrieval: true
      },
      {
        name: 'U5:no-relevant-memory',
        files: { 'src/urlSign.ts': 'export const S = 1;\n' },
        memories: [],
        taskInput: {
          goal: 'Sort query keys cleanly in src/urlSign.ts',
          constraints: ['Preserve percent encoding'],
          acceptanceCriteria: ['Canonical query order is alphabetical'],
          sourceRefs: ['src/urlSign.ts'],
          nextAction: 'Update src/urlSign.ts.'
        },
        requiredTokens: ['Preserve percent encoding'],
        forbiddenNoiseCountMax: 0
      },
      {
        name: 'U6:detailed-provenance',
        files: {
          'docs/dec.md': 'Decision: Keep audit trail local.\nRationale: EU data residency.\n',
          'docs/con.md': 'Decision-Source: docs/dec.md\nConstraint: Audit records never leave EU storage.\n'
        },
        memories: [{ category: 'decision', content: 'Pin bucket storage region to EU-central.', artifacts: ['docs/dec.md'] }],
        taskInput: {
          goal: 'Verify local audit trail residency rules',
          constraints: ['Include verified source hashes in audit report'],
          acceptanceCriteria: ['Cross-file Decision and Constraint verified'],
          sourceRefs: ['docs/dec.md', 'docs/con.md'],
          decisions: ['Keep audit trail local.'],
          nextAction: 'Confirm provenance hashes before editing.'
        },
        requiredTokens: ['Keep audit trail local.', 'Audit records never leave EU storage.', 'Include verified source hashes'],
        forbiddenNoiseCountMax: 0,
        requiresFullEscalationForProvenance: true
      }
    ];

    for (const s of scenarios) {
      const ws = makeWorkspace(`hm-eval-${s.name.slice(0, 6).replace(/[^a-zA-Z0-9_-]/g, '-')}-`);
      writeFiles(ws, s.files);
      if (s.memories.length) {
        const mem = new TemporalMemoryEngine(ws);
        for (const m of s.memories) {
          const rec = mem.remember(m.category, m.content, [], {
            artifacts: m.artifacts,
            ...(m.errorsAndFixes ? { errorsAndFixes: m.errorsAndFixes } : {})
          });
          if (m.forgotten) mem.forget(rec.id);
        }
      }
      const ledger = new TaskLedger(ws);
      const { openIssues, ...createArgs } = s.taskInput;
      let task = ledger.create(createArgs);
      if (openIssues?.length) {
        const claimed = ledger.claim({ taskId: task.id, agentId: 'seed' });
        task = ledger.checkpointAndRelease({
          taskId: task.id,
          agentId: 'seed',
          expectedRevision: claimed.revision,
          leaseGeneration: claimed.leaseGeneration,
          openIssues
        });
      }
      if (s.modifyAfterCreate) {
        for (const [rel, content] of Object.entries(s.modifyAfterCreate)) {
          fs.writeFileSync(path.join(ws, rel), content, 'utf8');
        }
      }

      const briefCall = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!;
      const compactCall = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, compact: true })!;
      const fullCall = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, compact: false })!;

      const briefBytes = Buffer.byteLength(briefCall.content[0].text, 'utf8');
      const compactBytes = Buffer.byteLength(compactCall.content[0].text, 'utf8');
      const fullBytes = Buffer.byteLength(fullCall.content[0].text, 'utf8');
      expect(briefBytes, `${s.name} brief < compact`).toBeLessThan(compactBytes);
      expect(compactBytes, `${s.name} compact < full`).toBeLessThan(fullBytes);

      const briefPayload = briefCall.structuredContent as Record<string, any>;
      expect(TokenCompressor.estimateTokens(briefCall.content[0].text)).toBeLessThanOrEqual(700);
      for (const tok of s.requiredTokens) {
        expect(briefCall.content[0].text, `${s.name} missing token: ${tok}`).toContain(tok);
      }
      if (s.expectAdditionalRetrieval !== undefined) {
        expect(briefPayload.coverage.additionalRetrievalRecommended, s.name).toBe(s.expectAdditionalRetrieval);
      }
      if (s.requiresFullEscalationForProvenance) {
        expect(briefPayload.details).toBe('compact|full');
        const fullSources = (fullCall.structuredContent.sources ?? []) as Array<{ sha256: string }>;
        expect(fullSources.every((item) => /^[a-f0-9]{64}$/.test(item.sha256))).toBe(true);
      }
      if (s.forbiddenNoiseCountMax === 0 && (s.name === 'E3:noisy-32-history' || s.name === 'E4:negative-control' || s.name === 'U2:unseen-noisy')) {
        const returned = (briefPayload.memories ?? []) as Array<{ statement: string }>;
        const bad = returned.filter((m) => /Metric rule|Codec frame|Unrelated diagnostic|UI banner/.test(m.statement));
        expect(bad, `${s.name} returned noise`).toHaveLength(0);
      }
    }
  });
});
