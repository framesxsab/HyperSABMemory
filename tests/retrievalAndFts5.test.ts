import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { Command } from 'commander';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { HybridSearchEngine } from '../src/memory/hybridSearch.js';
import { buildFtsNormalizedText, expandQueryConservative, tokenizeSearchText } from '../src/memory/retrievalPrimitives.js';
import { migrateFts5ToJson, migrateJsonToFts5 } from '../src/memory/storageMigration.js';
import { getStorageStatus, resolveStorageBackend } from '../src/memory/storageBackend.js';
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
      schemaVersion: 1, backend: 'fts5', updatedAt: new Date().toISOString()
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

  it('preserves prior acknowledged FTS5 writes on read-only DB write refusal and across restart/rollback', () => {
    const dir = makeTmp();
    const eng = new TemporalMemoryEngine(dir, { backend: 'fts5' });
    const kept = eng.remember('decision', 'FTS5_ACK_BEFORE_READONLY', ['dur']);
    const archived = eng.remember('general', 'FTS5_ARCHIVED_BEFORE_RESTART', ['arch']);
    const gone = eng.remember('general', 'FTS5_FORGOTTEN_BEFORE_RESTART', ['gone']);
    eng.archive(archived.id, 'hold');
    eng.forget(gone.id);
    eng.close();

    // Simulate OS permission failure on memories.db (skipped on privileged root).
    const dbPath = path.join(dir, '.hypersabmemory', 'memories.db');
    if (process.getuid?.() !== 0) {
      fs.chmodSync(dbPath, 0o444);
      const roEng = new TemporalMemoryEngine(dir, { backend: 'fts5' });
      try {
        expect(() => roEng.remember('decision', 'MUST_FAIL_READONLY', ['ro'])).toThrow(MemoryStoreIntegrityError);
      } finally {
        roEng.close();
        fs.chmodSync(dbPath, 0o644);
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
