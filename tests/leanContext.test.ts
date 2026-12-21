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
import { normalizeWorkspaceSourcePath } from '../src/harness/taskSources.js';
import { sourceKey } from '../src/memory/groundedSearch.js';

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
          evidenceOrigin: 'unknown_unhashed',
          guidance: 'Store provenance under record.annotations.artifacts and leave validateStateRecord untouched.'
        })
      ])
    );
    expect(payload.sources).toEqual(['src/exporter.mjs', 'src/store.mjs', 'src/metadata.mjs']);
    expect(payload.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'inferred',
      evaluation: 'partial_retrieval',
      relevantReturned: true,
      historicalEvidenceStatus: 'unknown_unhashed',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query', 'query_evidence', 'get_context'],
      reasons: ['historical_memory_origin_unverified', 'inferred_scope_best_effort']
    });

    const explicitPayload = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['src/exporter.mjs', 'src/store.mjs', 'src/metadata.mjs']
    })!.structuredContent as Record<string, any>;
    expect(explicitPayload.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'explicit',
      evaluation: 'evaluated_with_matches',
      relevantReturned: true,
      historicalEvidenceStatus: 'unknown_unhashed',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['historical_memory_origin_unverified', 'explicit_scope_matches_returned']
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
      .structuredContent as { relatedMemories: unknown[]; coverage?: TaskContextCoverage };
    // compact preserves Dev R10 shape with NO brief coverage contract attached:
    expect(compactPayload.relatedMemories).toHaveLength(5);
    expect(compactPayload).not.toHaveProperty('coverage');

    const briefPayload = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
      .structuredContent as { memories?: unknown[]; coverage: TaskContextCoverage };
    expect(briefPayload.memories).toBeUndefined();
    // Explicit scope is absent while workspace has active memories: never recommend stopping solely from inferred zero matches
    expect(briefPayload.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'inferred',
      evaluation: 'partial_retrieval',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: true,
      suggestedTools: ['query_evidence', 'get_context'],
      reasons: ['inferred_scope_best_effort', 'evaluated_task_sources_no_relevant_matches']
    });

    // Authoritative explicit scope CAN return evaluated_zero_matches + additionalRetrievalRecommended: false when clean
    const explicitZeroPayload = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['src/parser.mjs'],
      excludePaths: ['src/schema.mjs', 'src/escape.mjs']
    })!.structuredContent as { memories?: unknown[]; coverage: TaskContextCoverage };
    expect(explicitZeroPayload.memories).toBeUndefined();
    expect(explicitZeroPayload.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'explicit',
      evaluation: 'evaluated_zero_matches',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: false,
      reasons: ['explicit_scope_no_matches']
    });

    // Adding an unlinked workspace memory outside task sourceRefs triggers partial_retrieval + additionalRetrievalRecommended: true
    mem.remember('decision', 'Parser buffer limit is documented in src/outside.mjs.', [], {
      artifacts: ['src/outside.mjs']
    });
    const withUnlinked = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
      .structuredContent as { coverage: TaskContextCoverage };
    expect(withUnlinked.coverage.evaluation).toBe('partial_retrieval');
    expect(withUnlinked.coverage.historicalEvidenceStatus).toBe('none');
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
      expect(tool.inputSchema.properties?.includePaths).toEqual({ type: 'array', items: { type: 'string', minLength: 1 } });
      expect(tool.inputSchema.properties?.excludePaths).toEqual({ type: 'array', items: { type: 'string', minLength: 1 } });

      const mcpBrief = await client.callTool({
        name: 'hypersabmemory_task_context',
        arguments: { taskId: task.id, brief: true, includePaths: ['src/retry.ts'] }
      });
      expect(mcpBrief.isError).not.toBe(true);
      expect(mcpBrief.structuredContent).toMatchObject({
        mode: 'brief',
        taskId: task.id,
        constraints: ['Never exceed 3 attempts'],
        retrievalScope: { mode: 'explicit', readOnly: true, includePaths: ['src/retry.ts'] },
        memories: [expect.objectContaining({ evidenceOrigin: 'unknown_unhashed' })],
        coverage: {
          scope: 'task_linked_memories_only',
          scopeMode: 'explicit',
          evaluation: 'evaluated_with_matches',
          relevantReturned: true,
          historicalEvidenceStatus: 'unknown_unhashed',
          additionalRetrievalRecommended: true,
          suggestedTools: ['grounded_query']
        }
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
  }, 15_000);

  it('Finding 1: interprets negative constraints across phrasings and mixed clauses without promoting excluded paths into positive signals', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/parser.mjs': 'export function parseCsv(x) { return x; }\n',
      'src/escape.mjs': 'export function escapeFn() { return 1; }\n',
      'src/schema.mjs': 'export function schemaFn() { return 2; }\n',
      'src/banner.mjs': 'export function bannerFn() { return 3; }\n',
      'src/legacy.mjs': 'export function legacyFn() { return 4; }\n',
      'src/config.mjs': 'export function configFn() { return 5; }\n'
    });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'PARSER INVARIANT: handle RFC-4180 doubled quotes inside src/parser.mjs.', [], {
      artifacts: ['src/parser.mjs']
    });
    mem.remember('decision', 'ESCAPE NOISE: quoteHeaderComment belongs to src/escape.mjs.', [], { artifacts: ['src/escape.mjs'] });
    mem.remember('decision', 'SCHEMA NOISE: normalizeHeaderNames belongs to src/schema.mjs.', [], { artifacts: ['src/schema.mjs'] });
    mem.remember('decision', 'BANNER NOISE: banner layout rule in src/banner.mjs.', [], { artifacts: ['src/banner.mjs'] });
    mem.remember('decision', 'LEGACY NOISE: keep fallback helper in src/legacy.mjs.', [], { artifacts: ['src/legacy.mjs'] });
    mem.remember('decision', 'CONFIG NOISE: default flags in src/config.mjs.', [], { artifacts: ['src/config.mjs'] });

    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: "Fix quoting in src/parser.mjs; don't modify src/escape.mjs or avoid editing src/legacy.mjs",
      constraints: [
        'Update src/parser.mjs only; keep src/banner.mjs intact',
        'No changes to src/config.mjs; do not touch src/schema.mjs'
      ],
      acceptanceCriteria: ['src/parser.mjs passes tests; must not alter src/escape.mjs without touching src/banner.mjs'],
      nextAction: 'Edit src/parser.mjs and leave src/schema.mjs untouched; src/config.mjs remain unchanged.',
      sourceRefs: ['src/parser.mjs', 'src/escape.mjs', 'src/schema.mjs', 'src/banner.mjs', 'src/legacy.mjs', 'src/config.mjs']
    });

    const brief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
      .structuredContent as Record<string, any>;

    // All negative constraints are preserved verbatim in delivered output
    expect(brief.goal).toContain("don't modify src/escape.mjs");
    expect(brief.constraints).toEqual([
      'Update src/parser.mjs only; keep src/banner.mjs intact',
      'No changes to src/config.mjs; do not touch src/schema.mjs'
    ]);
    expect(brief.nextAction).toContain('leave src/schema.mjs untouched');

    // Explicit authoritative scope filters strictly to src/parser.mjs while keeping constraints verbatim
    const explicitBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['src/parser.mjs'],
      excludePaths: ['src/escape.mjs', 'src/schema.mjs', 'src/banner.mjs', 'src/legacy.mjs', 'src/config.mjs']
    })!.structuredContent as Record<string, any>;

    expect(explicitBrief.goal).toContain("don't modify src/escape.mjs");
    expect(explicitBrief.constraints).toEqual([
      'Update src/parser.mjs only; keep src/banner.mjs intact',
      'No changes to src/config.mjs; do not touch src/schema.mjs'
    ]);
    expect(explicitBrief.nextAction).toContain('leave src/schema.mjs untouched');
    expect(explicitBrief.memories).toHaveLength(1);
    expect(explicitBrief.memories[0].statement).toContain('PARSER INVARIANT');
    expect(explicitBrief.retrievalScope).toEqual({
      mode: 'explicit',
      readOnly: true,
      includePaths: ['src/parser.mjs'],
      excludePaths: ['src/escape.mjs', 'src/schema.mjs', 'src/banner.mjs', 'src/legacy.mjs', 'src/config.mjs']
    });
    expect(explicitBrief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'explicit',
      evaluation: 'evaluated_with_matches',
      relevantReturned: true,
      historicalEvidenceStatus: 'unknown_unhashed',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['historical_memory_origin_unverified', 'explicit_scope_matches_returned']
    });

    // Without explicit scope, inferred mode conservatively retains best-effort hits and marks partial_retrieval
    const inferredBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
      .structuredContent as Record<string, any>;
    expect(inferredBrief.memories.some((m: { statement: string }) => m.statement.includes('PARSER INVARIANT'))).toBe(true);
    expect(inferredBrief.coverage.scopeMode).toBe('inferred');
    expect(inferredBrief.coverage.evaluation).toBe('partial_retrieval');
    expect(inferredBrief.coverage.additionalRetrievalRecommended).toBe(true);
    expect(inferredBrief.coverage.reasons).toContain('inferred_scope_best_effort');
  });

  it('Finding 2: distinguishes unavailable retrieval conditions while preserving fail-closed corrupt store integrity', () => {
    const ws = makeWorkspace();
    writeFiles(ws, { 'src/app.ts': 'export const app = 1;\n' });
    const ledger = new TaskLedger(ws);
    const noSourceTask = ledger.create({
      goal: 'Check startup',
      acceptanceCriteria: ['Confirm app boots']
    });
    const sourcedTask = ledger.create({
      goal: 'Check src/app.ts startup',
      acceptanceCriteria: ['Confirm app boots'],
      sourceRefs: ['src/app.ts']
    });

    // 1. No memory store artifacts + inferred scope -> unavailable, yet carries scope uncertainty & advises grounded_query
    const noStoreBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: sourcedTask.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(noStoreBrief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'inferred',
      evaluation: 'unavailable',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['no_memory_store_artifacts', 'inferred_scope_best_effort']
    });

    // 2. Store exists, no captured task sources -> unavailable + get_context/query_evidence recommended
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'Boot check order matters.', [], { artifacts: ['src/app.ts'] });
    const noSourceBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: noSourceTask.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(noSourceBrief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'unspecified',
      evaluation: 'unavailable',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: true,
      suggestedTools: ['get_context', 'query_evidence'],
      reasons: ['no_task_sources_captured']
    });

    // 3. Store exists, all captured task sources changed -> unavailable + stale_or_missing_sources
    fs.writeFileSync(path.join(ws, 'src/app.ts'), 'export const app = 2;\n', 'utf8');
    const allStaleBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: sourcedTask.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(allStaleBrief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'inferred',
      evaluation: 'unavailable',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query', 'query_evidence'],
      reasons: ['no_current_task_sources', 'stale_or_missing_sources']
    });

    // 4. Corrupt store artifact MUST still fail closed with MEMORY_STORE_UNREADABLE (preserving R6 integrity)
    fs.writeFileSync(path.join(ws, 'src/app.ts'), 'export const app = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.hypersabmemory', 'memory_store.json'), '{not-valid-json', 'utf8');
    fs.rmSync(path.join(ws, '.hypersabmemory', 'memory_store.json.bak'), { force: true });
    const corruptBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: sourcedTask.id,
      brief: true
    })!;
    expect(corruptBrief.isError).toBe(true);
    expect(corruptBrief.structuredContent).toMatchObject({
      error: { code: 'MEMORY_STORE_UNREADABLE' }
    });
  });

  it('Finding 3: preserves R10 compact, full, and adaptive behavior including empty-source store short-circuit and corrupt-store fail-closed', () => {
    const ws = makeWorkspace();
    writeFiles(ws, { 'src/app.ts': 'export const app = 1;\n' });
    const ledger = new TaskLedger(ws);
    const noSourceTask = ledger.create({
      goal: 'Task with no sourceRefs',
      acceptanceCriteria: ['Proceed safely']
    });
    const withSourceTask = ledger.create({
      goal: 'Task with sourceRefs',
      acceptanceCriteria: ['Verify src/app.ts'],
      sourceRefs: ['src/app.ts']
    });

    // Inject corrupt store artifact after creating tasks
    fs.writeFileSync(path.join(ws, '.hypersabmemory', 'memory_store.json'), '{corrupt-store', 'utf8');

    // Dev R10 short-circuit: when currentTaskSources is empty, compact/full/adaptive MUST NOT open TemporalMemoryEngine
    for (const args of [
      { taskId: noSourceTask.id, compact: true },
      { taskId: noSourceTask.id, compact: false },
      { taskId: noSourceTask.id, adaptive: true }
    ]) {
      const res = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', args)!;
      expect(res.isError, JSON.stringify(args)).not.toBe(true);
      expect(res.structuredContent).not.toHaveProperty('coverage');
    }

    // When captured sources ARE present, compact and full MUST fail closed with MEMORY_STORE_UNREADABLE just like Dev R10
    for (const args of [
      { taskId: withSourceTask.id, compact: true },
      { taskId: withSourceTask.id, compact: false }
    ]) {
      const res = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', args)!;
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code: 'MEMORY_STORE_UNREADABLE' }
      });
    }
  });

  it('Finding 4 (C5 cross-task drift): never mistakes current Task B source hashes for historical memory verification', () => {
    const ws = makeWorkspace();
    writeFiles(ws, { 'src/rateLimiter.ts': 'export const MAX_RPS = 10;\n' });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'Legacy Task A decision: hold MAX_RPS at 10 req/s in src/rateLimiter.ts.', [], {
      artifacts: ['src/rateLimiter.ts']
    });

    // File changes later, BEFORE Task B captures current sources
    fs.writeFileSync(path.join(ws, 'src/rateLimiter.ts'), 'export const MAX_RPS = 50;\n', 'utf8');
    const ledger = new TaskLedger(ws);
    const taskB = ledger.create({
      goal: 'Audit rate limit setting in src/rateLimiter.ts',
      acceptanceCriteria: ['Verify current MAX_RPS constant'],
      sourceRefs: ['src/rateLimiter.ts'],
      nextAction: 'Compare historical policy against current src/rateLimiter.ts.'
    });

    const explicitBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: taskB.id,
      brief: true,
      includePaths: ['src/rateLimiter.ts']
    })!.structuredContent as Record<string, any>;

    expect(explicitBrief.sources).toEqual(['src/rateLimiter.ts']);
    expect(explicitBrief.staleSources).toBeUndefined();
    expect(explicitBrief.memories).toHaveLength(1);
    expect(explicitBrief.memories[0].evidenceOrigin).toBe('unknown_unhashed');
    expect(explicitBrief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'explicit',
      evaluation: 'evaluated_with_matches',
      relevantReturned: true,
      historicalEvidenceStatus: 'unknown_unhashed',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['historical_memory_origin_unverified', 'explicit_scope_matches_returned']
    });
    expect(explicitBrief.decisionsStatus).toBeUndefined();
    expect(explicitBrief.warnings).toBeUndefined();
  });
});

