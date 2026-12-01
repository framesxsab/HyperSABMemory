import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../src/memory/sqliteStore.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { removeTestDirs } from './testUtils.js';

const V150_CLI = 'C:\\Users\\singa\\Desktop\\hypermemory-v150-release\\dist\\cli\\index.js';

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

  it('prevents forgotten ordinary memory resurrection across stale .bak, corrupt primary, and subsequent remember()', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const engine = new TemporalMemoryEngine(workspace);

    const secret = engine.remember('decision', 'SECRET_TOKEN_123 must never be used');
    const staleSnapshot = fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8');

    expect(engine.forget(secret.id)?.status).toBe('forgotten');
    expect(engine.query('SECRET_TOKEN_123')).toHaveLength(0);

    // Simulate stale .bak from before forget() + unreadable primary
    fs.writeFileSync(path.join(memDir, 'memory_store.json.bak'), staleSnapshot, 'utf-8');
    fs.writeFileSync(path.join(memDir, 'memory_store.json'), '{corrupt', 'utf-8');

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recovered = new TemporalMemoryEngine(workspace);
    expect(recovered.query('SECRET_TOKEN_123')).toHaveLength(0);
    expect(recovered.getActive().map((r) => r.id)).not.toContain(secret.id);

    // Subsequent ordinary write must not republish the forgotten record as active
    recovered.remember('general', 'Unrelated follow-up note');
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

  it('fails closed on forget() even if primary/.bak write fails mid-flight and tolerates truncated trailing tombstone lines', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const store = new SqliteStore(memDir);
    store.set({ id: 'keep', category: 'general', content: 'Retained note' });
    store.set({ id: 'drop', category: 'decision', content: 'Must stay forgotten' });

    // Force renameSync failure during forget() by creating a directory at .tmp
    fs.mkdirSync(path.join(memDir, 'memory_store.json.tmp'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => store.forget('drop')).toThrow();
    fs.rmSync(path.join(memDir, 'memory_store.json.tmp'), { recursive: true, force: true });

    // Simulate a truncated trailing line in the append-only tombstone journal
    const tombPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
    expect(fs.existsSync(tombPath)).toBe(true);
    fs.appendFileSync(tombPath, '{"id":"partial', 'utf-8');

    const reloaded = new SqliteStore(memDir);
    expect(reloaded.get('drop')?.status).toBe('forgotten');
    expect(reloaded.getActive().map((r) => r.id)).toEqual(['keep']);
    expect(fs.readFileSync(tombPath, 'utf-8')).toContain('"id":"drop"');
  });

  it.skipIf(!fs.existsSync(V150_CLI))(
    'suppresses forgotten ordinary records in patched readers even after published v1.5.0 republishes stale .bak',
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

      // Confirm published v1.5.0 indeed republished the forgotten record as active in primary JSON
      const v150Primary = JSON.parse(fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8')) as Array<{
        id: string;
        status?: string;
      }>;
      expect(v150Primary.find((r) => r.id === secret.id)?.status).toBe('active');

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
    }
  );
});
