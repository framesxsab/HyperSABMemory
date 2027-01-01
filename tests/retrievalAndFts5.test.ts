import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import BetterSqlite3 from 'better-sqlite3';
import { initializeFtsSchema, upsertRecordTx } from '../src/memory/ftsStore.js';
import { HyperSABMemoryMcpServer } from '../src/mcp/server.js';
import { Command } from 'commander';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { HybridSearchEngine } from '../src/memory/hybridSearch.js';
import { buildFtsNormalizedText, expandQueryConservative, tokenizeSearchText } from '../src/memory/retrievalPrimitives.js';
import { migrateFts5ToJson, migrateJsonToFts5 } from '../src/memory/storageMigration.js';
import { classifyBackendState, readBackendMarker, writeBackendMarker, writeMigrationMarker, getStorageStatus, resolveStorageBackend } from '../src/memory/storageBackend.js';
import { MemoryStoreIntegrityError } from '../src/memory/sqliteStore.js';
import { inspectRequest } from '../src/harness/inspectRequest.js';
import { registerMemoryCommands } from '../src/cli/memoryCommands.js';
import { DashboardServer } from '../src/server/dashboardServer.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');

const createdDirs: string[] = [];
function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-v111-'));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.HYPERSABMEMORY_STORAGE;
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows retry best-effort */ }
  }
});

describe('v1.11.0 retrieval primitives, CLI --rank, and Inspector', () => {
  it('shares normalized tokenization between HybridSearchEngine and FTS5', () => {
    expect(buildFtsNormalizedText('computeBackoffDelay retry_policy src/auth/tokenRotate.ts')).toBe(
      tokenizeSearchText('computeBackoffDelay retry_policy src/auth/tokenRotate.ts').join(' ')
    );
    const expanded = expandQueryConservative('timeout error handler', 4);
    expect(expanded.added.length).toBeGreaterThan(0);
    expect(expanded.added.length).toBeLessThanOrEqual(4);
  });

  it('preserves literal list --query while adding explicit --rank / --bm25', () => {
    const dir = makeTmp();
    const cwd = process.cwd();
    const logged: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logged.push(args.join(' '));
    process.chdir(dir);
    try {
      const program = new Command();
      registerMemoryCommands(program);
      program.parse(['node', 'hsm', 'remember', 'Cap retryDelay at 30000ms with exponential backoff', '-c', 'decision', '--artifact', 'src/retry.ts']);
      logged.length = 0;
      program.parse(['node', 'hsm', 'list', '--query', 'backoff cap']);
      expect(logged.join('\n')).toContain('No matching memories');
      logged.length = 0;
      program.parse(['node', 'hsm', 'list', '--query', 'backoff cap', '--rank']);
      expect(logged.join('\n')).toContain('Cap retryDelay at 30000ms');
      logged.length = 0;
      program.parse(['node', 'hsm', 'list', '--query', 'retryDelay', '--bm25']);
      expect(logged.join('\n')).toContain('Cap retryDelay at 30000ms');
    } finally {
      console.log = origLog;
      process.chdir(cwd);
    }
  });

  it('explains list_ranked in Context Inspector without leaking paths or raw content', async () => {
    const dir = makeTmp();
    const mem = new TemporalMemoryEngine(dir);
    const rec = mem.remember('decision', 'SECRET_CANARY_TOKEN_991 retryPolicy exponential backoff', ['retry'], {
      artifacts: ['src/secret/retryPolicy.ts']
    });
    const report = await inspectRequest(dir, { route: 'list_ranked', query: 'retryPolicy backoff', expected: rec.id });
    expect(report.route).toBe('list_ranked');
    expect(report.outcome).toBe('SELECTED');
    const serialized = JSON.stringify(report);
    expect(serialized).toContain('"backend":"json"');
    expect(serialized).not.toContain('SECRET_CANARY_TOKEN_991');
    expect(serialized).not.toContain('src/secret/retryPolicy.ts');
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(16 * 1024);
    expect((report.delivered as { target?: string }).target).toBe('DELIVERED');
  });

  it('supports CLI --version fast-path without creating .hypersabmemory/', () => {
    const dir = makeTmp();
    const out = execFileSync(process.execPath, [cliEntry, '--version'], { cwd: dir, encoding: 'utf-8' }).trim();
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8')) as { version: string };
    expect(out).toBe(pkg.version);
    expect(fs.existsSync(path.join(dir, '.hypersabmemory'))).toBe(false);
  });
});

