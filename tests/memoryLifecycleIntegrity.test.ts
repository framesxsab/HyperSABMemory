import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStoreIntegrityError, SqliteStore } from '../src/memory/sqliteStore.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { removeTestDirs } from './testUtils.js';

const execFileAsync = promisify(execFile);
const V150_CLI = 'C:\\Users\\singa\\Desktop\\hypermemory-v150-release\\dist\\cli\\index.js';
const LOCAL_CLI = path.resolve('dist/cli/index.js');

describe('HyperSABMemory — Ordinary Memory Lifecycle Integrity', () => {
  const dirs: string[] = [];

  function tmpDir(prefix = 'hm-mem-integrity-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    removeTestDirs(dirs);
  });

  it('prevents forgotten ordinary memory resurrection across stale primary, .tmp, .bak, and subsequent remember()', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const engine = new TemporalMemoryEngine(workspace);

    const secret = engine.remember('decision', 'SECRET_TOKEN_123 must never be used');
    const staleSnapshot = fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8');

    expect(engine.forget(secret.id)?.status).toBe('forgotten');
    expect(engine.query('SECRET_TOKEN_123')).toHaveLength(0);

    // 1) Stale .bak + corrupt primary
    fs.writeFileSync(path.join(memDir, 'memory_store.json.bak'), staleSnapshot, 'utf-8');
    fs.writeFileSync(path.join(memDir, 'memory_store.json'), '{corrupt', 'utf-8');

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recoveredFromBak = new TemporalMemoryEngine(workspace);
    expect(recoveredFromBak.query('SECRET_TOKEN_123')).toHaveLength(0);
    expect(recoveredFromBak.getActive().map((r) => r.id)).not.toContain(secret.id);

    // 2) Stale .tmp + corrupt primary
    fs.writeFileSync(path.join(memDir, 'memory_store.json.tmp'), staleSnapshot, 'utf-8');
    expect(new TemporalMemoryEngine(workspace).query('SECRET_TOKEN_123')).toHaveLength(0);
    fs.rmSync(path.join(memDir, 'memory_store.json.tmp'), { force: true });

    // 3) Stale primary externally overwritten with pre-forget active bytes
    fs.writeFileSync(path.join(memDir, 'memory_store.json'), staleSnapshot, 'utf-8');
    const recoveredFromStalePrimary = new TemporalMemoryEngine(workspace);
    expect(recoveredFromStalePrimary.query('SECRET_TOKEN_123')).toHaveLength(0);

    // Subsequent ordinary write must not republish the forgotten record as active
    recoveredFromStalePrimary.remember('general', 'Unrelated follow-up note');
    const persisted = JSON.parse(fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8')) as Array<{
      id: string;
      status?: string;
    }>;
    expect(persisted.find((r) => r.id === secret.id)?.status).toBe('forgotten');
    expect(new TemporalMemoryEngine(workspace).query('SECRET_TOKEN_123')).toHaveLength(0);
  });

  it('prevents superseded ordinary memory resurrection across stale .bak and corrupt primary', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const engine = new TemporalMemoryEngine(workspace);

    const oldFact = engine.remember('decision', 'Use synchronous SQLite writes for every lock');
    const staleSnapshot = fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8');

    const newFact = engine.remember('decision', 'Use synchronous SQLite writes for every lock with WAL mode');
    expect(engine.query('synchronous SQLite').map((r) => r.id)).toEqual([newFact.id]);

    fs.writeFileSync(path.join(memDir, 'memory_store.json.bak'), staleSnapshot, 'utf-8');
    fs.writeFileSync(path.join(memDir, 'memory_store.json'), 'not-json', 'utf-8');

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recovered = new TemporalMemoryEngine(workspace);
    expect(recovered.getActive().map((r) => r.id)).not.toContain(oldFact.id);
    const store = new SqliteStore(memDir);
    expect(store.get(oldFact.id)?.status).toBe('superseded');
    expect(store.get(oldFact.id)?.tags).toContain(`superseded-by:${newFact.id}`);
  });

  it('keeps old record active and writes no tombstone when setAndSupersede() primary write fails', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const store = new SqliteStore(memDir);
    store.set({ id: 'old-1', category: 'decision', content: 'Original approach' });

    fs.mkdirSync(path.join(memDir, 'memory_store.json.tmp'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() =>
      store.setAndSupersede(
        { id: 'new-1', category: 'decision', content: 'Replacement approach' },
        (existing) => existing.id === 'old-1'
      )
    ).toThrow();

    fs.rmSync(path.join(memDir, 'memory_store.json.tmp'), { recursive: true, force: true });
    expect(fs.existsSync(path.join(memDir, 'memory_store.json.tombstones.ndjson'))).toBe(false);
    const reloaded = new SqliteStore(memDir);
    expect(reloaded.get('old-1')?.status).toBe('active');
    expect(reloaded.get('new-1')).toBeUndefined();
  });

  it('removes stale .bak and reconciles journal on next write if setAndSupersede() journal append fails', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const store = new SqliteStore(memDir);
    store.set({ id: 'old-2', category: 'decision', content: 'Original v1' });

    const tombPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
    fs.writeFileSync(tombPath, '', 'utf-8');
    fs.chmodSync(tombPath, 0o444);

    try {
      expect(() =>
        store.setAndSupersede(
          { id: 'new-2', category: 'decision', content: 'Replacement v2' },
          (existing) => existing.id === 'old-2'
        )
      ).toThrowError(MemoryStoreIntegrityError);

      try {
        store.setAndSupersede(
          { id: 'new-2b', category: 'decision', content: 'Check error code' },
          () => false
        );
      } catch (err) {
        expect(err).toBeInstanceOf(MemoryStoreIntegrityError);
      }

      // Stale pre-supersede .bak was removed so it cannot resurrect old-2
      expect(fs.existsSync(path.join(memDir, 'memory_store.json.bak'))).toBe(false);
      // Primary has new-2 active and old-2 superseded
      const primary = JSON.parse(fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8')) as Array<{
        id: string;
        status?: string;
      }>;
      expect(primary.find((r) => r.id === 'new-2')?.status).toBe('active');
      expect(primary.find((r) => r.id === 'old-2')?.status).toBe('superseded');
    } finally {
      fs.chmodSync(tombPath, 0o666);
    }

    // Next locked write heals the missing tombstone into the journal
    store.set({ id: 'after-2', category: 'general', content: 'Post-recovery write' });
    const journalText = fs.readFileSync(tombPath, 'utf-8');
    expect(journalText).toContain('"id":"old-2"');
    expect(journalText).toContain('"status":"superseded"');
  });

  it('fails closed on forget() even if primary write fails, and truncates corrupt trailing fragment before subsequent append', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const store = new SqliteStore(memDir);
    store.set({ id: 'keep', category: 'general', content: 'Retained note' });
    store.set({ id: 'drop', category: 'decision', content: 'Must stay forgotten' });
    store.set({ id: 'drop2', category: 'decision', content: 'Second forgotten note' });

    // Force renameSync failure during forget() by creating a directory at .tmp
    fs.mkdirSync(path.join(memDir, 'memory_store.json.tmp'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => store.forget('drop')).toThrow();
    fs.rmSync(path.join(memDir, 'memory_store.json.tmp'), { recursive: true, force: true });

    // Simulate a truncated trailing line in the append-only tombstone journal
    const tombPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
    expect(fs.existsSync(tombPath)).toBe(true);
    fs.appendFileSync(tombPath, '{"id":"partial', 'utf-8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reloaded = new SqliteStore(memDir);
    expect(reloaded.get('drop')?.status).toBe('forgotten');
    expect(warnSpy).toHaveBeenCalled();

    // Subsequent append truncates the incomplete trailing fragment cleanly and commits drop2
    reloaded.forget('drop2');
    const lines = fs
      .readFileSync(tombPath, 'utf-8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines.every((l) => {
      JSON.parse(l);
      return true;
    })).toBe(true);
    expect(new SqliteStore(memDir).getActive().map((r) => r.id)).toEqual(['keep']);
  });

  it('fails closed on malformed interior journal entries and journal read errors', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const store = new SqliteStore(memDir);
    store.set({ id: 'a', category: 'decision', content: 'Fact A' });

    const tombPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
    fs.writeFileSync(
      tombPath,
      '{"corrupt_interior":true}\n{"id":"a","status":"forgotten","invalidAt":"2026-01-01T00:00:00.000Z"}\n',
      'utf-8'
    );

    expect(() => new SqliteStore(memDir)).toThrowError(MemoryStoreIntegrityError);
    try {
      new SqliteStore(memDir);
    } catch (err) {
      expect((err as MemoryStoreIntegrityError).code).toBe('TOMBSTONE_JOURNAL_CORRUPT');
    }

    // Directory at tombstonePath triggers EISDIR -> TOMBSTONE_JOURNAL_UNREADABLE
    fs.rmSync(tombPath, { force: true });
    fs.mkdirSync(tombPath);
    try {
      new SqliteStore(memDir);
      expect.unreachable('Expected TOMBSTONE_JOURNAL_UNREADABLE');
    } catch (err) {
      expect(err).toBeInstanceOf(MemoryStoreIntegrityError);
      expect((err as MemoryStoreIntegrityError).code).toBe('TOMBSTONE_JOURNAL_UNREADABLE');
    }
  });

  it('invalidates in-memory reader cache when another writer appends to the tombstone journal', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const reader = new SqliteStore(memDir);
    reader.set({ id: 'cached', category: 'decision', content: 'Cached active fact' });
    expect(reader.getActive().map((r) => r.id)).toEqual(['cached']);

    // External writer appends tombstone without touching primary JSON bytes
    const tombPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
    fs.appendFileSync(
      tombPath,
      JSON.stringify({ id: 'cached', status: 'forgotten', invalidAt: '2026-12-01T00:00:00.000Z' }) + '\n',
      'utf-8'
    );

    expect(reader.get('cached')?.status).toBe('forgotten');
    expect(reader.getActive()).toEqual([]);
  });

  it.skipIf(!fs.existsSync(LOCAL_CLI))(
    'handles concurrent remember, supersede, and forget across child processes without resurrection',
    async () => {
      const workspace = tmpDir('hm-concurrent-');
      const setup = new TemporalMemoryEngine(workspace);
      const toForget = setup.remember('decision', 'CONCURRENT_FORGET_TARGET must stay gone');
      setup.remember('decision', 'Concurrent supersede base: initial rule');

      await Promise.all([
        execFileAsync(process.execPath, [LOCAL_CLI, 'forget', toForget.id], { cwd: workspace, windowsHide: true }),
        execFileAsync(process.execPath, [LOCAL_CLI, 'remember', '-c', 'decision', 'Concurrent supersede base: updated rule'], {
          cwd: workspace,
          windowsHide: true
        }),
        execFileAsync(process.execPath, [LOCAL_CLI, 'remember', '-c', 'general', 'Concurrent sibling note'], {
          cwd: workspace,
          windowsHide: true
        })
      ]);

      const check = new TemporalMemoryEngine(workspace);
      expect(check.query('CONCURRENT_FORGET_TARGET')).toHaveLength(0);
      expect(check.query('Concurrent sibling note')).toHaveLength(1);
      expect(check.query('Concurrent supersede base: updated rule')).toHaveLength(1);
      const journal = fs.readFileSync(path.join(workspace, '.hypersabmemory', 'memory_store.json.tombstones.ndjson'), 'utf-8');
      expect(journal).toContain(`"id":"${toForget.id}"`);
    },
    20_000
  );

  it.skipIf(!fs.existsSync(V150_CLI))(
    'suppresses forgotten ordinary records in patched readers even after published v1.5.0 republishes stale .bak (while v1.5.0 still sees them)',
    () => {
      const workspace = tmpDir('hm-v150-mixed-');
      const memDir = path.join(workspace, '.hypersabmemory');
      const engine = new TemporalMemoryEngine(workspace);

      const secret = engine.remember('decision', 'MIXED_VERSION_SECRET do not expose');
      const staleSnapshot = fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8');
      expect(engine.forget(secret.id)?.status).toBe('forgotten');

      // Fault-inject stale .bak + unreadable primary, then let published v1.5.0 recover & write
      fs.writeFileSync(path.join(memDir, 'memory_store.json.bak'), staleSnapshot, 'utf-8');
      fs.writeFileSync(path.join(memDir, 'memory_store.json'), '{corrupt', 'utf-8');

      execFileSync(process.execPath, [V150_CLI, 'remember', '-c', 'general', 'v1.5.0 ordinary write'], {
        cwd: workspace,
        encoding: 'utf8',
        windowsHide: true
      });

      // Legacy v1.5.0 reader cannot detect .tombstones.ndjson and still exposes the republished record
      const legacyRead = execFileSync(process.execPath, [V150_CLI, 'list', '--query', 'MIXED_VERSION_SECRET'], {
        cwd: workspace,
        encoding: 'utf8',
        windowsHide: true
      });
      expect(legacyRead).toContain('MIXED_VERSION_SECRET');

      // Patched reader still suppresses it via durable tombstones, and next patched write re-tombstones primary
      const patched = new TemporalMemoryEngine(workspace);
      expect(patched.query('MIXED_VERSION_SECRET')).toHaveLength(0);
      expect(patched.getContextBlock()).not.toContain('MIXED_VERSION_SECRET');
      patched.remember('general', 'Patched write restores tombstone in primary');

      const repairedPrimary = JSON.parse(fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8')) as Array<{
        id: string;
        status?: string;
      }>;
      expect(repairedPrimary.find((r) => r.id === secret.id)?.status).toBe('forgotten');
    },
    20_000
  );
});
