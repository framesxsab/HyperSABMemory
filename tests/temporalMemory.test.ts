import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import fsDefault from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { removeTestDirs } from './testUtils.js';
import * as os from 'os';
import * as path from 'path';
import { SqliteStore } from '../src/memory/sqliteStore.js';
import {
  MEMORY_INDEX_END_MARKER,
  MEMORY_INDEX_START_MARKER,
  sanitizeMemoryLogProjection,
  TemporalMemoryEngine
} from '../src/memory/temporalMemory.js';

const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  removeTestDirs(dirs);
});

function tmpWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-c4a-'));
  dirs.push(dir);
  return dir;
}

it('reads the current store once on first use and detects later same-size rewrites', () => {
  const workspace = tmpWorkspace();
  const dir = path.join(workspace, '.hypersabmemory');
  fs.mkdirSync(dir);
  const filename = path.join(dir, 'memory_store.json');
  const record = { id: 'a', category: 'general', content: 'alpha', status: 'active', timestamp: '2026-01-01T00:00:00.000Z' };
  fs.writeFileSync(filename, JSON.stringify([record]));
  const read = fsDefault.readFileSync;
  let reads = 0;
  try {
    vi.spyOn(fsDefault, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      if (String(file) === filename) reads++;
      return read(file, options as never);
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    const engine = new TemporalMemoryEngine(workspace);
    expect(reads).toBe(0);
    fs.writeFileSync(filename, JSON.stringify([{ ...record, content: 'bravo' }]));
    expect(engine.getActive()[0].content).toBe('bravo');
    expect(reads).toBe(1);
    fs.writeFileSync(filename, JSON.stringify([{ ...record, content: 'delta' }]));
    expect(engine.getActive()[0].content).toBe('delta');
    expect(reads).toBe(2);
  } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); }
});

it('recovers a backup on first use of a deferred memory engine', () => {
  const workspace = tmpWorkspace();
  const dir = path.join(workspace, '.hypersabmemory');
  const writer = new SqliteStore(dir);
  writer.set({ id: 'a', category: 'decision', content: 'recoverable fact' });
  fs.writeFileSync(path.join(dir, 'memory_store.json'), '{invalid');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const memory = new TemporalMemoryEngine(workspace);
  expect(memory.getActive().map(item => item.content)).toEqual(['recoverable fact']);
  expect(warn).toHaveBeenCalled();
});

describe('TemporalMemoryEngine.remember — seeded facts are never superseded (F1)', () => {
  it('keeps an active seeded fact untouched when a near-duplicate user fact arrives', () => {
    // Given: a seeded architecture fact about topic X in the store
    const workspace = tmpWorkspace();
    const seeder = new SqliteStore(path.join(workspace, '.hypersabmemory'));
    seeder.set({
      id: 'seed_1',
      category: 'architecture',
      content: 'Watcher floods the store with architecture facts per changed file',
      tags: ['seeded'],
      source: 'seed',
      status: 'active'
    });
    const engine = new TemporalMemoryEngine(workspace);

    // When: a near-duplicate user fact about the same topic is remembered
    const user = engine.remember(
      'architecture',
      'Watcher floods the store with architecture facts per changed file (v2)'
    );

    // Then: the seed stays ACTIVE and untouched; the user fact sits alongside it
    const persisted = new SqliteStore(path.join(workspace, '.hypersabmemory'));
    const seed = persisted.get('seed_1');
    expect(seed?.status).toBe('active');
    expect(seed?.tags).toEqual(['seeded']);
    expect(seed?.invalidAt).toBeUndefined();
    expect(persisted.get(user.id)?.status).toBe('active');
  });
});

