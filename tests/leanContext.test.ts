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
          evidenceOrigin: 'unknown_unhashed',
          guidance: 'Store provenance under record.annotations.artifacts and leave validateStateRecord untouched.'
        })
      ])
    );
    expect(payload.sources).toEqual(['src/exporter.mjs', 'src/store.mjs', 'src/metadata.mjs']);
    expect(payload.coverage).toEqual({
      scope: 'task_linked_memories_only',
      evaluation: 'evaluated_with_matches',
      relevantReturned: true,
      historicalEvidenceStatus: 'unknown_unhashed',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['historical_memory_origin_unverified', 'task_linked_matches_returned']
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
    expect(briefPayload.coverage).toEqual({
      scope: 'task_linked_memories_only',
      evaluation: 'evaluated_zero_matches',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: false,
      reasons: ['evaluated_task_sources_no_relevant_matches']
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

      const mcpBrief = await client.callTool({
        name: 'hypersabmemory_task_context',
        arguments: { taskId: task.id, brief: true }
      });
      expect(mcpBrief.isError).not.toBe(true);
      expect(mcpBrief.structuredContent).toMatchObject({
        mode: 'brief',
        taskId: task.id,
        constraints: ['Never exceed 3 attempts'],
        memories: [expect.objectContaining({ evidenceOrigin: 'unknown_unhashed' })],
        coverage: {
          scope: 'task_linked_memories_only',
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

    // Only the src/parser.mjs memory matches; excluded-file memories never become positive hits
    expect(brief.memories).toHaveLength(1);
    expect(brief.memories[0].statement).toContain('PARSER INVARIANT');
    expect(brief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      evaluation: 'partial_retrieval',
      relevantReturned: true,
      historicalEvidenceStatus: 'unknown_unhashed',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['historical_memory_origin_unverified', 'low_relevance_source_memories_omitted']
    });

    // Pure negative constraint with unrelated memories yields evaluated_zero_matches + additionalRetrievalRecommended: false
    const negOnlyTask = ledger.create({
      goal: 'Skip unrelated src/escape.mjs references without touching src/banner.mjs',
      constraints: ['Leave src/banner.mjs untouched', 'Keep src/legacy.mjs intact', 'No changes to src/config.mjs'],
      acceptanceCriteria: ['src/schema.mjs must remain unchanged', 'Avoid editing src/escape.mjs'],
      sourceRefs: ['src/parser.mjs', 'src/escape.mjs', 'src/schema.mjs', 'src/banner.mjs', 'src/legacy.mjs', 'src/config.mjs'],
      nextAction: 'Inspect src/parser.mjs without modifying src/escape.mjs.'
    });
    const negOnlyBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: negOnlyTask.id, brief: true })!
      .structuredContent as Record<string, any>;
    // src/parser.mjs is positive in nextAction, so parser invariant matches while excluded modules never match
    expect(negOnlyBrief.memories.map((m: { statement: string }) => m.statement)).toEqual([
      'PARSER INVARIANT: handle RFC-4180 doubled quotes inside src/parser.mjs.'
    ]);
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

    // 1. No memory store artifacts -> unavailable (clean, no extra retrieval recommended)
    const noStoreBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: sourcedTask.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(noStoreBrief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      evaluation: 'unavailable',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: false,
      reasons: ['no_memory_store_artifacts']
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

    const brief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: taskB.id, brief: true })!
      .structuredContent as Record<string, any>;

    expect(brief.sources).toEqual(['src/rateLimiter.ts']);
    expect(brief.staleSources).toBeUndefined();
    expect(brief.memories).toHaveLength(1);
    expect(brief.memories[0].evidenceOrigin).toBe('unknown_unhashed');
    expect(brief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      evaluation: 'evaluated_with_matches',
      relevantReturned: true,
      historicalEvidenceStatus: 'unknown_unhashed',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['historical_memory_origin_unverified', 'task_linked_matches_returned']
    });
    expect(brief.decisionsStatus).toBeUndefined();
    expect(brief.warnings).toBeUndefined();
  });
});