describe('v1.11.0 opt-in SQLite FTS5 backend and differential parity', () => {
  it('matches JSON HybridSearchEngine top-5 ranking and excludes forgotten/superseded/archived', () => {
    const jsonDir = makeTmp();
    const ftsDir = makeTmp();
    const jsonMem = new TemporalMemoryEngine(jsonDir, { backend: 'json' });
    const ftsMem = new TemporalMemoryEngine(ftsDir, { backend: 'fts5' });
    try {
      const seed: Array<Parameters<TemporalMemoryEngine['remember']>> = [
        ['decision', 'Use computeBackoffDelay capped at 30000ms for HTTP retries', ['retry', 'http'], { artifacts: ['src/net/retryPolicy.ts'] }],
        ['architecture', 'Validate snake_case payload schema with validateSwarmState before lock mutations', ['locks'], { artifacts: ['src/coord/stateSchema.ts'] }],
        ['bug', 'Windows EBUSY antivirus rename error handled with bounded jittered retries', ['windows', 'sqlite'], { artifacts: ['src/storage/busyHandler.ts'] }],
        ['symbol', 'export function isRetryableStatus(status: number): boolean', ['http'], { artifacts: ['src/net/httpErrors.ts'] }],
        ['decision', 'OLD_SUPERSEDED_CANARY_111 retry limit 2 attempts', ['retry'], { artifacts: ['src/net/retryPolicy.ts'] }],
        ['decision', 'FORGOTTEN_SECRET_CANARY_222 private note', ['secret'], { artifacts: ['src/secret.ts'] }],
        ['general', 'ARCHIVED_TEMP_NOTE_333 temporary debug reminder', ['temp'], { artifacts: ['src/temp.ts'] }],
        ['general', 'the', ['stopword']]
      ];
      const jIds: string[] = [];
      const fIds: string[] = [];
      for (const s of seed) {
        jIds.push(jsonMem.remember(...s).id);
        fIds.push(ftsMem.remember(...s).id);
      }
      // Supersede index 4 -> new replacement, forget index 5, archive index 6
      jsonMem.supersedeDecision(jIds[4], { content: 'NEW_REPLACEMENT_444 retry limit 5 attempts', structured: { artifacts: ['src/net/retryPolicy.ts'] } });
      ftsMem.supersedeDecision(fIds[4], { content: 'NEW_REPLACEMENT_444 retry limit 5 attempts', structured: { artifacts: ['src/net/retryPolicy.ts'] } });
      jsonMem.forget(jIds[5]);
      ftsMem.forget(fIds[5]);
      jsonMem.archive(jIds[6], 'done debugging');
      ftsMem.archive(fIds[6], 'done debugging');

      const jSearch = new HybridSearchEngine(jsonDir, jsonMem);
      const fSearch = new HybridSearchEngine(ftsDir, ftsMem);

      for (const q of ['computeBackoffDelay', 'validateSwarmState', 'snake_case', 'retryPolicy.ts', 'isRetryableStatus', 'the', 'EBUSY antivirus']) {
        const jRes = jSearch.searchRecords(q, 5).map((r) => r.content);
        const fRes = fSearch.searchRecords(q, 5).map((r) => r.content);
        expect(fRes).toEqual(jRes);
      }

      // Zero leaks across forgotten, superseded, archived
      for (const leakQ of ['OLD_SUPERSEDED_CANARY_111', 'FORGOTTEN_SECRET_CANARY_222', 'ARCHIVED_TEMP_NOTE_333']) {
        expect(fSearch.searchRecords(leakQ, 10)).toEqual([]);
        expect(fSearch.searchRecords(leakQ, 10).length).toBe(0);
        expect(ftsMem.query(leakQ, 10)).toEqual([]);
        expect(jSearch.searchRecords(leakQ, 10)).toEqual([]);
      }

      // Corpus-level DF parity on term "retry"
      const jScored = jSearch.searchRecordsWithScores('computeBackoffDelay', 5);
      const fScored = fSearch.searchRecordsWithScores('computeBackoffDelay', 5);
      expect(fScored[0].bm25Score).toBeCloseTo(jScored[0].bm25Score, 5);
      expect(ftsMem.getCounts()).toEqual(jsonMem.getCounts());
      expect(ftsMem.getCounts().archived).toBe(1);

      // Forgotten record cannot be unarchived or superseded
      expect(() => ftsMem.unarchive(fIds[5])).toThrow(/forgotten/i);
      expect(() => jsonMem.unarchive(jIds[5])).toThrow(/forgotten/i);
      expect(() => ftsMem.archive(fIds[5])).toThrow(/forgotten/i);
      expect(() => jsonMem.archive(jIds[5])).toThrow(/forgotten/i);
      expect(() => ftsMem.supersedeDecision(fIds[5], { content: 'try resurrect' })).toThrow(/forgotten/i);

      // Reversible unarchive restores visibility
      ftsMem.unarchive(fIds[6]);
      expect(fSearch.searchRecords('ARCHIVED_TEMP_NOTE_333', 5).length).toBe(1);
    } finally {
      jsonMem.close();
      ftsMem.close();
    }
  });

  it('prevents silent backend divergence and supports reversible verified migration', () => {
    const dir = makeTmp();
    const mem = new TemporalMemoryEngine(dir, { backend: 'json' });
    const oldId = mem.remember('decision', 'Legacy timeout 100ms', ['net'], { artifacts: ['src/net.ts'] }).id;
    const forgotId = mem.remember('general', 'DO_NOT_LEAK_FORGOTTEN', ['secret']).id;
    const archId = mem.remember('general', 'KEEP_ARCHIVED_NOTE', ['arch']).id;
    const keepId = mem.remember('decision', 'ACTIVE_KEEP_INVARIANT', ['core'], { artifacts: ['src/net.ts'] }).id;
    mem.forget(forgotId);
    mem.archive(archId, 'parked');
    mem.supersedeDecision(oldId, { content: 'Updated timeout 500ms', structured: { artifacts: ['src/net.ts'] } });

    // Advisory supersession candidates (read-only, never mutates!)
    const cands = mem.findSupersessionCandidates();
    expect(cands.some((g) => g.reason === 'shared_artifact' && g.recordIds.includes(keepId))).toBe(true);

    // Refuses opening JSON workspace directly as fts5 without migration
    expect(() => resolveStorageBackend(path.join(dir, '.hypersabmemory'), 'fts5')).toThrow(MemoryStoreIntegrityError);

    // Interrupted migration staging artifact is ignored & cleaned on real migration
    fs.writeFileSync(path.join(dir, '.hypersabmemory', 'memories.db.migrating'), 'partial-crash-bytes');

    const dry = migrateJsonToFts5(dir, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.totalRecords).toBe(5);
    expect(dry.activeRecords).toBe(2);
    expect(dry.archivedRecords).toBe(1);
    expect(dry.supersededRecords).toBe(1);
    expect(dry.forgottenRecords).toBe(1);

    const mig = migrateJsonToFts5(dir);
    expect(mig.backupPath && fs.existsSync(mig.backupPath)).toBe(true);
    expect(fs.existsSync(path.join(dir, '.hypersabmemory', 'memories.db.migrating'))).toBe(false);

    // Default JSON mode now fails closed (prevents silent split-brain!)
    expect(() => resolveStorageBackend(path.join(dir, '.hypersabmemory'), 'json')).toThrow(MemoryStoreIntegrityError);
    expect(getStorageStatus(path.join(dir, '.hypersabmemory')).mismatch).toBe(true);

    const fts = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    try {
      expect(fts.inspectStoreHealth().primaryValid).toBe(true);
      const hs = new HybridSearchEngine(dir, fts);
      expect(hs.searchRecords('DO_NOT_LEAK_FORGOTTEN', 10)).toEqual([]);
      expect(hs.searchRecords('Legacy timeout 100ms', 10).every((r) => r.id !== oldId)).toBe(true);
      expect(hs.searchRecords('KEEP_ARCHIVED_NOTE', 10).every((r) => r.id !== archId)).toBe(true);
      expect(hs.searchRecords('ACTIVE_KEEP_INVARIANT', 5).map((r) => r.id)).toEqual([keepId]);
      expect(fts.getArchived().map((r) => r.id)).toEqual([archId]);
    } finally {
      fts.close();
    }

    // Migrate back to default JSON cleanly
    const back = migrateFts5ToJson(dir);
    expect(back.totalRecords).toBe(5);
    expect(back.forgottenRecords).toBe(1);
    expect(resolveStorageBackend(path.join(dir, '.hypersabmemory'), 'json')).toBe('json');

    const restored = new TemporalMemoryEngine(dir, { backend: 'json' });
    expect(restored.query('DO_NOT_LEAK_FORGOTTEN', 10)).toEqual([]);
    expect(restored.getArchived().map((r) => r.id)).toEqual([archId]);
    expect(restored.getActive().some((r) => r.id === keepId)).toBe(true);
  });

  it('rejects corrupt SQLite FTS5 file cleanly and survives concurrent processes + SIGKILL', async () => {
    const corruptDir = makeTmp();
    fs.mkdirSync(path.join(corruptDir, '.hypersabmemory'), { recursive: true });
    fs.writeFileSync(path.join(corruptDir, '.hypersabmemory', 'memories.db'), 'not a valid sqlite database');
    fs.writeFileSync(path.join(corruptDir, '.hypersabmemory', 'storage-backend.json'), JSON.stringify({
      schemaVersion: 1, backend: 'fts5', generation: 1, ownershipId: 'corrupt-fixture-id', updatedAt: new Date().toISOString()
    }));
    expect(() => new TemporalMemoryEngine(corruptDir, { backend: 'fts5' }).inspectStoreHealth()).toThrow(MemoryStoreIntegrityError);

    // Concurrent multi-process writes on FTS5
    const dir = makeTmp();
    const env = { ...process.env, HYPERSABMEMORY_STORAGE: 'fts5' };
    const writerCode = `
      import { TemporalMemoryEngine } from ${JSON.stringify('file://' + path.join(repoRoot, 'dist', 'memory', 'temporalMemory.js').replace(/\\/g, '/'))};
      const eng = new TemporalMemoryEngine(process.argv[1], { backend: 'fts5' });
      const wid = process.argv[2];
      for (let i = 0; i < 5; i++) eng.remember('decision', 'CONC_FACT_' + wid + '_' + i, ['conc']);
      eng.close();
    `;
    await Promise.all([0, 1, 2, 3].map((w) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', writerCode, dir, String(w)], { env, stdio: 'pipe' });
      let err = '';
      child.stderr.on('data', (c) => { err += String(c); });
      child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`writer ${w} exit ${code}: ${err}`)));
    })));
    const verify = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    try {
      expect(verify.inspectStoreHealth().primaryValid).toBe(true);
      expect(verify.getActive().length).toBe(20);
    } finally {
      verify.close();
    }

    // SIGKILL resilience after acknowledged writes
    const ackCode = `
      import { TemporalMemoryEngine } from ${JSON.stringify('file://' + path.join(repoRoot, 'dist', 'memory', 'temporalMemory.js').replace(/\\/g, '/'))};
      const eng = new TemporalMemoryEngine(process.argv[1], { backend: 'fts5' });
      eng.remember('decision', 'DURABLE_ACK_BEFORE_SIGKILL', ['dur']);
      process.stdout.write('ACK\\n');
      setTimeout(() => {}, 60000);
    `;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', ackCode, dir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('ACK')) {
          child.kill('SIGKILL');
        }
      });
      child.on('exit', () => resolve());
      child.on('error', reject);
    });
    const afterKill = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    try {
      expect(afterKill.inspectStoreHealth().primaryValid).toBe(true);
      expect(afterKill.getActive().some((r) => r.content === 'DURABLE_ACK_BEFORE_SIGKILL')).toBe(true);
      expect(afterKill.getActive().length).toBe(21);
    } finally {
      afterKill.close();
    }
  });

  it('serves additive storageBackend and archived filter on dashboard APIs', async () => {
    const dir = makeTmp();
    const mem = new TemporalMemoryEngine(dir, { backend: 'json' });
    const a = mem.remember('decision', 'DASH_ACTIVE_FACT', ['ui']);
    const b = mem.remember('general', 'DASH_ARCHIVED_FACT', ['ui']);
    mem.archive(b.id, 'hidden by default');

    const srv = new DashboardServer(0, dir);
    const port = await srv.start();
    try {
      const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json() as { storageBackend: string; counts: { active: number; archived: number } };
      expect(status.storageBackend).toBe('json');
      expect(status.counts.active).toBe(1);
      expect(status.counts.archived).toBe(1);

      const defaultMems = await (await fetch(`http://127.0.0.1:${port}/api/memories`)).json() as { records: Array<{ id: string }>; storageBackend: string };
      expect(defaultMems.storageBackend).toBe('json');
      expect(defaultMems.records.map((r) => r.id)).toEqual([a.id]);

      const withArchived = await (await fetch(`http://127.0.0.1:${port}/api/memories?includeArchived=1`)).json() as { records: Array<{ id: string; state: string }> };
      expect(withArchived.records.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    } finally {
      srv.stop();
    }
  });

  it('handles storage status and invalid HYPERSABMEMORY_STORAGE explicitly', () => {
    const dir = makeTmp();
    const bad = spawnSync(process.execPath, [cliEntry, 'storage', 'status'], {
      cwd: dir, encoding: 'utf-8', env: { ...process.env, HYPERSABMEMORY_STORAGE: 'json' }
    });
    expect(bad.status).toBe(0);
    expect(bad.stdout).toContain('Active backend: json');
    expect(() => resolveStorageBackend(path.join(dir, '.hypersabmemory'), undefined)).not.toThrow();
    process.env.HYPERSABMEMORY_STORAGE = 'bogus';
    expect(() => resolveStorageBackend(path.join(dir, '.hypersabmemory'))).toThrow(MemoryStoreIntegrityError);
  });

  it('fails closed on missing backend marker with orphaned memories.db and rolls back failed migration promotion on EIO/ENOSPC', () => {
    const orphanDir = makeTmp();
    const orphanMemDir = path.join(orphanDir, '.hypersabmemory');
    fs.mkdirSync(orphanMemDir, { recursive: true });
    fs.writeFileSync(path.join(orphanMemDir, 'memories.db'), 'orphan');
    expect(() => resolveStorageBackend(orphanMemDir, 'json')).toThrow(MemoryStoreIntegrityError);

    // Fault-inject ENOSPC on backend marker write right after DB rename during migration:
    // JSON store must stay completely intact with zero orphaned memories.db left behind.
    const migDir = makeTmp();
    const migMem = new TemporalMemoryEngine(migDir, { backend: 'json' });
    const rec = migMem.remember('decision', 'MIGRATE_ENOSPC_SURVIVOR', ['mig']);
    migMem.close();
    const jsonBefore = fs.readFileSync(path.join(migDir, '.hypersabmemory', 'memory_store.json'), 'utf-8');

    const injectScript = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const origOpenSync = fs.openSync;
      fs.openSync = function patchedOpenSync(p, flags, mode) {
        if (String(p).includes('storage-backend.json') && String(p).endsWith('.tmp')) {
          const err = new Error('ENOSPC: no space left on device');
          err.code = 'ENOSPC';
          throw err;
        }
        return origOpenSync.call(fs, p, flags, mode);
      };
      syncBuiltinESMExports();
      const { migrateJsonToFts5 } = await import(${JSON.stringify('file://' + path.join(repoRoot, 'dist', 'memory', 'storageMigration.js').replace(/\\/g, '/'))});
      try {
        migrateJsonToFts5(process.argv[1]);
        process.exit(2);
      } catch (err) {
        if (err?.code !== 'ENOSPC') { console.error(err); process.exit(3); }
        console.log('INJECTED_ENOSPC_OK');
      }
    `;
    const r1 = spawnSync(process.execPath, ['--input-type=module', '-e', injectScript, migDir], { encoding: 'utf-8' });
    expect(r1.status).toBe(0);
    expect(r1.stdout).toContain('INJECTED_ENOSPC_OK');
    expect(fs.readFileSync(path.join(migDir, '.hypersabmemory', 'memory_store.json'), 'utf-8')).toBe(jsonBefore);
    expect(fs.existsSync(path.join(migDir, '.hypersabmemory', 'memories.db'))).toBe(false);
    expect(fs.existsSync(path.join(migDir, '.hypersabmemory', 'storage-backend.json'))).toBe(false);
    const afterEnospc = new TemporalMemoryEngine(migDir, { backend: 'json' });
    expect(afterEnospc.getActive().map((r) => r.id)).toEqual([rec.id]);
    afterEnospc.close();

    // Fault-inject EIO on renameSync during migration promotion: staging DB cleaned, JSON intact.
    const eioScript = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const origRenameSync = fs.renameSync;
      fs.renameSync = function patchedRenameSync(src, dest) {
        if (String(dest).endsWith('memories.db')) {
          const err = new Error('EIO: input/output error');
          err.code = 'EIO';
          throw err;
        }
        return origRenameSync.call(fs, src, dest);
      };
      syncBuiltinESMExports();
      const { migrateJsonToFts5 } = await import(${JSON.stringify('file://' + path.join(repoRoot, 'dist', 'memory', 'storageMigration.js').replace(/\\/g, '/'))});
      try {
        migrateJsonToFts5(process.argv[1]);
        process.exit(2);
      } catch (err) {
        if (err?.code !== 'EIO') { console.error(err); process.exit(3); }
        console.log('INJECTED_EIO_OK');
      }
    `;
    const r2 = spawnSync(process.execPath, ['--input-type=module', '-e', eioScript, migDir], { encoding: 'utf-8' });
    expect(r2.status).toBe(0);
    expect(r2.stdout).toContain('INJECTED_EIO_OK');
    expect(fs.readFileSync(path.join(migDir, '.hypersabmemory', 'memory_store.json'), 'utf-8')).toBe(jsonBefore);
    expect(fs.existsSync(path.join(migDir, '.hypersabmemory', 'memories.db'))).toBe(false);
    expect(fs.existsSync(path.join(migDir, '.hypersabmemory', 'memories.db.migrating'))).toBe(false);
  });

  it('reads live WAL frames, promotes a cached reader and keeps writes visible', () => {
    const dir = makeTmp();
    const writer = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    const reader = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    try {
      expect(reader.getActive()).toEqual([]);
      const dbPath = path.join(dir, '.hypersabmemory', 'memories.db');
      expect(fs.existsSync(dbPath)).toBe(false);
      writer.remember('decision', 'WAL_FIRST');
      expect(reader.inspectStoreHealth().primaryValid).toBe(true);
      writer.remember('decision', 'WAL_SECOND');
      expect(fs.statSync(dbPath + '-wal').size).toBeGreaterThan(32);
      expect(reader.query('WAL_SECOND')).toHaveLength(1);
      const added = reader.remember('decision', 'PROMOTED');
      expect(reader.query('PROMOTED')[0].id).toBe(added.id);
      expect(writer.query('PROMOTED')[0].id).toBe(added.id);
    } finally {
      reader.close();
      writer.close();
    }
  });

  it('reads restricted WAL and SHM, then writes on the same engine after fixture recovery', () => {
    const dir = makeTmp();
    const seed = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    seed.remember('decision', 'KEEP_SIDECARS');
    seed.close();
    const file = path.join(dir, '.hypersabmemory', 'memories.db');
    const paths = [file, file + '-wal', file + '-shm'];
    const engine = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    try {
      if (process.getuid?.() !== 0) {
        try {
          fs.chmodSync(file, 0o444);
          expect(engine.query('KEEP_SIDECARS')).toHaveLength(1);
          for (const sidecar of paths.slice(1)) {
            expect(fs.existsSync(sidecar)).toBe(true);
            fs.chmodSync(sidecar, 0o444);
          }
          expect(engine.inspectStoreHealth().primaryValid).toBe(true);
          expect(() => engine.remember('decision', 'DENIED_SIDECARS')).toThrow(MemoryStoreIntegrityError);
          fs.chmodSync(file, 0o644);
          expect(engine.inspectStoreHealth().primaryValid).toBe(true);
          expect(engine.query('KEEP_SIDECARS')).toHaveLength(1);
        } finally {
          for (const f of paths) if (fs.existsSync(f)) fs.chmodSync(f, 0o644);
        }
      }
      engine.remember('decision', 'AFTER_RESTORE');
      expect(engine.getActive().map(r => r.content).sort()).toEqual(['AFTER_RESTORE', 'KEEP_SIDECARS']);
    } finally {
      engine.close();
    }
  });

  it.each([
    "UPDATE meta SET value='999' WHERE key='schema_version'",
    "DELETE FROM meta WHERE key='mutation_seq'",
    'DROP TABLE term_stats',
    'DROP TABLE memories_fts',
    'DROP INDEX idx_memories_status'
  ])('rejects incompatible schema without repairing it: %s', sql => {
    const dir = makeTmp();
    const engine = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    engine.remember('decision', 'ORIGINAL');
    engine.close();
    const file = path.join(dir, '.hypersabmemory', 'memories.db');
    const db = new BetterSqlite3(file);
    try { db.exec(sql); } finally { db.close(); }
    const before = fs.readFileSync(file);
    const check = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    try {
      expect(() => check.inspectStoreHealth()).toThrow(MemoryStoreIntegrityError);
      expect(() => check.getActive()).toThrow(MemoryStoreIntegrityError);
      expect(() => check.remember('decision', 'REJECT')).toThrow(MemoryStoreIntegrityError);
      expect(fs.readFileSync(file).equals(before)).toBe(true);
    } finally { check.close(); }
  });

  it('preserves prior acknowledged FTS5 writes on read-only DB write refusal and across restart/rollback', () => {
    const dir = makeTmp();
    const eng = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    const kept = eng.remember('decision', 'FTS5_ACK_BEFORE_READONLY', ['dur']);
    const archived = eng.remember('general', 'FTS5_ARCHIVED_BEFORE_RESTART', ['arch']);
    const gone = eng.remember('general', 'FTS5_FORGOTTEN_BEFORE_RESTART', ['gone']);
    eng.archive(archived.id, 'hold');
    eng.forget(gone.id);
    eng.close();

    // Only change permissions inside this disposable fixture.
    const dbPath = path.join(dir, '.hypersabmemory', 'memories.db');
    if (process.getuid?.() !== 0) {
      fs.chmodSync(dbPath, 0o444);
      const roEng = new TemporalMemoryEngine(dir, { backend: 'fts5' });
      try {
        expect(roEng.inspectStoreHealth().primaryValid).toBe(true);
        expect(roEng.getActive().map(r => r.id)).toEqual([kept.id]);
        expect(() => roEng.remember('decision', 'MUST_FAIL_READONLY', ['ro'])).toThrow(MemoryStoreIntegrityError);
      } finally {
        roEng.close();
        for (const file of [dbPath, dbPath + '-wal', dbPath + '-shm']) {
          if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
        }
      }
    }

    // Reopen fresh process/engine after failed write and verify zero corruption or data loss.
    const reopened = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    try {
      expect(reopened.inspectStoreHealth().primaryValid).toBe(true);
      expect(reopened.getActive().map((r) => r.id)).toEqual([kept.id]);
      expect(reopened.getArchived().map((r) => r.id)).toEqual([archived.id]);
      expect(reopened.query('MUST_FAIL_READONLY', 10)).toEqual([]);
      expect(reopened.query('FTS5_FORGOTTEN_BEFORE_RESTART', 10)).toEqual([]);
    } finally {
      reopened.close();
    }

    // Reversible migration back to JSON preserves exact state across restart.
    migrateFts5ToJson(dir);
    const jsonEng = new TemporalMemoryEngine(dir, { backend: 'json' });
    try {
      expect(jsonEng.getActive().map((r) => r.id)).toEqual([kept.id]);
      expect(jsonEng.getArchived().map((r) => r.id)).toEqual([archived.id]);
      expect(jsonEng.query('FTS5_FORGOTTEN_BEFORE_RESTART', 10)).toEqual([]);
    } finally {
      jsonEng.close();
    }
  });
});