describe('TemporalMemoryEngine.remember — transactional persistence', () => {
  it('writes one transaction for every matching normalized duplicate supersede', () => {
    // Given: three active architecture facts that are genuine normalized duplicates of the incoming content
    const workspace = tmpWorkspace();
    const seeder = new SqliteStore(path.join(workspace, '.hypersabmemory'));
    const canonical = 'Watcher floods the store with architecture facts per changed file';
    const variants = [
      canonical,
      `  ${canonical.toUpperCase()}  `,
      'Watcher   floods\tthe store with architecture facts per changed file'
    ];
    for (let i = 0; i < variants.length; i++) {
      seeder.set({
        id: `old_${i}`,
        category: 'architecture',
        content: variants[i],
        status: 'active'
      });
    }
    const engine = new TemporalMemoryEngine(workspace);
    const transactionSpy = vi.spyOn(SqliteStore.prototype, 'setAndSupersede');

    // When: a single remember() call supersedes all three normalized duplicates
    const record = engine.remember('architecture', canonical);

    // Then: the new fact and every supersede use one store transaction.
    expect(transactionSpy).toHaveBeenCalledTimes(1);

    // And semantics are preserved: the single batched save persisted every flip
    const persisted = new SqliteStore(path.join(workspace, '.hypersabmemory'));
    for (let i = 0; i < variants.length; i++) {
      const old = persisted.get(`old_${i}`);
      expect(old?.status).toBe('superseded');
      expect(old?.tags).toContain(`superseded-by:${record.id}`);
      expect(old?.invalidAt).toBeTruthy();
    }
    expect(persisted.get(record.id)?.status).toBe('active');
  });

  it('uses one transaction when remember finds no duplicates', () => {
    // Given: an empty store and a fresh engine
    const workspace = tmpWorkspace();
    const engine = new TemporalMemoryEngine(workspace);
    const transactionSpy = vi.spyOn(SqliteStore.prototype, 'setAndSupersede');

    // When: a remember() with no duplicate matches runs
    const record = engine.remember('decision', 'Unique QUANTUMWIDGET routing fact with no twins');

    // Then: one atomic store transaction happened and the record is active
    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(record.status).toBe('active');
  });

  it('does not expose a new fact or supersede old facts when the atomic write fails', () => {
    const workspace = tmpWorkspace();
    const storeDir = path.join(workspace, '.hypersabmemory');
    const seeder = new SqliteStore(storeDir);
    seeder.set({ id: 'old', category: 'architecture', content: 'The stable widget route uses local state.' });
    const engine = new TemporalMemoryEngine(workspace);
    fs.mkdirSync(path.join(storeDir, 'memory_store.json.tmp'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => engine.remember('architecture', '  the stable widget route uses local state.  ')).toThrow();

    const persisted = new SqliteStore(storeDir);
    expect(persisted.get('old')?.status).toBe('active');
    expect(persisted.getAll()).toHaveLength(1);
    expect(engine.getActive().map(({ id }) => id)).toEqual(['old']);
  });
});

describe('TemporalMemoryEngine.remember — strict auto-supersession integrity (v1.9.0 S1)', () => {
  it('keeps distinct decisions sharing a long introductory prefix active alongside each other', () => {
    const workspace = tmpWorkspace();
    const engine = new TemporalMemoryEngine(workspace);
    const sharedIntro = 'For the authentication service session storage layer, the approved backend is ';

    const first = engine.remember('decision', `${sharedIntro}Redis Cluster with AOF persistence.`);
    const second = engine.remember('decision', `${sharedIntro}PostgreSQL with advisory session locks.`);

    expect(engine.getActive().map((r) => r.id).sort()).toEqual([first.id, second.id].sort());
    expect(engine.getAll().every((r) => r.status === 'active')).toBe(true);
    expect(engine.getInvalidationHistory()).toEqual([]);
  });

  it('does not auto-supersede embedded shorter statements or negated supersets', () => {
    const workspace = tmpWorkspace();
    const engine = new TemporalMemoryEngine(workspace);

    // Short-then-long (including negation)
    const shortFirst = engine.remember('decision', 'use SQLite for production task state');
    const negatedLong = engine.remember('decision', 'Do NOT use SQLite for production task state on NFS mounts.');
    expect(engine.getActive().map((r) => r.id).sort()).toEqual([shortFirst.id, negatedLong.id].sort());

    // Long-then-short
    const longFirst = engine.remember('architecture', 'Keep JSON snapshots compressed with zstd before writing archives.');
    const shortSecond = engine.remember('architecture', 'Keep JSON snapshots compressed');
    expect(engine.getActive().map((r) => r.id).sort()).toEqual(
      [shortFirst.id, negatedLong.id, longFirst.id, shortSecond.id].sort()
    );
  });

  it('keeps conflicting decisions with different wording active until explicit replacement', () => {
    const workspace = tmpWorkspace();
    const engine = new TemporalMemoryEngine(workspace);

    const optA = engine.remember('decision', 'Cache API responses for 10 minutes at the CDN edge.');
    const optB = engine.remember('decision', 'Disable edge caching for API responses because payloads are per-user.');
    expect(engine.getActive().map((r) => r.id).sort()).toEqual([optA.id, optB.id].sort());

    const replaced = engine.supersedeDecision(optA.id, {
      content: 'Cache only public GET /catalog responses for 5 minutes at the CDN edge.',
      reason: 'Resolved conflict after security review'
    });

    expect(engine.getActive().map((r) => r.id).sort()).toEqual([optB.id, replaced.id].sort());
    const history = engine.getInvalidationHistory(optA.id);
    expect(history).toEqual([
      expect.objectContaining({
        status: 'superseded',
        supersededBy: replaced.id,
        invalidationReason: 'Resolved conflict after security review'
      })
    ]);
  });

  it('preserves exact normalized duplicates when structured metadata differs', () => {
    const workspace = tmpWorkspace();
    const engine = new TemporalMemoryEngine(workspace);
    const content = 'Enable retry backoff on transient HTTP 503 responses.';
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const capturedAt = '2026-12-01T00:00:00.000Z';

    const base = engine.remember('decision', content, ['api', 'prod'], {
      intent: 'Protect upstream gateway',
      artifacts: ['src/client.ts'],
      evidence: [{ path: 'src/client.ts', sha256: shaA, capturedAt, sourceKind: 'workspace_capture' }],
      errorsAndFixes: 'Fixed burst 503 failures',
      nextSteps: 'Verify jitter bounds'
    });

    const variants = [
      engine.remember('decision', content, ['api', 'staging'], {
        intent: 'Protect upstream gateway',
        artifacts: ['src/client.ts'],
        evidence: [{ path: 'src/client.ts', sha256: shaA, capturedAt, sourceKind: 'workspace_capture' }],
        errorsAndFixes: 'Fixed burst 503 failures',
        nextSteps: 'Verify jitter bounds'
      }),
      engine.remember('decision', content, ['api', 'prod'], {
        intent: 'Different rationale',
        artifacts: ['src/client.ts'],
        evidence: [{ path: 'src/client.ts', sha256: shaA, capturedAt, sourceKind: 'workspace_capture' }],
        errorsAndFixes: 'Fixed burst 503 failures',
        nextSteps: 'Verify jitter bounds'
      }),
      engine.remember('decision', content, ['api', 'prod'], {
        intent: 'Protect upstream gateway',
        artifacts: ['src/other.ts'],
        evidence: [{ path: 'src/client.ts', sha256: shaA, capturedAt, sourceKind: 'workspace_capture' }],
        errorsAndFixes: 'Fixed burst 503 failures',
        nextSteps: 'Verify jitter bounds'
      }),
      engine.remember('decision', content, ['api', 'prod'], {
        intent: 'Protect upstream gateway',
        artifacts: ['src/client.ts'],
        evidence: [{ path: 'src/client.ts', sha256: shaB, capturedAt, sourceKind: 'workspace_capture' }],
        errorsAndFixes: 'Fixed burst 503 failures',
        nextSteps: 'Verify jitter bounds'
      }),
      engine.remember('decision', content, ['api', 'prod'], {
        intent: 'Protect upstream gateway',
        artifacts: ['src/client.ts'],
        evidence: [{ path: 'src/client.ts', sha256: shaA, capturedAt, sourceKind: 'task_source' }],
        errorsAndFixes: 'Fixed burst 503 failures',
        nextSteps: 'Verify jitter bounds'
      }),
      engine.remember('decision', content, ['api', 'prod'], {
        intent: 'Protect upstream gateway',
        artifacts: ['src/client.ts'],
        evidence: [{ path: 'src/client.ts', sha256: shaA, capturedAt, sourceKind: 'workspace_capture' }],
        errorsAndFixes: 'Different fix',
        nextSteps: 'Verify jitter bounds'
      }),
      engine.remember('decision', content, ['api', 'prod'], {
        intent: 'Protect upstream gateway',
        artifacts: ['src/client.ts'],
        evidence: [{ path: 'src/client.ts', sha256: shaA, capturedAt, sourceKind: 'workspace_capture' }],
        errorsAndFixes: 'Fixed burst 503 failures',
        nextSteps: 'Different next step'
      })
    ];

    expect(engine.getActive()).toHaveLength(1 + variants.length);
    expect(engine.getInvalidationHistory()).toEqual([]);

    // Equivalent metadata (case/whitespace differences and reordered tags/artifacts) DOES auto-supersede
    const equivalent = engine.remember('decision', '  enable retry   backoff on transient http 503 responses. ', ['PROD', 'api'], {
      intent: '  protect upstream gateway ',
      artifacts: ['src/client.ts'],
      evidence: [{ path: 'src/client.ts', sha256: shaA.toUpperCase(), capturedAt, sourceKind: 'workspace_capture' }],
      errorsAndFixes: 'fixed burst 503 failures',
      nextSteps: 'verify jitter bounds'
    });

    const reloaded = new TemporalMemoryEngine(workspace);
    expect(reloaded.getActive().map((r) => r.id)).not.toContain(base.id);
    expect(reloaded.getActive().map((r) => r.id)).toContain(equivalent.id);
    for (const kept of variants) {
      expect(reloaded.getActive().map((r) => r.id)).toContain(kept.id);
    }
    expect(reloaded.getInvalidationHistory(base.id)).toEqual([
      expect.objectContaining({ status: 'superseded', supersededBy: equivalent.id })
    ]);
  });

  it('preserves case-sensitive artifact and evidence paths during deduplication', () => {
    const workspace = tmpWorkspace();
    const engine = new TemporalMemoryEngine(workspace);
    const content = 'Validate request payloads at the HTTP boundary.';
    const shaA = 'c'.repeat(64);
    const capturedAt = '2026-12-01T00:00:00.000Z';

    const upperBase = engine.remember('decision', content, ['api'], {
      artifacts: ['src/Handler.ts'],
      evidence: [{ path: 'src/Handler.ts', sha256: shaA, capturedAt, sourceKind: 'workspace_capture' }]
    });

    const lowerArtifact = engine.remember('decision', content, ['api'], {
      artifacts: ['src/handler.ts'],
      evidence: [{ path: 'src/Handler.ts', sha256: shaA, capturedAt, sourceKind: 'workspace_capture' }]
    });

    const lowerEvidence = engine.remember('decision', content, ['api'], {
      artifacts: ['src/Handler.ts'],
      evidence: [{ path: 'src/handler.ts', sha256: shaA, capturedAt, sourceKind: 'workspace_capture' }]
    });

    // Distinct path casing MUST remain active across all platforms (stores are portable).
    expect(engine.getActive().map((r) => r.id).sort()).toEqual(
      [upperBase.id, lowerArtifact.id, lowerEvidence.id].sort()
    );
    expect(engine.getInvalidationHistory()).toEqual([]);

    // Exact path casing with slash normalization and uppercase hex SHA-256 DOES auto-supersede.
    const sameCase = engine.remember('decision', content, ['API'], {
      artifacts: ['src\\Handler.ts'],
      evidence: [{ path: 'src\\Handler.ts', sha256: shaA.toUpperCase(), capturedAt, sourceKind: 'workspace_capture' }]
    });

    const reloaded = new TemporalMemoryEngine(workspace);
    expect(reloaded.getActive().map((r) => r.id).sort()).toEqual(
      [lowerArtifact.id, lowerEvidence.id, sameCase.id].sort()
    );
    expect(reloaded.getInvalidationHistory(upperBase.id)).toEqual([
      expect.objectContaining({ status: 'superseded', supersededBy: sameCase.id })
    ]);
  });
});

describe('TemporalMemoryEngine — forgotten and superseded memory safety in Memory.md (P0)', () => {
  it('excludes forgotten and superseded records from Memory.md and fresh-engine views while preserving store audit history', () => {
    const workspace = tmpWorkspace();
    const memoryMdPath = path.join(workspace, 'Memory.md');
    fs.writeFileSync(
      memoryMdPath,
      '# Workspace Memory\n\n## Manual Notes\nPreserve this manual section.\n',
      'utf-8'
    );
    fs.mkdirSync(path.join(workspace, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'docs', 'canary-note.md'), 'Decision: keep active routing.\n', 'utf-8');

    const engine = new TemporalMemoryEngine(workspace);

    const forgetCanary = 'CANARY_FORGET_TOKEN_9F3A1C_ALPHA';
    const forgetIntent = 'CANARY_FORGET_INTENT_9F3A1C';
    const forgetFix = 'CANARY_FORGET_FIX_9F3A1C';
    const forgetNext = 'CANARY_FORGET_NEXT_9F3A1C';
    const forgetRecord = engine.remember(
      'decision',
      `Deprecated token rule ${forgetCanary} must not survive revocation.`,
      ['canary-forget'],
      {
        intent: forgetIntent,
        artifacts: ['docs/canary-note.md'],
        errorsAndFixes: forgetFix,
        nextSteps: forgetNext
      }
    );

    // >= 48-char shared lowercase-trimmed prefix triggers automatic supersede in remember().
    const sharedPrefix = 'CANARY_SUPERSEDE_SHARED_PREFIX_48_CHARS_0123456789_XYZ';
    const supersededOldTail = 'CANARY_SUPERSEDED_OLD_V1_8842';
    const supersededIntent = 'CANARY_SUPERSEDED_INTENT_8842';
    const supersededNext = 'CANARY_SUPERSEDED_NEXT_8842';
    const supersededRecord = engine.remember(
      'architecture',
      `${sharedPrefix}: ${supersededOldTail}`,
      ['canary-supersede-v1'],
      {
        intent: supersededIntent,
        artifacts: ['docs/canary-note.md'],
        nextSteps: supersededNext
      }
    );

    const keepCanary = 'CANARY_KEEP_ACTIVE_7C2E9B';
    const keepRecord = engine.remember('decision', `Active policy ${keepCanary} with literal $& and $1 tokens.`);

    // Step 3: Active canaries appear in query and Context Block, while Memory.md stays byte-for-byte authored.
    const initialMemoryMd = '# Workspace Memory\n\n## Manual Notes\nPreserve this manual section.\n';
    expect(fs.readFileSync(memoryMdPath, 'utf-8')).toBe(initialMemoryMd);
    expect(engine.query(forgetCanary).map((r) => r.id)).toEqual([forgetRecord.id]);
    expect(engine.query(supersededOldTail).map((r) => r.id)).toEqual([supersededRecord.id]);
    expect(engine.getContextBlock()).toContain(forgetCanary);
    expect(engine.getContextBlock()).toContain(supersededOldTail);
    expect(engine.getContextBlock()).toContain(keepCanary);

    // Step 4 & 5: Forget one canary and explicitly supersede the other (shared prefix no longer auto-supersedes).
    const forgotten = engine.forget(forgetRecord.id);
    expect(forgotten?.status).toBe('forgotten');

    const successorTail = 'CANARY_SUPERSEDING_NEW_V2_9951';
    const successorRecord = engine.supersedeDecision(supersededRecord.id, {
      category: 'architecture',
      content: `${sharedPrefix}: ${successorTail}`,
      tags: ['canary-supersede-v2']
    });

    // Step 6: R10 never writes generated indexes to Memory.md; authored document remains untouched byte-for-byte.
    const syncedMemoryMd = fs.readFileSync(memoryMdPath, 'utf-8');
    expect(syncedMemoryMd).toBe(initialMemoryMd);
    expect(syncedMemoryMd).toContain('Preserve this manual section.');
    for (const leaked of [
      forgetCanary,
      forgetIntent,
      forgetFix,
      forgetNext,
      supersededOldTail,
      supersededIntent,
      supersededNext,
      keepCanary,
      successorTail,
      '[forgotten]',
      '[superseded]'
    ]) {
      expect(syncedMemoryMd).not.toContain(leaked);
    }

    // Historical records remain preserved in SqliteStore and memory_store.json for auditability.
    const storePath = path.join(workspace, '.hypersabmemory', 'memory_store.json');
    const persistedRaw = JSON.parse(fs.readFileSync(storePath, 'utf-8')) as Array<{
      id: string;
      status?: string;
      invalidAt?: string;
      content: string;
      tags?: string[];
    }>;
    const rawForgotten = persistedRaw.find((r) => r.id === forgetRecord.id);
    const rawSuperseded = persistedRaw.find((r) => r.id === supersededRecord.id);
    expect(rawForgotten?.status).toBe('forgotten');
    expect(rawForgotten?.invalidAt).toBeTruthy();
    expect(rawForgotten?.content).toContain(forgetCanary);
    expect(rawSuperseded?.status).toBe('superseded');
    expect(rawSuperseded?.invalidAt).toBeTruthy();
    expect(rawSuperseded?.tags).toContain(`superseded-by:${successorRecord.id}`);
    expect(rawSuperseded?.content).toContain(supersededOldTail);

    const store = new SqliteStore(path.join(workspace, '.hypersabmemory'));
    expect(store.getAll()).toHaveLength(4);
    expect(store.getActive().map((r) => r.id).sort()).toEqual([keepRecord.id, successorRecord.id].sort());

    // Step 7: Fresh TemporalMemoryEngine cannot surface forgotten or superseded content via any current-memory API.
    const freshEngine = new TemporalMemoryEngine(workspace);
    expect(freshEngine.getCounts()).toEqual({ recorded: 4, active: 2 });
    expect(freshEngine.getActive().map((r) => r.id).sort()).toEqual([keepRecord.id, successorRecord.id].sort());
    expect(freshEngine.query(forgetCanary)).toEqual([]);
    expect(freshEngine.query(supersededOldTail)).toEqual([]);
    expect(freshEngine.query('CANARY_').map((r) => r.id).sort()).toEqual([keepRecord.id, successorRecord.id].sort());

    const freshContextBlock = freshEngine.getContextBlock();
    const freshSummary = freshEngine.getSummary();
    const freshLedger = JSON.stringify(freshEngine.getLedger(50));
    for (const leaked of [forgetCanary, forgetIntent, forgetFix, forgetNext, supersededOldTail, supersededIntent, supersededNext]) {
      expect(freshContextBlock).not.toContain(leaked);
      expect(freshSummary).not.toContain(leaked);
      expect(freshLedger).not.toContain(leaked);
    }
    expect(freshContextBlock).toContain(keepCanary);
    expect(freshContextBlock).toContain(successorTail);
    expect(freshSummary).toContain('2 items recorded.');
    expect(freshLedger).toContain(keepCanary);
    expect(freshLedger).toContain(successorTail);
  });

  it('preserves pre-existing bounded Memory.md byte-for-byte while withholding stale generated indexes from sanitized projection view', () => {
    const workspace = tmpWorkspace();
    const memoryMdPath = path.join(workspace, 'Memory.md');
    const preSyncedForgotten = 'CANARY_PRESYNCED_FORGOTTEN_INDEX_LINE';
    const lastActiveCanary = 'CANARY_LAST_ACTIVE_RECORD_31415';
    const seededContent = [
      '# Workspace Memory',
      '',
      MEMORY_INDEX_START_MARKER,
      '## Persistent Memory Index',
      `- **[DECISION]** (12:00:00 PM) [forgotten]: ${preSyncedForgotten}`,
      MEMORY_INDEX_END_MARKER,
      '',
      '## Footer',
      'Keep footer intact.',
      ''
    ].join('\n');
    fs.writeFileSync(memoryMdPath, seededContent, 'utf-8');

    const engine = new TemporalMemoryEngine(workspace);
    const record = engine.remember('decision', `Sole active record ${lastActiveCanary}.`);
    expect(fs.readFileSync(memoryMdPath, 'utf-8')).toBe(seededContent);
    expect(engine.getContextBlock()).toContain(lastActiveCanary);

    engine.forget(record.id);
    engine.syncToMemoryFile();

    const updated = fs.readFileSync(memoryMdPath, 'utf-8');
    expect(updated).toBe(seededContent);
    const sanitized = sanitizeMemoryLogProjection(updated);
    expect(sanitized).toContain('# Workspace Memory');
    expect(sanitized).toContain('## Footer\nKeep footer intact.');
    expect(sanitized).toContain('hypersabmemory://context-block');
    expect(sanitized).not.toContain(preSyncedForgotten);
    expect(sanitized).not.toContain(lastActiveCanary);
    expect(sanitized).not.toContain('[forgotten]');
  });
});
