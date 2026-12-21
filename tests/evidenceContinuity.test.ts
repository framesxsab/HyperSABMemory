import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  aggregateMemoryFreshness,
  evaluateMemoryEvidence,
  TemporalMemoryEngine,
  HybridSearchEngine,
  type MemoryEvidenceRef
} from '../src/index.js';
import { parseRememberArgs, selectQueryRecords } from '../src/mcp/server.js';
import { SqliteStore } from '../src/memory/sqliteStore.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';

const tempDirs: string[] = [];

function makeWorkspace(prefix = 'hm-ev-cont-'): string {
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

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Evidence Continuity V1 (Creation-Time Memory Provenance)', () => {
  it('enforces freshness precedence: unavailable > modified > missing > unknown > current', () => {
    expect(aggregateMemoryFreshness([])).toBe('unknown');
    expect(aggregateMemoryFreshness(['current', 'current'])).toBe('current');
    expect(aggregateMemoryFreshness(['current', 'unknown'])).toBe('unknown');
    expect(aggregateMemoryFreshness(['current', 'unknown', 'missing'])).toBe('missing');
    expect(aggregateMemoryFreshness(['current', 'missing', 'modified'])).toBe('modified');
    expect(aggregateMemoryFreshness(['current', 'modified', 'missing', 'unavailable'])).toBe('unavailable');
  });

  it('distinguishes current, modified, missing, unavailable, and unknown legacy states cleanly', () => {
    const ws = makeWorkspace();
    const aV1 = 'export const a = 1;\n';
    const bV1 = 'export const b = 1;\n';
    const cV1 = 'export const c = 1;\n';
    writeFiles(ws, {
      'src/a.ts': aV1,
      'src/b.ts': bV1,
      'src/c.ts': cV1
    });

    const mem = new TemporalMemoryEngine(ws);
    const now = '2026-12-05T10:00:00.000Z';

    const legacy = mem.remember('decision', 'Legacy unhashed decision on src/a.ts', [], {
      artifacts: ['src/a.ts']
    });
    const currentMem = mem.remember('architecture', 'Module a exports constant 1', [], {
      artifacts: ['src/a.ts'],
      evidence: [{ path: './src/a.ts', sha256: sha256(aV1), capturedAt: now, sourceKind: 'task_source' }]
    });
    const multiMem = mem.remember('bug', 'Multi-file invariant spanning a, b, and c', [], {
      evidence: [
        { path: 'src/a.ts', sha256: sha256(aV1), capturedAt: now, sourceKind: 'task_source' },
        { path: 'src/b.ts', sha256: sha256(bV1), capturedAt: now, sourceKind: 'task_evidence' },
        { path: 'src/c.ts', sha256: sha256(cV1), capturedAt: now, sourceKind: 'caller_pinned' }
      ]
    });
    const unhashedCaptureMem = mem.remember('general', 'Unreadable digest at creation time', [], {
      evidence: [
        { path: 'src/a.ts', sha256: sha256(aV1), capturedAt: now, sourceKind: 'workspace_capture' },
        { path: 'src/b.ts', sha256: '', capturedAt: now, sourceKind: 'workspace_capture' }
      ]
    });

    // Mutate src/b.ts and delete src/c.ts after creation
    writeFiles(ws, { 'src/b.ts': 'export const b = 2;\n' });
    fs.unlinkSync(path.join(ws, 'src/c.ts'));

    // Reload from disk to ensure persistence and zero backfill
    const reloaded = new TemporalMemoryEngine(ws).getAll();
    const rLegacy = reloaded.find(r => r.id === legacy.id)!;
    const rCurrent = reloaded.find(r => r.id === currentMem.id)!;
    const rMulti = reloaded.find(r => r.id === multiMem.id)!;
    const rUnavail = reloaded.find(r => r.id === unhashedCaptureMem.id)!;

    expect(rLegacy.evidence).toBeUndefined();
    expect(evaluateMemoryEvidence(ws, rLegacy)).toEqual({
      evidenceOrigin: 'unknown_unhashed',
      evidenceState: 'unknown'
    });

    expect(rCurrent.evidence).toEqual([
      { path: 'src/a.ts', sha256: sha256(aV1), capturedAt: now, sourceKind: 'task_source' }
    ]);
    expect(evaluateMemoryEvidence(ws, rCurrent)).toEqual({
      evidenceOrigin: 'captured_evidence',
      evidenceState: 'current',
      evidenceSources: [
        {
          path: 'src/a.ts',
          capturedSha256: sha256(aV1),
          capturedAt: now,
          sourceKind: 'task_source',
          status: 'current',
          currentSha256: sha256(aV1)
        }
      ]
    });

    const multiEval = evaluateMemoryEvidence(ws, rMulti);
    expect(multiEval.evidenceOrigin).toBe('captured_evidence');
    expect(multiEval.evidenceState).toBe('modified');
    expect(multiEval.evidenceSources).toEqual([
      expect.objectContaining({ path: 'src/a.ts', status: 'current', capturedSha256: sha256(aV1) }),
      expect.objectContaining({ path: 'src/b.ts', status: 'modified', capturedSha256: sha256(bV1), currentSha256: sha256('export const b = 2;\n') }),
      expect.objectContaining({ path: 'src/c.ts', status: 'missing', capturedSha256: sha256(cV1) })
    ]);

    const unavailEval = evaluateMemoryEvidence(ws, rUnavail);
    expect(unavailEval.evidenceOrigin).toBe('captured_evidence');
    expect(unavailEval.evidenceState).toBe('unavailable');
    expect(unavailEval.evidenceSources?.[0].status).toBe('current');
    expect(unavailEval.evidenceSources?.[1].status).toBe('unavailable');

    // Original creation-time sha256 in storage must never be overwritten or backfilled
    expect(rMulti.evidence?.[1].sha256).toBe(sha256(bV1));
  });

  it('deep-clones nested evidence objects at input, store, and retrieval boundaries', () => {
    const ws = makeWorkspace();
    const content = 'export const token = "v1";\n';
    writeFiles(ws, { 'src/token.ts': content });
    const digest = sha256(content);
    const now = '2026-12-05T10:00:00.000Z';

    const callerRef: MemoryEvidenceRef = {
      path: 'src/token.ts',
      sha256: digest,
      capturedAt: now,
      sourceKind: 'caller_pinned'
    };
    const callerList: MemoryEvidenceRef[] = [callerRef];

    const mem = new TemporalMemoryEngine(ws);
    const saved = mem.remember('decision', 'Token pinned at v1', [], { evidence: callerList });

    // Mutate caller objects and array after remember()
    callerRef.sha256 = '0'.repeat(64);
    callerRef.path = 'src/mutated.ts';
    callerList.push({ path: 'src/token.ts', sha256: 'f'.repeat(64), capturedAt: now });

    // Mutate returned MemoryRecord too
    saved.evidence![0].sha256 = '1'.repeat(64);
    saved.evidence!.push({ path: 'src/extra.ts', sha256: '2'.repeat(64), capturedAt: now });

    // Store & query outputs must still reflect original creation-time ref
    const active = mem.getActive();
    expect(active[0].evidence).toEqual([
      { path: 'src/token.ts', sha256: digest, capturedAt: now, sourceKind: 'caller_pinned' }
    ]);
    active[0].evidence![0].sha256 = '3'.repeat(64);

    const queried = mem.query('Token pinned', 5);
    expect(queried[0].evidence).toEqual([
      { path: 'src/token.ts', sha256: digest, capturedAt: now, sourceKind: 'caller_pinned' }
    ]);
    queried[0].evidence![0].capturedAt = '1999-01-01T00:00:00.000Z';

    const hybrid = new HybridSearchEngine(ws, mem);
    const selectRes = selectQueryRecords(hybrid, 'Token pinned', 5, 'memory');
    expect(selectRes[0].evidence).toEqual([
      { path: 'src/token.ts', sha256: digest, capturedAt: now, sourceKind: 'caller_pinned' }
    ]);
  });

  it('validates and preserves evidence across JSON reload and .bak recovery', () => {
    const ws = makeWorkspace();
    writeFiles(ws, { 'src/safe.ts': 'export const safe = 1;\n' });
    const digest = sha256('export const safe = 1;\n');
    const now = '2026-12-05T10:00:00.000Z';

    const mem = new TemporalMemoryEngine(ws);
    expect(() =>
      mem.remember('decision', 'Escaping path rejected', [], {
        evidence: [{ path: '../outside.ts', sha256: digest, capturedAt: now }]
      })
    ).toThrow();
    expect(() =>
      mem.remember('decision', 'Bad sha rejected', [], {
        evidence: [{ path: 'src/safe.ts', sha256: 'not-a-hex-digest', capturedAt: now }]
      })
    ).toThrow();
    expect(() =>
      mem.remember('decision', 'Invalid capturedAt rejected', [], {
        evidence: [{ path: 'src/safe.ts', sha256: digest, capturedAt: 'not-a-timestamp' }]
      })
    ).toThrow();
    expect(() =>
      mem.remember('decision', 'Unsupported sourceKind rejected', [], {
        evidence: [{ path: 'src/safe.ts', sha256: digest, capturedAt: now, sourceKind: 'made_up' as any }]
      })
    ).toThrow();

    mem.remember('decision', 'Safe primary decision', [], {
      evidence: [{ path: 'src/safe.ts', sha256: digest, capturedAt: now, sourceKind: 'workspace_capture' }]
    });
    // Trigger a second write so .bak is rotated cleanly
    mem.remember('architecture', 'Second note to rotate backup', []);

    const jsonPath = path.join(ws, '.hypersabmemory', 'memory_store.json');
    const bakPath = `${jsonPath}.bak`;
    expect(fs.existsSync(bakPath)).toBe(true);

    // Corrupt primary JSON so SqliteStore recovers from .bak
    fs.writeFileSync(jsonPath, '{corrupted json', 'utf8');
    const recoveredStore = new SqliteStore(path.join(ws, '.hypersabmemory'), true);
    const recoveredRecords = recoveredStore.getActive();
    expect(recoveredRecords[0].evidence).toEqual([
      { path: 'src/safe.ts', sha256: digest, capturedAt: now, sourceKind: 'workspace_capture' }
    ]);
  });

  it('prevents cross-task C5 false freshness in brief mode while keeping unverified=true even when hashes match', () => {
    const ws = makeWorkspace();
    const authV1 = 'export function verifyJwt() { return "v1"; }\n';
    const helperV1 = 'export function helper() { return 1; }\n';
    writeFiles(ws, {
      'src/auth.ts': authV1,
      'src/helper.ts': helperV1
    });

    const mem = new TemporalMemoryEngine(ws);
    const t0 = '2026-12-05T09:00:00.000Z';
    mem.remember('decision', 'verifyJwt returns v1 and relies on helper()', [], {
      artifacts: ['src/auth.ts'],
      evidence: [
        { path: 'src/auth.ts', sha256: sha256(authV1), capturedAt: t0, sourceKind: 'task_source' },
        { path: 'src/helper.ts', sha256: sha256(helperV1), capturedAt: t0, sourceKind: 'task_evidence' }
      ]
    });

    const ledger = new TaskLedger(ws);
    const taskWhileCurrent = ledger.create({
      goal: 'Check verifyJwt contract in src/auth.ts',
      acceptanceCriteria: ['Confirm verifyJwt contract in src/auth.ts'],
      sourceRefs: ['src/auth.ts'],
      nextAction: 'Review src/auth.ts'
    });

    const briefCurrent = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: taskWhileCurrent.id,
      brief: true,
      includePaths: ['src/auth.ts']
    })!.structuredContent as Record<string, any>;

    expect(briefCurrent.unverified).toBe(true);
    expect(briefCurrent.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'explicit',
      evaluation: 'evaluated_with_matches',
      relevantReturned: true,
      historicalEvidenceStatus: 'current',
      additionalRetrievalRecommended: false,
      reasons: ['historical_evidence_hashes_current', 'explicit_scope_matches_returned']
    });
    expect(briefCurrent.memories).toEqual([
      expect.objectContaining({
        evidenceOrigin: 'captured_evidence',
        evidenceState: 'current',
        evidenceSources: [
          { path: 'src/auth.ts', status: 'current' },
          { path: 'src/helper.ts', status: 'current' }
        ]
      })
    ]);

    // Later task starts AFTER src/auth.ts changed to v2 (task sourceRefs has v2 -> task sources look 'current',
    // while memory's creation-time hash is still v1!)
    const authV2 = 'export function verifyJwt() { return "v2-strict"; }\n';
    writeFiles(ws, { 'src/auth.ts': authV2 });
    fs.unlinkSync(path.join(ws, 'src/helper.ts'));

    const laterTask = ledger.create({
      goal: 'Update verifyJwt call sites in src/auth.ts',
      acceptanceCriteria: ['Review verifyJwt call sites in src/auth.ts'],
      sourceRefs: ['src/auth.ts'],
      nextAction: 'Inspect src/auth.ts'
    });

    const briefCrossTask = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: laterTask.id,
      brief: true,
      includePaths: ['src/auth.ts']
    })!.structuredContent as Record<string, any>;

    expect(briefCrossTask.unverified).toBe(true);
    expect(briefCrossTask.sources).toEqual(['src/auth.ts']);
    expect(briefCrossTask.coverage).toEqual({
      scope: 'task_linked_memories_only',
      scopeMode: 'explicit',
      evaluation: 'partial_retrieval',
      relevantReturned: true,
      historicalEvidenceStatus: 'modified',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query'],
      reasons: ['historical_evidence_modified']
    });
    expect(briefCrossTask.memories).toEqual([
      expect.objectContaining({
        evidenceOrigin: 'captured_evidence',
        evidenceState: 'modified',
        evidenceSources: [
          { path: 'src/auth.ts', status: 'modified' },
          expect.objectContaining({ path: 'src/helper.ts', status: 'missing' })
        ]
      })
    ]);
    expect(briefCrossTask.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Historical memory evidence src/auth.ts: modified'),
        expect.stringContaining('Historical memory evidence src/helper.ts: missing')
      ])
    );

    // Compact & full modes remain clean and un-mutated on stored evidence
    const compact = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: laterTask.id,
      compact: true
    })!.structuredContent as Record<string, any>;
    expect(compact.compact).toBe(true);
    expect(mem.getActive()[0].evidence?.[0].sha256).toBe(sha256(authV1));
  });

  it('exposes evidence via parseRememberArgs and live MCP remember/query/query_evidence/task_context', async () => {
    const ws = makeWorkspace();
    const svcV1 = 'export const svcPort = 8080;\n';
    writeFiles(ws, { 'src/service.ts': svcV1 });
    const digestV1 = sha256(svcV1);
    const now = '2026-12-05T10:30:00.000Z';

    const rawArg = {
      path: 'src/service.ts',
      sha256: digestV1,
      capturedAt: now,
      sourceKind: 'caller_pinned' as const
    };
    const parsed = parseRememberArgs({
      category: 'architecture',
      content: 'Service listens on port 8080',
      evidence: [rawArg]
    });
    rawArg.sha256 = '9'.repeat(64);
    expect(parsed.structured?.evidence).toEqual([
      { path: 'src/service.ts', sha256: digestV1, capturedAt: now, sourceKind: 'caller_pinned' }
    ]);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/cli/index.js'), 'mcp'],
      cwd: ws,
      stderr: 'pipe'
    });
    const client = new Client({ name: 'ev-cont-test', version: '1.0.0' });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      const rememberTool = listed.tools.find(t => t.name === 'hypersabmemory_remember');
      expect((rememberTool?.inputSchema as any)?.properties).toHaveProperty('evidence');

      const remembered = await client.callTool({
        name: 'hypersabmemory_remember',
        arguments: {
          category: 'architecture',
          content: 'Service defaults to port 8080 in src/service.ts',
          evidence: [{ path: 'src/service.ts', sha256: digestV1, capturedAt: now, sourceKind: 'task_source' }]
        }
      });
      expect(remembered.isError).not.toBe(true);

      const queried = await client.callTool({
        name: 'hypersabmemory_query',
        arguments: { query: 'port 8080', limit: 5 }
      });
      const queriedJson = JSON.parse((queried.content as Array<{ text: string }>)[0].text);
      expect(queriedJson[0].evidence).toEqual([
        { path: 'src/service.ts', sha256: digestV1, capturedAt: now, sourceKind: 'task_source' }
      ]);

      // Edit file to verify query_evidence reports stale creation-time evidence
      writeFiles(ws, { 'src/service.ts': 'export const svcPort = 9090;\n' });
      const evResult = await client.callTool({
        name: 'hypersabmemory_query_evidence',
        arguments: { query: 'Service defaults to port 8080 src/service.ts', limit: 5 }
      });
      const evJson = JSON.parse((evResult.content as Array<{ text: string }>)[0].text);
      expect(evJson.records[0]).toMatchObject({
        attribution: 'recorded_memory',
        evidenceOrigin: 'captured_evidence',
        evidenceState: 'modified',
        artifacts: ['src/service.ts'],
        evidenceSources: [
          expect.objectContaining({
            path: 'src/service.ts',
            capturedSha256: digestV1,
            capturedAt: now,
            status: 'modified',
            currentSha256: sha256('export const svcPort = 9090;\n')
          })
        ]
      });
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it('validates evidence before mutating storage in SqliteStore.set and setAndSupersede leaving prior bytes intact', () => {
    const ws = makeWorkspace();
    const storeDir = path.join(ws, '.hypersabmemory');
    const store = new SqliteStore(storeDir, true);
    store.set({ id: 'seed-valid', category: 'decision', content: 'Ordinary seeded decision' });
    store.set({ id: 'second-valid', category: 'architecture', content: 'Second valid note' });

    const jsonPath = path.join(storeDir, 'memory_store.json');
    const bakPath = `${jsonPath}.bak`;
    const primaryBefore = fs.readFileSync(jsonPath);
    const bakBefore = fs.readFileSync(bakPath);
    const now = '2026-12-05T11:00:00.000Z';

    expect(() =>
      store.set({
        id: 'bad-set',
        category: 'decision',
        content: 'Bad evidence ref',
        evidence: [{ path: 'src/a.ts', sha256: 'bad-digest', capturedAt: now }]
      })
    ).toThrow(/Invalid MemoryEvidenceRef/i);

    expect(() =>
      store.setAndSupersede(
        {
          id: 'bad-supersede',
          category: 'decision',
          content: 'Bad supersede evidence ref',
          evidence: [{ path: 'src/a.ts', sha256: 'bad-digest', capturedAt: now }]
        },
        () => false
      )
    ).toThrow(/Invalid MemoryEvidenceRef/i);

    expect(() =>
      store.set({
        id: 'bad-timestamp',
        category: 'decision',
        content: 'Bad timestamp ref',
        evidence: [{ path: 'src/a.ts', sha256: sha256('x'), capturedAt: 'not-a-date' }]
      })
    ).toThrow(/Invalid MemoryEvidenceRef/i);

    // Primary and backup must remain byte-for-byte intact and readable on reload
    expect(fs.readFileSync(jsonPath).equals(primaryBefore)).toBe(true);
    expect(fs.readFileSync(bakPath).equals(bakBefore)).toBe(true);
    const reloaded = new SqliteStore(storeDir, true);
    expect(reloaded.getActive().map(r => r.id)).toEqual(['seed-valid', 'second-valid']);
  });

  it('preserves materially distinct evidence digests, nextSteps, and errorsAndFixes without silent supersession', () => {
    const ws = makeWorkspace();
    const a1 = 'export const port = 3000;\n';
    const a2 = 'export const port = 4000;\n';
    writeFiles(ws, { 'src/port.ts': a1 });
    const now = '2026-12-05T11:30:00.000Z';
    const mem = new TemporalMemoryEngine(ws);

    // Identical content + category + artifact path, distinct evidence digests
    const m1 = mem.remember('decision', 'Port configuration verified for staging.', [], {
      artifacts: ['src/port.ts'],
      evidence: [{ path: 'src/port.ts', sha256: sha256(a1), capturedAt: now, sourceKind: 'task_source' }]
    });
    writeFiles(ws, { 'src/port.ts': a2 });
    const m2 = mem.remember('decision', 'Port configuration verified for staging.', [], {
      artifacts: ['src/port.ts'],
      evidence: [{ path: 'src/port.ts', sha256: sha256(a2), capturedAt: now, sourceKind: 'task_source' }]
    });

    // Identical content + category + artifact path, materially distinct nextSteps
    const g1 = mem.remember('bug', 'Connection pool exhaustion on shutdown.', [], {
      artifacts: ['src/port.ts'],
      nextSteps: 'Audit keepAliveTimeout on HTTP server'
    });
    const g2 = mem.remember('bug', 'Connection pool exhaustion on shutdown.', [], {
      artifacts: ['src/port.ts'],
      nextSteps: 'Drain active SQL connections before close'
    });

    const activeIds = new TemporalMemoryEngine(ws).getActive().map(r => r.id);
    expect(activeIds).toEqual(expect.arrayContaining([m1.id, m2.id, g1.id, g2.id]));
    expect(activeIds).toHaveLength(4);
  });
});