describe('Lean Context V3 — Mixed-Instruction Scope Interpretation & Conservative Fallback', () => {
  it('reproduces and fixes V2 blocker ("Align src/glyph.ts but src/press.ts must remain unchanged") alongside reverse/declarative/imperative forms', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/glyph.ts': 'export const GLYPH = 1;\n',
      'src/press.ts': 'export const PRESS = 1;\n'
    });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'GLYPH RULE: Align baseline kerning metrics in src/glyph.ts.', [], { artifacts: ['src/glyph.ts'] });
    mem.remember('decision', 'PRESS RULE: Keep 300dpi CMYK output inside src/press.ts.', [], { artifacts: ['src/press.ts'] });

    const ledger = new TaskLedger(ws);
    const mixedCases = [
      {
        name: 'positive-then-declarative-but',
        goal: 'Align src/glyph.ts but src/press.ts must remain unchanged',
        constraints: ['src/press.ts must remain unchanged'],
        nextAction: 'Update src/glyph.ts.'
      },
      {
        name: 'negative-then-positive-semicolon',
        goal: 'src/press.ts must remain unchanged; align src/glyph.ts',
        constraints: ['Leave src/press.ts untouched'],
        nextAction: 'Edit src/glyph.ts.'
      },
      {
        name: 'negative-then-positive-comma',
        goal: 'Do not modify src/press.ts, align src/glyph.ts',
        constraints: ['Do not modify src/press.ts'],
        nextAction: 'Update src/glyph.ts.'
      },
      {
        name: 'imperative-leave-untouched-and-wrapper-stasis',
        goal: 'Align src/glyph.ts and leave src/press.ts untouched',
        constraints: ['Verify that src/press.ts remains unchanged'],
        nextAction: 'Align src/glyph.ts while keeping src/press.ts intact.'
      }
    ];

    for (const c of mixedCases) {
      const task = ledger.create({
        goal: c.goal,
        constraints: c.constraints,
        acceptanceCriteria: ['All constraints preserved'],
        nextAction: c.nextAction,
        sourceRefs: ['src/glyph.ts', 'src/press.ts']
      });
      const brief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
        .structuredContent as Record<string, any>;

      expect(brief.constraints, c.name).toEqual(c.constraints);
      expect(brief.memories.map((m: { statement: string }) => m.statement), c.name).toEqual([
        'GLYPH RULE: Align baseline kerning metrics in src/glyph.ts.'
      ]);
      expect(brief.coverage.relevantReturned, c.name).toBe(true);
      expect(brief.coverage.evaluation, c.name).not.toBe('evaluated_zero_matches');
    }
  });

  it('handles multiple positive and negative paths, negative-only instructions, and filenames with punctuation cleanly', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/alpha.ts': 'export const A = 1;\n',
      'src/beta.ts': 'export const B = 1;\n',
      'src/press.ts': 'export const P = 1;\n',
      'src/gamma.ts': 'export const G = 1;\n',
      'src/v1.2/parser.config.ts': 'export const PC = 1;\n',
      'src/v1.2/legacy.config.ts': 'export const LC = 1;\n'
    });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'ALPHA RULE: Validate framing in src/alpha.ts.', [], { artifacts: ['src/alpha.ts'] });
    mem.remember('decision', 'BETA RULE: Emit sequence numbers in src/beta.ts.', [], { artifacts: ['src/beta.ts'] });
    mem.remember('decision', 'PRESS RULE: Hold press calibration in src/press.ts.', [], { artifacts: ['src/press.ts'] });
    mem.remember('decision', 'GAMMA RULE: Keep gamma table fixed in src/gamma.ts.', [], { artifacts: ['src/gamma.ts'] });
    mem.remember('decision', 'PARSER CONFIG: Strip UTF-8 BOM in src/v1.2/parser.config.ts.', [], {
      artifacts: ['src/v1.2/parser.config.ts']
    });
    mem.remember('decision', 'LEGACY CONFIG: Preserve v1.2 fallback in src/v1.2/legacy.config.ts.', [], {
      artifacts: ['src/v1.2/legacy.config.ts']
    });

    const ledger = new TaskLedger(ws);

    // 1. Multiple positive + multiple negative paths
    const multiTask = ledger.create({
      goal: 'Align src/alpha.ts and src/beta.ts but src/press.ts and src/gamma.ts must remain unchanged',
      constraints: ['Leave src/press.ts and src/gamma.ts untouched'],
      acceptanceCriteria: ['src/alpha.ts and src/beta.ts pass unit checks'],
      sourceRefs: ['src/alpha.ts', 'src/beta.ts', 'src/press.ts', 'src/gamma.ts']
    });
    const multiBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: multiTask.id, brief: true })!
      .structuredContent as Record<string, any>;
    const multiStatements = multiBrief.memories.map((m: { statement: string }) => m.statement);
    expect(multiStatements).toEqual(expect.arrayContaining([
      'ALPHA RULE: Validate framing in src/alpha.ts.',
      'BETA RULE: Emit sequence numbers in src/beta.ts.'
    ]));
    expect(multiStatements).toHaveLength(2);
    expect(multiBrief.coverage.relevantReturned).toBe(true);

    // 2. Negative-only instruction (unambiguous): excludes negative-scope memories cleanly without false positives
    const negOnlyTask = ledger.create({
      goal: 'Do not modify src/press.ts or src/gamma.ts',
      constraints: ['src/press.ts and src/gamma.ts must remain unchanged'],
      acceptanceCriteria: ['Leave src/press.ts untouched'],
      sourceRefs: ['src/press.ts', 'src/gamma.ts']
    });
    const negOnlyBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: negOnlyTask.id, brief: true })!
      .structuredContent as Record<string, any>;
    expect(negOnlyBrief.constraints).toEqual(['src/press.ts and src/gamma.ts must remain unchanged']);
    expect(negOnlyBrief.memories).toBeUndefined();
    expect(negOnlyBrief.coverage.relevantReturned).toBe(false);
    expect(negOnlyBrief.coverage.evaluation).toBe('partial_retrieval'); // unlinked workspace memories exist on alpha/beta/v1.2

    // Fresh workspace with ONLY negative-only task + its excluded-path memory -> evaluated_zero_matches (not uncertain)
    const negWs = makeWorkspace('hm-v3-negonly-');
    writeFiles(negWs, { 'src/press.ts': 'export const P = 1;\n', 'src/gamma.ts': 'export const G = 1;\n' });
    const negMem = new TemporalMemoryEngine(negWs);
    negMem.remember('decision', 'PRESS ONLY: Unrelated press detail in src/press.ts.', [], { artifacts: ['src/press.ts'] });
    const negLedger = new TaskLedger(negWs);
    const pureNegTask = negLedger.create({
      goal: 'Leave src/press.ts untouched; src/gamma.ts must remain unchanged',
      constraints: ['No edits to src/press.ts or src/gamma.ts'],
      acceptanceCriteria: ['src/press.ts and src/gamma.ts remain intact'],
      sourceRefs: ['src/press.ts', 'src/gamma.ts']
    });
    const pureNegBrief = executeTaskTool(negWs, negLedger, 'hypersabmemory_task_context', { taskId: pureNegTask.id, brief: true })!
      .structuredContent as Record<string, any>;
    expect(pureNegBrief.memories).toBeUndefined();
    expect(pureNegBrief.coverage).toEqual({
      scope: 'task_linked_memories_only',
      evaluation: 'evaluated_zero_matches',
      relevantReturned: false,
      historicalEvidenceStatus: 'none',
      additionalRetrievalRecommended: false,
      reasons: ['evaluated_task_sources_no_relevant_matches']
    });

    // 3. Ordinary filenames and punctuation (`v1.2`, `parser.config.ts`, `e.g.`, parentheses, colons)
    const dottedTask = ledger.create({
      goal: 'Fix src/v1.2/parser.config.ts (step 1): handle foo.bar, e.g. UTF-8 BOM, then run checks.',
      constraints: ['Keep src/v1.2/legacy.config.ts intact (step 2): e.g. no breaking changes.'],
      acceptanceCriteria: ['`src/v1.2/parser.config.ts` strips UTF-8 BOM'],
      sourceRefs: ['src/v1.2/parser.config.ts', 'src/v1.2/legacy.config.ts']
    });
    const dottedBrief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: dottedTask.id, brief: true })!
      .structuredContent as Record<string, any>;
    expect(dottedBrief.memories.map((m: { statement: string }) => m.statement)).toEqual([
      'PARSER CONFIG: Strip UTF-8 BOM in src/v1.2/parser.config.ts.'
    ]);
  });

  it('uses conservative fallback and partial_retrieval coverage (never evaluated_zero_matches) on ambiguous conjunctions', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/glyph.ts': 'export const GLYPH = 1;\n',
      'src/press.ts': 'export const PRESS = 1;\n'
    });
    const mem = new TemporalMemoryEngine(ws);
    mem.remember('decision', 'GLYPH RULE: Kerning offset stored in src/glyph.ts.', [], { artifacts: ['src/glyph.ts'] });
    mem.remember('decision', 'PRESS RULE: Margin calibration in src/press.ts.', [], { artifacts: ['src/press.ts'] });

    const ledger = new TaskLedger(ws);
    const ambiguousGoals = [
      'Align src/glyph.ts or src/press.ts must remain unchanged',
      'Update src/glyph.ts and/or avoid touching src/press.ts',
      'Keep src/press.ts untouched and src/glyph.ts'
    ];

    for (const goal of ambiguousGoals) {
      const task = ledger.create({
        goal,
        constraints: [goal],
        acceptanceCriteria: ['Scope uncertainty is never masked as zero matches'],
        sourceRefs: ['src/glyph.ts', 'src/press.ts']
      });
      const brief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, brief: true })!
        .structuredContent as Record<string, any>;

      expect(brief.constraints, goal).toEqual([goal]);
      expect(brief.memories.some((m: { statement: string }) => m.statement.includes('src/glyph.ts')), goal).toBe(true);
      expect(brief.coverage.evaluation, goal).toBe('partial_retrieval');
      expect(brief.coverage.evaluation, goal).not.toBe('evaluated_zero_matches');
      expect(brief.coverage.additionalRetrievalRecommended, goal).toBe(true);
      expect(brief.coverage.reasons, goal).toContain('scope_interpretation_uncertain');
      expect(brief.coverage.suggestedTools, goal).toEqual(expect.arrayContaining(['query_evidence', 'get_context']));
    }

    // Even if NO candidate memory matches heuristically, uncertain scope MUST report partial_retrieval (NEVER evaluated_zero_matches)
    const emptyMatchWs = makeWorkspace('hm-v3-uncertain-nomatch-');
    writeFiles(emptyMatchWs, { 'src/glyph.ts': 'export const G = 1;\n', 'src/press.ts': 'export const P = 1;\n' });
    new TemporalMemoryEngine(emptyMatchWs).remember('decision', 'Calibration constant 42.', [], { artifacts: ['src/glyph.ts'] });
    const emLedger = new TaskLedger(emptyMatchWs);
    const uncertainNoMatchTask = emLedger.create({
      goal: 'Keep src/press.ts untouched and/or src/glyph.ts',
      acceptanceCriteria: ['Confirm calibration'],
      sourceRefs: ['src/glyph.ts', 'src/press.ts']
    });
    const uncertainBrief = executeTaskTool(emptyMatchWs, emLedger, 'hypersabmemory_task_context', {
      taskId: uncertainNoMatchTask.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(uncertainBrief.coverage.evaluation).toBe('partial_retrieval');
    expect(uncertainBrief.coverage.additionalRetrievalRecommended).toBe(true);
    expect(uncertainBrief.coverage.reasons).toContain('scope_interpretation_uncertain');
  });
});