describe('Explicit Retrieval Scope Architecture (brief includePaths / excludePaths)', () => {
  it('supports explicit includePaths and excludePaths across single, multiple, and multi-source memories without authorizing modifications', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/glyph.ts': 'export const G = 1;\n',
      'src/press.ts': 'export const P = 1;\n',
      'src/alpha.ts': 'export const A = 1;\n',
      'src/beta.ts': 'export const B = 1;\n',
      'src/gamma.ts': 'export const C = 1;\n'
    });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'GLYPH RULE: Kerning baseline alignment.', [], { artifacts: ['src/glyph.ts'] });
    mem.remember('decision', 'PRESS RULE: 300dpi CMYK calibration.', [], { artifacts: ['src/press.ts'] });
    mem.remember('decision', 'SHARED RULE: Cross-module contract between glyph and press.', [], {
      artifacts: ['src/glyph.ts', 'src/press.ts']
    });
    mem.remember('decision', 'ALPHA RULE: Frame delimiter check.', [], { artifacts: ['src/alpha.ts'] });
    mem.remember('decision', 'BETA RULE: Sequence monotonic check.', [], { artifacts: ['src/beta.ts'] });
    mem.remember('decision', 'GAMMA RULE: Gamma curve table.', [], { artifacts: ['src/gamma.ts'] });

    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Align src/glyph.ts but src/press.ts must remain unchanged',
      constraints: ['src/press.ts must remain unchanged', 'Keep gamma untouched'],
      acceptanceCriteria: ['Verify glyph framing without touching press'],
      sourceRefs: ['src/glyph.ts', 'src/press.ts', 'src/alpha.ts', 'src/beta.ts', 'src/gamma.ts']
    });

    // 1. includePaths + excludePaths retains single-source glyph AND multi-source (glyph+press) while excluding press-only
    const incExc = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['./src\\glyph.ts'],
      excludePaths: ['src/press.ts']
    })!.structuredContent as Record<string, any>;
    expect(incExc.constraints).toEqual(['src/press.ts must remain unchanged', 'Keep gamma untouched']);
    expect(incExc.retrievalScope).toEqual({
      mode: 'explicit',
      readOnly: true,
      includePaths: ['src/glyph.ts'],
      excludePaths: ['src/press.ts']
    });
    const incExcStatements = incExc.memories.map((m: { statement: string }) => m.statement);
    expect(incExcStatements).toEqual(expect.arrayContaining([
      'GLYPH RULE: Kerning baseline alignment.',
      'SHARED RULE: Cross-module contract between glyph and press.'
    ]));
    expect(incExcStatements).toHaveLength(2);
    expect(incExc.unverified).toBe(true);

    // 2. Multiple included and multiple excluded paths with normalization & deduplication
    const multi = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['src/alpha.ts', 'src/beta.ts', './src/alpha.ts'],
      excludePaths: ['src/press.ts', 'src/gamma.ts']
    })!.structuredContent as Record<string, any>;
    expect(multi.retrievalScope).toEqual({
      mode: 'explicit',
      readOnly: true,
      includePaths: ['src/alpha.ts', 'src/beta.ts'],
      excludePaths: ['src/press.ts', 'src/gamma.ts']
    });
    expect(multi.memories.map((m: { statement: string }) => m.statement)).toEqual(expect.arrayContaining([
      'ALPHA RULE: Frame delimiter check.',
      'BETA RULE: Sequence monotonic check.'
    ]));
    expect(multi.memories).toHaveLength(2);

    // 3. excludePaths alone excludes press-only & gamma-only while preserving shared (glyph+press) multi-source memory
    const excOnly = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      excludePaths: ['src/press.ts', 'src/gamma.ts']
    })!.structuredContent as Record<string, any>;
    const excOnlyStatements = excOnly.memories.map((m: { statement: string }) => m.statement);
    expect(excOnlyStatements).not.toContain('PRESS RULE: 300dpi CMYK calibration.');
    expect(excOnlyStatements).not.toContain('GAMMA RULE: Gamma curve table.');
    expect(excOnlyStatements).toContain('SHARED RULE: Cross-module contract between glyph and press.');
    expect(excOnlyStatements).toContain('GLYPH RULE: Kerning baseline alignment.');
  });

  it('rejects conflicting, invalid, and non-brief explicit scopes fail-closed while surfacing nonexistent and uncaptured paths honestly', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/glyph.ts': 'export const G = 1;\n',
      'src/press.ts': 'export const P = 1;\n',
      'src/extra.ts': 'export const E = 1;\n'
    });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'GLYPH RULE: Use baseline.', [], { artifacts: ['src/glyph.ts'] });
    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Check glyph rules',
      acceptanceCriteria: ['Confirm baseline'],
      sourceRefs: ['src/glyph.ts', 'src/press.ts']
    });

    // Conflicting paths (both exact and path-normalized alias forms) fail closed deterministically
    const overlapExact = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['src/glyph.ts'],
      excludePaths: ['src/glyph.ts']
    })!;
    expect(overlapExact.isError).toBe(true);
    expect(overlapExact.structuredContent).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', details: { conflictingPaths: ['src/glyph.ts'] } }
    });

    const overlapNormalized = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['./src\\sub/../glyph.ts'],
      excludePaths: ['src/glyph.ts']
    })!;
    expect(overlapNormalized.isError).toBe(true);
    expect(overlapNormalized.structuredContent).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', details: { conflictingPaths: ['src/glyph.ts'] } }
    });

    // Invalid paths and non-brief calls fail closed
    for (const badArgs of [
      { taskId: task.id, brief: true, includePaths: ['../outside.ts'] },
      { taskId: task.id, brief: true, excludePaths: [path.join(ws, 'src', 'press.ts')] },
      { taskId: task.id, brief: true, includePaths: [''] },
      { taskId: task.id, brief: true, includePaths: 'src/glyph.ts' },
      { taskId: task.id, compact: true, includePaths: ['src/glyph.ts'] },
      { taskId: task.id, adaptive: true, excludePaths: ['src/press.ts'] }
    ]) {
      const res = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', badArgs)!;
      expect(res.isError, JSON.stringify(badArgs)).toBe(true);
      expect((res.structuredContent as any).error.code, JSON.stringify(badArgs)).toBe('INVALID_ARGUMENT');
    }

    // Valid-syntax nonexistent path reports partial_retrieval + nonexistentPaths diagnostic (never silent complete zero)
    const missingPathRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['src/nonexistent.ts']
    })!.structuredContent as Record<string, any>;
    expect(missingPathRes.retrievalScope).toEqual({
      mode: 'explicit',
      readOnly: true,
      includePaths: ['src/nonexistent.ts'],
      nonexistentPaths: ['src/nonexistent.ts']
    });
    expect(missingPathRes.coverage.evaluation).toBe('partial_retrieval');
    expect(missingPathRes.coverage.additionalRetrievalRecommended).toBe(true);
    expect(missingPathRes.coverage.reasons).toContain('explicit_scope_path_nonexistent');

    // Valid existing workspace path NOT captured in task.sourceRefs surfaces explicit_scope_outside_task_sources
    const uncapturedRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['src/extra.ts']
    })!.structuredContent as Record<string, any>;
    expect(uncapturedRes.retrievalScope.uncapturedPaths).toEqual(['src/extra.ts']);
    expect(uncapturedRes.coverage.evaluation).toBe('partial_retrieval');
    expect(uncapturedRes.coverage.additionalRetrievalRecommended).toBe(true);
    expect(uncapturedRes.coverage.reasons).toContain('explicit_scope_outside_task_sources');
  });

  it('distinguishes empty explicit scope, unspecified scope, paired negation, and ambiguous natural language cleanly', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/glyph.ts': 'export const G = 1;\n',
      'src/press.ts': 'export const P = 1;\n'
    });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'GLYPH RULE: Baseline offset 2px in src/glyph.ts.', [], { artifacts: ['src/glyph.ts'] });
    mem.remember('decision', 'PRESS RULE: CMYK press profile in src/press.ts.', [], { artifacts: ['src/press.ts'] });

    const ledger = new TaskLedger(ws);

    // 1. Deliberately empty explicit scope (includePaths: []) vs unspecified scope
    const unspecifiedTask = ledger.create({
      goal: 'Continue pending verification step cleanly',
      constraints: ['Preserve public API'],
      acceptanceCriteria: ['All checks pass'],
      sourceRefs: ['src/glyph.ts', 'src/press.ts']
    });

    const explicitEmptyRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: unspecifiedTask.id,
      brief: true,
      includePaths: []
    })!.structuredContent as Record<string, any>;
    expect(explicitEmptyRes.memories).toBeUndefined();
    expect(explicitEmptyRes.retrievalScope).toEqual({
      mode: 'explicit_empty',
      readOnly: true,
      includePaths: []
    });
    expect(explicitEmptyRes.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'explicit_empty',
      evaluation: 'evaluated_zero_matches',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: false,
      reasons: ['explicit_empty_include_scope']
    });

    const unspecifiedRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: unspecifiedTask.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(unspecifiedRes.retrievalScope).toBeUndefined();
    expect(unspecifiedRes.coverage.scopeMode).toBe('unspecified');
    expect(unspecifiedRes.coverage.evaluation).toBe('partial_retrieval');
    expect(unspecifiedRes.coverage.additionalRetrievalRecommended).toBe(true);
    expect(unspecifiedRes.coverage.reasons).toContain('unspecified_retrieval_scope');

    // 2. Paired negation and ambiguous natural language without explicit scope MUST NOT emit evaluated_zero_matches or false stop
    const nlPrompts = [
      'Do not modify neither src/glyph.ts nor src/press.ts',
      'Avoid touching both src/glyph.ts and src/press.ts; wait, check constants only',
      'Align src/glyph.ts but src/press.ts must remain unchanged',
      'Align src/glyph.ts or src/press.ts must remain unchanged'
    ];
    for (const prompt of nlPrompts) {
      const nlTask = ledger.create({
        goal: prompt,
        constraints: [prompt],
        acceptanceCriteria: ['Preserve all original constraints'],
        sourceRefs: ['src/glyph.ts', 'src/press.ts']
      });
      const nlBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
        taskId: nlTask.id,
        brief: true
      })!.structuredContent as Record<string, any>;

      expect(nlBrief.constraints, prompt).toEqual([prompt]);
      expect(nlBrief.coverage.scopeMode, prompt).toBe('inferred');
      expect(nlBrief.coverage.evaluation, prompt).toBe('partial_retrieval');
      expect(nlBrief.coverage.evaluation, prompt).not.toBe('evaluated_zero_matches');
      expect(nlBrief.coverage.additionalRetrievalRecommended, prompt).toBe(true);
      expect(nlBrief.coverage.reasons, prompt).toContain('inferred_scope_best_effort');
      expect(nlBrief.coverage.suggestedTools, prompt).toEqual(expect.arrayContaining(['query_evidence', 'get_context']));
    }
  });

  it('decouples scope certainty from memory availability across 4x4 scope-by-store matrix including valid empty store paired negation', () => {
    const setupWorkspace = (storeState: 'empty_valid' | 'populated' | 'absent' | 'unreadable') => {
      const ws = makeWorkspace(`hm-v2-matrix-${storeState}-`);
      writeFiles(ws, {
        'src/glyph.ts': 'export const G = 1;\n',
        'src/press.ts': 'export const P = 1;\n'
      });
      if (storeState === 'populated') {
        const mem = new TemporalMemoryEngine(ws);
        mem.remember('decision', 'GLYPH RULE: Baseline 2px in src/glyph.ts.', [], { artifacts: ['src/glyph.ts'] });
        mem.remember('decision', 'PRESS RULE: CMYK in src/press.ts.', [], { artifacts: ['src/press.ts'] });
      }
      const ledger = new TaskLedger(ws);
      const inferredTask = ledger.create({
        goal: 'Do not modify neither src/glyph.ts nor src/press.ts',
        constraints: ['Do not modify neither src/glyph.ts nor src/press.ts'],
        acceptanceCriteria: ['Confirm constraints remain verbatim'],
        sourceRefs: ['src/glyph.ts', 'src/press.ts']
      });
      const unspecifiedTask = ledger.create({
        goal: 'Continue pending task cleanly',
        constraints: ['Preserve public contract'],
        acceptanceCriteria: ['Pass checks'],
        sourceRefs: ['src/glyph.ts', 'src/press.ts']
      });
      if (storeState === 'empty_valid') {
        // Initialize a valid empty store (memory_store.json = [])
        fs.mkdirSync(path.join(ws, '.hypersabmemory'), { recursive: true });
        fs.writeFileSync(path.join(ws, '.hypersabmemory', 'memory_store.json'), '[]\n', 'utf8');
      } else if (storeState === 'unreadable') {
        fs.mkdirSync(path.join(ws, '.hypersabmemory'), { recursive: true });
        fs.writeFileSync(path.join(ws, '.hypersabmemory', 'memory_store.json'), '{invalid-json', 'utf8');
      }
      return { ws, ledger, inferredTask, unspecifiedTask };
    };

    const scopeCases = [
      { key: 'explicit', useTask: 'inferred' as const, args: { includePaths: ['src/glyph.ts'], excludePaths: ['src/press.ts'] } },
      { key: 'explicit_empty', useTask: 'unspecified' as const, args: { includePaths: [] as string[] } },
      { key: 'inferred', useTask: 'inferred' as const, args: {} },
      { key: 'unspecified', useTask: 'unspecified' as const, args: {} }
    ];

    // 1. Valid empty store: inferred & unspecified preserve partial_retrieval + additionalRetrievalRecommended=true WITHOUT recommending query_evidence/get_context on empty store
    const emptyCtx = setupWorkspace('empty_valid');
    for (const sc of scopeCases) {
      const taskId = sc.useTask === 'inferred' ? emptyCtx.inferredTask.id : emptyCtx.unspecifiedTask.id;
      const res = executeTaskTool(emptyCtx.ws, emptyCtx.ledger, 'hypersabmemory_task_context', {
        taskId,
        brief: true,
        ...sc.args
      })!;
      expect(res.isError, `empty_valid:${sc.key}`).not.toBe(true);
      const body = res.structuredContent as Record<string, any>;
      expect(body.coverage.scopeMode, sc.key).toBe(sc.key);
      if (sc.key === 'explicit') {
        expect(body.coverage).toEqual({
          scope: 'task_linked_memories_only',
          scopeMode: 'explicit',
          evaluation: 'evaluated_zero_matches',
          relevantReturned: false,
          historicalEvidenceStatus: 'none',
          additionalRetrievalRecommended: false,
          reasons: ['evaluated_task_sources_store_empty']
        });
      } else if (sc.key === 'explicit_empty') {
        expect(body.coverage).toEqual({
          scope: 'task_linked_memories_only',
          scopeMode: 'explicit_empty',
          evaluation: 'evaluated_zero_matches',
          relevantReturned: false,
          historicalEvidenceStatus: 'none',
          additionalRetrievalRecommended: false,
          reasons: ['explicit_empty_include_scope']
        });
      } else {
        const expectedReason = sc.key === 'inferred' ? 'inferred_scope_best_effort' : 'unspecified_retrieval_scope';
        expect(body.coverage, sc.key).toEqual({
          scope: 'task_linked_memories_only',
          scopeMode: sc.key,
          evaluation: 'partial_retrieval',
          relevantReturned: false,
          historicalEvidenceStatus: 'none',
          additionalRetrievalRecommended: true,
          suggestedTools: ['grounded_query'],
          reasons: [expectedReason, 'evaluated_task_sources_store_empty']
        });
        expect(body.coverage.suggestedTools).not.toContain('query_evidence');
        expect(body.coverage.suggestedTools).not.toContain('get_context');
      }
    }

    // Also verify empty store formed by forgetting all previously recorded facts behaves identically
    const forgottenWs = makeWorkspace('hm-v2-forgotten-empty-');
    writeFiles(forgottenWs, { 'src/glyph.ts': 'export const G = 1;\n', 'src/press.ts': 'export const P = 1;\n' });
    const fMem = new TemporalMemoryEngine(forgottenWs);
    const fRec = fMem.remember('decision', 'Stale note', [], { artifacts: ['src/glyph.ts'] });
    fMem.forget(fRec.id);
    const fLedger = new TaskLedger(forgottenWs);
    const fTask = fLedger.create({
      goal: 'Do not modify neither src/glyph.ts nor src/press.ts',
      acceptanceCriteria: ['Verify constraints'],
      sourceRefs: ['src/glyph.ts', 'src/press.ts']
    });
    const fBrief = executeTaskTool(forgottenWs, fLedger, 'hypersabmemory_task_context', { taskId: fTask.id, brief: true })!
      .structuredContent as Record<string, any>;
    expect(fBrief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'inferred',
      evaluation: 'partial_retrieval',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['inferred_scope_best_effort', 'evaluated_task_sources_store_empty']
    });

    // 2. Populated store across all 4 scope modes
    const popCtx = setupWorkspace('populated');
    for (const sc of scopeCases) {
      const taskId = sc.useTask === 'inferred' ? popCtx.inferredTask.id : popCtx.unspecifiedTask.id;
      const body = executeTaskTool(popCtx.ws, popCtx.ledger, 'hypersabmemory_task_context', {
        taskId,
        brief: true,
        ...sc.args
      })!.structuredContent as Record<string, any>;
      expect(body.coverage.scopeMode, `populated:${sc.key}`).toBe(sc.key);
      if (sc.key === 'explicit') {
        expect(body.coverage.evaluation).toBe('evaluated_with_matches');
        expect(body.coverage.historicalEvidenceStatus).toBe('unknown_unhashed');
        expect(body.memories.map((m: { statement: string }) => m.statement)).toEqual([
          'GLYPH RULE: Baseline 2px in src/glyph.ts.'
        ]);
      } else if (sc.key === 'explicit_empty') {
        expect(body.memories).toBeUndefined();
        expect(body.coverage.evaluation).toBe('evaluated_zero_matches');
        expect(body.coverage.additionalRetrievalRecommended).toBe(false);
      } else {
        expect(body.coverage.evaluation).toBe('partial_retrieval');
        expect(body.coverage.additionalRetrievalRecommended).toBe(true);
        expect(body.coverage.suggestedTools).toEqual(expect.arrayContaining(['query_evidence', 'get_context']));
      }
    }

    // 3. Absent store across all 4 scope modes preserves unavailable classification while surfacing scope uncertainty for inferred/unspecified
    const absCtx = setupWorkspace('absent');
    for (const sc of scopeCases) {
      const taskId = sc.useTask === 'inferred' ? absCtx.inferredTask.id : absCtx.unspecifiedTask.id;
      const body = executeTaskTool(absCtx.ws, absCtx.ledger, 'hypersabmemory_task_context', {
        taskId,
        brief: true,
        ...sc.args
      })!.structuredContent as Record<string, any>;
      expect(body.coverage.scopeMode, `absent:${sc.key}`).toBe(sc.key);
      expect(body.coverage.evaluation, `absent:${sc.key}`).toBe('unavailable');
      expect(body.coverage.reasons, `absent:${sc.key}`).toContain('no_memory_store_artifacts');
      if (sc.key === 'inferred' || sc.key === 'unspecified') {
        expect(body.coverage.additionalRetrievalRecommended, `absent:${sc.key}`).toBe(true);
        expect(body.coverage.suggestedTools, `absent:${sc.key}`).toEqual(['grounded_query']);
        expect(body.coverage.reasons, `absent:${sc.key}`).toContain(
          sc.key === 'inferred' ? 'inferred_scope_best_effort' : 'unspecified_retrieval_scope'
        );
      } else {
        expect(body.coverage.additionalRetrievalRecommended, `absent:${sc.key}`).toBe(false);
        expect(body.coverage.suggestedTools, `absent:${sc.key}`).toBeUndefined();
      }
    }

    // 3b. Absent store inferred & unspecified follow-up grounded_query retrieves current source decision cleanly
    writeFiles(absCtx.ws, {
      'src/glyph.ts': 'export const GLYPH_BASELINE = 2;\n',
      'src/roller.ts': 'export const roller = true;\n',
      'docs/glyph-decision.md': 'Decision: Keep GLYPH_BASELINE = 2 in src/glyph.ts.\nRationale: Matches pixel grid.\n'
    });
    const absFollowTask = absCtx.ledger.create({
      goal: 'Neither src/press.ts nor src/roller.ts should change, but align src/glyph.ts.',
      acceptanceCriteria: ['Align src/glyph.ts without touching src/press.ts or src/roller.ts'],
      sourceRefs: ['src/glyph.ts', 'src/press.ts', 'src/roller.ts', 'docs/glyph-decision.md']
    });
    const absInferred = executeTaskTool(absCtx.ws, absCtx.ledger, 'hypersabmemory_task_context', {
      taskId: absFollowTask.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(absInferred.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'inferred',
      evaluation: 'unavailable',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['no_memory_store_artifacts', 'inferred_scope_best_effort']
    });
    const groundedFollowup = executeTaskTool(absCtx.ws, absCtx.ledger, 'hypersabmemory_task_grounded_query', {
      taskId: absFollowTask.id,
      query: 'What decision and rationale are recorded for GLYPH_BASELINE?'
    })!.structuredContent as Record<string, any>;
    expect(groundedFollowup.staleSources).toEqual([]);
    expect(JSON.stringify(groundedFollowup)).toContain('GLYPH_BASELINE = 2');
    expect(JSON.stringify(groundedFollowup)).toContain('docs/glyph-decision.md');

    // 4. Unreadable store where reads are required fails closed with MEMORY_STORE_UNREADABLE across all 4 scope modes
    const badCtx = setupWorkspace('unreadable');
    for (const sc of scopeCases) {
      const taskId = sc.useTask === 'inferred' ? badCtx.inferredTask.id : badCtx.unspecifiedTask.id;
      const res = executeTaskTool(badCtx.ws, badCtx.ledger, 'hypersabmemory_task_context', {
        taskId,
        brief: true,
        ...sc.args
      })!;
      expect(res.isError, `unreadable:${sc.key}`).toBe(true);
      expect(res.structuredContent, `unreadable:${sc.key}`).toMatchObject({
        error: { code: 'MEMORY_STORE_UNREADABLE' }
      });
    }
  });

  it('normalizes mixed separators, deduplicates aliases, detects reversed overlaps, and rejects Windows/POSIX escapes identically', () => {
    const ws = makeWorkspace('hm-cross-platform-scope-');
    writeFiles(ws, {
      'src/glyph.ts': 'export const G = 1;\n',
      'src/alpha.ts': 'export const A = 1;\n'
    });
    expect(sourceKey('./src\\glyph.ts')).toBe('src/glyph.ts');
    expect(sourceKey('./src\\sub/../glyph.ts')).toBe('src/glyph.ts');
    expect(sourceKey('src//sub/./alpha.ts')).toBe('src/sub/alpha.ts');
    expect(normalizeWorkspaceSourcePath(ws, './src\\glyph.ts')).toBe('src/glyph.ts');
    expect(normalizeWorkspaceSourcePath(ws, './src\\sub/../glyph.ts')).toBe('src/glyph.ts');

    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'GLYPH RULE: Mixed separator check.', [], { artifacts: ['src\\glyph.ts'] });
    mem.remember('decision', 'ALPHA RULE: Deduplication check.', [], { artifacts: ['src/alpha.ts'] });
    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Verify cross-platform explicit scope normalization',
      acceptanceCriteria: ['Consistent paths across OSes'],
      sourceRefs: ['src/glyph.ts', 'src/alpha.ts']
    });

    const deduped = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['./src\\alpha.ts', 'src/alpha.ts', './src\\sub/../alpha.ts', 'src//alpha.ts'],
      excludePaths: ['.\\src\\sub/../glyph.ts', 'src/glyph.ts']
    })!.structuredContent as Record<string, any>;
    expect(deduped.retrievalScope).toEqual({
      mode: 'explicit',
      readOnly: true,
      includePaths: ['src/alpha.ts'],
      excludePaths: ['src/glyph.ts']
    });
    expect(deduped.memories.map((m: { statement: string }) => m.statement)).toEqual([
      'ALPHA RULE: Deduplication check.'
    ]);

    const reversedOverlap = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['src/glyph.ts'],
      excludePaths: ['.\\src\\sub/../glyph.ts']
    })!;
    expect(reversedOverlap.isError).toBe(true);
    expect(reversedOverlap.structuredContent).toMatchObject({
      error: { code: 'INVALID_ARGUMENT', details: { conflictingPaths: ['src/glyph.ts'] } }
    });

    for (const invalidPath of ['..\\outside.ts', 'src\\..\\..\\outside.ts', '\\abs\\glyph.ts', 'C:\\abs\\glyph.ts', '//unc/share/glyph.ts']) {
      const rejected = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
        taskId: task.id,
        brief: true,
        includePaths: [invalidPath]
      })!;
      expect(rejected.isError, invalidPath).toBe(true);
      expect((rejected.structuredContent as any).error.code, invalidPath).toBe('INVALID_ARGUMENT');
    }
  });
});