describe('v1.11.0 storage integrity closure (Codex P0 regressions & recovery audit)', () => {
  it('P0-2: fences stale JSON, FTS5, Dashboard, and MCP instances across both migration directions and round-trips', async () => {
    const dir = makeTmp();
    const memDir = path.join(dir, '.hypersabmemory');
    const jsonEngine = new TemporalMemoryEngine(dir, { backend: 'json' });
    const d1 = jsonEngine.remember('decision', 'CODEX_DECISION_ONE', ['p0']);
    const srv = new DashboardServer(0, dir);
    const port = await srv.start();
    const { HyperSABMemoryMcpServer } = await import('../src/mcp/server.js');
    const mcp = new HyperSABMemoryMcpServer(dir);

    try {
      // Migrate workspace from JSON -> FTS5 while jsonEngine, DashboardServer, and MCP server stay open.
      const fwd = migrateJsonToFts5(dir);
      expect(fwd.generation).toBe(1);
      expect(fwd.ownershipId).toBeTruthy();

      // Exact Codex repro: stale JSON engine MUST reject both write AND read with STORAGE_BACKEND_STALE.
      expect(() => jsonEngine.remember('decision', 'CODEX_DECISION_TWO', ['p0'])).toThrow(
        expect.objectContaining({ code: 'STORAGE_BACKEND_STALE' })
      );
      expect(() => jsonEngine.getActive()).toThrow(
        expect.objectContaining({ code: 'STORAGE_BACKEND_STALE' })
      );
      // Verify obsolete JSON on disk was NOT mutated with decision two.
      const diskJson = fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8');
      expect(diskJson).not.toContain('CODEX_DECISION_TWO');

      // Stale DashboardServer returns HTTP 503 with STORAGE_BACKEND_STALE instead of serving obsolete JSON.
      const statusRes = await fetch(`http://127.0.0.1:${port}/api/status`);
      expect(statusRes.status).toBe(503);
      expect((await statusRes.json() as { code: string }).code).toBe('STORAGE_BACKEND_STALE');
      const memRes = await fetch(`http://127.0.0.1:${port}/api/memories`);
      expect(memRes.status).toBe(503);
      expect((await memRes.json() as { code: string }).code).toBe('STORAGE_BACKEND_STALE');

      // Stale MCP server returns isError: true with STORAGE_BACKEND_STALE on writes AND rejects context-block reads.
      const mcpRes = await mcp.dispatchToolCall('hypersabmemory_remember', {
        category: 'decision',
        content: 'MCP_STALE_WRITE_SHOULD_FAIL'
      });
      expect(mcpRes.isError).toBe(true);
      expect(JSON.stringify(mcpRes.content)).toContain('STORAGE_BACKEND_STALE');
      await expect(mcp.dispatchReadResource('hypersabmemory://context-block')).rejects.toThrow(/STORAGE_BACKEND_STALE/);

      // Fresh CLI process without HYPERSABMEMORY_STORAGE=fts5 also fails closed cleanly.
      const cliFail = spawnSync(process.execPath, [cliEntry, 'remember', 'CLI_STALE_WRITE', '-c', 'decision'], {
        cwd: dir, encoding: 'utf-8', env: { ...process.env, HYPERSABMEMORY_STORAGE: 'json' }
      });
      expect(cliFail.status).toBe(1);
      expect(cliFail.stderr + cliFail.stdout).toMatch(/STORAGE_BACKEND_STALE|MEMORY_STORE_UNREADABLE/);

      // FTS5 contains ONLY decision one (and can now accept new writes).
      const ftsEngine = new TemporalMemoryEngine(dir, { backend: 'fts5' });
      expect(ftsEngine.getActive().map((r) => r.id)).toEqual([d1.id]);
      const dFts = ftsEngine.remember('decision', 'FTS5_DECISION_AFTER_MIGRATE', ['p0']);
      expect(ftsEngine.getActive().map((r) => r.id).sort()).toEqual([d1.id, dFts.id].sort());

      // Keep ftsEngine open on Windows to verify active-handle fencing + cleanup_pending recovery.
      if (process.platform === 'win32') {
        expect(() => migrateFts5ToJson(dir)).toThrow(
          expect.objectContaining({ code: 'RECOVERY_LOCK_UNAVAILABLE' })
        );
        // Even while old DB couldn't be unlinked yet, stale FTS5 handle MUST fail closed!
        expect(() => ftsEngine.remember('decision', 'STALE_FTS_AFTER_RETIRE', ['p0'])).toThrow(MemoryStoreIntegrityError);
        expect(() => ftsEngine.getActive()).toThrow(MemoryStoreIntegrityError);
        ftsEngine.close();
        // Re-running completes cleanup idempotently.
        const recovered = migrateFts5ToJson(dir);
        expect(recovered.recoveredInterrupted).toBe(true);
        expect(recovered.totalRecords).toBe(2);
      } else {
        ftsEngine.close();
        const rev = migrateFts5ToJson(dir);
        expect(rev.generation).toBe(2);
      }

      // After round-trip JSON -> FTS5 -> JSON, stale FTS5 handle AND pre-migration JSON engine MUST both fail closed!
      expect(() => ftsEngine.remember('decision', 'FTS_POST_ROUNDTRIP_FAIL', ['p0'])).toThrow(
        expect.objectContaining({ code: 'STORAGE_BACKEND_STALE' })
      );
      expect(() => jsonEngine.remember('decision', 'JSON_GEN0_STALE_AFTER_ROUNDTRIP', ['p0'])).toThrow(
        expect.objectContaining({ code: 'STORAGE_BACKEND_STALE' })
      );
      expect(() => jsonEngine.getActive()).toThrow(
        expect.objectContaining({ code: 'STORAGE_BACKEND_STALE' })
      );

      // Fresh JSON engine binds generation 2 ownershipId and reads both records seamlessly.
      const freshJson = new TemporalMemoryEngine(dir, { backend: 'json' });
      expect(freshJson.getActive().map((r) => r.content).sort()).toEqual([
        'CODEX_DECISION_ONE',
        'FTS5_DECISION_AFTER_MIGRATE'
      ]);
      freshJson.close();
    } finally {
      srv.stop();
      jsonEngine.close();
    }
  });

  it('P0-1: takes atomic single-lock JSON snapshot, blocks concurrent writer during migration, and excludes pending/rejected writes', () => {
    const dir = makeTmp();
    const memDir = path.join(dir, '.hypersabmemory');
    const jsonEng = new TemporalMemoryEngine(dir, { backend: 'json' });
    const r1 = jsonEng.remember('decision', 'SNAPSHOT_ONE', ['s']);
    const arch = jsonEng.remember('general', 'SNAPSHOT_ARCHIVED', ['s']);
    const old = jsonEng.remember('decision', 'SNAPSHOT_OLD', ['s']);
    const gone = jsonEng.remember('general', 'SNAPSHOT_FORGOTTEN', ['s']);
    jsonEng.archive(arch.id, 'hold');
    jsonEng.supersedeDecision(old.id, { content: 'SNAPSHOT_NEW', tags: ['s'] });
    jsonEng.forget(gone.id);
    jsonEng.close();

    // Uncommitted .tmp guarded by .write-intent.json MUST NOT resurrect into FTS5.
    const tmpPayload = JSON.stringify([{
      id: 'mem_rejected_tmp', category: 'general', content: 'REJECTED_RESURRECTION_CANARY',
      timestamp: new Date().toISOString(), status: 'active'
    }]);
    fs.writeFileSync(path.join(memDir, 'memory_store.json.tmp'), tmpPayload);
    fs.writeFileSync(path.join(memDir, 'memory_store.json.write-intent.json'), JSON.stringify({
      version: 1, state: 'preparing', sha256: '0'.repeat(64), startedAt: new Date().toISOString()
    }));

    // Unresolved .pending.json MUST block migration fail-closed.
    const pendingPath = path.join(memDir, 'memory_store.json.pending.json');
    fs.writeFileSync(pendingPath, JSON.stringify({ schemaVersion: 1, txId: 'tx-1' }));
    expect(() => migrateJsonToFts5(dir)).toThrow(MemoryStoreIntegrityError);
    fs.unlinkSync(pendingPath);

    // Deterministic interleaving: attempt a real concurrent writer subprocess while migration holds the lock.
    const raceScript = `
      import { spawnSync } from 'node:child_process';
      import fs from 'node:fs';
      import path from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const dir = process.argv[1];
      const modUrl = ${JSON.stringify('file://' + path.join(repoRoot, 'dist', 'memory', 'temporalMemory.js').replace(/\\/g, '/'))};
      const origRename = fs.renameSync;
      let fired = false;
      let writerOut = null;
      fs.renameSync = function patchedRename(src, dest) {
        if (!fired && String(dest).endsWith('memories.db')) {
          fired = true;
          // Writer tries to commit record two while migration holds memory_store.json.lock!
          const w = spawnSync(process.execPath, [
            '--input-type=module', '-e',
            'const { TemporalMemoryEngine } = await import(process.argv[1]); const e = new TemporalMemoryEngine(process.argv[2]); try { e.remember("decision", "CONCURRENT_TWO"); console.log("ACK"); } catch (err) { console.log("REJECTED:" + (err?.code || err?.message)); }',
            modUrl, dir
          ], { encoding: 'utf-8', timeout: 8000 });
          writerOut = (w.stdout || '').trim() + '|' + (w.stderr || '').trim();
        }
        return origRename.call(fs, src, dest);
      };
      syncBuiltinESMExports();
      const { migrateJsonToFts5 } = await import(${JSON.stringify('file://' + path.join(repoRoot, 'dist', 'memory', 'storageMigration.js').replace(/\\/g, '/'))});
      const report = migrateJsonToFts5(dir);
      console.log(JSON.stringify({ fired, writerOut, report }));
    `;
    const proc = spawnSync(process.execPath, ['--input-type=module', '-e', raceScript, dir], { encoding: 'utf-8', timeout: 15000 });
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout.trim()) as { fired: boolean; writerOut: string; report: { totalRecords: number; backupPath?: string } };
    expect(parsed.fired).toBe(true);
    // Concurrent writer MUST NOT be falsely acknowledged while omitted from SQLite!
    expect(parsed.writerOut).not.toContain('ACK');
    expect(parsed.report.totalRecords).toBe(5);
    expect(parsed.report.backupPath && fs.existsSync(parsed.report.backupPath)).toBe(true);

    // Verify FTS5 contents and zero resurrection of rejected/forgotten/superseded/archived.
    const fts = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    try {
      expect(fts.getActive().map((r) => r.content).sort()).toEqual(['SNAPSHOT_NEW', 'SNAPSHOT_ONE']);
      expect(fts.getArchived().map((r) => r.id)).toEqual([arch.id]);
      expect(fts.query('REJECTED_RESURRECTION_CANARY', 10)).toEqual([]);
      expect(fts.query('SNAPSHOT_FORGOTTEN', 10)).toEqual([]);
      expect(fts.query('SNAPSHOT_OLD', 10)).toEqual([]);
      expect(fts.query('CONCURRENT_TWO', 10)).toEqual([]);
      expect(fts.getActive().some((r) => r.id === r1.id)).toBe(true);
    } finally {
      fts.close();
    }

    // Idempotency: repeated migrateJsonToFts5 returns alreadyMigrated without mutating ownershipId.
    const second = migrateJsonToFts5(dir);
    expect(second.alreadyMigrated).toBe(true);
    expect(second.totalRecords).toBe(5);
  });

  it('recovers deterministically from every migration promotion boundary, preserves WAL backups, and prevents missing-DB fallback', async () => {
    const { readBackendMarker, writeBackendMarker, writeMigrationMarker, removeMigrationMarker } = await import('../src/memory/storageBackend.js');

    // 1. Forward migration crash boundaries (before rename, after rename before marker, after marker before clear).
    for (const boundary of ['before_rename', 'after_rename', 'after_marker'] as const) {
      const dir = makeTmp();
      const memDir = path.join(dir, '.hypersabmemory');
      const e = new TemporalMemoryEngine(dir, { backend: 'json' });
      const rec = e.remember('decision', `BOUNDARY_${boundary}`, ['b']);
      e.close();

      if (boundary === 'before_rename') {
        writeMigrationMarker(memDir, {
          schemaVersion: 1, direction: 'json-to-fts5', phase: 'promoting',
          ownershipId: 'own-before', generation: 1, startedAt: new Date().toISOString()
        });
        fs.writeFileSync(path.join(memDir, 'memories.db.migrating'), 'partial');
      } else if (boundary === 'after_rename') {
        migrateJsonToFts5(dir);
        const m = readBackendMarker(memDir)!;
        writeMigrationMarker(memDir, {
          schemaVersion: 1, direction: 'json-to-fts5', phase: 'promoting',
          ownershipId: m.ownershipId!, generation: m.generation!, startedAt: new Date().toISOString()
        });
        fs.unlinkSync(path.join(memDir, 'storage-backend.json'));
      } else {
        migrateJsonToFts5(dir);
        const m = readBackendMarker(memDir)!;
        writeMigrationMarker(memDir, {
          schemaVersion: 1, direction: 'json-to-fts5', phase: 'promoting',
          ownershipId: m.ownershipId!, generation: m.generation!, startedAt: new Date().toISOString()
        });
      }

      // Normal access MUST fail closed while storage-migration.json exists!
      expect(() => new TemporalMemoryEngine(dir)).toThrow(
        expect.objectContaining({ code: 'STORAGE_MIGRATION_IN_PROGRESS' })
      );

      // Re-running migrateJsonToFts5 recovers cleanly with exact data!
      const recov = migrateJsonToFts5(dir);
      expect(recov.totalRecords).toBe(1);
      if (boundary !== 'before_rename') expect(recov.recoveredInterrupted).toBe(true);

      const fts = new TemporalMemoryEngine(dir, { backend: 'fts5' });
      expect(fts.getActive().map((r) => r.id)).toEqual([rec.id]);
      fts.close();
    }

    // 2. Active WAL frames captured in reverse migration AND self-contained .pre-json.bak backup.
    const walDir = makeTmp();
    const walMemDir = path.join(walDir, '.hypersabmemory');
    const fts = new TemporalMemoryEngine(walDir, { backend: 'fts5' });
    const f1 = fts.remember('decision', 'WAL_RECORD_ONE', ['w']);
    const f2 = fts.remember('decision', 'WAL_RECORD_TWO', ['w']);
    const fArch = fts.remember('general', 'WAL_ARCHIVED', ['w']);
    const fGone = fts.remember('general', 'WAL_FORGOTTEN', ['w']);
    fts.archive(fArch.id, 'parked');
    fts.forget(fGone.id);
    // Keep WAL file present right up to close, then migrate back to JSON.
    fts.close();

    const rev = migrateFts5ToJson(walDir);
    expect(rev.totalRecords).toBe(4);
    expect(rev.activeRecords).toBe(2);
    expect(rev.archivedRecords).toBe(1);
    expect(rev.forgottenRecords).toBe(1);
    expect(rev.backupPath && fs.existsSync(rev.backupPath)).toBe(true);

    // Verify self-contained .pre-json.bak opens cleanly alone in a separate temp directory.
    const bakDir = makeTmp();
    fs.mkdirSync(path.join(bakDir, '.hypersabmemory'), { recursive: true });
    fs.copyFileSync(rev.backupPath!, path.join(bakDir, '.hypersabmemory', 'memories.db'));
    writeBackendMarker(path.join(bakDir, '.hypersabmemory'), {
      schemaVersion: 1, backend: 'fts5', generation: 1, ownershipId: rev.ownershipId, updatedAt: new Date().toISOString()
    });
    const { FtsStore } = await import('../src/memory/ftsStore.js');
    const bakStore = new FtsStore(path.join(bakDir, '.hypersabmemory'), false);
    // Clear retired flag check on backup verification via direct sqlite read.
    bakStore.close();
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const BetterSqlite3 = req('better-sqlite3') as typeof import('better-sqlite3');
    const bdb = new BetterSqlite3(path.join(bakDir, '.hypersabmemory', 'memories.db'), { readonly: true });
    expect(bdb.pragma('integrity_check', { simple: true })).toBe('ok');
    expect((bdb.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n).toBe(4);
    bdb.close();

    // Idempotency: repeated migrateFts5ToJson succeeds as alreadyMigrated.
    const rev2 = migrateFts5ToJson(walDir);
    expect(rev2.alreadyMigrated).toBe(true);
    expect(rev2.totalRecords).toBe(4);

    // Verify JSON store has exact records and zero leaks.
    const restored = new TemporalMemoryEngine(walDir, { backend: 'json' });
    expect(restored.getActive().map((r) => r.id).sort()).toEqual([f1.id, f2.id].sort());
    expect(restored.getArchived().map((r) => r.id)).toEqual([fArch.id]);
    expect(restored.query('WAL_FORGOTTEN', 10)).toEqual([]);
    restored.close();

    // 3. Post-marker crash recovery on fts5-to-json (SIGKILL right after writing backend='json' marker before unlink).
    const postDir = makeTmp();
    const postMem = path.join(postDir, '.hypersabmemory');
    const pe = new TemporalMemoryEngine(postDir, { backend: 'fts5' });
    pe.remember('decision', 'POST_MARKER_CRASH_SURVIVOR', ['c']);
    pe.close();
    const pm = migrateFts5ToJson(postDir);
    // Recreate retired DB file + promoting marker to simulate crash before cleanup.
    fs.copyFileSync(pm.backupPath!, path.join(postMem, 'memories.db'));
    writeMigrationMarker(postMem, {
      schemaVersion: 1, direction: 'fts5-to-json', phase: 'promoting',
      ownershipId: pm.ownershipId!, generation: pm.generation!, sourceSha256: pm.sourceSha256, startedAt: new Date().toISOString()
    });
    expect(() => new TemporalMemoryEngine(postDir)).toThrow(
      expect.objectContaining({ code: 'STORAGE_MIGRATION_IN_PROGRESS' })
    );
    const postRec = migrateFts5ToJson(postDir);
    expect(postRec.recoveredInterrupted).toBe(true);
    expect(fs.existsSync(path.join(postMem, 'memories.db'))).toBe(false);
    removeMigrationMarker(postMem);

    // 4. Missing memories.db when marker says 'fts5' MUST refuse silent fallback to obsolete JSON!
    const missDir = makeTmp();
    const missMem = path.join(missDir, '.hypersabmemory');
    fs.mkdirSync(missMem, { recursive: true });
    fs.writeFileSync(path.join(missMem, 'memory_store.json'), JSON.stringify([{
      id: 'obsolete', category: 'general', content: 'OBSOLETE_JSON', timestamp: new Date().toISOString(), status: 'active'
    }]));
    writeBackendMarker(missMem, {
      schemaVersion: 1, backend: 'fts5', generation: 1, ownershipId: 'own-miss', updatedAt: new Date().toISOString()
    });
    expect(() => new TemporalMemoryEngine(missDir)).toThrow(MemoryStoreIntegrityError);
    expect(() => migrateFts5ToJson(missDir)).toThrow(MemoryStoreIntegrityError);

    // 5. Concurrent FTS5 writer subprocesses racing with reverse migration lose ZERO acknowledged writes!
    const concDir = makeTmp();
    const ce = new TemporalMemoryEngine(concDir, { backend: 'fts5' });
    for (let i = 0; i < 5; i++) ce.remember('decision', `PRE_REV_${i}`, ['r']);
    ce.close();
    const writerCode = `
      import { TemporalMemoryEngine } from ${JSON.stringify('file://' + path.join(repoRoot, 'dist', 'memory', 'temporalMemory.js').replace(/\\/g, '/'))};
      const acked = [];
      let eng;
      try {
        eng = new TemporalMemoryEngine(process.argv[1], { backend: 'fts5' });
        for (let i = 0; i < 15; i++) {
          eng.remember('decision', 'CONC_REV_' + i, ['r']);
          acked.push('CONC_REV_' + i);
        }
      } catch (err) {
        if (err?.code !== 'STORAGE_BACKEND_STALE' && err?.code !== 'STORAGE_MIGRATION_IN_PROGRESS' && err?.code !== 'RECOVERY_LOCK_UNAVAILABLE' && err?.code !== 'MEMORY_STORE_UNREADABLE') {
          console.error(err);
          process.exit(2);
        }
      } finally {
        try { eng?.close(); } catch {}
      }
      console.log(JSON.stringify(acked));
    `;
    const childPromise = new Promise<string[]>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', writerCode, concDir], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += String(d); });
      child.stderr.on('data', (d) => { err += String(d); });
      child.on('exit', (code) => {
        if (code !== 0) return reject(new Error(`writer exit ${code}: ${err}`));
        try { resolve(JSON.parse(out.trim()) as string[]); } catch (e) { reject(e); }
      });
    });
    // Wait briefly so writer is active, then run reverse migration (retries cleanup once writer exits).
    await new Promise((r) => setTimeout(r, 15));
    let migErr: unknown;
    try { migrateFts5ToJson(concDir); } catch (err) { migErr = err; }
    const acked = await childPromise;
    if (migErr) {
      migrateFts5ToJson(concDir);
    }
    const finalJson = new TemporalMemoryEngine(concDir, { backend: 'json' });
    const finalContents = new Set(finalJson.getActive().map((r) => r.content));
    for (let i = 0; i < 5; i++) expect(finalContents.has(`PRE_REV_${i}`)).toBe(true);
    for (const c of acked) expect(finalContents.has(c)).toBe(true);
    finalJson.close();

    // 6. Empty-workspace concurrent JSON vs FTS5 bootstrap race creates only ONE authoritative backend!
    const bootDir = makeTmp();
    const bootCode = (backend: 'json' | 'fts5') => `
      import { TemporalMemoryEngine } from ${JSON.stringify('file://' + path.join(repoRoot, 'dist', 'memory', 'temporalMemory.js').replace(/\\/g, '/'))};
      try {
        const e = new TemporalMemoryEngine(process.argv[1], { backend: '${backend}' });
        e.remember('decision', 'BOOT_${backend}', ['boot']);
        e.close();
        console.log('OK:${backend}');
      } catch (err) {
        console.log('FAIL:${backend}:' + (err?.code || err?.message));
      }
    `;
    const [bJson, bFts] = await Promise.all([
      new Promise<string>((resolve) => {
        const c = spawn(process.execPath, ['--input-type=module', '-e', bootCode('json'), bootDir], { stdio: ['ignore', 'pipe', 'pipe'] });
        let o = ''; c.stdout.on('data', (d) => { o += String(d); }); c.on('exit', () => resolve(o.trim()));
      }),
      new Promise<string>((resolve) => {
        const c = spawn(process.execPath, ['--input-type=module', '-e', bootCode('fts5'), bootDir], { stdio: ['ignore', 'pipe', 'pipe'] });
        let o = ''; c.stdout.on('data', (d) => { o += String(d); }); c.on('exit', () => resolve(o.trim()));
      })
    ]);
    // Both may NOT succeed simultaneously into diverging stores; at least one succeeds and store state stays single-owner!
    const bothOk = bJson.startsWith('OK:') && bFts.startsWith('OK:');
    expect(bothOk).toBe(false);
    expect(bJson.startsWith('OK:') || bFts.startsWith('OK:')).toBe(true);
    // Avoid unused warning on walMemDir.
    expect(fs.existsSync(walMemDir)).toBe(true);
  });

  it('Codex P0-1 & P0-2 + exhaustive backend-state authority matrix fail closed without data loss or resurrection', async () => {
    const { classifyBackendState, readBackendMarker, writeBackendMarker, writeMigrationMarker } = await import('../src/memory/storageBackend.js');
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const BetterSqlite3 = req('better-sqlite3') as typeof import('better-sqlite3');

    // === Exact Codex P0-1 CLI reproduction: missing authoritative memories.db ===
    {
      const dir = makeTmp();
      const memDir = path.join(dir, '.hypersabmemory');
      const j = new TemporalMemoryEngine(dir, { backend: 'json' });
      const d1 = j.remember('decision', 'P01_D1_ORIGINAL', ['p01']);
      j.close();
      expect(spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-fts5'], { cwd: dir, encoding: 'utf-8' }).status).toBe(0);

      const ftsEnv = { ...process.env, HYPERSABMEMORY_STORAGE: 'fts5' };
      const f = new TemporalMemoryEngine(dir, { backend: 'fts5' });
      const d2 = f.remember('decision', 'P01_D2_NEWER', ['p01']);
      f.forget(d1.id);
      expect(f.getActive().map((r) => r.id)).toEqual([d2.id]);
      f.close();

      // Move memories.db aside to simulate unavailability.
      const savedDb = path.join(dir, 'saved-memories.db');
      fs.renameSync(path.join(memDir, 'memories.db'), savedDb);
      const markerBefore = fs.readFileSync(path.join(memDir, 'storage-backend.json'), 'utf-8');
      const jsonBefore = fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8');

      expect(classifyBackendState(memDir).state).toBe('conflict_fts5_missing_db');

      // CLI migrate --to-fts5 (normal + --dry-run) MUST reject and preserve all files!
      const migFail = spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-fts5'], { cwd: dir, encoding: 'utf-8' });
      expect(migFail.status).toBe(1);
      expect(migFail.stderr + migFail.stdout).toContain('conflict_fts5_missing_db');
      const migDry = spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-fts5', '--dry-run'], { cwd: dir, encoding: 'utf-8' });
      expect(migDry.status).toBe(1);
      const revFail = spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-json'], { cwd: dir, encoding: 'utf-8' });
      expect(revFail.status).toBe(1);
      // FtsStore write must NOT silently initialize a brand-new empty DB under FTS5 marker!
      expect(() => new TemporalMemoryEngine(dir, { backend: 'fts5' })).toThrow(MemoryStoreIntegrityError);
      expect(() => new TemporalMemoryEngine(dir, { backend: 'json' })).toThrow(MemoryStoreIntegrityError);
      expect(fs.existsSync(path.join(memDir, 'memories.db'))).toBe(false);
      expect(fs.readFileSync(path.join(memDir, 'storage-backend.json'), 'utf-8')).toBe(markerBefore);
      expect(fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8')).toBe(jsonBefore);

      // Restoring the matching DB recovers ONLY D2 (D1 stays forgotten!).
      fs.renameSync(savedDb, path.join(memDir, 'memories.db'));
      const restored = new TemporalMemoryEngine(dir, { backend: 'fts5' });
      expect(restored.getActive().map((r) => r.id)).toEqual([d2.id]);
      expect(restored.query('P01_D1_ORIGINAL', 10)).toEqual([]);
      restored.close();
      expect(spawnSync(process.execPath, [cliEntry, 'storage', 'status'], { cwd: dir, encoding: 'utf-8', env: ftsEnv }).status).toBe(0);
    }

    // === Exact Codex P0-2 CLI reproduction: obsolete restored DB alongside newer JSON ===
    {
      const dir = makeTmp();
      const memDir = path.join(dir, '.hypersabmemory');
      const j = new TemporalMemoryEngine(dir, { backend: 'json' });
      const d1 = j.remember('decision', 'P02_D1_OLD', ['p02']);
      j.close();
      expect(spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-fts5'], { cwd: dir, encoding: 'utf-8' }).status).toBe(0);

      const f = new TemporalMemoryEngine(dir, { backend: 'fts5' });
      f.remember('decision', 'P02_D2_FTS', ['p02']);
      f.close();
      // Save a consistent backup copy of memories.db (unretired!).
      const oldCopy = path.join(dir, 'old-memories.db');
      const srcDb = new BetterSqlite3(path.join(memDir, 'memories.db'), { readonly: true });
      srcDb.prepare('VACUUM INTO ?').run(oldCopy);
      srcDb.close();

      expect(spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-json'], { cwd: dir, encoding: 'utf-8' }).status).toBe(0);
      const j2 = new TemporalMemoryEngine(dir, { backend: 'json' });
      const d3 = j2.remember('decision', 'P02_D3_NEWER_JSON', ['p02']);
      j2.forget(d1.id);
      j2.close();
      const newerJsonBytes = fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8');
      const newerMarkerBytes = fs.readFileSync(path.join(memDir, 'storage-backend.json'), 'utf-8');

      // Restore obsolete unretired DB copy alongside newer JSON.
      fs.copyFileSync(oldCopy, path.join(memDir, 'memories.db'));
      expect(classifyBackendState(memDir).state).toBe('conflict_json_with_fts5_artifacts');

      // CLI migrate --to-json AND --to-fts5 (normal + dry-run) MUST reject and preserve everything!
      expect(spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-json'], { cwd: dir, encoding: 'utf-8' }).status).toBe(1);
      expect(spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-json', '--dry-run'], { cwd: dir, encoding: 'utf-8' }).status).toBe(1);
      expect(spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-fts5'], { cwd: dir, encoding: 'utf-8' }).status).toBe(1);
      expect(() => new TemporalMemoryEngine(dir, { backend: 'json' })).toThrow(MemoryStoreIntegrityError);
      expect(() => new TemporalMemoryEngine(dir, { backend: 'fts5' })).toThrow(MemoryStoreIntegrityError);
      expect(fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8')).toBe(newerJsonBytes);
      expect(fs.readFileSync(path.join(memDir, 'storage-backend.json'), 'utf-8')).toBe(newerMarkerBytes);
      expect(fs.existsSync(path.join(memDir, 'memories.db'))).toBe(true);

      // Removing obsolete restored DB leaves newer JSON (D3 + D2, D1 forgotten) untouched!
      fs.unlinkSync(path.join(memDir, 'memories.db'));
      const ok = new TemporalMemoryEngine(dir, { backend: 'json' });
      expect(ok.getActive().some((r) => r.id === d3.id)).toBe(true);
      expect(ok.query('P02_D1_OLD', 10)).toEqual([]);
      ok.close();
    }

    // === Additional transition-matrix cells ===
    // 1. Corrupt backend marker & corrupt migration marker fail closed preserving all files.
    {
      const dir = makeTmp();
      const memDir = path.join(dir, '.hypersabmemory');
      fs.mkdirSync(memDir, { recursive: true });
      fs.writeFileSync(path.join(memDir, 'storage-backend.json'), '{corrupt');
      expect(classifyBackendState(memDir).state).toBe('marker_corrupt');
      expect(() => migrateJsonToFts5(dir)).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateFts5ToJson(dir)).toThrow(MemoryStoreIntegrityError);
      expect(() => new TemporalMemoryEngine(dir)).toThrow(MemoryStoreIntegrityError);
      fs.unlinkSync(path.join(memDir, 'storage-backend.json'));
      fs.writeFileSync(path.join(memDir, 'storage-migration.json'), '{corrupt');
      expect(classifyBackendState(memDir).state).toBe('migration_corrupt');
      expect(() => migrateJsonToFts5(dir)).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateFts5ToJson(dir)).toThrow(MemoryStoreIntegrityError);
    }

    // 2. Unmarked both (JSON + DB without marker) and orphaned WAL/SHM fail closed.
    {
      const dir = makeTmp();
      const memDir = path.join(dir, '.hypersabmemory');
      const e = new TemporalMemoryEngine(dir, { backend: 'json' });
      e.remember('decision', 'BOTH_JSON', ['b']);
      e.close();
      migrateJsonToFts5(dir);
      fs.unlinkSync(path.join(memDir, 'storage-backend.json'));
      expect(classifyBackendState(memDir).state).toBe('conflict_unmarked_both');
      expect(() => migrateJsonToFts5(dir)).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateFts5ToJson(dir)).toThrow(MemoryStoreIntegrityError);
      expect(() => new TemporalMemoryEngine(dir)).toThrow(MemoryStoreIntegrityError);

      // Delete JSON too -> unmarked_fts5_only WITH ownership metadata -> --to-json still refuses!
      for (const f of ['memory_store.json', 'memory_store.json.bak', 'memory_store.json.pre-fts5.bak']) {
        const p = path.join(memDir, f); if (fs.existsSync(p)) fs.unlinkSync(p);
      }
      expect(classifyBackendState(memDir).state).toBe('unmarked_fts5_only');
      expect(() => migrateFts5ToJson(dir)).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateJsonToFts5(dir)).toThrow(MemoryStoreIntegrityError);

      // Orphan WAL without memories.db fails closed.
      fs.unlinkSync(path.join(memDir, 'memories.db'));
      fs.writeFileSync(path.join(memDir, 'memories.db-wal'), 'wal-bytes');
      expect(classifyBackendState(memDir).state).toBe('conflict_unmarked_orphan_wal');
      expect(() => migrateJsonToFts5(dir)).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateFts5ToJson(dir)).toThrow(MemoryStoreIntegrityError);
    }

    // 3. Restored older FTS5 backup swapped under a newer FTS5 ownership marker fails closed!
    {
      const dir = makeTmp();
      const memDir = path.join(dir, '.hypersabmemory');
      const e = new TemporalMemoryEngine(dir, { backend: 'json' });
      e.remember('decision', 'SWAP_D1', ['s']);
      e.close();
      migrateJsonToFts5(dir);
      const gen1Copy = path.join(dir, 'gen1.db');
      const d1b = new BetterSqlite3(path.join(memDir, 'memories.db'), { readonly: true });
      d1b.prepare('VACUUM INTO ?').run(gen1Copy);
      d1b.close();
      migrateFts5ToJson(dir);
      const j = new TemporalMemoryEngine(dir, { backend: 'json' });
      j.remember('decision', 'SWAP_D2', ['s']);
      j.close();
      migrateJsonToFts5(dir);
      const gen3Marker = readBackendMarker(memDir)!;
      expect(gen3Marker.generation).toBe(3);

      // Swap gen1 DB underneath gen3 FTS5 marker.
      fs.copyFileSync(gen1Copy, path.join(memDir, 'memories.db'));
      expect(() => new TemporalMemoryEngine(dir, { backend: 'fts5' }).getActive()).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateJsonToFts5(dir)).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateFts5ToJson(dir)).toThrow(MemoryStoreIntegrityError);
    }

    // 4. Stale migration marker (lower generation) & unrecognized DB during cleanup_pending fail closed!
    {
      const dir = makeTmp();
      const memDir = path.join(dir, '.hypersabmemory');
      const e = new TemporalMemoryEngine(dir, { backend: 'json' });
      e.remember('decision', 'CLEANUP_SAFE', ['c']);
      e.close();
      migrateJsonToFts5(dir);
      const oldDb = path.join(dir, 'unretired.db');
      const d = new BetterSqlite3(path.join(memDir, 'memories.db'), { readonly: true });
      d.prepare('VACUUM INTO ?').run(oldDb);
      d.close();
      const rev = migrateFts5ToJson(dir);

      // Put an unrecognized unretired DB in place alongside cleanup_pending -> MUST refuse deleting it!
      fs.copyFileSync(oldDb, path.join(memDir, 'memories.db'));
      writeMigrationMarker(memDir, {
        schemaVersion: 1, direction: 'fts5-to-json', phase: 'cleanup_pending',
        ownershipId: rev.ownershipId!, generation: rev.generation!, sourceSha256: rev.sourceSha256,
        startedAt: new Date().toISOString()
      });
      expect(() => migrateFts5ToJson(dir)).toThrow(MemoryStoreIntegrityError);
      expect(fs.existsSync(path.join(memDir, 'memories.db'))).toBe(true);

      // Stale forward migration marker with lower generation than marker -> MUST fail closed!
      fs.unlinkSync(path.join(memDir, 'memories.db'));
      writeMigrationMarker(memDir, {
        schemaVersion: 1, direction: 'json-to-fts5', phase: 'promoting',
        ownershipId: 'old-mig', generation: 1, startedAt: new Date().toISOString()
      });
      expect(() => migrateJsonToFts5(dir)).toThrow(MemoryStoreIntegrityError);
      expect(readBackendMarker(memDir)?.generation).toBe(rev.generation);
    }
  });

  describe('P0-3 & P1: backend identity', () => {
    const ftsEnv = { ...process.env, HYPERSABMEMORY_STORAGE: 'fts5' };

    const makeFtsWs = (label: string) => {
      const ws = makeTmp();
      const j = new TemporalMemoryEngine(ws, { backend: 'json' });
      const rec = j.remember('decision', `${label}_MEM`, ['id']);
      j.close();
      migrateJsonToFts5(ws);
      return { ws, memDir: path.join(ws, '.hypersabmemory'), recId: rec.id };
    };

    const assertAllFtsOpsFail = async (ws: string, memDir: string, surface?: 'CLI' | 'MCP' | 'dashboard') => {
      const snapDb = fs.existsSync(path.join(memDir, 'memories.db')) ? fs.readFileSync(path.join(memDir, 'memories.db')) : null;
      const snapMarker = fs.existsSync(path.join(memDir, 'storage-backend.json')) ? fs.readFileSync(path.join(memDir, 'storage-backend.json'), 'utf-8') : null;
      expect(() => new TemporalMemoryEngine(ws, { backend: 'fts5' }).getActive()).toThrow(MemoryStoreIntegrityError);
      expect(() => new TemporalMemoryEngine(ws, { backend: 'fts5' }).remember('decision', 'MUST_REJECT_WRITE', ['x'])).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateJsonToFts5(ws)).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateJsonToFts5(ws, { dryRun: true })).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateFts5ToJson(ws)).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateFts5ToJson(ws, { dryRun: true })).toThrow(MemoryStoreIntegrityError);
      if (surface === 'CLI') {
        expect(spawnSync(process.execPath, [cliEntry, 'list'], { cwd: ws, env: ftsEnv, encoding: 'utf-8' }).status).toBe(1);
        expect(spawnSync(process.execPath, [cliEntry, 'remember', 'CLI_MUST_FAIL', '-c', 'decision'], { cwd: ws, env: ftsEnv, encoding: 'utf-8' }).status).toBe(1);
        expect(spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-json', '--dry-run'], { cwd: ws, env: ftsEnv, encoding: 'utf-8' }).status).toBe(1);
        expect(spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-fts5', '--dry-run'], { cwd: ws, env: ftsEnv, encoding: 'utf-8' }).status).toBe(1);
        expect(spawnSync(process.execPath, [cliEntry, 'storage', 'migrate', '--to-json'], { cwd: ws, env: ftsEnv, encoding: 'utf-8' }).status).toBe(1);
      } else if (surface) {
        const prevEnv = process.env.HYPERSABMEMORY_STORAGE;
        process.env.HYPERSABMEMORY_STORAGE = 'fts5';
        try {
          if (surface === 'MCP') {
            try {
              const mcp = new HyperSABMemoryMcpServer(ws);
              const mcpRes = await mcp.dispatchToolCall('hypersabmemory_remember', { category: 'decision', content: 'MCP_MUST_FAIL' });
              expect(mcpRes.isError).toBe(true);
            } catch (mcpErr) {
              expect(mcpErr).toBeInstanceOf(MemoryStoreIntegrityError);
            }
          } else {
            let srv: DashboardServer | undefined;
            try {
              srv = new DashboardServer(0, ws);
              const port = await srv.start();
              const st = await fetch(`http://127.0.0.1:${port}/api/status`);
              expect(st.status).toBe(503);
              const mr = await fetch(`http://127.0.0.1:${port}/api/memories`);
              expect(mr.status).toBe(503);
            } catch (dashErr) {
              expect(dashErr).toBeInstanceOf(MemoryStoreIntegrityError);
            } finally {
              srv?.stop();
            }
          }
        } finally {
          if (prevEnv === undefined) delete process.env.HYPERSABMEMORY_STORAGE;
          else process.env.HYPERSABMEMORY_STORAGE = prevEnv;
        }
      }
      // Verify evidence preservation on refusal.
      if (snapDb !== null) expect(fs.readFileSync(path.join(memDir, 'memories.db')).equals(snapDb)).toBe(true);
      if (snapMarker !== null) expect(fs.readFileSync(path.join(memDir, 'storage-backend.json'), 'utf-8')).toBe(snapMarker);
    };

    const swapped = async () => {
      const A = makeFtsWs('WS_A_SECRET');
      const B = makeFtsWs('WS_B_OWNER');
      const origMarkerB = readBackendMarker(B.memDir)!;
      const aCopy = path.join(A.ws, 'a.db');
      const sa = new BetterSqlite3(path.join(A.memDir, 'memories.db'), { readonly: true });
      sa.prepare('VACUUM INTO ?').run(aCopy);
      sa.close();
      fs.copyFileSync(aCopy, path.join(B.memDir, 'memories.db'));
      for (const sfx of ['-wal', '-shm']) { try { fs.unlinkSync(path.join(B.memDir, `memories.db${sfx}`)); } catch { /* ignore */ } }
      // Intact metadata rejects mismatch.
      await assertAllFtsOpsFail(B.ws, B.memDir);
      // Remove ONLY ownershipId from B's marker -> MUST still fail across CLI, API, MCP, Dashboard!
      const noOwner = { ...origMarkerB } as Record<string, unknown>;
      delete noOwner.ownershipId;
      fs.writeFileSync(path.join(B.memDir, 'storage-backend.json'), JSON.stringify(noOwner, null, 2));
      expect(classifyBackendState(B.memDir).state).toBe('marker_corrupt');
      return B;
    };

    it('rejects cross-workspace adoption even without marker ownershipId', async () => {
      const B = await swapped();
      await assertAllFtsOpsFail(B.ws, B.memDir);
      expect(fs.readFileSync(path.join(B.memDir, 'memory_store.json'), 'utf-8')).not.toContain('WS_A_SECRET_MEM');
    });

    const missingGeneration = async () => {
      const P1 = makeFtsWs('P1_GEN');
      const db = new BetterSqlite3(path.join(P1.memDir, 'memories.db'));
      db.prepare("DELETE FROM meta WHERE key = 'ownership_generation'").run();
      db.close();
      return P1;
    };

    it('rejects missing database generation', async () => {
      const P1 = await missingGeneration();
      await assertAllFtsOpsFail(P1.ws, P1.memDir);
    });

    it('rejects invalid marker identities', async () => {
  const badMarkers: Array<Record<string, unknown>> = [
        { schemaVersion: 1, backend: 'fts5', ownershipId: 'id-1', updatedAt: new Date().toISOString() }, // missing generation
        { schemaVersion: 1, backend: 'fts5', updatedAt: new Date().toISOString() }, // missing both
        { schemaVersion: 1, backend: 'fts5', ownershipId: '', generation: 1, updatedAt: new Date().toISOString() },
        { schemaVersion: 1, backend: 'fts5', ownershipId: '   ', generation: 1, updatedAt: new Date().toISOString() },
        { schemaVersion: 1, backend: 'fts5', ownershipId: ' lead-space', generation: 1, updatedAt: new Date().toISOString() },
        { schemaVersion: 1, backend: 'fts5', ownershipId: 'bad\0id', generation: 1, updatedAt: new Date().toISOString() },
        { schemaVersion: 1, backend: 'fts5', ownershipId: 'id-1', generation: 0, updatedAt: new Date().toISOString() },
        { schemaVersion: 1, backend: 'fts5', ownershipId: 'id-1', generation: -1, updatedAt: new Date().toISOString() },
        { schemaVersion: 1, backend: 'fts5', ownershipId: 'id-1', generation: 1.5, updatedAt: new Date().toISOString() },
        { schemaVersion: 1, backend: 'fts5', ownershipId: 'id-1', generation: '1', updatedAt: new Date().toISOString() }
      ];
      for (const bad of badMarkers) {
        const W = makeFtsWs('BAD_MARKER');
        fs.writeFileSync(path.join(W.memDir, 'storage-backend.json'), JSON.stringify(bad, null, 2));
        expect(classifyBackendState(W.memDir).state).toBe('marker_corrupt');
        await assertAllFtsOpsFail(W.ws, W.memDir);
      }
    });

    it('rejects invalid database identities and retirement', async () => {
  const dbMutations: Array<(db: import('better-sqlite3').Database) => void> = [
        (db) => db.prepare("DELETE FROM meta WHERE key = 'ownership_id'").run(),
        (db) => db.prepare("UPDATE meta SET value = '' WHERE key = 'ownership_id'").run(),
        (db) => db.prepare("UPDATE meta SET value = '  id  ' WHERE key = 'ownership_id'").run(),
        (db) => db.prepare("UPDATE meta SET value = 'other-workspace-id' WHERE key = 'ownership_id'").run(),
        (db) => db.prepare("UPDATE meta SET value = '0' WHERE key = 'ownership_generation'").run(),
        (db) => db.prepare("UPDATE meta SET value = '-2' WHERE key = 'ownership_generation'").run(),
        (db) => db.prepare("UPDATE meta SET value = '1.5' WHERE key = 'ownership_generation'").run(),
        (db) => db.prepare("UPDATE meta SET value = '01' WHERE key = 'ownership_generation'").run(),
        (db) => db.prepare("UPDATE meta SET value = '' WHERE key = 'ownership_generation'").run(),
        (db) => db.prepare("UPDATE meta SET value = 'abc' WHERE key = 'ownership_generation'").run(),
        (db) => db.prepare("UPDATE meta SET value = '99' WHERE key = 'ownership_generation'").run(),
        (db) => db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('backend_retired', 'retired-tx')").run()
      ];
      for (const mutate of dbMutations) {
        const W = makeFtsWs('BAD_DB_META');
        const db = new BetterSqlite3(path.join(W.memDir, 'memories.db'));
        mutate(db);
        db.close();
        await assertAllFtsOpsFail(W.ws, W.memDir);
      }
    });

    it('rejects interrupted migrations with incomplete ownership', async () => {
      const F = makeFtsWs('INT_FWD');
      const m = readBackendMarker(F.memDir)!;
      const db = new BetterSqlite3(path.join(F.memDir, 'memories.db'));
      db.prepare("DELETE FROM meta WHERE key = 'ownership_generation'").run();
      db.close();
      writeMigrationMarker(F.memDir, {
        schemaVersion: 1, direction: 'json-to-fts5', phase: 'promoting',
        ownershipId: m.ownershipId, generation: m.generation, startedAt: new Date().toISOString()
      });
      expect(() => migrateJsonToFts5(F.ws)).toThrow(MemoryStoreIntegrityError);
      // Reverse promoting with missing marker generation fails too.
      fs.unlinkSync(path.join(F.memDir, 'storage-migration.json'));
      const noGen = { ...m } as Record<string, unknown>;
      delete noGen.generation;
      fs.writeFileSync(path.join(F.memDir, 'storage-backend.json'), JSON.stringify(noGen, null, 2));
      writeMigrationMarker(F.memDir, {
        schemaVersion: 1, direction: 'fts5-to-json', phase: 'promoting',
        ownershipId: 'rev-own-1', generation: 2, startedAt: new Date().toISOString()
      });
      expect(() => migrateFts5ToJson(F.ws)).toThrow(MemoryStoreIntegrityError);
    });

    it('permits only genuine unmarked legacy databases', async () => {
      const L = makeTmp();
      const lMem = path.join(L, '.hypersabmemory');
      fs.mkdirSync(lMem, { recursive: true });
      const ldb = new BetterSqlite3(path.join(lMem, 'memories.db'));
      initializeFtsSchema(ldb);
      upsertRecordTx(ldb, {
        id: 'legacy-1', category: 'decision', content: 'GENUINE_LEGACY_RECORD',
        timestamp: '2026-01-01T00:00:00.000Z', status: 'active'
      });
      ldb.close();
      expect(classifyBackendState(lMem).state).toBe('unmarked_fts5_only');
      const le = new TemporalMemoryEngine(L, { backend: 'fts5' });
      expect(le.getActive().map((r) => r.content)).toEqual(['GENUINE_LEGACY_RECORD']);
      // Writing to genuine legacy unmarked DB must NOT auto-generate a replacement storage-backend.json.
      le.remember('decision', 'LEGACY_WRITE_NO_REPAIR', ['leg']);
      expect(fs.existsSync(path.join(lMem, 'storage-backend.json'))).toBe(false);
      le.close();
      // Explicit migration of genuine legacy unmarked DB to JSON succeeds cleanly.
      const lMig = migrateFts5ToJson(L);
      expect(lMig.totalRecords).toBe(2);
      const lJson = new TemporalMemoryEngine(L, { backend: 'json' });
      expect(lJson.getActive().some((r) => r.content === 'GENUINE_LEGACY_RECORD')).toBe(true);
      lJson.close();

      // Modern DB with ONLY ownership_generation (missing ownership_id & missing marker) MUST NOT qualify as legacy!
      const P = makeTmp();
      const pMem = path.join(P, '.hypersabmemory');
      fs.mkdirSync(pMem, { recursive: true });
      const pdb = new BetterSqlite3(path.join(pMem, 'memories.db'));
      initializeFtsSchema(pdb);
      pdb.prepare("INSERT INTO meta(key, value) VALUES ('ownership_generation', '1')").run();
      upsertRecordTx(pdb, {
        id: 'partial-1', category: 'decision', content: 'PARTIAL_MODERN_NOT_LEGACY',
        timestamp: '2026-01-01T00:00:00.000Z', status: 'active'
      });
      pdb.close();
      expect(() => new TemporalMemoryEngine(P, { backend: 'fts5' }).getActive()).toThrow(MemoryStoreIntegrityError);
      expect(() => migrateFts5ToJson(P)).toThrow(MemoryStoreIntegrityError);
      expect(fs.existsSync(path.join(pMem, 'storage-backend.json'))).toBe(false);

      // Suppress unused import warning on writeBackendMarker.
      expect(typeof writeBackendMarker).toBe('function');
    });

    for (const setup of [swapped, missingGeneration]) {
      for (const surface of ['CLI', 'MCP', 'dashboard'] as const) {
        it(`rejects ${setup.name} on ${surface}`, async () => {
          const { ws, memDir } = await setup();
          await assertAllFtsOpsFail(ws, memDir, surface);
        });
      }
    }
  });

  it('uses explicit process synchronization to verify open SQLite handles fail closed across reverse migration (POSIX ghost inode & Windows cleanup_pending)', async () => {
    const { classifyBackendState } = await import('../src/memory/storageBackend.js');
    const dir = makeTmp();
    const memDir = path.join(dir, '.hypersabmemory');
    const seed = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    const kept = seed.remember('decision', 'SYNC_HANDLE_KEPT', ['sync']);
    const gone = seed.remember('general', 'SYNC_HANDLE_FORGOTTEN', ['sync']);
    const oldDec = seed.remember('decision', 'SYNC_HANDLE_SUPERSEDED', ['sync']);
    seed.forget(gone.id);
    const repl = seed.supersedeDecision(oldDec.id, { content: 'SYNC_HANDLE_REPLACEMENT', tags: ['sync'] });
    seed.close();

    // Child opens FTS5, confirms a live read, prints READY, and HOLDS the SQLite handle open
    // until parent explicitly sends WRITE (after migrateFts5ToJson) and CLOSE.
    const holdCode = `
      import readline from 'node:readline';
      import { TemporalMemoryEngine } from ${JSON.stringify('file://' + path.join(repoRoot, 'dist', 'memory', 'temporalMemory.js').replace(/\\/g, '/'))};
      const eng = new TemporalMemoryEngine(process.argv[1], { backend: 'fts5' });
      const active = eng.getActive().map((r) => r.content);
      process.stdout.write(JSON.stringify({ event: 'READY', active }) + '\\n');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const cmd = line.trim();
        if (cmd === 'WRITE') {
          let writeErr = null;
          let readErr = null;
          try {
            eng.remember('decision', 'STALE_GHOST_WRITE_MUST_FAIL', ['sync']);
          } catch (err) {
            writeErr = err?.code || err?.message || String(err);
          }
          try {
            eng.getActive();
          } catch (err) {
            readErr = err?.code || err?.message || String(err);
          }
          process.stdout.write(JSON.stringify({ event: 'WRITE_RESULT', writeErr, readErr }) + '\\n');
        } else if (cmd === 'CLOSE') {
          try { eng.close(); } catch {}
          process.stdout.write(JSON.stringify({ event: 'CLOSED' }) + '\\n');
          rl.close();
          process.exit(0);
        }
      });
    `;

    const child = spawn(process.execPath, ['--input-type=module', '-e', holdCode, dir], {
      env: { ...process.env, HYPERSABMEMORY_STORAGE: 'fts5' },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += String(c); });
    const lines: string[] = [];
    const waiters: Array<(line: string) => void> = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const w = waiters.shift();
        if (w) w(line);
        else lines.push(line);
      }
    });
    const nextMsg = () => new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child handshake timeout (stderr=${stderr})`)), 10000);
      const consume = (line: string) => {
        clearTimeout(timer);
        resolve(JSON.parse(line) as Record<string, unknown>);
      };
      const queued = lines.shift();
      if (queued) consume(queued);
      else waiters.push(consume);
    });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));

    try {
      const ready = await nextMsg();
      expect(ready.event).toBe('READY');
      expect((ready.active as string[]).sort()).toEqual(['SYNC_HANDLE_KEPT', 'SYNC_HANDLE_REPLACEMENT']);

      if (process.platform === 'win32') {
        // Windows blocks unlinking an open SQLite handle: MUST enter cleanup_pending with RECOVERY_LOCK_UNAVAILABLE.
        let winErr: unknown;
        try {
          migrateFts5ToJson(dir);
        } catch (err) {
          winErr = err;
        }
        expect((winErr as { code?: string })?.code).toBe('RECOVERY_LOCK_UNAVAILABLE');
        const stateMid = classifyBackendState(memDir);
        expect(stateMid.state).toBe('migration_active');
        if (stateMid.state === 'migration_active') {
          expect(stateMid.migration.phase).toBe('cleanup_pending');
        }
      } else {
        // POSIX allows unlinking while child still holds the open fd (ghost inode).
        const rev = migrateFts5ToJson(dir);
        expect(rev.totalRecords).toBe(4);
        expect(fs.existsSync(path.join(memDir, 'memories.db'))).toBe(false);
      }

      // Ask the STILL-OPEN child handle to write and read against the retired / unlinked DB.
      // Windows keeps storage-migration.json in cleanup_pending until the handle closes -> STORAGE_MIGRATION_IN_PROGRESS.
      // POSIX unlinks memories.db immediately while the fd stays open (ghost inode) -> STORAGE_BACKEND_STALE.
      child.stdin.write('WRITE\n');
      const writeRes = await nextMsg();
      expect(writeRes.event).toBe('WRITE_RESULT');
      const expectedCode = process.platform === 'win32' ? 'STORAGE_MIGRATION_IN_PROGRESS' : 'STORAGE_BACKEND_STALE';
      expect(writeRes.writeErr).toBe(expectedCode);
      expect(writeRes.readErr).toBe(expectedCode);

      // Now explicitly close and exit the child before verifying final cleanup/state.
      child.stdin.write('CLOSE\n');
      const closed = await nextMsg();
      expect(closed.event).toBe('CLOSED');
      expect(await exited).toBe(0);

      if (process.platform === 'win32') {
        // Re-running --to-json completes cleanup_pending idempotently.
        const recovered = migrateFts5ToJson(dir);
        expect(recovered.recoveredInterrupted).toBe(true);
        expect(recovered.totalRecords).toBe(4);
      }

      expect(fs.existsSync(path.join(memDir, 'memories.db'))).toBe(false);
      expect(fs.existsSync(path.join(memDir, 'storage-migration.json'))).toBe(false);
      expect(classifyBackendState(memDir).state).toBe('json_authoritative');

      const finalJson = new TemporalMemoryEngine(dir, { backend: 'json' });
      try {
        expect(finalJson.getActive().map((r) => r.id).sort()).toEqual([kept.id, repl.id].sort());
        expect(finalJson.query('STALE_GHOST_WRITE_MUST_FAIL', 10)).toEqual([]);
        expect(finalJson.query('SYNC_HANDLE_FORGOTTEN', 10)).toEqual([]);
        expect(finalJson.query('SYNC_HANDLE_SUPERSEDED', 10)).toEqual([]);
      } finally {
        finalJson.close();
      }
    } finally {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
  });
});
