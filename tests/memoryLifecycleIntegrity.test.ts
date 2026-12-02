import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireFileLock,
  inspectFileLock,
  LockAcquireError,
  LockRecoveryError,
  recoverStaleFileLock,
  releaseFileLock,
  withFileLock
} from '../src/memory/fileLock.js';
import { MemoryStoreIntegrityError, SqliteStore } from '../src/memory/sqliteStore.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { removeTestDirs } from './testUtils.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const DIST_STORE_PATH = path.join(repoRoot, 'dist', 'memory', 'sqliteStore.js');
const LOCAL_CLI = path.join(repoRoot, 'dist', 'cli', 'index.js');
const CRASH_WORKER = path.join(repoRoot, 'tests', 'helpers', 'persistenceCrashWorker.mjs');
const V150_ACCEPTANCE_LEDGER = path.join(repoRoot, 'docs', 'acceptance', 'v1.5.0-acceptance.json');

// Exact published npm artifact provenance (cross-checked against docs/acceptance/v1.5.0-acceptance.json).
const PUBLISHED_V150_VERSION = '1.5.0';
const PUBLISHED_V150_TARBALL_URL = 'https://registry.npmjs.org/hypersabmemory/-/hypersabmemory-1.5.0.tgz';
const PUBLISHED_V150_SHA256 = '02e0509dbfc022adf06d2ae2c7c9326ffb8cc40ddf201fa9b573171e15b20de0';
const PUBLISHED_V150_INTEGRITY =
  'sha512-2mB52md/X2shstlzNlWT96nt4UchaLyL5y20xHGcm4ksyWlNSpd54eJL29yw1r69zSkH8QQNzpZu1EVDXTtEGQ==';

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha512Integrity(bytes: Buffer): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

function verifyPublishedV150TarballBytes(tarballPath: string): { sha256: string; integrity: string; size: number } {
  const bytes = fs.readFileSync(tarballPath);
  const actualSha256 = sha256Hex(bytes);
  const actualIntegrity = sha512Integrity(bytes);
  if (actualSha256 !== PUBLISHED_V150_SHA256 || actualIntegrity !== PUBLISHED_V150_INTEGRITY) {
    throw new Error(
      `Published hypersabmemory@${PUBLISHED_V150_VERSION} tarball digest mismatch at "${tarballPath}". ` +
        `Expected sha256=${PUBLISHED_V150_SHA256} (${PUBLISHED_V150_INTEGRITY}), ` +
        `got sha256=${actualSha256} (${actualIntegrity}). ` +
        `A local checkout build or mismatched version is not an acceptable substitute.`
    );
  }
  return { sha256: actualSha256, integrity: actualIntegrity, size: bytes.length };
}

