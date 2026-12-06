import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SqliteStore } from '../src/memory/sqliteStore.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { HybridSearchEngine } from '../src/memory/hybridSearch.js';
import { SwarmMeshEngine } from '../src/memory/swarmMesh.js';
import { spawn, execFileSync } from 'child_process';
import * as fs from 'fs';
import { removeTestDirs } from './testUtils.js';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

// Non-literal specifier on purpose: until src/memory/fileLock.ts exists, only
// the test that imports it fails (module not found), not the whole file.
const FILE_LOCK_SPECIFIER = '../src/memory/fileLock.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const distStoreEntry = path.join(repoRoot, 'dist', 'memory', 'sqliteStore.js');
const distTemporalMemoryEntry = path.join(repoRoot, 'dist', 'memory', 'temporalMemory.js');

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

const MAX_CHILD_DIAGNOSTIC_CHARS = 4096;

export interface ChildRunResult {
  label: string;
  code: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function appendBoundedOutput(current: string, chunk: string): string {
  if (current.length >= MAX_CHILD_DIAGNOSTIC_CHARS) return current;
  const remaining = MAX_CHILD_DIAGNOSTIC_CHARS - current.length;
  return chunk.length <= remaining ? current + chunk : `${current}${chunk.slice(0, remaining)}\n...[truncated]`;
}

export function formatChildExitDiagnostics(results: readonly ChildRunResult[]): string {
  return results
    .map((r) => {
      const details = [
        `[${r.label}] exit=${r.code}${r.signal ? ` signal=${r.signal}` : ''}`,
        r.stderr.trim().length > 0 ? `stderr:\n${r.stderr.trim()}` : 'stderr: <empty>',
        r.stdout.trim().length > 0 ? `stdout:\n${r.stdout.trim()}` : undefined
      ].filter((line): line is string => line !== undefined);
      return details.join('\n');
    })
    .join('\n---\n');
}

export function spawnChildWithDiagnostics(label: string, args: string[]): Promise<ChildRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendBoundedOutput(stdout, chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendBoundedOutput(stderr, chunk.toString('utf8'));
    });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ label, code: code ?? -1, signal, stdout, stderr }));
  });
}

function childScript(): string {
  return [
    "const { SqliteStore } = await import(process.argv[1]);",
    "const store = new SqliteStore(process.argv[2]);",
    "for (let i = 0; i < 5; i++) {",
    "  store.set({ id: process.argv[3] + '-' + i, category: 'general', content: process.argv[4] + '-' + i });",
    "}"
  ].join('\n');
}

function spawnDeadPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'console.log(process.pid)'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.on('exit', () => {
      const pid = Number.parseInt(out.trim(), 10);
      if (Number.isInteger(pid) && pid > 0) resolve(pid);
      else reject(new Error(`could not parse dead pid from output: '${out.trim()}'`));
    });
    child.on('error', reject);
  });
}