async function resolveVerifiedPublishedV150Tarball(): Promise<{
  tarballPath: string;
  source: string;
  sha256: string;
  integrity: string;
}> {
  // Cross-check acceptance ledger provenance in the repository.
  const ledger = JSON.parse(fs.readFileSync(V150_ACCEPTANCE_LEDGER, 'utf-8')) as {
    targetVersion: string;
    tarballSha256: string;
    tarballIntegrity: string;
  };
  expect(ledger.targetVersion).toBe(PUBLISHED_V150_VERSION);
  expect(ledger.tarballSha256).toBe(PUBLISHED_V150_SHA256);
  expect(ledger.tarballIntegrity).toBe(PUBLISHED_V150_INTEGRITY);

  // 1. Explicit environment override for offline/air-gapped verification.
  const envTarball = process.env.HYPERSABMEMORY_V150_TARBALL?.trim();
  if (envTarball) {
    if (!fs.existsSync(envTarball)) {
      throw new Error(
        `HYPERSABMEMORY_V150_TARBALL points to missing file "${envTarball}". ` +
          `Unavailable published artifacts must fail rather than pass.`
      );
    }
    const verified = verifyPublishedV150TarballBytes(envTarball);
    return { tarballPath: envTarball, source: 'env:HYPERSABMEMORY_V150_TARBALL', ...verified };
  }

  // 2. Verified local temp cache populated by an earlier registry download.
  const cacheDir = path.join(os.tmpdir(), 'hypersabmemory-published-cache');
  const cachedTarball = path.join(cacheDir, `hypersabmemory-${PUBLISHED_V150_VERSION}.tgz`);
  if (fs.existsSync(cachedTarball)) {
    const verified = verifyPublishedV150TarballBytes(cachedTarball);
    return { tarballPath: cachedTarball, source: 'cache:tmpdir', ...verified };
  }

  // 3. Direct immutable npm registry tarball download (never a tag or semver range).
  fs.mkdirSync(cacheDir, { recursive: true });
  const partPath = `${cachedTarball}.${process.pid}.${Date.now()}.part`;
  try {
    const response = await fetch(PUBLISHED_V150_TARBALL_URL);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    fs.writeFileSync(partPath, bytes);
    const verified = verifyPublishedV150TarballBytes(partPath);
    fs.renameSync(partPath, cachedTarball);
    return { tarballPath: cachedTarball, source: `registry:${PUBLISHED_V150_TARBALL_URL}`, ...verified };
  } catch (err) {
    try {
      fs.rmSync(partPath, { force: true });
    } catch {
      // ignore temp cleanup
    }
    throw new Error(
      `Published compatibility test requires the exact published hypersabmemory@${PUBLISHED_V150_VERSION} npm tarball ` +
        `(${PUBLISHED_V150_TARBALL_URL}, sha256=${PUBLISHED_V150_SHA256}, integrity=${PUBLISHED_V150_INTEGRITY}). ` +
        `A local checkout build is not an acceptable substitute and an unavailable artifact cannot pass. ` +
        `In offline environments, set HYPERSABMEMORY_V150_TARBALL=/path/to/hypersabmemory-1.5.0.tgz. ` +
        `Underlying error: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function extractVerifiedPublishedV150Cli(tarballPath: string, extractDir: string): string {
  fs.mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', tarballPath, '-C', extractDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  const pkgRoot = path.join(extractDir, 'package');
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf-8')) as {
    name: string;
    version: string;
  };
  expect(pkgJson.name).toBe('hypersabmemory');
  expect(pkgJson.version).toBe(PUBLISHED_V150_VERSION);

  const cliEntry = path.join(pkgRoot, 'dist', 'cli', 'index.js');
  expect(fs.existsSync(cliEntry)).toBe(true);
  const reportedVersion = execFileSync(process.execPath, [cliEntry, '--version'], {
    encoding: 'utf-8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
  expect(reportedVersion).toBe(PUBLISHED_V150_VERSION);
  return cliEntry;
}

interface SpawnedWorker {
  child: ReturnType<typeof spawn>;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
}

function spawnCrashWorker(mode: string, dir: string, extraArg?: string): SpawnedWorker {
  expect(fs.existsSync(DIST_STORE_PATH), 'Run npm run build before crash regressions').toBe(true);
  const args = [CRASH_WORKER, mode, dir, DIST_STORE_PATH, ...(extraArg !== undefined ? [extraArg] : [])];
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf-8');
  });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  return { child, done };
}

async function waitForFile(worker: SpawnedWorker, markerFile: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(markerFile) && Date.now() < deadline && worker.child.exitCode === null) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  if (!fs.existsSync(markerFile)) {
    const res = worker.child.exitCode !== null ? await worker.done : undefined;
    throw new Error(`Worker did not reach marker "${markerFile}" within ${timeoutMs}ms. stderr=${res?.stderr ?? ''}`);
  }
}

async function killWorker(worker: SpawnedWorker): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  if (worker.child.exitCode === null && worker.child.signalCode === null) {
    worker.child.kill('SIGKILL');
  }
  return worker.done;
}

async function spawnDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
    windowsHide: true
  });
  const pid = child.pid!;
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => resolve());
  });
  return pid;
}

describe('HyperSABMemory — Ordinary Memory Lifecycle Integrity & Persistence', () => {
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

  // =========================================================================
  // Priority 1 — Writer-lock correctness
  // =========================================================================

  it('prevents Codex two-contender stale-lock eviction race and preserves exclusive ownership', async () => {
    const dir = tmpDir('hm-lock-race-');
    const lockPath = path.join(dir, 'race.lock');
    const deadPid = await spawnDeadPid();

    // Seed stale dead-owner lock sentinel.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, token: 'dead-owner-token', acquiredAt: Date.now() }), 'utf-8');

    // Contender A starts while dead-owner lock is present and pauses right after observing EEXIST.
    const contenderA = spawnCrashWorker('lock-racer-delayed', dir, '350');
    let holderB: SpawnedWorker | undefined;

    try {
      await waitForFile(contenderA, path.join(dir, 'a-seen-dead'));

      // Operator verifies writers are paused/stopped, explicitly recovers dead lock, then Contender B acquires it live.
      const recovery = recoverStaleFileLock(lockPath, {
        allWritersStopped: true,
        expectedPid: deadPid,
        expectedToken: 'dead-owner-token'
      });
      expect(recovery.recovered).toBe(true);
      expect(recovery.status).toBe('dead');

      holderB = spawnCrashWorker('lock-holder', dir);
      await waitForFile(holderB, path.join(dir, 'holder-inside'));
      const liveSentinelBefore = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { pid: number; token: string };
      expect(liveSentinelBefore.pid).toBe(holderB.child.pid);
      expect(liveSentinelBefore.token).toBeTruthy();

      // Resume Contender A: it must NEVER unlink Contender B's live lock or enter concurrently.
      fs.writeFileSync(path.join(dir, 'release-a'), 'go', 'utf-8');
      const aDone = await contenderA.done;
      expect(aDone.code).toBe(0);

      const aResult = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf-8')) as {
        acquired: boolean;
        unlinkAttempted: boolean;
        errorName?: string;
        reason?: string;
        observedPid?: number;
      };
      expect(aResult.acquired).toBe(false);
      expect(aResult.unlinkAttempted).toBe(false);
      expect(aResult.errorName).toBe('LockAcquireError');
      expect(aResult.reason).toBe('held');
      expect(aResult.observedPid).toBe(holderB.child.pid);
      expect(fs.existsSync(path.join(dir, 'racer-inside'))).toBe(false);

      // Contender B is still alive and still owns the exact same lock file and token.
      expect(holderB.child.exitCode).toBeNull();
      const liveSentinelAfter = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { pid: number; token: string };
      expect(liveSentinelAfter).toEqual(liveSentinelBefore);

      // Release Contender B cleanly.
      fs.writeFileSync(path.join(dir, 'release-holder'), 'go', 'utf-8');
      const bDone = await holderB.done;
      expect(bDone.code).toBe(0);
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      await killWorker(contenderA);
      if (holderB) await killWorker(holderB);
    }
  }, 20_000);

  it('enforces fail-closed stale-lock handling, ownership-verified release, and explicit recovery guards', async () => {
    const dir = tmpDir('hm-lock-guards-');
    const lockPath = path.join(dir, 'memory_store.json.lock');
    const deadPid = await spawnDeadPid();

    // 1. Dead-PID lock fails closed without unlinking.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, token: 'tok-dead', acquiredAt: Date.now() }), 'utf-8');
    let staleErr: LockAcquireError | undefined;
    try {
      acquireFileLock(lockPath, 80);
    } catch (err) {
      staleErr = err as LockAcquireError;
    }
    expect(staleErr).toBeInstanceOf(LockAcquireError);
    expect(staleErr?.reason).toBe('stale_dead_owner');
    expect(staleErr?.observedSentinel?.pid).toBe(deadPid);
    expect(staleErr?.recoveryGuidance).toContain('allWritersStopped: true');
    expect(fs.existsSync(lockPath)).toBe(true);

    // 2. Forcing legacy unsafe eviction flag is rejected.
    expect(() => acquireFileLock(lockPath, 50, true as unknown as false)).toThrowError(LockRecoveryError);
    expect(() => withFileLock(lockPath, () => {}, true as unknown as false)).toThrowError(LockRecoveryError);

    // 3. Explicit recovery guards: refuses missing allWritersStopped, wrong pid/token, and live owner.
    expect(() => recoverStaleFileLock(lockPath, { allWritersStopped: false as unknown as true })).toThrowError(LockRecoveryError);
    expect(() =>
      recoverStaleFileLock(lockPath, { allWritersStopped: true, expectedPid: deadPid + 1 })
    ).toThrowError(LockRecoveryError);
    expect(() =>
      recoverStaleFileLock(lockPath, { allWritersStopped: true, expectedToken: 'wrong-token' })
    ).toThrowError(LockRecoveryError);

    // 4. Explicit recovery succeeds with matching identity.
    const recDead = recoverStaleFileLock(lockPath, {
      allWritersStopped: true,
      expectedPid: deadPid,
      expectedToken: 'tok-dead'
    });
    expect(recDead.recovered).toBe(true);
    expect(recDead.status).toBe('dead');

    // 5. Ownership-verified release: a stale token or wrong PID never unlinks a live lock.
    const liveLease = acquireFileLock(lockPath, 100);
    expect(inspectFileLock(lockPath).status).toBe('live');
    expect(() => recoverStaleFileLock(lockPath, { allWritersStopped: true })).toThrowError(LockRecoveryError);
    expect(releaseFileLock(lockPath, 'stale-wrong-token')).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(releaseFileLock(lockPath, liveLease)).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);

    // 6. Corrupt sentinel fails closed and requires allowCorrupt: true alongside allWritersStopped: true.
    fs.writeFileSync(lockPath, '{corrupt-lock-sentinel', 'utf-8');
    let corruptErr: LockAcquireError | undefined;
    try {
      acquireFileLock(lockPath, 80);
    } catch (err) {
      corruptErr = err as LockAcquireError;
    }
    expect(corruptErr).toBeInstanceOf(LockAcquireError);
    expect(corruptErr?.reason).toBe('stale_corrupt_sentinel');
    expect(() => recoverStaleFileLock(lockPath, { allWritersStopped: true })).toThrowError(LockRecoveryError);
    expect(recoverStaleFileLock(lockPath, { allWritersStopped: true, allowCorrupt: true }).recovered).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  // =========================================================================
  // Priority 2 — Complete journal writes & definite vs uncertain failures
  // =========================================================================

  it('rejects 12-byte short journal write without acknowledging forget() and preserves earlier acknowledged entries', async () => {
    const dir = tmpDir('hm-short-write-');
    const store = new SqliteStore(dir);
    store.set({ id: 'acknowledged', category: 'decision', content: 'Earlier acknowledged forget' });
    store.set({ id: 'old', category: 'decision', content: 'Target of short journal write' });
    store.forget('acknowledged');

    const journalPath = path.join(dir, 'memory_store.json.tombstones.ndjson');
    const priorJournalBytes = fs.readFileSync(journalPath);

    // Child reproduces Codex's 12-byte short journal write + .bak copy/rm EPERM failures.
    const worker = spawnCrashWorker('forget-short-write-fail', dir, 'old');
    const exit = await worker.done;
    expect(exit.code, exit.stderr).toBe(0);

    expect(fs.existsSync(path.join(dir, 'operation-acknowledged'))).toBe(false);
    const result = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf-8')) as {
      acknowledged: boolean;
      errorName?: string;
      errorCode?: string;
      outcome?: string;
    };
    expect(result.acknowledged).toBe(false);
    expect(result.errorName).toBe('MemoryStoreIntegrityError');
    expect(result.errorCode).toBe('TOMBSTONE_JOURNAL_WRITE_FAILED');
    expect(result.outcome).toBe('definite_failure');

    // Earlier acknowledged entry is preserved byte-for-byte; incomplete 12-byte tail was rolled back.
    expect(fs.readFileSync(journalPath).equals(priorJournalBytes)).toBe(true);

    // Primary still has 'old' active (not falsely marked forgotten without durable journal), 'acknowledged' stays forgotten.
    const reloaded = new SqliteStore(dir);
    expect(reloaded.getActive().map((r) => r.id)).toEqual(['old']);
    expect(reloaded.get('acknowledged')?.status).toBe('forgotten');
  }, 15_000);

  it('completes partial/EINTR multi-byte UTF-8 journal writes using byte counts and survives backup refresh/cleanup EPERM', async () => {
    const dir = tmpDir('hm-utf8-short-resume-');
    const utf8Id = 'mem_π_日本語_🔒_forget';
    const store = new SqliteStore(dir);
    store.set({ id: utf8Id, category: 'decision', content: 'UTF-8 secret payload' });
    const staleBak = fs.readFileSync(path.join(dir, 'memory_store.json.bak'));

    const worker = spawnCrashWorker('forget-short-write-resume-utf8', dir, utf8Id);
    const exit = await worker.done;
    expect(exit.code, exit.stderr).toBe(0);

    const result = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf-8')) as {
      acknowledged: boolean;
      writeCalls: number;
      totalBytesWritten: number;
      journalFsynced: boolean;
    };
    expect(result.acknowledged).toBe(true);
    expect(result.journalFsynced).toBe(true);
    // Must have continued past 12 bytes, EINTR, AND JS string.length until full UTF-8 byte count completed.
    expect(result.writeCalls).toBeGreaterThanOrEqual(4);

    const journalBuf = fs.readFileSync(path.join(dir, 'memory_store.json.tombstones.ndjson'));
    const journalText = journalBuf.toString('utf-8');
    expect(journalBuf.length).toBeGreaterThan(journalText.length);
    expect(result.totalBytesWritten).toBe(journalBuf.length);
    expect(JSON.parse(journalText.trim()).id).toBe(utf8Id);

    // Stale .bak could neither be refreshed nor removed (EPERM), yet corrupt primary still never resurrects utf8Id.
    expect(fs.readFileSync(path.join(dir, 'memory_store.json.bak')).equals(staleBak)).toBe(true);
    fs.writeFileSync(path.join(dir, 'memory_store.json'), '{unreadable primary', 'utf-8');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(new SqliteStore(dir).getActive()).toEqual([]);
    expect(new SqliteStore(dir).get(utf8Id)?.status).toBe('forgotten');
  }, 15_000);

  it('distinguishes definite append exceptions from uncertain fsyncSync failures', async () => {
    // 1. Mid-write ENOSPC append exception -> definite_failure, earlier entries preserved.
    const dirExc = tmpDir('hm-append-exc-');
    const storeExc = new SqliteStore(dirExc);
    storeExc.set({ id: 'keep-gone', category: 'decision', content: 'Already forgotten' });
    storeExc.set({ id: 'old', category: 'decision', content: 'Append fails mid-write' });
    storeExc.forget('keep-gone');
    const priorJournal = fs.readFileSync(path.join(dirExc, 'memory_store.json.tombstones.ndjson'));

    const excWorker = spawnCrashWorker('forget-append-exception', dirExc, 'old');
    expect((await excWorker.done).code).toBe(0);
    const excResult = JSON.parse(fs.readFileSync(path.join(dirExc, 'result.json'), 'utf-8')) as {
      acknowledged: boolean;
      errorCode?: string;
      outcome?: string;
    };
    expect(excResult.acknowledged).toBe(false);
    expect(excResult.errorCode).toBe('TOMBSTONE_JOURNAL_WRITE_FAILED');
    expect(excResult.outcome).toBe('definite_failure');
    expect(fs.readFileSync(path.join(dirExc, 'memory_store.json.tombstones.ndjson')).equals(priorJournal)).toBe(true);

    // 2. fsyncSync failure after all bytes written -> uncertain outcome, NOT acknowledged, written bytes not deleted.
    const dirSync = tmpDir('hm-fsync-fail-');
    const storeSync = new SqliteStore(dirSync);
    storeSync.set({ id: 'old', category: 'decision', content: 'Fsync fails after complete write' });

    const syncWorker = spawnCrashWorker('forget-fsync-fail', dirSync, 'old');
    expect((await syncWorker.done).code).toBe(0);
    const syncResult = JSON.parse(fs.readFileSync(path.join(dirSync, 'result.json'), 'utf-8')) as {
      acknowledged: boolean;
      errorCode?: string;
      outcome?: string;
    };
    expect(syncResult.acknowledged).toBe(false);
    expect(syncResult.errorCode).toBe('TOMBSTONE_JOURNAL_SYNC_UNCERTAIN');
    expect(syncResult.outcome).toBe('uncertain');
    // Written tombstone entry was not silently erased on fsync failure (fail-closed toward forgetting).
    const syncJournal = fs.readFileSync(path.join(dirSync, 'memory_store.json.tombstones.ndjson'), 'utf-8');
    expect(syncJournal).toContain('"id":"old"');
    expect(new SqliteStore(dirSync).get('old')?.status).toBe('forgotten');
  }, 15_000);

  it('preserves earlier acknowledged forgetting across real SIGKILL mid-partial journal write and cleans tail on recovery', async () => {
    const dir = tmpDir('hm-partial-kill-');
    const store = new SqliteStore(dir);
    store.set({ id: 'acknowledged', category: 'decision', content: 'Previously forgotten' });
    store.set({ id: 'old', category: 'decision', content: 'Interrupted forget' });
    const staleBak = fs.readFileSync(path.join(dir, 'memory_store.json.bak'));
    store.forget('acknowledged');

    const worker = spawnCrashWorker('forget-partial-kill', dir, 'old');
    try {
      await waitForFile(worker, path.join(dir, 'reached'));
    } finally {
      await killWorker(worker);
    }

    expect(fs.existsSync(path.join(dir, 'operation-acknowledged'))).toBe(false);
    // Stale lock left by SIGKILL fails closed until explicit operator recovery.
    expect(() => new SqliteStore(dir).forget('old')).toThrowError(LockAcquireError);

    // Even with stale .bak and corrupt primary, earlier acknowledged 'acknowledged' remains suppressed.
    fs.writeFileSync(path.join(dir, 'memory_store.json.bak'), staleBak);
    fs.writeFileSync(path.join(dir, 'memory_store.json'), '{unreadable primary', 'utf-8');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(new SqliteStore(dir).getActive().map((r) => r.id)).toEqual(['old']);

    // Explicitly recover dead lock and complete forget('old'): partial 12-byte tail is cleanly truncated while keeping 'acknowledged'.
    expect(recoverStaleFileLock(path.join(dir, 'memory_store.json.lock'), { allWritersStopped: true }).recovered).toBe(true);
    new SqliteStore(dir).forget('old');
    expect(new SqliteStore(dir).getActive()).toEqual([]);
    const durableIds = fs
      .readFileSync(path.join(dir, 'memory_store.json.tombstones.ndjson'), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { id: string }).id);
    expect(durableIds).toEqual(['acknowledged', 'old']);
  }, 15_000);

  it('survives backup refresh and cleanup EPERM failures during both forget() and supersede()', async () => {
    for (const op of ['forget', 'supersede'] as const) {
      const dir = tmpDir(`hm-bak-fail-${op}-`);
      const store = new SqliteStore(dir);
      store.set({ id: 'old', category: 'decision', content: 'Old record' });
      if (op === 'supersede') {
        store.set({ id: 'replacement', category: 'decision', content: 'Replacement record' });
      }
      const staleBak = fs.readFileSync(path.join(dir, 'memory_store.json.bak'));

      const worker = spawnCrashWorker('backup-failures-only', dir, op === 'supersede' ? 'supersede' : 'old');
      const exit = await worker.done;
      expect(exit.code, exit.stderr).toBe(0);
      expect(fs.existsSync(path.join(dir, 'operation-acknowledged'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'memory_store.json.pending.json'))).toBe(false);
      // Stale .bak stayed on disk because both copyFileSync and rmSync threw EPERM.
      expect(fs.readFileSync(path.join(dir, 'memory_store.json.bak')).equals(staleBak)).toBe(true);

      // Even if primary subsequently becomes unreadable, durable tombstone journal suppresses 'old'.
      fs.writeFileSync(path.join(dir, 'memory_store.json'), '{unreadable primary', 'utf-8');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const recovered = new SqliteStore(dir);
      expect(recovered.getActive().map((r) => r.id)).not.toContain('old');
      expect(recovered.get('old')?.status).toBe(op === 'supersede' ? 'superseded' : 'forgotten');
    }
  }, 20_000);

  // =========================================================================
  // Priority 3 & Priority 5 — Real SIGKILL crash regressions across all 5
  // supersession interruption points (both supersede and setAndSupersede,
  // both intact-primary and unreadable-primary recovery)
  // =========================================================================

  const crashPoints = [
    { point: 'pending', committed: false, label: 'pending marker persistence' },
    { point: 'before-primary', committed: false, label: 'immediately before primary replacement' },
    { point: 'after-primary', committed: true, label: 'immediately after real primary replacement' },
    { point: 'before-journal-sync', committed: true, label: 'before journal synchronization' },
    { point: 'partial-journal', committed: true, label: 'mid-partial 12-byte journal write before synchronization' },
    { point: 'before-marker-clear', committed: true, label: 'after journal synchronization but before marker clearance' }
  ] as const;

  for (const op of ['replace', 'supersede'] as const) {
    for (const { point, committed, label } of crashPoints) {
      it(
        `recovers cleanly and fails closed on unreadable primary after real SIGKILL at ${label} (${op})`,
        async () => {
          const dir = tmpDir(`hm-crash-${op}-${point}-`);
          const setup = new SqliteStore(dir);
          setup.set({ id: 'already-gone', category: 'decision', content: 'Acknowledged forgotten record' });
          setup.forget('already-gone');
          setup.set({ id: 'old', category: 'decision', content: 'Original record' });
          if (op === 'supersede') {
            setup.set({ id: 'replacement', category: 'decision', content: 'Replacement record' });
          }

          const mainPath = path.join(dir, 'memory_store.json');
          const bakPath = `${mainPath}.bak`;
          const pendingPath = `${mainPath}.pending.json`;
          const journalPath = `${mainPath}.tombstones.ndjson`;
          const lockPath = `${mainPath}.lock`;

          const worker = spawnCrashWorker(`crash-${op}-${point}`, dir);
          let killExit: { code: number | null; signal: NodeJS.Signals | null; stderr: string };
          try {
            await waitForFile(worker, path.join(dir, 'reached'));
          } finally {
            killExit = await killWorker(worker);
          }

          expect(killExit.code === null || killExit.signal === 'SIGKILL').toBe(true);
          expect(fs.existsSync(path.join(dir, 'operation-acknowledged'))).toBe(false);
          expect(fs.existsSync(pendingPath)).toBe(true);
          expect(fs.existsSync(lockPath)).toBe(true);

          // Snapshot crash-time primary so we can test BOTH unreadable-primary AND intact-primary recovery.
          const primaryAtKill = fs.readFileSync(mainPath);
          const bakAtKill = fs.readFileSync(bakPath);

          // --- Branch A: Only primary made unreadable after crash -> MUST FAIL CLOSED ---
          fs.writeFileSync(mainPath, '{unreadable scratch primary', 'utf-8');
          let readErr: unknown;
          try {
            new SqliteStore(dir);
          } catch (err) {
            readErr = err;
          }
          expect(readErr).toBeInstanceOf(MemoryStoreIntegrityError);
          expect((readErr as MemoryStoreIntegrityError).code).toBe('PENDING_TRANSACTION_PRIMARY_UNREADABLE');
          expect((readErr as MemoryStoreIntegrityError).outcome).toBe('uncertain');

          // Explicitly recover dead lock left by SIGKILL, then verify writer ALSO fails closed on unreadable primary.
          const lockRec = recoverStaleFileLock(lockPath, { allWritersStopped: true });
          expect(lockRec.recovered).toBe(true);
          let writeErr: unknown;
          try {
            new SqliteStore(dir, true).setAndSupersede(
              { id: 'post-corrupt-write', category: 'general', content: 'Must not republish stale active record' },
              () => false
            );
          } catch (err) {
            writeErr = err;
          }
          expect(writeErr).toBeInstanceOf(MemoryStoreIntegrityError);
          expect((writeErr as MemoryStoreIntegrityError).code).toBe('PENDING_TRANSACTION_PRIMARY_UNREADABLE');
          expect(fs.existsSync(pendingPath)).toBe(true);

          // --- Branch B: Restore intact primary from crash moment -> deterministic state resolution ---
          fs.writeFileSync(mainPath, primaryAtKill);
          fs.writeFileSync(bakPath, bakAtKill);

          const intactReader = new SqliteStore(dir);
          expect(intactReader.get('already-gone')?.status).toBe('forgotten');
          if (committed) {
            expect(intactReader.getActive().map((r) => r.id)).toEqual(['replacement']);
            expect(intactReader.get('old')?.status).toBe('superseded');
          } else {
            expect(intactReader.getActive().map((r) => r.id)).toContain('old');
            expect(intactReader.get('old')?.status).toBe('active');
          }

          // Next ordinary locked write resolves the pending transaction, reconciles journal if committed, and clears marker.
          intactReader.setAndSupersede(
            { id: 'ordinary-post-recovery', category: 'general', content: 'Ordinary write after recovery' },
            () => false
          );
          expect(fs.existsSync(pendingPath)).toBe(false);

          const journalEntries = fs
            .readFileSync(journalPath, 'utf-8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { id: string; status: string });

          // Earlier acknowledged forgetting ALWAYS survives.
          expect(journalEntries.some((e) => e.id === 'already-gone' && e.status === 'forgotten')).toBe(true);

          if (committed) {
            const oldEntries = journalEntries.filter((e) => e.id === 'old' && e.status === 'superseded');
            expect(oldEntries).toHaveLength(1);

            // Now corrupt primary AND restore pre-crash stale .bak: 'old' and 'already-gone' STILL stay suppressed!
            fs.writeFileSync(bakPath, bakAtKill);
            fs.writeFileSync(mainPath, '{unreadable post-recovery primary', 'utf-8');
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const fallbackStore = new SqliteStore(dir);
            expect(fallbackStore.getActive().map((r) => r.id)).not.toContain('old');
            expect(fallbackStore.getActive().map((r) => r.id)).not.toContain('already-gone');
            expect(fallbackStore.get('old')?.status).toBe('superseded');
            expect(fallbackStore.get('already-gone')?.status).toBe('forgotten');
          } else {
            // Uncommitted primary replacement: 'old' was NOT silently invalidated in journal or primary.
            expect(journalEntries.some((e) => e.id === 'old')).toBe(false);
            expect(new SqliteStore(dir).get('old')?.status).toBe('active');
            expect(fs.existsSync(`${mainPath}.tmp`)).toBe(false);
          }
        },
        20_000
      );
    }
  }

  // =========================================================================
  // Malformed journal and pending-marker handling
  // =========================================================================

  it('fails closed on malformed or unreadable journal and pending-marker files', () => {
    const dir = tmpDir('hm-malformed-');
    const store = new SqliteStore(dir);
    store.set({ id: 'a', category: 'decision', content: 'Fact A' });

    const tombPath = path.join(dir, 'memory_store.json.tombstones.ndjson');
    const pendingPath = path.join(dir, 'memory_store.json.pending.json');

    // 1. Malformed interior journal line -> TOMBSTONE_JOURNAL_CORRUPT.
    fs.writeFileSync(
      tombPath,
      '{"corrupt_interior":true}\n{"id":"a","status":"forgotten","invalidAt":"2026-01-01T00:00:00.000Z"}\n',
      'utf-8'
    );
    expect(() => new SqliteStore(dir)).toThrowError(MemoryStoreIntegrityError);
    try {
      new SqliteStore(dir);
    } catch (err) {
      expect((err as MemoryStoreIntegrityError).code).toBe('TOMBSTONE_JOURNAL_CORRUPT');
    }

    // 2. Unreadable journal (directory / EISDIR) -> TOMBSTONE_JOURNAL_UNREADABLE.
    fs.rmSync(tombPath, { force: true });
    fs.mkdirSync(tombPath);
    try {
      new SqliteStore(dir);
      expect.unreachable('Expected TOMBSTONE_JOURNAL_UNREADABLE');
    } catch (err) {
      expect(err).toBeInstanceOf(MemoryStoreIntegrityError);
      expect((err as MemoryStoreIntegrityError).code).toBe('TOMBSTONE_JOURNAL_UNREADABLE');
    }
    fs.rmSync(tombPath, { recursive: true, force: true });

    // 3. Malformed pending marker JSON -> PENDING_TRANSACTION_CORRUPT.
    fs.writeFileSync(pendingPath, '{bad-pending-json', 'utf-8');
    try {
      new SqliteStore(dir);
      expect.unreachable('Expected PENDING_TRANSACTION_CORRUPT');
    } catch (err) {
      expect(err).toBeInstanceOf(MemoryStoreIntegrityError);
      expect((err as MemoryStoreIntegrityError).code).toBe('PENDING_TRANSACTION_CORRUPT');
    }

    // 4. Schema-invalid pending marker (identical before/after digest) -> PENDING_TRANSACTION_CORRUPT.
    const sameHash = 'a'.repeat(64);
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        txId: 'tx-invalid',
        operation: 'supersede',
        createdAt: '2026-12-02T00:00:00.000Z',
        beforePrimarySha256: sameHash,
        afterPrimarySha256: sameHash,
        tombstones: [{ id: 'a', status: 'superseded', invalidAt: '2026-12-02T00:00:00.000Z', supersededBy: 'b' }]
      }),
      'utf-8'
    );
    try {
      new SqliteStore(dir);
      expect.unreachable('Expected PENDING_TRANSACTION_CORRUPT');
    } catch (err) {
      expect(err).toBeInstanceOf(MemoryStoreIntegrityError);
      expect((err as MemoryStoreIntegrityError).code).toBe('PENDING_TRANSACTION_CORRUPT');
    }

    // 5. Pending marker whose primary matches neither before nor after -> PENDING_TRANSACTION_STATE_AMBIGUOUS.
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        schemaVersion: 1,
        txId: 'tx-ambiguous',
        operation: 'supersede',
        createdAt: '2026-12-02T00:00:00.000Z',
        beforePrimarySha256: '1'.repeat(64),
        afterPrimarySha256: '2'.repeat(64),
        tombstones: [{ id: 'a', status: 'superseded', invalidAt: '2026-12-02T00:00:00.000Z', supersededBy: 'b' }]
      }),
      'utf-8'
    );
    try {
      new SqliteStore(dir);
      expect.unreachable('Expected PENDING_TRANSACTION_STATE_AMBIGUOUS');
    } catch (err) {
      expect(err).toBeInstanceOf(MemoryStoreIntegrityError);
      expect((err as MemoryStoreIntegrityError).code).toBe('PENDING_TRANSACTION_STATE_AMBIGUOUS');
    }

    // 6. Unreadable pending marker (directory / EISDIR) -> PENDING_TRANSACTION_UNREADABLE.
    fs.rmSync(pendingPath, { force: true });
    fs.mkdirSync(pendingPath);
    try {
      new SqliteStore(dir);
      expect.unreachable('Expected PENDING_TRANSACTION_UNREADABLE');
    } catch (err) {
      expect(err).toBeInstanceOf(MemoryStoreIntegrityError);
      expect((err as MemoryStoreIntegrityError).code).toBe('PENDING_TRANSACTION_UNREADABLE');
    }
  });

  // =========================================================================
  // Ordinary memory lifecycle & concurrency regressions
  // =========================================================================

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

  it('keeps old record active, clears pending marker, and writes no tombstone when setAndSupersede() primary write fails', () => {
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
    expect(fs.existsSync(path.join(memDir, 'memory_store.json.pending.json'))).toBe(false);
    const reloaded = new SqliteStore(memDir);
    expect(reloaded.get('old-1')?.status).toBe('active');
    expect(reloaded.get('new-1')).toBeUndefined();
  });

  it('retains pending marker, removes stale .bak, and reconciles journal on next write if setAndSupersede() journal append fails', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const store = new SqliteStore(memDir);
    store.set({ id: 'old-2', category: 'decision', content: 'Original v1' });

    const tombPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
    const pendingPath = path.join(memDir, 'memory_store.json.pending.json');
    fs.writeFileSync(tombPath, '', 'utf-8');
    fs.chmodSync(tombPath, 0o444);

    try {
      expect(() =>
        store.setAndSupersede(
          { id: 'new-2', category: 'decision', content: 'Replacement v2' },
          (existing) => existing.id === 'old-2'
        )
      ).toThrowError(MemoryStoreIntegrityError);

      // Pending marker remains on disk because journal append failed.
      expect(fs.existsSync(pendingPath)).toBe(true);
      expect(fs.existsSync(path.join(memDir, 'memory_store.json.bak'))).toBe(false);

      // Next write while journal is still unwritable also fails closed without clearing marker.
      expect(() =>
        store.setAndSupersede({ id: 'new-2b', category: 'decision', content: 'Check error code' }, () => false)
      ).toThrowError(MemoryStoreIntegrityError);
      expect(fs.existsSync(pendingPath)).toBe(true);
    } finally {
      fs.chmodSync(tombPath, 0o666);
    }

    // Once journal is writable again, next locked write reconciles old-2 into journal and clears pending marker.
    store.set({ id: 'after-2', category: 'general', content: 'Post-recovery write' });
    expect(fs.existsSync(pendingPath)).toBe(false);
    const journalText = fs.readFileSync(tombPath, 'utf-8');
    expect(journalText).toContain('"id":"old-2"');
    expect(journalText).toContain('"status":"superseded"');
  });

  it('invalidates in-memory reader cache when another writer appends to the tombstone journal', () => {
    const workspace = tmpDir();
    const memDir = path.join(workspace, '.hypersabmemory');
    const reader = new SqliteStore(memDir);
    reader.set({ id: 'cached', category: 'decision', content: 'Cached active fact' });
    expect(reader.getActive().map((r) => r.id)).toEqual(['cached']);

    const tombPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
    fs.appendFileSync(
      tombPath,
      JSON.stringify({ id: 'cached', status: 'forgotten', invalidAt: '2026-12-01T00:00:00.000Z' }) + '\n',
      'utf-8'
    );

    expect(reader.get('cached')?.status).toBe('forgotten');
    expect(reader.getActive()).toEqual([]);
  });

  it('handles concurrent remember, supersede, and forget across child processes without resurrection', async () => {
    expect(fs.existsSync(LOCAL_CLI), 'Run npm run build before CLI concurrency test').toBe(true);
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
  }, 20_000);

  // =========================================================================
  // Priority 4 — Exact published hypersabmemory@1.5.0 compatibility control
  // =========================================================================

  it('rejects a tampered/wrong-digest tarball in published-artifact verification', () => {
    const dir = tmpDir('hm-tampered-tgz-');
    const fakeTarball = path.join(dir, 'hypersabmemory-1.5.0.tgz');
    fs.writeFileSync(fakeTarball, 'not-the-published-v1.5.0-tarball', 'utf-8');
    expect(() => verifyPublishedV150TarballBytes(fakeTarball)).toThrow(/digest mismatch/i);
  });

  it(
    'verifies mixed-version behavior against the exact digest-verified published hypersabmemory@1.5.0 npm artifact',
    async () => {
      const artifact = await resolveVerifiedPublishedV150Tarball();
      expect(artifact.sha256).toBe(PUBLISHED_V150_SHA256);
      expect(artifact.integrity).toBe(PUBLISHED_V150_INTEGRITY);

      // Extract inside gitignored scratch/ under repoRoot so Node ESM resolves runtime deps from
      // repoRoot/node_modules without symlinks/junctions while running the exact published 1.5.0 files.
      const scratchBase = path.join(repoRoot, 'scratch');
      fs.mkdirSync(scratchBase, { recursive: true });
      const extractDir = fs.mkdtempSync(path.join(scratchBase, 'v150-published-pkg-'));
      dirs.push(extractDir);
      const publishedV150Cli = extractVerifiedPublishedV150Cli(artifact.tarballPath, extractDir);

      const workspace = tmpDir('hm-v150-mixed-');
      const memDir = path.join(workspace, '.hypersabmemory');
      const engine = new TemporalMemoryEngine(workspace);

      const secret = engine.remember('decision', 'MIXED_VERSION_SECRET do not expose');
      const staleSnapshot = fs.readFileSync(path.join(memDir, 'memory_store.json'), 'utf-8');
      expect(engine.forget(secret.id)?.status).toBe('forgotten');

      // Fault-inject stale .bak + unreadable primary, then let exact published hypersabmemory@1.5.0 recover & write.
      fs.writeFileSync(path.join(memDir, 'memory_store.json.bak'), staleSnapshot, 'utf-8');
      fs.writeFileSync(path.join(memDir, 'memory_store.json'), '{corrupt', 'utf-8');

      execFileSync(process.execPath, [publishedV150Cli, 'remember', '-c', 'general', 'v1.5.0 ordinary write'], {
        cwd: workspace,
        encoding: 'utf-8',
        windowsHide: true
      });

      // Exact published v1.5.0 reader ignores .tombstones.ndjson and exposes the republished record (mixed-version limitation).
      const legacyRead = execFileSync(process.execPath, [publishedV150Cli, 'list', '--query', 'MIXED_VERSION_SECRET'], {
        cwd: workspace,
        encoding: 'utf-8',
        windowsHide: true
      });
      expect(legacyRead).toContain('MIXED_VERSION_SECRET');

      // Patched reader still suppresses it via durable tombstones, and next patched write re-tombstones primary.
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
    30_000
  );
});