describe('HyperSABMemory — Concurrent store access (C2/C3)', () => {
  const dirs: string[] = [];

  function tmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-conc-'));
    dirs.push(dir);
    return dir;
  }

  function readRawStore(dir: string): string {
    return fs.readFileSync(path.join(dir, 'memory_store.json'), 'utf-8');
  }

  afterEach(() => {
    vi.restoreAllMocks();
    removeTestDirs(dirs);
  });

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('(a-store) two store instances on one workspace dir both persist their facts', () => {
    const dir = tmpDir();
    const rand = uniqueSuffix();
    const alpha = `alpha-${rand}`;
    const beta = `beta-${rand}`;

    const engineA = new SqliteStore(dir);
    const engineB = new SqliteStore(dir);
    engineA.set({ id: `mem-a-${rand}`, category: 'decision', content: alpha });
    engineB.set({ id: `mem-b-${rand}`, category: 'decision', content: beta });

    const raw = readRawStore(dir);
    expect(raw).toContain(alpha);
    expect(raw).toContain(beta);
  });

  it('(a-swarm) two swarm engines on one dir: exactly one file-claim holder, no lost updates', () => {
    const dir = tmpDir();
    const engineA = new SwarmMeshEngine(dir);
    const engineB = new SwarmMeshEngine(dir);

    // Lost-update probe: A mutates after B cached its construction-time state.
    engineA.broadcast('agent-a', 'alpha finding');
    const claimB = engineB.claimFile('agent-b', 'src/foo.ts');
    expect(claimB.ok).toBe(true);

    const raw = fs.readFileSync(path.join(dir, '.hypersabmemory', 'swarm_state.json'), 'utf-8');
    const persisted = JSON.parse(raw) as { broadcasts: Array<{ message: string }>; fileLocks: unknown[] };
    expect(persisted.broadcasts.some((b) => b.message === 'alpha finding')).toBe(true); // B's claim must not clobber A's broadcast
    expect(persisted.fileLocks).toHaveLength(1);

    // Double-acquire of the same path: second claimant is denied.
    const claimA = engineA.claimFile('agent-a', 'src/foo.ts');
    expect(claimA.ok).toBe(false);
    expect(claimA.heldBy).toBe('agent-b');
    expect(claimA.reason).toBe('locked');

    // Case-insensitive variant collides on win32 (canonical lock keys).
    if (process.platform === 'win32') {
      const upper = engineA.claimFile('agent-a', 'src/Foo.ts');
      expect(upper.ok).toBe(false);
      expect(upper.reason).toBe('locked');
      expect(upper.heldBy).toBe('agent-b');
    }
  });

  it('(b) two real child processes writing to one dir keep all 10 facts', async () => {
    const dir = tmpDir();
    const rand = uniqueSuffix();
    const script = childScript();

    const results = await Promise.all((['procA', 'procB'] as const).map((prefix) => spawnChildWithDiagnostics(
      prefix,
      [
        '--input-type=module',
        '-e',
        script,
        pathToFileURL(distStoreEntry).href,
        dir,
        prefix,
        `${prefix}-content-${rand}`
      ]
    )));

    expect(results.map((r) => r.code), formatChildExitDiagnostics(results)).toEqual([0, 0]);

    const raw = readRawStore(dir);
    for (let i = 0; i < 5; i++) {
      expect(raw).toContain(`procA-content-${rand}-${i}`);
      expect(raw).toContain(`procB-content-${rand}-${i}`);
    }
  }, 30_000);

  it('(b2) concurrent remember operations persist complete supersede transactions', async () => {
    const dir = tmpDir();
    const prefix = `Shared concurrency memory fact ${uniqueSuffix()} with a common long prefix to serialize the writes safely: `;
    const contents = [`${prefix}first version`, `${prefix}second version`];
    const script = [
      "const { TemporalMemoryEngine } = await import(process.argv[1]);",
      "new TemporalMemoryEngine(process.argv[2]).remember('architecture', process.argv[3]);"
    ].join('\n');

    const results = await Promise.all(contents.map((content, idx) => spawnChildWithDiagnostics(
      `remember-${idx}`,
      [
        '--input-type=module',
        '-e',
        script,
        pathToFileURL(distTemporalMemoryEntry).href,
        dir,
        content
      ]
    )));

    expect(results.map((r) => r.code), formatChildExitDiagnostics(results)).toEqual([0, 0]);
    const records = JSON.parse(readRawStore(path.join(dir, '.hypersabmemory'))) as Array<{
      id: string;
      content: string;
      status?: string;
      tags?: string[];
    }>;
    const matching = records.filter(({ content }) => contents.includes(content));
    expect(matching).toHaveLength(2);
    expect(matching.filter(({ status }) => status === 'active')).toHaveLength(1);
    expect(matching.filter(({ status }) => status === 'superseded')).toHaveLength(1);
    const active = matching.find(({ status }) => status === 'active');
    const superseded = matching.find(({ status }) => status === 'superseded');
    expect(active).toBeDefined();
    expect(superseded?.tags).toContain(`superseded-by:${active?.id}`);
  }, 30_000);

  it('serializes checkpoints from separate processes on the same repository', async () => {
    const dir = tmpDir();
    const git = (args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git(['init']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial']);
    fs.writeFileSync(path.join(dir, 'work.txt'), 'shared change');
    const entry = pathToFileURL(path.join(repoRoot, 'dist/hooks/autoCommit.js')).href;
    const script = "const { AutoCommitEngine } = await import(process.argv[1]); const result = await new AutoCommitEngine({ workspaceDir: process.argv[2] }).createCheckpoint(); if (result.status === 'failed') process.exitCode = 1;";
    const results = await Promise.all(Array.from({ length: 2 }, (_, idx) => spawnChildWithDiagnostics(
      `checkpoint-${idx}`,
      ['--input-type=module', '-e', script, entry, dir]
    )));

    expect(results.map((r) => r.code), formatChildExitDiagnostics(results)).toEqual([0, 0]);
    expect(git(['rev-list', '--count', 'HEAD']).trim()).toBe('2');
    expect(git(['status', '--porcelain']).trim()).toBe('');
  }, 30_000);

  it('(diag) captures bounded child stderr and stdout when a child process exits nonzero', async () => {
    const results = await Promise.all([
      spawnChildWithDiagnostics('failing-child', [
        '-e',
        "process.stderr.write('simulated-concurrency-error: ' + 'x'.repeat(5000)); process.exit(1);"
      ]),
      spawnChildWithDiagnostics('healthy-child', ['-e', 'process.exit(0);'])
    ]);

    expect(results.map((r) => r.code)).toEqual([1, 0]);
    const diagnostics = formatChildExitDiagnostics(results);
    expect(diagnostics).toContain('[failing-child] exit=1');
    expect(diagnostics).toContain('simulated-concurrency-error:');
    expect(diagnostics).toContain('...[truncated]');
    expect(diagnostics.length).toBeLessThan(MAX_CHILD_DIAGNOSTIC_CHARS * 2);
  });

  it('(c) fails closed on a dead-pid lock sentinel until explicit recovery with allWritersStopped', async () => {
    const lockModule = (await import(FILE_LOCK_SPECIFIER)) as {
      LockAcquireError: new (...args: never[]) => Error & { reason?: string; observedSentinel?: { pid: number } };
      acquireFileLock: (lockPath: string, budgetMs?: number) => unknown;
      recoverStaleFileLock: (
        lockPath: string,
        options: { allWritersStopped: true; expectedPid?: number }
      ) => { recovered: boolean; status: string };
      withFileLock: <T>(lockPath: string, fn: () => T) => T;
    };

    const deadPid = await spawnDeadPid();
    expect(() => process.kill(deadPid, 0)).toThrow();

    const dir = tmpDir();
    const lockPath = path.join(dir, 'memory_store.json.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, acquiredAt: Date.now() }), 'utf-8');

    let caught: (Error & { reason?: string; observedSentinel?: { pid: number } }) | undefined;
    try {
      lockModule.acquireFileLock(lockPath, 100);
    } catch (err) {
      caught = err as Error & { reason?: string; observedSentinel?: { pid: number } };
    }
    expect(caught).toBeInstanceOf(lockModule.LockAcquireError);
    expect(caught?.reason).toBe('stale_dead_owner');
    expect(caught?.observedSentinel?.pid).toBe(deadPid);
    expect(fs.existsSync(lockPath)).toBe(true);

    const recovered = lockModule.recoverStaleFileLock(lockPath, {
      allWritersStopped: true,
      expectedPid: deadPid
    });
    expect(recovered.recovered).toBe(true);
    expect(recovered.status).toBe('dead');

    let ranInside = false;
    expect(() => lockModule.withFileLock(lockPath, () => { ranInside = true; })).not.toThrow();
    expect(ranInside).toBe(true);
  }, 10_000);

  it('(d) golden: memory_store.json stays an array of MemoryRecord-shaped records after forget', () => {
    const dir = tmpDir();
    const store = new SqliteStore(dir);
    store.set({ id: 'golden-active', category: 'decision', content: 'Active fact' });
    store.set({ id: 'golden-old', category: 'bug', content: 'Old fact' });
    store.forget('golden-old');

    const parsed: unknown = JSON.parse(readRawStore(dir));
    expect(Array.isArray(parsed)).toBe(true);

    // Exact current MemoryRecord field vocabulary (src/memory/sqliteStore.ts).
    const allowedKeys = [
      'id', 'category', 'content', 'timestamp',
      'tags', 'status', 'invalidAt', 'supersedes',
      'intent', 'artifacts', 'errorsAndFixes', 'nextSteps'
    ];
    const records = parsed as Array<Record<string, unknown>>;
    for (const record of records) {
      for (const key of Object.keys(record)) {
        expect(allowedKeys).toContain(key);
      }
      expect(record.id).toEqual(expect.any(String));
      expect(record.category).toEqual(expect.any(String));
      expect(record.content).toEqual(expect.any(String));
      expect(record.timestamp).toEqual(expect.any(String));
    }

    const byId = new Map(records.map((r) => [String(r.id), r]));

    const active = byId.get('golden-active');
    expect(active).toBeDefined();
    expect(active?.category).toBe('decision');
    expect(active?.content).toBe('Active fact');
    expect(active?.status).toBe('active');

    // Forgotten record keeps its fields; only status flips + invalidAt set.
    const forgotten = byId.get('golden-old');
    expect(forgotten).toBeDefined();
    expect(forgotten?.category).toBe('bug');
    expect(forgotten?.content).toBe('Old fact');
    expect(forgotten?.timestamp).toEqual(expect.any(String));
    expect(forgotten?.status).toBe('forgotten');
    expect(forgotten?.invalidAt).toEqual(expect.any(String));
  });

  it('(b3) cross-process forget or supersede immediately after locked read invalidates snapshot reuse on subsequent search', () => {
    const query = 'scanner calibration integer readings';
    const content = 'Scanner calibration preserves all integer readings.';
    const script = [
      "const { TemporalMemoryEngine } = await import(process.argv[1]);",
      "const [,, dir, action, id] = process.argv;",
      "const writer = new TemporalMemoryEngine(dir);",
      "const rec = action === 'forget' ? writer.forget(id) : writer.supersedeDecision(id, { content: 'Revised scanner calibration keeps original integer readings.' });",
      "if (!rec) process.exit(1);",
      "process.stdout.write(JSON.stringify({ id: rec.id, status: rec.status }));"
    ].join('\n');

    for (const action of ['forget', 'supersede'] as const) {
      const dir = tmpDir();
      const reader = new TemporalMemoryEngine(dir);
      const old = reader.remember('decision', content, ['baseline']);
      const hybrid = new HybridSearchEngine(dir, reader);
      const store = (reader as unknown as { store: SqliteStore }).store;
      const lockedRead = store.getActive.bind(store);
      let ack: { id: string; status?: string } | undefined;

      store.getActive = () => {
        const records = lockedRead();
        if (!ack) {
          const out = execFileSync(
            process.execPath,
            ['--input-type=module', '-e', script, pathToFileURL(distTemporalMemoryEntry).href, dir, action, old.id],
            { encoding: 'utf8' }
          );
          ack = JSON.parse(out) as { id: string; status?: string };
        }
        return records;
      };

      const first = hybrid.searchRecords(query, 5).map((r) => r.id);
      expect(first).toEqual([old.id]);
      expect(ack).toBeDefined();

      const next = hybrid.searchRecords(query, 5).map((r) => r.id);
      expect(next).not.toContain(old.id);
      if (action === 'forget') {
        expect(ack?.status).toBe('forgotten');
        expect(next).toEqual([]);
        expect(reader.getActive()).toEqual([]);
      } else {
        expect(ack?.status).toBe('active');
        expect(ack?.id).not.toBe(old.id);
        expect(next).toEqual([ack!.id]);
        expect(reader.getActive().map((r) => r.id)).toEqual([ack!.id]);
      }
    }
  }, 30_000);
});
