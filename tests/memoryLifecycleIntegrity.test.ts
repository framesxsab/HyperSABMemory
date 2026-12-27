import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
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
import { HyperSABMemoryMcpServer } from '../src/mcp/server.js';
import { buildHandoffBrief } from '../src/cli/handoffCommand.js';
import { runDoctor } from '../src/cli/doctor.js';
import { MemoryStoreIntegrityError, SqliteStore } from '../src/memory/sqliteStore.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import {
  analyzeMemoryProjection,
  MEMORY_INDEX_END_MARKER,
  MEMORY_INDEX_START_MARKER,
  MEMORY_LOG_HISTORICAL_NOTICE,
  MEMORY_LOG_LEGACY_OMITTED_NOTICE,
  MEMORY_LOG_MALFORMED_OMITTED_NOTICE,
  MEMORY_LOG_OMITTED_NOTICE,
  MEMORY_LOG_UNSAFE_NOTICE,
  sanitizeMemoryLogProjection,
  TemporalMemoryEngine
} from '../src/memory/temporalMemory.js';
import { ContextHarness } from '../src/harness/contextHarness.js';
import { isProtectedMemoryFilePath, readSafeWorkspaceSource } from '../src/harness/safeWorkspaceSource.js';
import { UniversalAdaptersEngine } from '../src/harness/universalAdapters.js';
import { OneShotSetupEngine } from '../src/cli/oneShotSetup.js';
import { DashboardServer } from '../src/server/dashboardServer.js';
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
    // Stale lock left by SIGKILL fails closed on both reads and writes until explicit operator recovery.
    expect(() => new SqliteStore(dir)).toThrowError(MemoryStoreIntegrityError);
    expect(() => new SqliteStore(dir, true).forget('old')).toThrowError(LockAcquireError);

    // With stale .bak and corrupt primary while dead writer's lock is still held, fallback recovery
    // MUST fail closed instead of reading .bak without exclusive lock ownership.
    fs.writeFileSync(path.join(dir, 'memory_store.json.bak'), staleBak);
    fs.writeFileSync(path.join(dir, 'memory_store.json'), '{unreadable primary', 'utf-8');
    let fallbackBeforeRecoveryErr: unknown;
    try {
      new SqliteStore(dir);
    } catch (err) {
      fallbackBeforeRecoveryErr = err;
    }
    expect(fallbackBeforeRecoveryErr).toBeInstanceOf(MemoryStoreIntegrityError);
    expect((fallbackBeforeRecoveryErr as MemoryStoreIntegrityError).code).toBe('RECOVERY_LOCK_UNAVAILABLE');
    expect((fallbackBeforeRecoveryErr as MemoryStoreIntegrityError).outcome).toBe('uncertain');
    expect((fallbackBeforeRecoveryErr as MemoryStoreIntegrityError).reason).toBe('stale_dead_owner');

    // Explicitly recover dead lock: now fallback acquires lock, verifies no pending marker, suppresses
    // earlier acknowledged 'acknowledged', and forget('old') cleanly truncates the 12-byte partial tail.
    expect(recoverStaleFileLock(path.join(dir, 'memory_store.json.lock'), { allWritersStopped: true }).recovered).toBe(true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(new SqliteStore(dir).getActive().map((r) => r.id)).toEqual(['old']);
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
          // Before dead-lock recovery, unified locked loadStore fails closed on stale dead lock.
          fs.writeFileSync(mainPath, '{unreadable scratch primary', 'utf-8');
          let preLockReadErr: unknown;
          try {
            new SqliteStore(dir);
          } catch (err) {
            preLockReadErr = err;
          }
          expect(preLockReadErr).toBeInstanceOf(MemoryStoreIntegrityError);
          expect((preLockReadErr as MemoryStoreIntegrityError).code).toBe('RECOVERY_LOCK_UNAVAILABLE');
          expect((preLockReadErr as MemoryStoreIntegrityError).outcome).toBe('uncertain');
          expect((preLockReadErr as MemoryStoreIntegrityError).reason).toBe('stale_dead_owner');

          // Explicitly recover dead lock left by SIGKILL (preserving pending.json & tombstones),
          // then verify BOTH reader AND writer fail closed on unreadable primary.
          const lockRec = recoverStaleFileLock(lockPath, { allWritersStopped: true });
          expect(lockRec.recovered).toBe(true);
          let readErr: unknown;
          try {
            new SqliteStore(dir);
          } catch (err) {
            readErr = err;
          }
          expect(readErr).toBeInstanceOf(MemoryStoreIntegrityError);
          expect((readErr as MemoryStoreIntegrityError).code).toBe('PENDING_TRANSACTION_PRIMARY_UNREADABLE');
          expect((readErr as MemoryStoreIntegrityError).outcome).toBe('uncertain');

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

    const newFact = engine.supersedeDecision(oldFact.id, {
      content: 'Use synchronous SQLite writes for every lock with WAL mode'
    });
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

  // =========================================================================
  // R3 Regressions — Fix 1 (Consistent reader recovery),
  //                  Fix 2 (Journal fsync before marker removal),
  //                  Fix 3 (Uncertain-commit reporting after primary replace)
  // =========================================================================

  it(
    'R3/R4 Fix 1: unified locked loadStore blocks concurrent supersession while a reader is in flight and fails closed after crashed supersession',
    async () => {
      // Part A: In-flight reader holds exclusive lock across pending.json -> primary -> journal;
      // concurrent writer cannot interleave mid-read.
      const dirLive = tmpDir('hm-r4-reader-holds-lock-');
      const setupLive = new SqliteStore(dirLive);
      setupLive.set({ id: 'acknowledged', category: 'decision', content: 'Acknowledged forgotten' });
      setupLive.forget('acknowledged');
      setupLive.set({ id: 'old', category: 'decision', content: 'Original active fact' });

      const reader = spawnCrashWorker('reader-paused-at-no-marker', dirLive, 'reader-out.json');
      let writer: SpawnedWorker | undefined;
      try {
        await waitForFile(reader, path.join(dirLive, 'reader-saw-no-marker'));
        // Reader holds the exclusive store lock while inspecting pending.json.
        expect(fs.existsSync(path.join(dirLive, 'memory_store.json.lock'))).toBe(true);
        writer = spawnCrashWorker('writer-replace', dirLive);
        await new Promise((resolve) => setTimeout(resolve, 150));
        // Writer is serialized behind reader: no pending marker or ack yet.
        expect(fs.existsSync(path.join(dirLive, 'memory_store.json.pending.json'))).toBe(false);
        expect(fs.existsSync(path.join(dirLive, 'operation-acknowledged'))).toBe(false);

        // Release reader: reader completes coherent pre-op snapshot ['old'], then writer completes ['replacement'].
        fs.writeFileSync(path.join(dirLive, 'continue-reader'), 'continue', 'utf-8');
        expect((await reader.done).code).toBe(0);
        expect((await writer.done).code).toBe(0);

        const readerSnap = JSON.parse(fs.readFileSync(path.join(dirLive, 'reader-out.json'), 'utf-8')) as {
          ok: boolean;
          activeIds: string[];
        };
        expect(readerSnap.ok).toBe(true);
        expect(readerSnap.activeIds).toEqual(['old']);

        const writerRes = JSON.parse(fs.readFileSync(path.join(dirLive, 'result.json'), 'utf-8')) as {
          acknowledged?: boolean;
        };
        expect(writerRes.acknowledged).toBe(true);
        expect(new SqliteStore(dirLive).getActive().map((r) => r.id)).toEqual(['replacement']);
      } finally {
        await killWorker(reader);
        if (writer) await killWorker(writer);
      }

      // Part B: Crashed supersession + unreadable primary fails closed for both cold and warm readers
      // (RECOVERY_LOCK_UNAVAILABLE before lock recovery, PENDING_TRANSACTION_PRIMARY_UNREADABLE after).
      for (const recoverLockBeforeRead of [false, true] as const) {
        const dir = tmpDir(`hm-r4-crashed-read-${recoverLockBeforeRead ? 'unlocked' : 'locked'}-`);
        const setup = new SqliteStore(dir);
        setup.set({ id: 'acknowledged', category: 'decision', content: 'Acknowledged forgotten' });
        setup.forget('acknowledged');
        setup.set({ id: 'old', category: 'decision', content: 'Original active fact' });
        const warmReader = new SqliteStore(dir);
        expect(warmReader.getActive().map((r) => r.id)).toEqual(['old']);

        const crashWriter = spawnCrashWorker('crash-replace-after-primary', dir);
        try {
          await waitForFile(crashWriter, path.join(dir, 'reached'));
        } finally {
          await killWorker(crashWriter);
        }

        if (recoverLockBeforeRead) {
          expect(
            recoverStaleFileLock(path.join(dir, 'memory_store.json.lock'), { allWritersStopped: true }).recovered
          ).toBe(true);
        }
        fs.writeFileSync(path.join(dir, 'memory_store.json'), '{unreadable scratch primary', 'utf-8');

        for (const runRead of [() => new SqliteStore(dir).getActive(), () => warmReader.getActive()]) {
          let err: unknown;
          try {
            runRead();
          } catch (caught) {
            err = caught;
          }
          expect(err).toBeInstanceOf(MemoryStoreIntegrityError);
          expect((err as MemoryStoreIntegrityError).outcome).toBe('uncertain');
          if (recoverLockBeforeRead) {
            expect((err as MemoryStoreIntegrityError).code).toBe('PENDING_TRANSACTION_PRIMARY_UNREADABLE');
          } else {
            expect((err as MemoryStoreIntegrityError).code).toBe('RECOVERY_LOCK_UNAVAILABLE');
            expect((err as MemoryStoreIntegrityError).reason).toBe('stale_dead_owner');
          }
        }
      }
    },
    30_000
  );

  it(
    'R4: prevents all three confirmed R3 healthy-primary read anomalies (torn supersession, phantom-empty set+forget, spurious ambiguous pending state)',
    async () => {
      // 1. Cold & warm-cache reader paused after reading primary during concurrent setAndSupersede():
      //    NEVER returns torn [] with dangling superseded-by:replacement!
      for (const warm of [false, true] as const) {
        const dir = tmpDir(`hm-r4-no-torn-supersede-${warm ? 'warm' : 'cold'}-`);
        const setup = new SqliteStore(dir);
        setup.set({ id: 'old', category: 'decision', content: 'Original decision' });

        const mode = warm ? 'warm-reader-pause-after-primary' : 'reader-pause-after-primary';
        const reader = spawnCrashWorker(mode, dir, 'reader-out.json');
        let writer: SpawnedWorker | undefined;
        try {
          await waitForFile(reader, path.join(dir, 'reader-read-primary'));
          if (warm) {
            expect(JSON.parse(fs.readFileSync(path.join(dir, 'reader-warm-ids.json'), 'utf-8'))).toEqual(['old']);
          }
          writer = spawnCrashWorker('writer-replace', dir);
          await new Promise((resolve) => setTimeout(resolve, 150));
          // Writer is blocked behind reader's exclusive lock; primary has NOT flipped yet.
          expect(fs.existsSync(path.join(dir, 'operation-acknowledged'))).toBe(false);

          fs.writeFileSync(path.join(dir, 'continue-reader'), 'go', 'utf-8');
          expect((await reader.done).code).toBe(0);
          expect((await writer.done).code).toBe(0);

          const snap = JSON.parse(fs.readFileSync(path.join(dir, 'reader-out.json'), 'utf-8')) as {
            ok: boolean;
            activeIds: string[];
            records: Array<{ id: string; status: string; tags: string[] }>;
          };
          expect(snap.ok).toBe(true);
          expect(snap.activeIds).toEqual(['old']);
          expect(snap.records).toEqual([{ id: 'old', status: 'active', tags: [] }]);
          expect(new SqliteStore(dir).getActive().map((r) => r.id)).toEqual(['replacement']);
        } finally {
          await killWorker(reader);
          if (writer) await killWorker(writer);
        }
      }

      // 2. No phantom-empty snapshot across concurrent set('y') + forget('x'):
      {
        const dir = tmpDir('hm-r4-no-phantom-empty-');
        const setup = new SqliteStore(dir);
        setup.set({ id: 'x', category: 'decision', content: 'Initial x' });

        const reader = spawnCrashWorker('reader-pause-after-primary', dir, 'reader-out.json');
        let writer: SpawnedWorker | undefined;
        try {
          await waitForFile(reader, path.join(dir, 'reader-read-primary'));
          writer = spawnCrashWorker('writer-set-and-forget', dir);
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(fs.existsSync(path.join(dir, 'operation-acknowledged'))).toBe(false);

          fs.writeFileSync(path.join(dir, 'continue-reader'), 'go', 'utf-8');
          expect((await reader.done).code).toBe(0);
          expect((await writer.done).code).toBe(0);

          const snap = JSON.parse(fs.readFileSync(path.join(dir, 'reader-out.json'), 'utf-8')) as {
            ok: boolean;
            activeIds: string[];
          };
          expect(snap.ok).toBe(true);
          expect(snap.activeIds).toEqual(['x']);
          expect(new SqliteStore(dir).getActive().map((r) => r.id)).toEqual(['y']);
        } finally {
          await killWorker(reader);
          if (writer) await killWorker(writer);
        }
      }

      // 3. No spurious PENDING_TRANSACTION_STATE_AMBIGUOUS on a healthy store during
      //    concurrent setAndSupersede() (tx1) + follow-up set() (tx2):
      {
        const dir = tmpDir('hm-r4-no-spurious-ambiguous-');
        const setup = new SqliteStore(dir);
        setup.set({ id: 'old', category: 'decision', content: 'Old fact' });

        const writer = spawnCrashWorker('writer-pause-at-pending', dir);
        let reader: SpawnedWorker | undefined;
        try {
          await waitForFile(writer, path.join(dir, 'writer-at-pending'));
          // Reader starts while tx1's pending.json is live on disk and writer holds the exclusive lock.
          reader = spawnCrashWorker('reader-plain', dir, 'reader-out.json');
          await new Promise((resolve) => setTimeout(resolve, 120));
          expect(fs.existsSync(path.join(dir, 'reader-out.json'))).toBe(false);

          // Let tx1 complete cleanly; reader acquires lock next and sees a valid consistent snapshot.
          fs.writeFileSync(path.join(dir, 'continue-writer'), 'go', 'utf-8');
          expect((await writer.done).code).toBe(0);
          expect((await reader.done).code).toBe(0);

          const snap = JSON.parse(fs.readFileSync(path.join(dir, 'reader-out.json'), 'utf-8')) as {
            ok: boolean;
            activeIds?: string[];
            errorCode?: string;
          };
          expect(snap.ok).toBe(true);
          expect(snap.errorCode).toBeUndefined();
          expect(snap.activeIds).toEqual(['replacement']);
        } finally {
          await killWorker(writer);
          if (reader) await killWorker(reader);
        }
      }
    },
    30_000
  );

  it(
    'R4: handles concurrent first-store initialization consistently, preserves strict read-only semantics, and enforces lock-permission + recover-lock CLI rules',
    async () => {
      // 1. Concurrent first-store initialization (empty dir: simultaneous reader + writer).
      const initDir = tmpDir('hm-r4-first-init-');
      const rWorker = spawnCrashWorker('reader-plain', initDir, 'reader-out.json');
      const wWorker = spawnCrashWorker('writer-replace', initDir);
      expect((await rWorker.done).code).toBe(0);
      expect((await wWorker.done).code).toBe(0);
      const initSnap = JSON.parse(fs.readFileSync(path.join(initDir, 'reader-out.json'), 'utf-8')) as {
        ok: boolean;
        activeIds: string[];
      };
      expect(initSnap.ok).toBe(true);
      expect([[], ['replacement']]).toContainEqual(initSnap.activeIds);
      expect(new SqliteStore(initDir).getActive().map((r) => r.id)).toEqual(['replacement']);

      // 2. Read-only semantics: locked reads NEVER promote, mutate, or delete primary, journal, pending, or .bak.
      const roDir = tmpDir('hm-r4-readonly-semantics-');
      const roSetup = new SqliteStore(roDir);
      roSetup.set({ id: 'old', category: 'decision', content: 'Old fact' });
      const crashW = spawnCrashWorker('crash-replace-after-primary', roDir);
      try {
        await waitForFile(crashW, path.join(roDir, 'reached'));
      } finally {
        await killWorker(crashW);
      }
      recoverStaleFileLock(path.join(roDir, 'memory_store.json.lock'), { allWritersStopped: true });
      const trackedFiles = [
        path.join(roDir, 'memory_store.json'),
        path.join(roDir, 'memory_store.json.bak'),
        path.join(roDir, 'memory_store.json.pending.json')
      ];
      const beforeHashes = trackedFiles.map((f) => sha256Hex(fs.readFileSync(f)));
      const readerStore = new SqliteStore(roDir);
      expect(readerStore.getActive().map((r) => r.id)).toEqual(['replacement']);
      expect(readerStore.get('old')?.status).toBe('superseded');
      expect(readerStore.getAll()).toHaveLength(2);
      expect(readerStore.search('Replacement').filter((r) => r.status === 'active').map((r) => r.id)).toEqual(['replacement']);
      const afterHashes = trackedFiles.map((f) => sha256Hex(fs.readFileSync(f)));
      expect(afterHashes).toEqual(beforeHashes);
      expect(fs.existsSync(path.join(roDir, 'memory_store.json.lock'))).toBe(false);

      // 3. Read-only lock permission failure (EACCES on lock sentinel) -> fails closed, never returns empty [].
      const permDir = tmpDir('hm-r4-perm-denied-');
      new SqliteStore(permDir).set({ id: 'keep', category: 'decision', content: 'Existing fact' });
      const permWorker = spawnCrashWorker('read-permission-denied', permDir, 'perm-out.json');
      expect((await permWorker.done).code).toBe(0);
      const permRes = JSON.parse(fs.readFileSync(path.join(permDir, 'perm-out.json'), 'utf-8')) as {
        ok: boolean;
        errorCode?: string;
        outcome?: string;
        reason?: string;
        causeCode?: string;
      };
      expect(permRes.ok).toBe(false);
      expect(permRes.errorCode).toBe('RECOVERY_LOCK_UNAVAILABLE');
      expect(permRes.outcome).toBe('uncertain');
      expect(permRes.reason).toBe('permission_denied');
      expect(permRes.causeCode).toBe('EACCES');

      // 4. Supported CLI `recover-lock`: requires --all-writers-and-readers-stopped, refuses live owner,
      //    and preserves memory_store.json, .tombstones.ndjson, and .pending.json byte-for-byte.
      const cliWs = tmpDir('hm-r4-recover-lock-cli-');
      const cliMemDir = path.join(cliWs, '.hypersabmemory');
      const cliEngine = new TemporalMemoryEngine(cliWs);
      const s1 = cliEngine.remember('decision', 'Keep forgotten canary');
      cliEngine.forget(s1.id);
      new SqliteStore(cliMemDir).set({ id: 'old', category: 'decision', content: 'Active before crash' });
      const cliCrash = spawnCrashWorker('crash-replace-after-primary', cliMemDir);
      try {
        await waitForFile(cliCrash, path.join(cliMemDir, 'reached'));
      } finally {
        await killWorker(cliCrash);
      }
      const cliLockPath = path.join(cliMemDir, 'memory_store.json.lock');
      const sentinel = JSON.parse(fs.readFileSync(cliLockPath, 'utf-8')) as { pid: number; token: string };
      const preservedPaths = [
        path.join(cliMemDir, 'memory_store.json'),
        path.join(cliMemDir, 'memory_store.json.tombstones.ndjson'),
        path.join(cliMemDir, 'memory_store.json.pending.json')
      ];
      const preservedBefore = preservedPaths.map((f) => sha256Hex(fs.readFileSync(f)));

      // Missing confirmation flag -> refused (non-zero), lock untouched.
      await expect(
        execFileAsync(process.execPath, [LOCAL_CLI, 'recover-lock'], { cwd: cliWs, windowsHide: true })
      ).rejects.toThrow();
      expect(fs.existsSync(cliLockPath)).toBe(true);

      // Wrong token pin -> refused (non-zero), lock untouched.
      await expect(
        execFileAsync(
          process.execPath,
          [LOCAL_CLI, 'recover-lock', '--all-writers-and-readers-stopped', '--expected-token', 'wrong-tok'],
          { cwd: cliWs, windowsHide: true }
        )
      ).rejects.toThrow();
      expect(fs.existsSync(cliLockPath)).toBe(true);

      // Valid recovery with exact pid + token -> succeeds, removes ONLY lock, preserves all persistence files.
      const recOut = await execFileAsync(
        process.execPath,
        [
          LOCAL_CLI,
          'recover-lock',
          '--all-writers-and-readers-stopped',
          '--expected-pid',
          String(sentinel.pid),
          '--expected-token',
          sentinel.token
        ],
        { cwd: cliWs, windowsHide: true }
      );
      expect(recOut.stdout).toContain('Recovered stale lock');
      expect(fs.existsSync(cliLockPath)).toBe(false);
      expect(preservedPaths.map((f) => sha256Hex(fs.readFileSync(f)))).toEqual(preservedBefore);

      // Live owner lock -> CLI refuses to recover.
      const liveLease = acquireFileLock(cliLockPath, 200);
      try {
        await expect(
          execFileAsync(process.execPath, [LOCAL_CLI, 'recover-lock', '--all-writers-and-readers-stopped'], {
            cwd: cliWs,
            windowsHide: true
          })
        ).rejects.toThrow();
        expect(fs.existsSync(cliLockPath)).toBe(true);
      } finally {
        releaseFileLock(cliLockPath, liveLease);
      }
    },
    30_000
  );

  it(
    'R4: CLI, MCP, and Dashboard callers propagate integrity and lock failures instead of returning empty results',
    async () => {
      const ws = tmpDir('hm-r4-callers-failclosed-');
      const memDir = path.join(ws, '.hypersabmemory');
      const engine = new TemporalMemoryEngine(ws);
      const saved = engine.remember('decision', 'Caller propagation test decision');
      const tombPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
      const lockPath = path.join(memDir, 'memory_store.json.lock');
      const deadPid = await spawnDeadPid();

      const httpGet = (port: number, route: string): Promise<{ status: number; body: string }> =>
        new Promise((resolve, reject) => {
          http.get(`http://127.0.0.1:${port}${route}`, { agent: false }, (res) => {
            let body = '';
            res.on('data', (chunk: Buffer) => { body += chunk.toString('utf-8'); });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          }).on('error', reject);
        });

      const dashboard = new DashboardServer(0, ws);
      const port = await dashboard.start();

      const mcpServer = new HyperSABMemoryMcpServer(ws);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: 'r4-caller-test', version: '1.0.0' });
      await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

      try {
        // Sanity: healthy dashboard endpoints return 200.
        const healthyStatus = await httpGet(port, '/api/status');
        expect(healthyStatus.status).toBe(200);
        expect(JSON.parse(healthyStatus.body).counts.active).toBe(1);

        // Fault 1: Corrupt interior tombstone journal -> TOMBSTONE_JOURNAL_CORRUPT across CLI, MCP, Dashboard.
        fs.writeFileSync(tombPath, '{"corrupt_interior":true}\n{"id":"x","status":"forgotten","invalidAt":"t"}\n', 'utf-8');

        // CLI list, forget, remember MUST fail with non-zero exit code.
        for (const args of [
          [LOCAL_CLI, 'list'],
          [LOCAL_CLI, 'list', '--query', 'decision'],
          [LOCAL_CLI, 'forget', saved.id],
          [LOCAL_CLI, 'remember', '-c', 'general', 'Should fail closed']
        ]) {
          await expect(execFileAsync(process.execPath, args, { cwd: ws, windowsHide: true })).rejects.toThrow();
        }

        // MCP tools MUST return isError: true with TOMBSTONE_JOURNAL_CORRUPT (never empty []).
        for (const [toolName, toolArgs] of [
          ['hypersabmemory_query', { query: 'decision', source: 'memory' }],
          ['hypersabmemory_get_context', {}],
          ['hypersabmemory_context_block', {}],
          ['hypersabmemory_query_evidence', { query: 'decision' }],
          ['hypersabmemory_remember', { category: 'general', content: 'Must fail' }],
          ['hypersabmemory_forget', { id: saved.id }]
        ] as const) {
          const resp = await mcpClient.callTool({ name: toolName, arguments: toolArgs });
          expect(resp.isError, `MCP tool ${toolName} must fail closed`).toBe(true);
          const text = (resp.content as Array<{ text?: string }>)[0]?.text ?? '';
          expect(text).toContain('TOMBSTONE_JOURNAL_CORRUPT');
        }
        await expect(mcpClient.readResource({ uri: 'hypersabmemory://context-block' })).rejects.toThrow();

        // Dashboard endpoints MUST return HTTP 503 with TOMBSTONE_JOURNAL_CORRUPT (never HTTP 200 or empty []).
        for (const route of ['/api/status', '/api/search?q=decision', '/api/context']) {
          const res = await httpGet(port, route);
          expect(res.status, `Dashboard ${route} must return 503`).toBe(503);
          const parsed = JSON.parse(res.body) as { ok: boolean; code?: string };
          expect(parsed.ok).toBe(false);
          expect(parsed.code).toBe('TOMBSTONE_JOURNAL_CORRUPT');
        }

        // Fault 2: Stale dead lock sentinel -> RECOVERY_LOCK_UNAVAILABLE across CLI, MCP, Dashboard.
        fs.rmSync(tombPath, { force: true });
        fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, token: 'dead-caller-tok', acquiredAt: Date.now() }), 'utf-8');

        await expect(execFileAsync(process.execPath, [LOCAL_CLI, 'list'], { cwd: ws, windowsHide: true })).rejects.toThrow();

        const mcpLocked = await mcpClient.callTool({ name: 'hypersabmemory_query', arguments: { query: 'decision' } });
        expect(mcpLocked.isError).toBe(true);
        expect((mcpLocked.content as Array<{ text?: string }>)[0]?.text).toContain('RECOVERY_LOCK_UNAVAILABLE');

        const dashLocked = await httpGet(port, '/api/status');
        expect(dashLocked.status).toBe(503);
        const dashParsed = JSON.parse(dashLocked.body) as { ok: boolean; code?: string; reason?: string };
        expect(dashParsed.ok).toBe(false);
        expect(dashParsed.code).toBe('RECOVERY_LOCK_UNAVAILABLE');
        expect(dashParsed.reason).toBe('stale_dead_owner');
      } finally {
        fs.rmSync(lockPath, { force: true });
        fs.rmSync(tombPath, { force: true });
        await mcpClient.close();
        dashboard.stop();
      }
    },
    30_000
  );

  it(
    'R3 Fix 1: locked writers avoid recursive lock acquisition during .bak fallback, and concurrent live writers block fallback readers safely',
    async () => {
      // 1. Locked writers (set, forget, supersede, setAndSupersede, saveStore, clear) must not deadlock on corrupt primary + valid .bak.
      const dir = tmpDir('hm-r3-no-recursive-lock-');
      const store = new SqliteStore(dir);
      store.set({ id: 'keep', category: 'decision', content: 'Retained' });
      store.set({ id: 'old', category: 'decision', content: 'Old' });
      store.set({ id: 'to-forget', category: 'decision', content: 'Forget target' });

      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const mainPath = path.join(dir, 'memory_store.json');

      fs.writeFileSync(mainPath, '{corrupt', 'utf-8');
      store.set({ id: 'added', category: 'general', content: 'Added via locked fallback' });
      expect(new SqliteStore(dir).get('added')?.content).toBe('Added via locked fallback');

      fs.writeFileSync(mainPath, '{corrupt', 'utf-8');
      expect(store.forget('to-forget')?.status).toBe('forgotten');

      fs.writeFileSync(mainPath, '{corrupt', 'utf-8');
      store.setAndSupersede(
        { id: 'replacement', category: 'decision', content: 'Replacement' },
        (existing) => existing.id === 'old'
      );
      expect(new SqliteStore(dir).get('old')?.status).toBe('superseded');
      expect(new SqliteStore(dir).get('replacement')?.status).toBe('active');

      fs.writeFileSync(mainPath, '{corrupt', 'utf-8');
      new SqliteStore(dir, true).saveStore();
      expect(new SqliteStore(dir).get('replacement')?.status).toBe('active');

      fs.writeFileSync(mainPath, '{corrupt', 'utf-8');
      store.clear();
      expect(new SqliteStore(dir).getAll()).toEqual([]);

      // 2. Live holder owning memory_store.json.lock while primary is corrupt causes reader fallback to fail closed.
      const dirLive = tmpDir('hm-r3-live-lock-fallback-');
      const liveSetup = new SqliteStore(dirLive);
      liveSetup.set({ id: 'active-fact', category: 'decision', content: 'Active fact' });
      fs.writeFileSync(path.join(dirLive, 'memory_store.json'), '{corrupt while live writer holds lock', 'utf-8');

      const holder = spawnCrashWorker('lock-holder', dirLive, 'store');
      try {
        await waitForFile(holder, path.join(dirLive, 'holder-inside'));
        let fallbackErr: unknown;
        try {
          new SqliteStore(dirLive);
        } catch (err) {
          fallbackErr = err;
        }
        expect(fallbackErr).toBeInstanceOf(MemoryStoreIntegrityError);
        expect((fallbackErr as MemoryStoreIntegrityError).code).toBe('RECOVERY_LOCK_UNAVAILABLE');
        expect((fallbackErr as MemoryStoreIntegrityError).reason).toBe('held');

        fs.writeFileSync(path.join(dirLive, 'release-holder'), 'go', 'utf-8');
        expect((await holder.done).code).toBe(0);
        // Once live writer releases lock with no pending marker, fallback succeeds cleanly.
        expect(new SqliteStore(dirLive).getActive().map((r) => r.id)).toEqual(['active-fact']);
      } finally {
        await killWorker(holder);
      }
    },
    25_000
  );

  it(
    'R3 Fix 2: recovery after real SIGKILL before journal fsync explicitly synchronizes verified journal before clearing marker and retains marker on sync failure',
    async () => {
      for (const op of ['replace', 'supersede'] as const) {
        const dir = tmpDir(`hm-r3-before-sync-${op}-`);
        const setup = new SqliteStore(dir);
        setup.set({ id: 'already-gone', category: 'decision', content: 'Acknowledged forgotten' });
        setup.forget('already-gone');
        setup.set({ id: 'old', category: 'decision', content: 'Original record' });
        if (op === 'supersede') {
          setup.set({ id: 'replacement', category: 'decision', content: 'Replacement record' });
        }

        const pendingPath = path.join(dir, 'memory_store.json.pending.json');
        const journalPath = path.join(dir, 'memory_store.json.tombstones.ndjson');
        const lockPath = path.join(dir, 'memory_store.json.lock');

        // 1. Real SIGKILL AFTER complete journal write but BEFORE fsyncSync().
        const writer = spawnCrashWorker(`crash-${op}-before-journal-sync`, dir);
        try {
          await waitForFile(writer, path.join(dir, 'reached'));
        } finally {
          await killWorker(writer);
        }

        expect(fs.existsSync(pendingPath)).toBe(true);
        const markerBeforeRecovery = JSON.parse(fs.readFileSync(pendingPath, 'utf-8')) as {
          txId: string;
          operation: string;
        };
        const journalBeforeRecovery = fs.readFileSync(journalPath, 'utf-8');
        expect(journalBeforeRecovery).toContain('"id":"old"');
        expect(journalBeforeRecovery).toContain('"id":"already-gone"');

        // Explicitly recover dead lock left by SIGKILL.
        expect(recoverStaleFileLock(lockPath, { allWritersStopped: true }).recovered).toBe(true);

        // 2. Injected fsyncSync EIO failure during recovery MUST retain pending marker and report uncertain outcome.
        const failedRecovery = spawnCrashWorker('recover-counting-journal-syncs', dir, 'fail-sync');
        expect((await failedRecovery.done).code).toBe(0);
        const failRes = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf-8')) as {
          acknowledged: boolean;
          errorCode?: string;
          outcome?: string;
          operation?: string;
          txId?: string;
          causeCode?: string;
          recoveryGuidance?: string;
        };
        expect(failRes.acknowledged).toBe(false);
        expect(failRes.errorCode).toBe('TOMBSTONE_JOURNAL_SYNC_UNCERTAIN');
        expect(failRes.outcome).toBe('uncertain');
        expect(failRes.operation).toBe(markerBeforeRecovery.operation);
        expect(failRes.txId).toBe(markerBeforeRecovery.txId);
        expect(failRes.causeCode).toBe('EIO');
        expect(failRes.recoveryGuidance).toContain('pending.json');
        expect(fs.existsSync(pendingPath)).toBe(true);
        expect(fs.existsSync(path.join(dir, 'journal-syncs-at-clear.json'))).toBe(false);

        // 3. Subsequent clean recovery MUST issue >= 1 fsyncSync on journal before clearing marker,
        //    with ZERO duplicate journal entries (idempotent) and preserving earlier acknowledged forgetting.
        const okRecovery = spawnCrashWorker('recover-counting-journal-syncs', dir, 'ok');
        expect((await okRecovery.done).code).toBe(0);
        const okRes = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf-8')) as {
          acknowledged: boolean;
          journalSyncCount: number;
        };
        expect(okRes.acknowledged).toBe(true);
        expect(fs.existsSync(pendingPath)).toBe(false);
        const syncsAtClear = JSON.parse(fs.readFileSync(path.join(dir, 'journal-syncs-at-clear.json'), 'utf-8')) as number;
        expect(syncsAtClear).toBeGreaterThanOrEqual(1);

        const journalAfterRecovery = fs.readFileSync(journalPath, 'utf-8');
        expect(journalAfterRecovery).toBe(journalBeforeRecovery);
        expect(journalAfterRecovery.split('\n').filter((line) => line.includes('"id":"old"'))).toHaveLength(1);
        expect(journalAfterRecovery.split('\n').filter((line) => line.includes('"id":"already-gone"'))).toHaveLength(1);
      }
    },
    30_000
  );

  it(
    'R3 Fix 3: classifies post-primary journal-open and marker-clear failures as uncertain outcomes for both supersede() and setAndSupersede()',
    async () => {
      for (const op of ['replace', 'supersede'] as const) {
        const expectedOpName = op === 'replace' ? 'setAndSupersede' : 'supersede';

        // 1. Journal openSync('a') EPERM after primary replacement -> outcome: 'uncertain', cause: EPERM, marker retained.
        const dirOpen = tmpDir(`hm-r3-open-fail-${op}-`);
        const setupOpen = new SqliteStore(dirOpen);
        setupOpen.set({ id: 'old', category: 'decision', content: 'Old record' });
        if (op === 'supersede') {
          setupOpen.set({ id: 'replacement', category: 'decision', content: 'Replacement record' });
        }

        const openWorker = spawnCrashWorker('supersession-journal-open-fail', dirOpen, op);
        expect((await openWorker.done).code).toBe(0);
        const openRes = JSON.parse(fs.readFileSync(path.join(dirOpen, 'result.json'), 'utf-8')) as {
          acknowledged: boolean;
          errorName?: string;
          errorCode?: string;
          outcome?: string;
          operation?: string;
          txId?: string;
          causeCode?: string;
          recoveryGuidance?: string;
        };
        const pendingOpenPath = path.join(dirOpen, 'memory_store.json.pending.json');
        expect(fs.existsSync(pendingOpenPath)).toBe(true);
        const pendingOpen = JSON.parse(fs.readFileSync(pendingOpenPath, 'utf-8')) as { txId: string; operation: string };

        expect(openRes.acknowledged).toBe(false);
        expect(openRes.errorName).toBe('MemoryStoreIntegrityError');
        expect(openRes.errorCode).toBe('TOMBSTONE_JOURNAL_WRITE_FAILED');
        expect(openRes.outcome).toBe('uncertain');
        expect(openRes.operation).toBe(expectedOpName);
        expect(openRes.txId).toBe(pendingOpen.txId);
        expect(openRes.causeCode).toBe('EPERM');
        expect(openRes.recoveryGuidance).toContain(pendingOpen.txId);
        // Primary already reflects the replacement (proving definite_failure would have been false).
        expect(new SqliteStore(dirOpen).getActive().map((r) => r.id)).toEqual(['replacement']);

        // 2. Marker unlinkSync EPERM after journal sync -> PENDING_TRANSACTION_CLEAR_UNCERTAIN + outcome: 'uncertain'.
        const dirClear = tmpDir(`hm-r3-clear-fail-${op}-`);
        const setupClear = new SqliteStore(dirClear);
        setupClear.set({ id: 'old', category: 'decision', content: 'Old record' });
        if (op === 'supersede') {
          setupClear.set({ id: 'replacement', category: 'decision', content: 'Replacement record' });
        }

        const clearWorker = spawnCrashWorker('supersession-marker-clear-fail', dirClear, op);
        expect((await clearWorker.done).code).toBe(0);
        const clearRes = JSON.parse(fs.readFileSync(path.join(dirClear, 'result.json'), 'utf-8')) as {
          acknowledged: boolean;
          errorCode?: string;
          outcome?: string;
          operation?: string;
          txId?: string;
          causeCode?: string;
          recoveryGuidance?: string;
        };
        const pendingClearPath = path.join(dirClear, 'memory_store.json.pending.json');
        expect(fs.existsSync(pendingClearPath)).toBe(true);
        const pendingClear = JSON.parse(fs.readFileSync(pendingClearPath, 'utf-8')) as { txId: string };

        expect(clearRes.acknowledged).toBe(false);
        expect(clearRes.errorCode).toBe('PENDING_TRANSACTION_CLEAR_UNCERTAIN');
        expect(clearRes.outcome).toBe('uncertain');
        expect(clearRes.operation).toBe(expectedOpName);
        expect(clearRes.txId).toBe(pendingClear.txId);
        expect(clearRes.causeCode).toBe('EPERM');
        expect(clearRes.recoveryGuidance).toContain(pendingClear.txId);

        // Next ordinary locked write recovers idempotently and clears marker.
        new SqliteStore(dirClear).set({ id: 'follow-up', category: 'general', content: 'Follow-up' });
        expect(fs.existsSync(pendingClearPath)).toBe(false);
      }

      // 3. Post-journal forget() primary-write failure -> FORGET_PRIMARY_WRITE_UNCERTAIN + outcome: 'uncertain' + cause preserved.
      const dirForget = tmpDir('hm-r3-forget-primary-fail-');
      const storeForget = new SqliteStore(dirForget);
      storeForget.set({ id: 'secret', category: 'decision', content: 'Must stay forgotten' });
      fs.mkdirSync(path.join(dirForget, 'memory_store.json.tmp'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      let forgetErr: unknown;
      try {
        storeForget.forget('secret');
      } catch (err) {
        forgetErr = err;
      }
      fs.rmSync(path.join(dirForget, 'memory_store.json.tmp'), { recursive: true, force: true });
      expect(forgetErr).toBeInstanceOf(MemoryStoreIntegrityError);
      expect((forgetErr as MemoryStoreIntegrityError).code).toBe('FORGET_PRIMARY_WRITE_UNCERTAIN');
      expect((forgetErr as MemoryStoreIntegrityError).outcome).toBe('uncertain');
      expect((forgetErr as MemoryStoreIntegrityError).operation).toBe('forget');
      expect((forgetErr as MemoryStoreIntegrityError).cause).toBeDefined();
      expect(new SqliteStore(dirForget).get('secret')?.status).toBe('forgotten');
    },
    30_000
  );

  // =========================================================================
  // R5 Regressions — Fix 1 (Stale saveStore overwrite),
  //                  Fix 2 (CLI handoff bypass),
  //                  Boundary Audit (status, doctor, taskTools)
  // =========================================================================

  it(
    'R5 Fix 1: saveStore() reloads authoritative state under lock so stale instances never drop acknowledged writes or resurrect forgotten/superseded records',
    () => {
      // 1. Exact Codex reproduction (both empty initial dir and pre-populated initial dir):
      for (const seedInitial of [false, true] as const) {
        const dir = tmpDir(`hm-r5-savestore-${seedInitial ? 'seeded' : 'empty'}-`);
        if (seedInitial) {
          new SqliteStore(dir).set({ id: 'initial', category: 'decision', content: 'Initial acknowledged fact' });
        }
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const storeA = new SqliteStore(dir);
        const storeB = new SqliteStore(dir);
        storeB.set({ id: 'from-b', category: 'decision', content: 'Acknowledged write from instance B' });
        expect(new SqliteStore(dir).get('from-b')?.content).toBe('Acknowledged write from instance B');

        // Stale instance A calls saveStore(): MUST preserve instance B's acknowledged write.
        storeA.saveStore();

        const fresh = new SqliteStore(dir);
        expect(fresh.get('from-b')?.content).toBe('Acknowledged write from instance B');
        expect(storeA.get('from-b')?.content).toBe('Acknowledged write from instance B');
        if (seedInitial) {
          expect(fresh.get('initial')?.content).toBe('Initial acknowledged fact');
        }
        const rawPrimary = JSON.parse(fs.readFileSync(path.join(dir, 'memory_store.json'), 'utf-8')) as Array<{
          id: string;
        }>;
        expect(rawPrimary.some((r) => r.id === 'from-b')).toBe(true);
      }

      // 2. Forgetting survives stale-instance saveStore() without resurrection:
      const dirForget = tmpDir('hm-r5-savestore-forget-');
      const setupForget = new SqliteStore(dirForget);
      setupForget.set({ id: 'keep', category: 'decision', content: 'Keep active' });
      setupForget.set({ id: 'victim', category: 'decision', content: 'FORGOTTEN_SAVESTORE_CANARY' });
      const staleA = new SqliteStore(dirForget);
      const writerB = new SqliteStore(dirForget);
      writerB.forget('victim');
      staleA.saveStore();
      expect(new SqliteStore(dirForget).getActive().map((r) => r.id)).toEqual(['keep']);
      expect(new SqliteStore(dirForget).get('victim')?.status).toBe('forgotten');
      const rawForget = JSON.parse(fs.readFileSync(path.join(dirForget, 'memory_store.json'), 'utf-8')) as Array<{
        id: string;
        status?: string;
      }>;
      expect(rawForget.find((r) => r.id === 'victim')?.status).toBe('forgotten');

      // 3. Supersession (setAndSupersede and supersede) survives stale-instance saveStore():
      for (const mode of ['setAndSupersede', 'supersede'] as const) {
        const dirSup = tmpDir(`hm-r5-savestore-${mode}-`);
        const setupSup = new SqliteStore(dirSup);
        setupSup.set({ id: 'old', category: 'decision', content: 'Old superseded fact' });
        if (mode === 'supersede') {
          setupSup.set({ id: 'replacement', category: 'decision', content: 'Replacement active fact' });
        }
        const staleSupA = new SqliteStore(dirSup);
        const writerSupB = new SqliteStore(dirSup);
        if (mode === 'setAndSupersede') {
          writerSupB.setAndSupersede(
            { id: 'replacement', category: 'decision', content: 'Replacement active fact' },
            (existing) => existing.id === 'old'
          );
        } else {
          writerSupB.supersede('old', 'replacement');
        }
        staleSupA.saveStore();

        const verified = new SqliteStore(dirSup);
        expect(verified.getActive().map((r) => r.id)).toEqual(['replacement']);
        expect(verified.get('old')?.status).toBe('superseded');
        expect(verified.get('old')?.tags).toContain('superseded-by:replacement');
      }

      // 4. Stale saveStore() after journal-synced forget whose primary rewrite failed repairs primary without resurrecting:
      const dirUncertain = tmpDir('hm-r5-savestore-uncertain-forget-');
      const initStore = new SqliteStore(dirUncertain);
      initStore.set({ id: 'secret', category: 'decision', content: 'Uncertain primary forget' });
      const staleUncertainA = new SqliteStore(dirUncertain);
      const failingB = new SqliteStore(dirUncertain);
      fs.mkdirSync(path.join(dirUncertain, 'memory_store.json.tmp'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(() => failingB.forget('secret')).toThrowError(MemoryStoreIntegrityError);
      fs.rmSync(path.join(dirUncertain, 'memory_store.json.tmp'), { recursive: true, force: true });
      staleUncertainA.saveStore();
      expect(new SqliteStore(dirUncertain).getActive()).toEqual([]);
      expect(new SqliteStore(dirUncertain).get('secret')?.status).toBe('forgotten');
      const repaired = JSON.parse(fs.readFileSync(path.join(dirUncertain, 'memory_store.json'), 'utf-8')) as Array<{
        id: string;
        status?: string;
      }>;
      expect(repaired.find((r) => r.id === 'secret')?.status).toBe('forgotten');
    }
  );

  it(
    'R5 Fix 2: CLI handoff routes through authoritative locked snapshots, enforces lifecycle filtering, and fails closed without misleading stdout',
    async () => {
      const ws = tmpDir('hm-r5-handoff-');
      const memDir = path.join(ws, '.hypersabmemory');
      const engine = new TemporalMemoryEngine(ws);
      const staleStoreA = new SqliteStore(memDir);
      engine.remember('decision', 'Healthy active handoff decision', [], { nextSteps: 'Run R5 verification' });
      const forgotten = engine.remember('decision', 'FORGOTTEN_HANDOFF_CANARY', [], {
        nextSteps: 'NEVER_SHOW_FORGOTTEN_NEXT_STEP'
      });
      engine.forget(forgotten.id);
      // Stale saveStore() must not expose forgotten record to handoff either.
      staleStoreA.saveStore();

      // 1. Healthy handoff (forward + --story) via CLI:
      const healthyFwd = await execFileAsync(process.execPath, [LOCAL_CLI, 'handoff'], { cwd: ws, windowsHide: true });
      expect(healthyFwd.stdout).toContain('# HyperSABMemory Handoff');
      expect(healthyFwd.stdout).toContain('Healthy active handoff decision');
      expect(healthyFwd.stdout).toContain('Run R5 verification');
      expect(healthyFwd.stdout).not.toContain('FORGOTTEN_HANDOFF_CANARY');
      expect(healthyFwd.stdout).not.toContain('NEVER_SHOW_FORGOTTEN_NEXT_STEP');

      const healthyStory = await execFileAsync(process.execPath, [LOCAL_CLI, 'handoff', '--story'], {
        cwd: ws,
        windowsHide: true
      });
      expect(healthyStory.stdout).toContain("Captain's Log");
      expect(healthyStory.stdout).toContain('Facts forgotten today: 1');

      // 2. Durable tombstone enforcement even if primary still holds stale active entry:
      const primaryPath = path.join(memDir, 'memory_store.json');
      const primaryRecords = JSON.parse(fs.readFileSync(primaryPath, 'utf-8')) as Array<{
        id: string;
        status?: string;
        invalidAt?: string;
      }>;
      const mutatedPrimary = primaryRecords.map((r) =>
        r.id === forgotten.id ? { ...r, status: 'active', invalidAt: undefined } : r
      );
      fs.writeFileSync(primaryPath, JSON.stringify(mutatedPrimary, null, 2), 'utf-8');
      const briefFromTombstones = await buildHandoffBrief(ws);
      expect(briefFromTombstones).not.toContain('FORGOTTEN_HANDOFF_CANARY');
      expect(briefFromTombstones).not.toContain('NEVER_SHOW_FORGOTTEN_NEXT_STEP');
      expect(briefFromTombstones).toContain('Healthy active handoff decision');
      const storyFromTombstones = await buildHandoffBrief(ws, { story: true });
      expect(storyFromTombstones).toContain('Facts forgotten today: 1');

      // 3. Brief lock contention: handoff waits behind live lock and succeeds once released:
      const shortHolder = spawnCrashWorker('lock-holder', memDir, 'store');
      try {
        await waitForFile(shortHolder, path.join(memDir, 'holder-inside'));
        const releaseTimer = setTimeout(() => {
          fs.writeFileSync(path.join(memDir, 'release-holder'), 'go', 'utf-8');
        }, 180);
        try {
          const waited = await execFileAsync(process.execPath, [LOCAL_CLI, 'handoff'], { cwd: ws, windowsHide: true });
          expect(waited.stdout).toContain('Healthy active handoff decision');
          expect(waited.stdout).not.toContain('FORGOTTEN_HANDOFF_CANARY');
        } finally {
          clearTimeout(releaseTimer);
        }
        expect((await shortHolder.done).code).toBe(0);
      } finally {
        await killWorker(shortHolder);
      }

      // Helper to assert CLI command fails closed with expected code on stderr and empty stdout.
      const expectCliFailClosed = async (args: string[], expectedCode: string): Promise<void> => {
        let failed: { code?: number; stdout?: string; stderr?: string } | undefined;
        try {
          await execFileAsync(process.execPath, [LOCAL_CLI, ...args], { cwd: ws, windowsHide: true });
        } catch (err) {
          failed = err as { code?: number; stdout?: string; stderr?: string };
        }
        expect(failed).toBeDefined();
        expect(failed?.code).not.toBe(0);
        expect((failed?.stdout ?? '').trim()).toBe('');
        expect(failed?.stderr ?? '').toContain(expectedCode);
      };

      // 4. Held live writer lock beyond budget -> handoff & handoff --story exit non-zero, empty stdout:
      fs.rmSync(path.join(memDir, 'holder-inside'), { force: true });
      fs.rmSync(path.join(memDir, 'release-holder'), { force: true });
      const longHolder = spawnCrashWorker('lock-holder', memDir, 'store');
      try {
        await waitForFile(longHolder, path.join(memDir, 'holder-inside'));
        await expectCliFailClosed(['handoff'], 'RECOVERY_LOCK_UNAVAILABLE');
        await expectCliFailClosed(['handoff', '--story'], 'RECOVERY_LOCK_UNAVAILABLE');
        fs.writeFileSync(path.join(memDir, 'release-holder'), 'go', 'utf-8');
        expect((await longHolder.done).code).toBe(0);
      } finally {
        fs.writeFileSync(path.join(memDir, 'release-holder'), 'go', 'utf-8');
        await killWorker(longHolder);
      }

      // 5. Corrupt tombstone journal -> handoff & handoff --story fail closed:
      const journalPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
      const savedJournal = fs.readFileSync(journalPath);
      fs.writeFileSync(journalPath, '{corrupt interior line\n{"id":"x","status":"forgotten","invalidAt":"2026-01-01T00:00:00.000Z"}\n', 'utf-8');
      await expectCliFailClosed(['handoff'], 'TOMBSTONE_JOURNAL_CORRUPT');
      await expectCliFailClosed(['handoff', '--story'], 'TOMBSTONE_JOURNAL_CORRUPT');
      fs.writeFileSync(journalPath, savedJournal);

      // 6. Unresolved pending transaction (unreadable primary AND ambiguous primary digest) -> handoff fails closed:
      const savedPrimary = fs.readFileSync(primaryPath);
      const pendingPath = path.join(memDir, 'memory_store.json.pending.json');
      fs.writeFileSync(
        pendingPath,
        JSON.stringify({
          schemaVersion: 1,
          txId: 'tx_handoff_pending',
          operation: 'setAndSupersede',
          beforePrimarySha256: 'a'.repeat(64),
          afterPrimarySha256: 'b'.repeat(64),
          tombstones: [{ id: 'old', status: 'superseded', invalidAt: '2026-01-01T00:00:00.000Z', supersededBy: 'new' }],
          createdAt: '2026-01-01T00:00:00.000Z'
        }),
        'utf-8'
      );
      await expectCliFailClosed(['handoff'], 'PENDING_TRANSACTION_STATE_AMBIGUOUS');
      await expectCliFailClosed(['handoff', '--story'], 'PENDING_TRANSACTION_STATE_AMBIGUOUS');

      fs.writeFileSync(primaryPath, '{unreadable primary', 'utf-8');
      await expectCliFailClosed(['handoff'], 'PENDING_TRANSACTION_PRIMARY_UNREADABLE');
      fs.rmSync(pendingPath, { force: true });
      fs.writeFileSync(primaryPath, savedPrimary);
    },
    45_000
  );

  it(
    'R5 Boundary Audit: CLI status, doctor, and MCP task restoration enforce authoritative locked integrity without bypasses',
    async () => {
      // 1. CLI status & doctor on corrupt journal and stale dead-owner lock:
      const ws = tmpDir('hm-r5-boundary-cli-');
      const memDir = path.join(ws, '.hypersabmemory');
      const engine = new TemporalMemoryEngine(ws);
      engine.remember('decision', 'Boundary audit active fact');
      const victim = engine.remember('decision', 'Boundary audit forgotten fact');
      engine.forget(victim.id);

      const okStatus = await execFileAsync(process.execPath, [LOCAL_CLI, 'status'], { cwd: ws, windowsHide: true });
      expect(okStatus.stdout).toContain('1 active memory record(s)');

      const okDoctor = await runDoctor(ws);
      expect(okDoctor.checks.find((c) => c.name === 'store')?.ok).toBe(true);
      expect(okDoctor.counters?.activeRecords).toBe(1);
      expect(okDoctor.counters?.forgottenRecords).toBe(1);

      // Corrupt tombstone journal -> status exits non-zero without misleading 0 count; doctor fails store check cleanly.
      const journalPath = path.join(memDir, 'memory_store.json.tombstones.ndjson');
      const savedJournal = fs.readFileSync(journalPath);
      fs.writeFileSync(journalPath, '{bad journal line\n{"id":"x","status":"forgotten","invalidAt":"2026-01-01T00:00:00.000Z"}\n', 'utf-8');

      let statusFail: { code?: number; stdout?: string; stderr?: string } | undefined;
      try {
        await execFileAsync(process.execPath, [LOCAL_CLI, 'status'], { cwd: ws, windowsHide: true });
      } catch (err) {
        statusFail = err as { code?: number; stdout?: string; stderr?: string };
      }
      expect(statusFail?.code).not.toBe(0);
      expect((statusFail?.stdout ?? '').trim()).toBe('');
      expect(statusFail?.stderr ?? '').toContain('TOMBSTONE_JOURNAL_CORRUPT');

      const badJournalDoctor = await runDoctor(ws);
      const storeCheckJournal = badJournalDoctor.checks.find((c) => c.name === 'store');
      expect(storeCheckJournal?.ok).toBe(false);
      expect(storeCheckJournal?.detail).toContain('TOMBSTONE_JOURNAL_CORRUPT');
      expect(badJournalDoctor.counters).toBeUndefined();
      fs.writeFileSync(journalPath, savedJournal);

      // Stale dead-owner lock -> status exits non-zero; doctor fails store check cleanly.
      const deadPid = await spawnDeadPid();
      const lockPath = path.join(memDir, 'memory_store.json.lock');
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: deadPid, token: 'r5-dead-tok', acquiredAt: Date.now(), hostname: os.hostname() }),
        'utf-8'
      );
      let statusLockFail: { code?: number; stdout?: string; stderr?: string } | undefined;
      try {
        await execFileAsync(process.execPath, [LOCAL_CLI, 'status'], { cwd: ws, windowsHide: true });
      } catch (err) {
        statusLockFail = err as { code?: number; stdout?: string; stderr?: string };
      }
      expect(statusLockFail?.code).not.toBe(0);
      expect((statusLockFail?.stdout ?? '').trim()).toBe('');
      expect(statusLockFail?.stderr ?? '').toContain('RECOVERY_LOCK_UNAVAILABLE');

      const staleLockDoctor = await runDoctor(ws);
      const storeCheckLock = staleLockDoctor.checks.find((c) => c.name === 'store');
      expect(storeCheckLock?.ok).toBe(false);
      expect(storeCheckLock?.detail).toContain('RECOVERY_LOCK_UNAVAILABLE');
      expect(staleLockDoctor.counters).toBeUndefined();
      fs.rmSync(lockPath, { force: true });

      // 2. MCP hypersabmemory_task_context (taskTools.ts) must NOT short-circuit when primary + .bak are absent
      //    but .tmp, .tombstones.ndjson, or .lock exists:
      const taskWs = tmpDir('hm-r5-boundary-tasktools-');
      fs.writeFileSync(path.join(taskWs, 'spec.md'), '# Auth Spec\nUse signed tokens.\n', 'utf-8');
      const ledger = new TaskLedger(taskWs);
      const task = ledger.create({
        goal: 'Review auth spec',
        acceptanceCriteria: ['Verify signed token spec'],
        sourceRefs: ['spec.md']
      });
      const taskMemDir = path.join(taskWs, '.hypersabmemory');
      // Write ONLY memory_store.json.tmp (no primary, no .bak) -> task_context must recover it via authoritative store!
      fs.writeFileSync(
        path.join(taskMemDir, 'memory_store.json.tmp'),
        JSON.stringify([
          {
            id: 'mem_tmp_only',
            category: 'decision',
            content: 'Tmp-recovered decision linked to spec.md',
            artifacts: ['spec.md'],
            status: 'active',
            timestamp: new Date().toISOString()
          }
        ]),
        'utf-8'
      );

      const mcp = new HyperSABMemoryMcpServer(taskWs);
      const client = new Client({ name: 'r5-tasktools-client', version: '0.0.0' });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcp.connect(sTransport), client.connect(cTransport)]);
      try {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const recoveredRes = await client.callTool({
          name: 'hypersabmemory_task_context',
          arguments: { taskId: task.id }
        });
        expect(recoveredRes.isError).not.toBe(true);
        const recoveredText = ((recoveredRes.content as Array<{ text?: string }>)?.[0]?.text ?? '');
        expect(recoveredText).toContain('Tmp-recovered decision linked to spec.md');

        // Remove .tmp and write ONLY corrupt .tombstones.ndjson (no primary, no .bak) -> MUST fail closed!
        fs.rmSync(path.join(taskMemDir, 'memory_store.json.tmp'), { force: true });
        fs.writeFileSync(
          path.join(taskMemDir, 'memory_store.json.tombstones.ndjson'),
          '{corrupt-only-journal\n{"id":"x","status":"forgotten","invalidAt":"2026-01-01T00:00:00.000Z"}\n',
          'utf-8'
        );
        const corruptRes = await client.callTool({
          name: 'hypersabmemory_task_context',
          arguments: { taskId: task.id }
        });
        expect(corruptRes.isError).toBe(true);
        const corruptText = ((corruptRes.content as Array<{ text?: string }>)?.[0]?.text ?? '');
        expect(corruptText).toContain('TOMBSTONE_JOURNAL_CORRUPT');
      } finally {
        await client.close();
      }
    },
    30_000
  );

  // =========================================================================
  // R6 Regressions — Fix 1 (Absent vs Unreadable Storage Classification) &
  //                  Fix 2 (Non-Authoritative Generated Projection Closure)
  // =========================================================================

  it('R6 Fix 1 (1 & 3): fails closed with MEMORY_STORE_UNREADABLE across all read/mutation paths and preserves corrupt bytes without fallback', () => {
    const corruptInputs = [
      '{corrupt primary json',
      '',
      '{"notAnArray":true}',
      JSON.stringify([null]),
      JSON.stringify([{ id: '', content: 'missing id' }]),
      JSON.stringify([{ id: 'only-id' }])
    ];

    for (const corruptPayload of corruptInputs) {
      const dir = tmpDir('hm-r6-corrupt-primary-');
      const primaryPath = path.join(dir, 'memory_store.json');
      fs.writeFileSync(primaryPath, corruptPayload, 'utf-8');
      const expectedBytes = fs.readFileSync(primaryPath);

      let ctorErr: unknown;
      try {
        new SqliteStore(dir);
      } catch (err) {
        ctorErr = err;
      }
      expect(ctorErr).toBeInstanceOf(MemoryStoreIntegrityError);
      expect((ctorErr as MemoryStoreIntegrityError).code).toBe('MEMORY_STORE_UNREADABLE');
      expect((ctorErr as MemoryStoreIntegrityError).outcome).toBe('definite_failure');
      expect(fs.readFileSync(primaryPath).equals(expectedBytes)).toBe(true);

      const deferred = new SqliteStore(dir, true);
      const ops: Array<() => unknown> = [
        () => deferred.get('any'),
        () => deferred.getAll(),
        () => deferred.getActive(),
        () => deferred.search('any'),
        () => deferred.inspectHealth(),
        () => deferred.set({ id: 'new-rec', category: 'decision', content: 'Must not overwrite corrupt store' }),
        () => deferred.setAndSupersede({ id: 'sup-rec', category: 'decision', content: 'Must not supersede' }, () => true),
        () => deferred.forget('any'),
        () => deferred.supersede('any', 'next'),
        () => deferred.saveStore(),
        () => deferred.clear()
      ];
      for (const op of ops) {
        let opErr: unknown;
        try {
          op();
        } catch (err) {
          opErr = err;
        }
        expect(opErr).toBeInstanceOf(MemoryStoreIntegrityError);
        expect((opErr as MemoryStoreIntegrityError).code).toBe('MEMORY_STORE_UNREADABLE');
        expect(fs.readFileSync(primaryPath).equals(expectedBytes)).toBe(true);
      }
    }

    // All three record-bearing persistence candidates unreadable -> fail closed and preserve all three byte-for-byte.
    const allBadDir = tmpDir('hm-r6-all-unreadable-');
    const primaryBad = Buffer.from('{bad-primary', 'utf-8');
    const tmpBad = Buffer.from('[123]', 'utf-8');
    const bakBad = Buffer.from('{"bad":"bak"}', 'utf-8');
    fs.writeFileSync(path.join(allBadDir, 'memory_store.json'), primaryBad);
    fs.writeFileSync(path.join(allBadDir, 'memory_store.json.tmp'), tmpBad);
    fs.writeFileSync(path.join(allBadDir, 'memory_store.json.bak'), bakBad);

    let allBadErr: unknown;
    try {
      new SqliteStore(allBadDir);
    } catch (err) {
      allBadErr = err;
    }
    expect(allBadErr).toBeInstanceOf(MemoryStoreIntegrityError);
    expect((allBadErr as MemoryStoreIntegrityError).code).toBe('MEMORY_STORE_UNREADABLE');
    expect(fs.readFileSync(path.join(allBadDir, 'memory_store.json')).equals(primaryBad)).toBe(true);
    expect(fs.readFileSync(path.join(allBadDir, 'memory_store.json.tmp')).equals(tmpBad)).toBe(true);
    expect(fs.readFileSync(path.join(allBadDir, 'memory_store.json.bak')).equals(bakBad)).toBe(true);
  });

  it('R6 Fix 1 (2): recovers valid .bak or .tmp fallback when primary is unreadable while still enforcing durable tombstones', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. Valid .bak fallback with forgotten/superseded tombstones preserved.
    const bakDir = tmpDir('hm-r6-valid-bak-');
    const s1 = new SqliteStore(bakDir);
    s1.set({ id: 'keep', category: 'decision', content: 'Keep across bak recovery' });
    s1.set({ id: 'killed', category: 'decision', content: 'R6_BAK_FORGOTTEN_CANARY' });
    s1.forget('killed');
    fs.writeFileSync(path.join(bakDir, 'memory_store.json'), '{corrupt-primary', 'utf-8');

    const recoveredBak = new SqliteStore(bakDir);
    const bakHealth = recoveredBak.inspectHealth();
    expect(bakHealth.storageState).toBe('recoverable_fallback');
    expect(bakHealth.primaryPresent).toBe(true);
    expect(bakHealth.primaryValid).toBe(false);
    expect(bakHealth.recoveredFrom).toBe('memory_store.json.bak');
    expect(recoveredBak.getActive().map((r) => r.id)).toEqual(['keep']);
    expect(recoveredBak.get('killed')?.status).toBe('forgotten');

    // 2. Valid .tmp fallback with unreadable primary and no .bak.
    const tmpOnlyDir = tmpDir('hm-r6-valid-tmp-');
    const s2 = new SqliteStore(tmpOnlyDir);
    s2.set({ id: 'tmp-keep', category: 'architecture', content: 'Keep from tmp recovery' });
    s2.set({ id: 'tmp-killed', category: 'decision', content: 'R6_TMP_FORGOTTEN_CANARY' });
    s2.forget('tmp-killed');
    fs.copyFileSync(path.join(tmpOnlyDir, 'memory_store.json'), path.join(tmpOnlyDir, 'memory_store.json.tmp'));
    fs.rmSync(path.join(tmpOnlyDir, 'memory_store.json.bak'), { force: true });
    fs.writeFileSync(path.join(tmpOnlyDir, 'memory_store.json'), '{corrupt-primary', 'utf-8');

    const recoveredTmp = new SqliteStore(tmpOnlyDir);
    const tmpHealth = recoveredTmp.inspectHealth();
    expect(tmpHealth.storageState).toBe('recoverable_fallback');
    expect(tmpHealth.primaryValid).toBe(false);
    expect(tmpHealth.recoveredFrom).toBe('memory_store.json.tmp');
    expect(recoveredTmp.getActive().map((r) => r.id)).toEqual(['tmp-keep']);
    expect(recoveredTmp.get('tmp-killed')?.status).toBe('forgotten');
  });

  it('R6 Fix 1 (4): distinguishes valid empty stores, uninitialized stores, lock-only states, and journal-only states', () => {
    // 1. Genuinely uninitialized workspace
    const uninitDir = tmpDir('hm-r6-uninit-');
    const uninitHealth = new SqliteStore(uninitDir).inspectHealth();
    expect(uninitHealth.storageState).toBe('uninitialized');
    expect(uninitHealth.primaryPresent).toBe(false);
    expect(uninitHealth.primaryValid).toBe(true);
    expect(uninitHealth.records).toEqual([]);

    // 2. Valid empty array store []
    const emptyDir = tmpDir('hm-r6-empty-array-');
    fs.writeFileSync(path.join(emptyDir, 'memory_store.json'), '[]', 'utf-8');
    const emptyHealth = new SqliteStore(emptyDir).inspectHealth();
    expect(emptyHealth.storageState).toBe('valid_primary');
    expect(emptyHealth.primaryPresent).toBe(true);
    expect(emptyHealth.primaryValid).toBe(true);
    expect(emptyHealth.records).toEqual([]);

    // 3. Valid journal-only state (no primary/.bak/.tmp, valid .tombstones.ndjson) -> uninitialized (not corrupt), journal preserved
    const journalOnlyDir = tmpDir('hm-r6-journal-only-');
    const journalBytes = `${JSON.stringify({ id: 'prior-dead', status: 'forgotten', invalidAt: '2026-01-01T00:00:00.000Z' })}\n`;
    fs.writeFileSync(path.join(journalOnlyDir, 'memory_store.json.tombstones.ndjson'), journalBytes, 'utf-8');
    const jHealth = new SqliteStore(journalOnlyDir).inspectHealth();
    expect(jHealth.storageState).toBe('uninitialized');
    expect(jHealth.records).toEqual([]);
    expect(fs.readFileSync(path.join(journalOnlyDir, 'memory_store.json.tombstones.ndjson'), 'utf-8')).toBe(journalBytes);

    // 4. Corrupt journal-only state -> TOMBSTONE_JOURNAL_CORRUPT
    const corruptJournalDir = tmpDir('hm-r6-corrupt-journal-only-');
    fs.writeFileSync(
      path.join(corruptJournalDir, 'memory_store.json.tombstones.ndjson'),
      '{bad-journal\n{"id":"x","status":"forgotten","invalidAt":"2026-01-01T00:00:00.000Z"}\n',
      'utf-8'
    );
    expect(() => new SqliteStore(corruptJournalDir)).toThrowError(MemoryStoreIntegrityError);
    try {
      new SqliteStore(corruptJournalDir);
    } catch (err) {
      expect((err as MemoryStoreIntegrityError).code).toBe('TOMBSTONE_JOURNAL_CORRUPT');
    }

    // 5. Lock-only state: stale dead lock fails closed until explicit recover-lock, after which state classifies as uninitialized
    const lockOnlyDir = tmpDir('hm-r6-lock-only-');
    const lockPath = path.join(lockOnlyDir, 'memory_store.json.lock');
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, token: 'r6-lock-only-token', acquiredAt: Date.now(), hostname: os.hostname() }),
      'utf-8'
    );
    let lockErr: unknown;
    try {
      new SqliteStore(lockOnlyDir);
    } catch (err) {
      lockErr = err;
    }
    expect(lockErr).toBeInstanceOf(MemoryStoreIntegrityError);
    expect((lockErr as MemoryStoreIntegrityError).code).toBe('RECOVERY_LOCK_UNAVAILABLE');
    recoverStaleFileLock(lockPath, { allWritersStopped: true, expectedPid: 999999, expectedToken: 'r6-lock-only-token' });
    const afterLockHealth = new SqliteStore(lockOnlyDir).inspectHealth();
    expect(afterLockHealth.storageState).toBe('uninitialized');
    expect(afterLockHealth.records).toEqual([]);
  });

  it(
    'R6 Fix 1 (5 & 6): propagates MEMORY_STORE_UNREADABLE across CLI init/status/handoff/doctor/list/remember/forget/inject, MCP, and Dashboard 503 while preserving corrupt bytes',
    async () => {
      const ws = tmpDir('hm-r6-propagation-');
      const memDir = path.join(ws, '.hypersabmemory');
      fs.mkdirSync(memDir, { recursive: true });
      const primaryPath = path.join(memDir, 'memory_store.json');
      const corruptBytes = Buffer.from('{corrupt-user-store-must-not-be-overwritten', 'utf-8');
      fs.writeFileSync(primaryPath, corruptBytes);
      fs.writeFileSync(path.join(ws, 'spec.md'), '# Spec\nRule: Keep fail-closed.\n', 'utf-8');
      const task = new TaskLedger(ws).create({
        goal: 'Verify R6 propagation',
        acceptanceCriteria: ['Integrity error propagates'],
        sourceRefs: ['spec.md']
      });

      const runCli = (args: string[]) =>
        spawnSync(process.execPath, [LOCAL_CLI, ...args], { cwd: ws, encoding: 'utf-8', windowsHide: true });

      // CLI init must fail closed and preserve original corrupt bytes!
      const initRes = runCli(['init']);
      expect(initRes.status).not.toBe(0);
      expect(initRes.stderr).toContain('MEMORY_STORE_UNREADABLE');
      expect(fs.readFileSync(primaryPath).equals(corruptBytes)).toBe(true);

      // All CLI memory consumers must exit non-zero and surface MEMORY_STORE_UNREADABLE without misleading empty output.
      for (const args of [
        ['status'],
        ['handoff'],
        ['handoff', '--story'],
        ['list'],
        ['remember', 'Must fail closed'],
        ['forget', 'nonexistent'],
        ['inject']
      ]) {
        const res = runCli(args);
        expect(res.status, `CLI ${args.join(' ')} must exit non-zero`).not.toBe(0);
        expect(res.stderr, `CLI ${args.join(' ')} stderr`).toContain('MEMORY_STORE_UNREADABLE');
        if (args[0] !== 'inject') {
          expect(res.stdout.trim(), `CLI ${args.join(' ')} stdout must be empty`).toBe('');
        }
        expect(fs.readFileSync(primaryPath).equals(corruptBytes)).toBe(true);
      }

      const doctorRes = runCli(['doctor']);
      expect(doctorRes.status).not.toBe(0);
      expect(doctorRes.stdout).toContain('MEMORY_STORE_UNREADABLE');
      expect(fs.readFileSync(primaryPath).equals(corruptBytes)).toBe(true);

      // Setup reports failure cleanly and preserves corrupt primary bytes.
      const setupRes = runCli(['setup', '--mcp-only']);
      expect(setupRes.status).not.toBe(0);
      expect(`${setupRes.stdout}\n${setupRes.stderr}`).toContain('MEMORY_STORE_UNREADABLE');
      expect(fs.readFileSync(primaryPath).equals(corruptBytes)).toBe(true);

      // Valid empty [] store reports doctor healthy cleanly (contrast against corrupt store).
      const emptyWs = tmpDir('hm-r6-empty-doctor-');
      fs.mkdirSync(path.join(emptyWs, '.hypersabmemory'), { recursive: true });
      fs.writeFileSync(path.join(emptyWs, '.hypersabmemory', 'memory_store.json'), '[]', 'utf-8');
      const doctorEmpty = await runDoctor(emptyWs);
      const storeCheckEmpty = doctorEmpty.checks.find((c) => c.name === 'store');
      expect(storeCheckEmpty?.ok).toBe(true);
      expect(doctorEmpty.counters?.activeRecords).toBe(0);

      // MCP tools & resource propagation on corrupt store
      const mcp = new HyperSABMemoryMcpServer(ws);
      const client = new Client({ name: 'r6-prop-client', version: '0.0.0' });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcp.connect(sTransport), client.connect(cTransport)]);
      try {
        for (const call of [
          { name: 'hypersabmemory_query', arguments: { query: 'Spec' } },
          { name: 'hypersabmemory_get_context', arguments: {} },
          { name: 'hypersabmemory_context_block', arguments: {} },
          { name: 'hypersabmemory_task_context', arguments: { taskId: task.id } }
        ]) {
          const toolRes = await client.callTool(call);
          expect(toolRes.isError).toBe(true);
          const text = ((toolRes.content as Array<{ text?: string }>)?.[0]?.text ?? '');
          expect(text).toContain('MEMORY_STORE_UNREADABLE');
        }
        await expect(client.readResource({ uri: 'hypersabmemory://context-block' })).rejects.toThrow(/MEMORY_STORE_UNREADABLE/);
      } finally {
        await client.close();
      }

      // Dashboard HTTP 503 propagation across status, search, context
      const httpGetLocal = (portNum: number, route: string): Promise<{ status: number; body: string }> =>
        new Promise((resolve, reject) => {
          http.get(`http://127.0.0.1:${portNum}${route}`, { agent: false }, (res) => {
            let body = '';
            res.on('data', (chunk: Buffer) => {
              body += chunk.toString('utf-8');
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          }).on('error', reject);
        });
      const dashboard = new DashboardServer(0, ws);
      const port = await dashboard.start();
      try {
        for (const route of ['/api/status', '/api/search?q=Spec', '/api/context']) {
          const res = await httpGetLocal(port, route);
          expect(res.status).toBe(503);
          expect((JSON.parse(res.body) as { code?: string }).code).toBe('MEMORY_STORE_UNREADABLE');
        }
      } finally {
        await dashboard.stop();
      }
      expect(fs.readFileSync(primaryPath).equals(corruptBytes)).toBe(true);
    },
    30_000
  );

  it(
    'R6 Fix 2 (7, 8 & 9): keeps forget and supersession acknowledged if Memory.md sync fails (EACCES/EPERM) while omitting stale generated index from memory-log and preserving user history',
    async () => {
      const ws = tmpDir('hm-r6-projection-');
      const memoryMdPath = path.join(ws, 'Memory.md');
      const authoredPrefix = '# Project Authored Notes\n\n- 2026-08-22 Manual note: Keep explicit lock recovery.\n';
      const authoredFooter = '\n## Manual Decisions\n- Preserved authored decision forever.\n';
      const sharedPrefix = 'R6_PROJECTION_SUPERSEDE_SHARED_PREFIX_48_CHARS_0123456789';
      const seededBoundedMemoryMd = [
        authoredPrefix,
        MEMORY_INDEX_START_MARKER,
        '## Persistent Memory Index',
        '- **[DECISION]** (09:00:00 AM) [active]: R6_STALE_FORGET_PROJECTION_CANARY',
        `- **[ARCHITECTURE]** (09:05:00 AM) [active]: ${sharedPrefix}: OLD_V1_CANARY`,
        MEMORY_INDEX_END_MARKER,
        authoredFooter
      ].join('\n');
      const seededBytes = Buffer.from(seededBoundedMemoryMd, 'utf-8');
      fs.writeFileSync(memoryMdPath, seededBytes);

      const mcp = new HyperSABMemoryMcpServer(ws);
      const client = new Client({ name: 'r6-projection-client', version: '0.0.0' });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcp.connect(sTransport), client.connect(cTransport)]);
      try {
        // Record matching facts in authoritative store while legacy Memory.md stays byte-for-byte untouched.
        const forgetResp = await client.callTool({
          name: 'hypersabmemory_remember',
          arguments: { category: 'decision', content: 'R6_STALE_FORGET_PROJECTION_CANARY' }
        });
        const forgetId = (((forgetResp.content as Array<{ text?: string }>)?.[0]?.text ?? '').match(/Saved memory ID \[([^\]]+)\]/)?.[1])!;
        expect(forgetId).toBeTruthy();

        const oldSupRes = await client.callTool({
          name: 'hypersabmemory_remember',
          arguments: { category: 'architecture', content: `${sharedPrefix}: OLD_V1_CANARY` }
        });
        const oldSupId = ((oldSupRes.content as Array<{ text?: string }>)[0]?.text ?? '').match(/Saved memory ID \[([^\]]+)\]/)?.[1];
        expect(oldSupId).toBeTruthy();

        const diskWhileActive = fs.readFileSync(memoryMdPath);
        expect(diskWhileActive.equals(seededBytes)).toBe(true);

        // Make Memory.md read-only so any write attempt would also fail (EACCES / EPERM).
        fs.chmodSync(memoryMdPath, 0o444);
        vi.spyOn(console, 'error').mockImplementation(() => {});

        // 7. Forget succeeds, authoritative context-block excludes forgotten record, memory-log omits stale projection.
        const ackForget = await client.callTool({ name: 'hypersabmemory_forget', arguments: { id: forgetId } });
        expect(ackForget.isError).not.toBe(true);

        // Disk Memory.md still physically preserves the legacy seeded lines unchanged!
        expect(fs.readFileSync(memoryMdPath).equals(seededBytes)).toBe(true);

        const ctxBlockAfterForget = ((await client.callTool({ name: 'hypersabmemory_context_block', arguments: {} })).content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(ctxBlockAfterForget).not.toContain('R6_STALE_FORGET_PROJECTION_CANARY');

        const memLogAfterForget = (await client.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
        expect(memLogAfterForget).toContain('Keep explicit lock recovery.');
        expect(memLogAfterForget).toContain('Preserved authored decision forever.');
        expect(memLogAfterForget).toContain('hypersabmemory://context-block');
        expect(memLogAfterForget).not.toContain('R6_STALE_FORGET_PROJECTION_CANARY');
        expect(memLogAfterForget).not.toContain('## Persistent Memory Index');

        // First-party activeFile: 'Memory.md' in hypersabmemory_get_context also omits stale projection.
        const getCtxMemory = ((await client.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: 'Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(getCtxMemory).not.toContain('R6_STALE_FORGET_PROJECTION_CANARY');

        // 8. Supersession still succeeds even while Memory.md write fails; authoritative surfaces show successor only.
        const ackSupersede = await client.callTool({
          name: 'hypersabmemory_remember',
          arguments: { category: 'architecture', content: `${sharedPrefix}: NEW_V2_CANARY`, supersedesIds: [oldSupId] }
        });
        expect(ackSupersede.isError).not.toBe(true);

        const ctxAfterSupersede = ((await client.callTool({ name: 'hypersabmemory_context_block', arguments: {} })).content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(ctxAfterSupersede).toContain('NEW_V2_CANARY');
        expect(ctxAfterSupersede).not.toContain('OLD_V1_CANARY');

        const memLogAfterSupersede = (await client.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
        expect(memLogAfterSupersede).not.toContain('OLD_V1_CANARY');
        expect(memLogAfterSupersede).not.toContain('NEW_V2_CANARY');
        expect(memLogAfterSupersede).toContain('Keep explicit lock recovery.');
        expect(memLogAfterSupersede).toContain('Preserved authored decision forever.');
      } finally {
        try {
          fs.chmodSync(memoryMdPath, 0o644);
        } catch {
          // ignore
        }
        await client.close();
      }

      // 9. Sanitization edge cases: legacy unmarked index, mixed/ambiguous section, malformed markers, fenced example, pure user file.
      const pureUser = '# Pure Notes\nNo generated block here.\n';
      expect(sanitizeMemoryLogProjection(pureUser)).toBe(pureUser);

      const legacyUnmarked = [
        '# History',
        'Authored line 1.',
        '',
        '## Persistent Memory Index',
        '- **[DECISION]** (10:00:00 AM) [active]: STALE_UNMARKED_LINE',
        '  - next: STALE_NEXT_LINE',
        '',
        '## Later User Heading',
        'Unseparated trailing lines after ambiguous legacy heading.'
      ].join('\n');
      const cleanedLegacy = sanitizeMemoryLogProjection(legacyUnmarked);
      expect(cleanedLegacy).toContain('Authored line 1.');
      expect(cleanedLegacy).toContain(MEMORY_LOG_OMITTED_NOTICE);
      expect(cleanedLegacy).toContain(MEMORY_LOG_LEGACY_OMITTED_NOTICE);
      expect(cleanedLegacy).not.toContain('STALE_UNMARKED_LINE');
      expect(cleanedLegacy).not.toContain('STALE_NEXT_LINE');
      expect(cleanedLegacy).not.toContain('Unseparated trailing lines after ambiguous legacy heading.');

      const malformedUnclosedStart = [
        '# Notes',
        'Authored history before unclosed start.',
        MEMORY_INDEX_START_MARKER,
        '## Persistent Memory Index',
        '- **[DECISION]** (10:00:00 AM) [active]: STALE_UNCLOSED_LINE',
        'STALE_UNCLOSED_MULTILINE_CONTINUATION',
        '## Followup User Section',
        'Ambiguous trailing lines inside unclosed START.'
      ].join('\n');
      const cleanedMalformed = sanitizeMemoryLogProjection(malformedUnclosedStart);
      expect(cleanedMalformed).toContain('Authored history before unclosed start.');
      expect(cleanedMalformed).toContain('hypersabmemory://context-block');
      expect(cleanedMalformed).toContain(MEMORY_LOG_MALFORMED_OMITTED_NOTICE);
      expect(cleanedMalformed).not.toContain('STALE_UNCLOSED_LINE');
      expect(cleanedMalformed).not.toContain('STALE_UNCLOSED_MULTILINE_CONTINUATION');
      expect(cleanedMalformed).not.toContain(MEMORY_INDEX_START_MARKER);

      const strayEnd = [
        'STALE_ORPHANED_BEFORE_STRAY_END',
        MEMORY_INDEX_END_MARKER,
        'Preserved after stray end.'
      ].join('\n');
      const cleanedStray = sanitizeMemoryLogProjection(strayEnd);
      expect(cleanedStray).not.toContain('STALE_ORPHANED_BEFORE_STRAY_END');
      expect(cleanedStray).toContain('Preserved after stray end.');
      expect(cleanedStray).toContain(MEMORY_LOG_MALFORMED_OMITTED_NOTICE);
      expect(cleanedStray).not.toContain(MEMORY_INDEX_END_MARKER);
    },
    30_000
  );

  it('R6 Fix 2 (10): explicitly labels opt-in inject output as a point-in-time non-authoritative snapshot', () => {
    const dir = tmpDir('hm-r6-inject-label-');
    const adapters = new UniversalAdaptersEngine(dir);
    adapters.syncAllAdapters({
      contextBlock: '[CONTEXT BLOCK]\nFacts:\n- 2026-12-04 [decision] Snapshot label test'
    });

    const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf-8');
    expect(agents).toContain('Point-in-Time Snapshot');
    expect(agents).toContain('Non-Authoritative');
    expect(agents).toContain('may become outdated after memory mutations');
    expect(agents).toContain('hypersabmemory://context-block');
    expect(agents).toContain('hypersabmemory_get_context');
    expect(agents).toContain('Snapshot label test');
  });

  // =========================================================================
  //                  R7 (Legacy Projection Closure)
  // =========================================================================

  it(
    'R7 (1, 2, 4, 5 & 6): withholds ambiguous R5 legacy sections (including multiline forgotten/superseded facts, embedded headings, and mixed authored paragraphs) across all 5 retrieval surfaces while preserving Memory.md byte-for-byte across repeated healthy syncs',
    async () => {
      const ws = tmpDir('hm-r7-legacy-multiline-');
      const memoryMdPath = path.join(ws, 'Memory.md');

      const forgetSharedPrefix = 'R7_LEGACY_FORGET_SECRET_TOKEN_LINE1';
      const supersedePrefix = 'R7_LEGACY_SUPERSEDE_SHARED_PREFIX_48_CHARS_0123456789';

      // Exact legacy R5 format: unmarked `## Persistent Memory Index`, `- **[CATEGORY]** (time) [status]: multiline`,
      // an embedded level-2 heading inside a forgotten multiline fact, indented `- intent:` / `- next:`,
      // plus an authored paragraph mixed directly into the ambiguous section.
      const legacyDiskContent = [
        '# Workspace Memory',
        'Authored intro before legacy index.',
        '',
        '## Persistent Memory Index',
        `- **[DECISION]** (10:15:30 AM) [active]: ${forgetSharedPrefix}`,
        'R7_MULTILINE_FORGOT_SECRET_LINE2',
        '## Embedded Heading Inside Fact',
        'R7_HEADING_ESCAPED_SECRET',
        '  - intent: verify forgotten multiline continuation never leaks',
        '  - next: must be completely withheld',
        `- **[ARCHITECTURE]** (10:16:00 AM) [active]: ${supersedePrefix}: OLD_V1_HEAD`,
        'R7_MULTILINE_SUPERSEDED_SECRET_LINE2',
        'Authored paragraph embedded inside the ambiguous legacy section must stay intact on disk.',
        '',
        '## Later Unmarked Trailing Section',
        'Trailing ambiguous section content stays on disk verbatim.',
        ''
      ].join('\n');

      const originalBytes = Buffer.from(legacyDiskContent, 'utf-8');
      const originalSha256 = createHash('sha256').update(originalBytes).digest('hex');
      fs.writeFileSync(memoryMdPath, originalBytes);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const mcp = new HyperSABMemoryMcpServer(ws);
      const client = new Client({ name: 'r7-legacy-client', version: '0.0.0' });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcp.connect(sTransport), client.connect(cTransport)]);
      try {
        // Record matching multiline facts into authoritative store, then forget one and supersede the other.
        const rForget = await client.callTool({
          name: 'hypersabmemory_remember',
          arguments: {
            category: 'decision',
            content: `${forgetSharedPrefix}\nR7_MULTILINE_FORGOT_SECRET_LINE2\n## Embedded Heading Inside Fact\nR7_HEADING_ESCAPED_SECRET`,
            intent: 'verify forgotten multiline continuation never leaks',
            nextSteps: 'must be completely withheld',
            artifacts: ['Memory.md']
          }
        });
        const forgetId = (((rForget.content as Array<{ text?: string }>)?.[0]?.text ?? '').match(/Saved memory ID \[([^\]]+)\]/)?.[1])!;
        expect(forgetId).toBeTruthy();

        const oldSupRes = await client.callTool({
          name: 'hypersabmemory_remember',
          arguments: {
            category: 'architecture',
            content: `${supersedePrefix}: OLD_V1_HEAD\nR7_MULTILINE_SUPERSEDED_SECRET_LINE2`,
            artifacts: ['Memory.md']
          }
        });
        const oldSupId = ((oldSupRes.content as Array<{ text?: string }>)[0]?.text ?? '').match(/Saved memory ID \[([^\]]+)\]/)?.[1];
        expect(oldSupId).toBeTruthy();

        await client.callTool({ name: 'hypersabmemory_forget', arguments: { id: forgetId } });
        await client.callTool({
          name: 'hypersabmemory_remember',
          arguments: {
            category: 'architecture',
            content: `${supersedePrefix}: NEW_V2_ACTIVE_CANARY`,
            artifacts: ['Memory.md'],
            supersedesIds: [oldSupId]
          }
        });

        // Explicit extra healthy sync call to verify repeated sync safety.
        const directEngine = new TemporalMemoryEngine(ws);
        directEngine.syncToMemoryFile();

        // 6. Verify 100% byte-for-byte preservation of Memory.md on disk, warning emitted, and no duplicate section appended.
        const diskAfterBytes = fs.readFileSync(memoryMdPath);
        const diskAfterSha256 = createHash('sha256').update(diskAfterBytes).digest('hex');
        expect(diskAfterBytes.equals(originalBytes)).toBe(true);
        expect(diskAfterSha256).toBe(originalSha256);
        expect(diskAfterBytes.toString('utf-8')).toContain(
          'Authored paragraph embedded inside the ambiguous legacy section must stay intact on disk.'
        );
        expect(diskAfterBytes.toString('utf-8').match(/## Persistent Memory Index/g)).toHaveLength(1);
        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Skipping Memory.md projection sync'));

        // Authoritative Context Block shows only NEW_V2_ACTIVE_CANARY.
        const ctxBlock = ((await client.callTool({ name: 'hypersabmemory_context_block', arguments: {} })).content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(ctxBlock).toContain('NEW_V2_ACTIVE_CANARY');
        for (const leaked of [
          forgetSharedPrefix,
          'R7_MULTILINE_FORGOT_SECRET_LINE2',
          'R7_HEADING_ESCAPED_SECRET',
          'OLD_V1_HEAD',
          'R7_MULTILINE_SUPERSEDED_SECRET_LINE2'
        ]) {
          expect(ctxBlock).not.toContain(leaked);
        }

        // Create a task referencing Memory.md so task_context and task_grounded_query also run against the legacy file.
        const taskCreateRes = await client.callTool({
          name: 'hypersabmemory_task_create',
          arguments: {
            goal: 'Verify R7 unified retrieval sanitization',
            acceptanceCriteria: ['No ambiguous legacy Memory.md secrets leak'],
            sourceRefs: ['Memory.md']
          }
        });
        const taskId = JSON.parse(((taskCreateRes.content as Array<{ text?: string }>)?.[0]?.text ?? '{}')).taskId as string;
        expect(taskId).toBeTruthy();

        // 1, 2, 4 & 5. ALL 5 agent-facing retrieval surfaces withhold the entire ambiguous legacy section (zero leaked lines).
        const memLog = (await client.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
        const getCtxRoot = ((await client.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: 'Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const getCtxDotSlash = ((await client.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: './Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const queryEvRes = ((await client.callTool({ name: 'hypersabmemory_query_evidence', arguments: { query: 'R7_HEADING_ESCAPED_SECRET R7_MULTILINE_FORGOT_SECRET_LINE2 R7_MULTILINE_SUPERSEDED_SECRET_LINE2' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const taskGroundedRes = ((await client.callTool({ name: 'hypersabmemory_task_grounded_query', arguments: { taskId, query: 'Does `Memory.md` contain `R7_HEADING_ESCAPED_SECRET`?' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const taskCtxRes = ((await client.callTool({ name: 'hypersabmemory_task_context', arguments: { taskId, compact: false } })).content as Array<{ text?: string }>)[0]?.text ?? '';

        const queryEvPayload = JSON.parse(queryEvRes) as {
          question?: string;
          records?: unknown[];
          evidence?: unknown[];
          claims?: unknown[];
          assertions?: unknown[];
        };
        expect(queryEvPayload.evidence).toEqual([]);
        const queryEvBody = JSON.stringify({
          records: queryEvPayload.records,
          evidence: queryEvPayload.evidence,
          claims: queryEvPayload.claims,
          assertions: queryEvPayload.assertions
        });

        expect(memLog).toContain('Authored intro before legacy index.');
        expect(memLog).toContain(MEMORY_LOG_OMITTED_NOTICE);
        expect(memLog).toContain(MEMORY_LOG_LEGACY_OMITTED_NOTICE);
        expect(memLog).toContain('hypersabmemory://context-block');

        for (const view of [memLog, getCtxRoot, getCtxDotSlash, queryEvBody, taskGroundedRes, taskCtxRes]) {
          for (const withheld of [
            '## Persistent Memory Index',
            forgetSharedPrefix,
            'R7_MULTILINE_FORGOT_SECRET_LINE2',
            '## Embedded Heading Inside Fact',
            'R7_HEADING_ESCAPED_SECRET',
            'verify forgotten multiline continuation never leaks',
            'must be completely withheld',
            'OLD_V1_HEAD',
            'R7_MULTILINE_SUPERSEDED_SECRET_LINE2'
          ]) {
            expect(view).not.toContain(withheld);
          }
        }
        // Quoted check against withheld heading secret must abstain rather than assert.
        expect(JSON.parse(taskGroundedRes).status).not.toBe('SUPPORTED');
        expect(getCtxRoot).toContain('NEW_V2_ACTIVE_CANARY');
        expect(getCtxRoot).toContain('Authored intro before legacy index.');
        expect(getCtxRoot).toContain('hypersabmemory://context-block');
      } finally {
        await client.close();
      }
    },
    30_000
  );

  it(
    'R7 (3): read-only legacy and modern Memory.md sync failure keeps mutations acknowledged and agent views clean without leaking',
    async () => {
      const ws = tmpDir('hm-r7-ro-legacy-');
      const memoryMdPath = path.join(ws, 'Memory.md');
      const legacySeed = [
        '# History',
        'Pre-existing note.',
        '',
        '## Persistent Memory Index',
        '- **[DECISION]** (11:00:00 AM) [active]: R7_RO_LEGACY_FORGET_SECRET',
        'R7_RO_LEGACY_MULTILINE_CONT',
        '',
        '## Footer',
        'Ambiguous trailing section after unmarked legacy index.'
      ].join('\n');
      fs.writeFileSync(memoryMdPath, legacySeed, 'utf-8');
      fs.chmodSync(memoryMdPath, 0o444);

      const mcp = new HyperSABMemoryMcpServer(ws);
      const client = new Client({ name: 'r7-ro-client', version: '0.0.0' });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcp.connect(sTransport), client.connect(cTransport)]);
      try {
        const res = await client.callTool({
          name: 'hypersabmemory_remember',
          arguments: { category: 'decision', content: 'R7_RO_NEW_ACTIVE_FACT' }
        });
        expect(res.isError).not.toBe(true);
        const recId = (((res.content as Array<{ text?: string }>)?.[0]?.text ?? '').match(/Saved memory ID \[([^\]]+)\]/)?.[1])!;
        const forgetRes = await client.callTool({ name: 'hypersabmemory_forget', arguments: { id: recId } });
        expect(forgetRes.isError).not.toBe(true);

        const memLog = (await client.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
        const getCtx = ((await client.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: 'Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(memLog).toContain('Pre-existing note.');
        expect(memLog).toContain('hypersabmemory://context-block');
        expect(memLog).not.toContain('R7_RO_LEGACY_FORGET_SECRET');
        expect(memLog).not.toContain('R7_RO_LEGACY_MULTILINE_CONT');
        expect(memLog).not.toContain('Ambiguous trailing section after unmarked legacy index.');
        expect(getCtx).not.toContain('R7_RO_LEGACY_FORGET_SECRET');
        expect(getCtx).not.toContain('R7_RO_LEGACY_MULTILINE_CONT');
        expect(fs.readFileSync(memoryMdPath, 'utf-8')).toBe(legacySeed);
      } finally {
        try {
          fs.chmodSync(memoryMdPath, 0o644);
        } catch {
          // ignore
        }
        await client.close();
      }
    },
    30_000
  );

  it('R7 (7 & 8): retires Memory.md projection writes while keeping legacy single_bounded withholding and refusing malformed, duplicate, or nested markers', () => {
    // 7. Remember/forget/sync preserve Memory.md byte-for-byte on disk, while sanitizeMemoryLogProjection cleanly strips legacy single_bounded spans.
    const ws = tmpDir('hm-r7-modern-sync-');
    const memoryMdPath = path.join(ws, 'Memory.md');
    const authoredText = '# Notes\r\nManual section.\r\n\r\n## Tail\r\nKeep tail.\r\n';
    const authoredBytes = Buffer.from(authoredText, 'utf-8');
    fs.writeFileSync(memoryMdPath, authoredBytes);

    const engine = new TemporalMemoryEngine(ws);
    const first = engine.remember('decision', 'R7_MODERN_LINE_1\nR7_MODERN_LINE_2');
    expect(fs.readFileSync(memoryMdPath).equals(authoredBytes)).toBe(true);
    expect(engine.getContextBlock()).toContain('R7_MODERN_LINE_1');

    const legacySingleBounded = [
      '# Notes',
      'Manual section.',
      '',
      MEMORY_INDEX_START_MARKER,
      '## Persistent Memory Index',
      '- **[DECISION]** (10:00:00 AM) [active]: R7_MODERN_LINE_1',
      'R7_MODERN_LINE_2',
      MEMORY_INDEX_END_MARKER,
      '',
      '## Tail',
      'Keep tail.',
      ''
    ].join('\r\n');
    const sanitizedModern = sanitizeMemoryLogProjection(legacySingleBounded);
    expect(sanitizedModern).toContain('Manual section.');
    expect(sanitizedModern).toContain('Keep tail.');
    expect(sanitizedModern).toContain(MEMORY_LOG_OMITTED_NOTICE);
    expect(sanitizedModern).not.toContain('R7_MODERN_LINE_1');
    expect(sanitizedModern).not.toContain('R7_MODERN_LINE_2');

    engine.forget(first.id);
    engine.syncToMemoryFile();
    expect(fs.readFileSync(memoryMdPath).equals(authoredBytes)).toBe(true);
    expect(engine.getContextBlock()).not.toContain('R7_MODERN_LINE_1');

    // 8a-d. Duplicate, nested, unclosed START, and stray END markers are withheld on read and preserved byte-for-byte on repeated sync.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const malformedFixtures: Array<{ name: string; expectedReason: string; body: string; secret: string; preserved: string }> = [
      {
        name: 'duplicate_markers',
        expectedReason: 'duplicate_markers',
        secret: 'R7_DUP_BLOCK_SECRET',
        preserved: 'R7_DUP_OUTSIDE_USER_NOTE',
        body: [
          '# Notes',
          'R7_DUP_OUTSIDE_USER_NOTE',
          MEMORY_INDEX_START_MARKER,
          '## Persistent Memory Index',
          '- **[DECISION]** (10:00:00 AM) [active]: R7_DUP_BLOCK_SECRET',
          MEMORY_INDEX_END_MARKER,
          '',
          MEMORY_INDEX_START_MARKER,
          '## Persistent Memory Index',
          '- **[DECISION]** (10:05:00 AM) [active]: R7_DUP_BLOCK_SECRET_2',
          MEMORY_INDEX_END_MARKER,
          ''
        ].join('\n')
      },
      {
        name: 'nested_start',
        expectedReason: 'nested_start',
        secret: 'R7_NESTED_SECRET_LINE',
        preserved: 'R7_NESTED_USER_NOTE',
        body: [
          '# Notes',
          'R7_NESTED_USER_NOTE',
          MEMORY_INDEX_START_MARKER,
          MEMORY_INDEX_START_MARKER,
          'R7_NESTED_SECRET_LINE',
          MEMORY_INDEX_END_MARKER,
          ''
        ].join('\n')
      },
      {
        name: 'unclosed_start',
        expectedReason: 'unclosed_start',
        secret: 'R7_UNCLOSED_MULTILINE_SECRET',
        preserved: 'R7_UNCLOSED_BEFORE_START',
        body: [
          '# Notes',
          'R7_UNCLOSED_BEFORE_START',
          MEMORY_INDEX_START_MARKER,
          '## Persistent Memory Index',
          '- **[DECISION]** (10:00:00 AM) [active]: R7_UNCLOSED_MULTILINE_SECRET',
          'Second unclosed line'
        ].join('\n')
      },
      {
        name: 'stray_end',
        expectedReason: 'stray_end',
        secret: 'R7_STRAY_END_SECRET',
        preserved: 'R7_STRAY_END_AFTER_AUTHORED',
        body: [
          '- **[DECISION]** (10:00:00 AM) [active]: R7_STRAY_END_SECRET',
          'Orphaned continuation line',
          MEMORY_INDEX_END_MARKER,
          'R7_STRAY_END_AFTER_AUTHORED'
        ].join('\n')
      }
    ];

    for (const fixture of malformedFixtures) {
      const mWs = tmpDir(`hm-r7-${fixture.name}-`);
      const mPath = path.join(mWs, 'Memory.md');
      const expectedBytes = Buffer.from(fixture.body, 'utf-8');
      fs.writeFileSync(mPath, expectedBytes);

      expect(analyzeMemoryProjection(fixture.body.split(/\r?\n/))).toMatchObject({
        kind: 'malformed_or_duplicate',
        reason: fixture.expectedReason
      });

      const sanitized = sanitizeMemoryLogProjection(fixture.body);
      expect(sanitized).toContain(fixture.preserved);
      expect(sanitized).toContain(MEMORY_LOG_MALFORMED_OMITTED_NOTICE);
      expect(sanitized).not.toContain(fixture.secret);

      const mEngine = new TemporalMemoryEngine(mWs);
      mEngine.remember('decision', `R7_LIVE_${fixture.name}`);
      mEngine.syncToMemoryFile();
      expect(fs.readFileSync(mPath).equals(expectedBytes)).toBe(true);
      expect(mEngine.getContextBlock()).toContain(`R7_LIVE_${fixture.name}`);
    }
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Skipping Memory.md projection sync'));

    // 8e. Markers/heading inside fenced code blocks are treated conservatively as ambiguous/malformed:
    // withheld from agent views and original bytes preserved byte-for-byte on disk without syncing.
    const fencedWs = tmpDir('hm-r7-fenced-');
    const fencedPath = path.join(fencedWs, 'Memory.md');
    const fencedDoc = [
      '# Docs Example',
      'Authored preamble before fenced snippet.',
      '```markdown',
      MEMORY_INDEX_START_MARKER,
      '## Persistent Memory Index',
      'Example doc snippet',
      MEMORY_INDEX_END_MARKER,
      '```',
      ''
    ].join('\n');
    const fencedBytes = Buffer.from(fencedDoc, 'utf-8');
    fs.writeFileSync(fencedPath, fencedBytes);
    expect(analyzeMemoryProjection(fencedDoc.split(/\r?\n/))).toMatchObject({
      kind: 'malformed_or_duplicate',
      reason: 'fenced_markers'
    });
    const sanitizedFencedDoc = sanitizeMemoryLogProjection(fencedDoc);
    expect(sanitizedFencedDoc).toContain('Authored preamble before fenced snippet.');
    expect(sanitizedFencedDoc).toContain(MEMORY_LOG_MALFORMED_OMITTED_NOTICE);
    expect(sanitizedFencedDoc).not.toContain('Example doc snippet');
    expect(sanitizedFencedDoc).not.toContain(MEMORY_INDEX_START_MARKER);

    const fEngine = new TemporalMemoryEngine(fencedWs);
    fEngine.remember('architecture', 'R7_FENCED_LIVE_FACT');
    fEngine.syncToMemoryFile();
    expect(fs.readFileSync(fencedPath).equals(fencedBytes)).toBe(true);
    expect(fEngine.getContextBlock()).toContain('R7_FENCED_LIVE_FACT');
  });

  it(
    'R8 (10): closes unclosed backtick/tilde fence and fenced-marker projection boundaries across disk sync and all MCP retrieval surfaces',
    async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // A. Exact Codex reproduction: Memory.md ending inside an unclosed ``` or ~~~ fence never receives appended index bytes.
      for (const unclosedCase of [
        {
          name: 'unclosed-backtick',
          doc: ['# Authored Notes', 'Safe note before fence.', '', '```ts', 'const unclosed = true;'].join('\n'),
          fenceStart: 3
        },
        {
          name: 'unclosed-tilde',
          doc: ['# Authored Notes', 'Safe note before tilde fence.', '', '~~~~yaml', 'key: unclosed'].join('\n'),
          fenceStart: 3
        }
      ]) {
        const ws = tmpDir(`hm-r8-${unclosedCase.name}-`);
        const mdPath = path.join(ws, 'Memory.md');
        const origBytes = Buffer.from(unclosedCase.doc, 'utf-8');
        fs.writeFileSync(mdPath, origBytes);

        expect(analyzeMemoryProjection(unclosedCase.doc.split(/\r?\n/))).toEqual({
          kind: 'unclosed_fence',
          fenceStart: unclosedCase.fenceStart,
          omitSpans: []
        });
        expect(sanitizeMemoryLogProjection(unclosedCase.doc)).toBe(unclosedCase.doc);

        const engine = new TemporalMemoryEngine(ws);
        const forgotten = engine.remember('decision', `R8_UNCLOSED_FORGOTTEN_${unclosedCase.name}`);
        const supV1 = engine.remember('architecture', 'R8_UNCLOSED_SUPERSEDE_PREFIX_0123456789_0123456789: OLD_V1');
        engine.forget(forgotten.id);
        engine.supersedeDecision(supV1.id, {
          category: 'architecture',
          content: 'R8_UNCLOSED_SUPERSEDE_PREFIX_0123456789_0123456789: NEW_V2_LIVE'
        });
        engine.syncToMemoryFile();
        engine.syncToMemoryFile();

        expect(supV1.id).toBeTruthy();
        expect(fs.readFileSync(mdPath).equals(origBytes)).toBe(true);
        const liveBlock = engine.getContextBlock();
        expect(liveBlock).toContain('NEW_V2_LIVE');
        expect(liveBlock).not.toContain(`R8_UNCLOSED_FORGOTTEN_${unclosedCase.name}`);
        expect(liveBlock).not.toContain('OLD_V1');
      }

      // B. Pre-existing stranded generated index inside unclosed ``` or ~~~ fence (including multiline forgotten + superseded facts):
      // withheld across EVERY agent-facing MCP retrieval surface, disk preserved byte-for-byte across repeated syncs, Context Block authoritative.
      for (const strandedCase of [
        { name: 'stranded-backtick', openFence: '```markdown' },
        { name: 'stranded-tilde', openFence: '~~~markdown' }
      ]) {
        const ws = tmpDir(`hm-r8-${strandedCase.name}-`);
        const mdPath = path.join(ws, 'Memory.md');
        const forgotPrefix = `R8_STRANDED_FORGOT_PREFIX_${strandedCase.name}_0123456789`;
        const supPrefix = `R8_STRANDED_SUP_PREFIX_${strandedCase.name}_0123456789`;

        const strandedDoc = [
          '# Authored Notes',
          'Authored prose before unclosed fence remains intact.',
          '',
          strandedCase.openFence,
          'const brokenExample = 1;',
          '',
          MEMORY_INDEX_START_MARKER,
          '## Persistent Memory Index',
          `- **[DECISION]** (09:00:00 AM) [active]: ${forgotPrefix}_HEAD`,
          `R8_STRANDED_MULTILINE_FORGOT_SECRET_${strandedCase.name}`,
          '```',
          'R8_STRANDED_POST_INNER_BACKTICK_SECRET',
          `- **[ARCHITECTURE]** (09:05:00 AM) [active]: ${supPrefix}: OLD_STRANDED_V1`,
          `R8_STRANDED_MULTILINE_SUP_SECRET_${strandedCase.name}`,
          MEMORY_INDEX_END_MARKER,
          ''
        ].join('\n');
        const origBytes = Buffer.from(strandedDoc, 'utf-8');
        const origSha = sha256Hex(origBytes);
        fs.writeFileSync(mdPath, origBytes);

        expect(analyzeMemoryProjection(strandedDoc.split(/\r?\n/))).toMatchObject({
          kind: 'malformed_or_duplicate',
          reason: 'fenced_markers'
        });

        const mcp = new HyperSABMemoryMcpServer(ws);
        const client = new Client({ name: `r8-${strandedCase.name}-client`, version: '0.0.0' });
        const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([mcp.connect(sTransport), client.connect(cTransport)]);
        try {
          const rForgotten = await client.callTool({
            name: 'hypersabmemory_remember',
            arguments: {
              category: 'decision',
              content: `${forgotPrefix}_HEAD\nR8_STRANDED_MULTILINE_FORGOT_SECRET_${strandedCase.name}`,
              artifacts: ['Memory.md']
            }
          });
          const fId = ((rForgotten.content as Array<{ text?: string }>)[0]?.text ?? '').match(/Saved memory ID \[([^\]]+)\]/)?.[1]!;
          expect(fId).toBeTruthy();

          const oldStrandedRes = await client.callTool({
            name: 'hypersabmemory_remember',
            arguments: {
              category: 'architecture',
              content: `${supPrefix}: OLD_STRANDED_V1\nR8_STRANDED_MULTILINE_SUP_SECRET_${strandedCase.name}`,
              artifacts: ['Memory.md']
            }
          });
          const oldStrandedId = ((oldStrandedRes.content as Array<{ text?: string }>)[0]?.text ?? '').match(/Saved memory ID \[([^\]]+)\]/)?.[1];
          expect(oldStrandedId).toBeTruthy();
          await client.callTool({ name: 'hypersabmemory_forget', arguments: { id: fId } });
          await client.callTool({
            name: 'hypersabmemory_remember',
            arguments: {
              category: 'architecture',
              content: `${supPrefix}: NEW_STRANDED_V2_LIVE`,
              artifacts: ['Memory.md'],
              supersedesIds: [oldStrandedId]
            }
          });

          // Repeated sync calls preserve stranded Memory.md bytes identically.
          new TemporalMemoryEngine(ws).syncToMemoryFile();
          const afterBytes = fs.readFileSync(mdPath);
          expect(afterBytes.equals(origBytes)).toBe(true);
          expect(sha256Hex(afterBytes)).toBe(origSha);

          // Context Block holds only authoritative active state.
          const ctxBlockRes = (await client.readResource({ uri: 'hypersabmemory://context-block' })).contents[0].text as string;
          expect(ctxBlockRes).toContain('NEW_STRANDED_V2_LIVE');
          expect(ctxBlockRes).not.toContain(forgotPrefix);
          expect(ctxBlockRes).not.toContain('OLD_STRANDED_V1');

          const taskRes = await client.callTool({
            name: 'hypersabmemory_task_create',
            arguments: {
              goal: `Verify R8 stranded fence withholding (${strandedCase.name})`,
              acceptanceCriteria: ['Stranded fenced index secrets never leak across retrieval surfaces'],
              sourceRefs: ['Memory.md']
            }
          });
          const taskId = JSON.parse(((taskRes.content as Array<{ text?: string }>)[0]?.text ?? '{}')).taskId as string;

          const memLog = (await client.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
          const getCtxRoot = ((await client.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: 'Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
          const getCtxDot = ((await client.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: './Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
          const queryEvRaw = ((await client.callTool({ name: 'hypersabmemory_query_evidence', arguments: { query: `R8_STRANDED_MULTILINE_FORGOT_SECRET_${strandedCase.name} OLD_STRANDED_V1` } })).content as Array<{ text?: string }>)[0]?.text ?? '';
          const queryEvPayload = JSON.parse(queryEvRaw) as {
            records?: unknown[];
            evidence?: unknown[];
            claims?: unknown[];
            assertions?: unknown[];
          };
          expect(queryEvPayload.evidence).toEqual([]);
          const queryEvBody = JSON.stringify({
            records: queryEvPayload.records,
            evidence: queryEvPayload.evidence,
            claims: queryEvPayload.claims,
            assertions: queryEvPayload.assertions
          });
          const taskCtx = ((await client.callTool({ name: 'hypersabmemory_task_context', arguments: { taskId, compact: false } })).content as Array<{ text?: string }>)[0]?.text ?? '';
          const taskGrounded = ((await client.callTool({ name: 'hypersabmemory_task_grounded_query', arguments: { taskId, query: `Does Memory.md mention R8_STRANDED_POST_INNER_BACKTICK_SECRET?` } })).content as Array<{ text?: string }>)[0]?.text ?? '';

          expect(memLog).toContain('Authored prose before unclosed fence remains intact.');
          expect(memLog).toContain(MEMORY_LOG_MALFORMED_OMITTED_NOTICE);
          expect(JSON.parse(taskGrounded).status).not.toBe('SUPPORTED');

          for (const view of [memLog, getCtxRoot, getCtxDot, queryEvBody, taskCtx, taskGrounded]) {
            for (const leaked of [
              forgotPrefix,
              `R8_STRANDED_MULTILINE_FORGOT_SECRET_${strandedCase.name}`,
              'R8_STRANDED_POST_INNER_BACKTICK_SECRET',
              'OLD_STRANDED_V1',
              `R8_STRANDED_MULTILINE_SUP_SECRET_${strandedCase.name}`,
              'const brokenExample = 1;'
            ]) {
              expect(view).not.toContain(leaked);
            }
          }
        } finally {
          await client.close();
        }
      }

      // C. Closed backtick/tilde fences (including longer 4-backtick outer fence) and inline/blockquoted markers
      // are withheld conservatively and preserved byte-for-byte on disk.
      const conservativeCases = [
        {
          name: 'closed-outer-4tick-fence',
          expectedReason: 'fenced_markers',
          preserved: 'Authored outside 4-tick fence.',
          secret: 'R8_OUTER_4TICK_SECRET',
          body: [
            '# Notes',
            'Authored outside 4-tick fence.',
            '````markdown',
            '```',
            MEMORY_INDEX_START_MARKER,
            'R8_OUTER_4TICK_SECRET',
            MEMORY_INDEX_END_MARKER,
            '````',
            ''
          ].join('\n')
        },
        {
          name: 'closed-tilde-heading',
          expectedReason: 'fenced_markers',
          preserved: 'Authored outside tilde fence.',
          secret: 'R8_CLOSED_TILDE_SECRET',
          body: [
            '# Notes',
            'Authored outside tilde fence.',
            '~~~text',
            '## Persistent Memory Index',
            'R8_CLOSED_TILDE_SECRET',
            '~~~',
            ''
          ].join('\n')
        },
        {
          name: 'blockquoted-inline-marker',
          expectedReason: 'malformed_marker',
          preserved: 'Authored outside blockquote.',
          secret: 'R8_BLOCKQUOTE_SECRET',
          body: [
            '# Notes',
            'Authored outside blockquote.',
            `> ${MEMORY_INDEX_START_MARKER}`,
            '> R8_BLOCKQUOTE_SECRET',
            `> ${MEMORY_INDEX_END_MARKER}`,
            ''
          ].join('\n')
        }
      ];

      for (const c of conservativeCases) {
        expect(analyzeMemoryProjection(c.body.split(/\r?\n/))).toMatchObject({
          kind: 'malformed_or_duplicate',
          reason: c.expectedReason
        });
        const sanitized = sanitizeMemoryLogProjection(c.body);
        expect(sanitized).toContain(c.preserved);
        expect(sanitized).toContain(MEMORY_LOG_MALFORMED_OMITTED_NOTICE);
        expect(sanitized).not.toContain(c.secret);
      }

      // D. Authored Memory.md never receives remember()/forget() writes even when payloads contain fences;
      // pre-existing legacy bounded blocks with closed or broken fences are still withheld cleanly on read.
      const closedContentWs = tmpDir('hm-r8-gen-closed-');
      const closedContentMd = path.join(closedContentWs, 'Memory.md');
      const closedAuthored = '# Notes\nKeep authored line.\n';
      fs.writeFileSync(closedContentMd, closedAuthored, 'utf-8');
      const closedEngine = new TemporalMemoryEngine(closedContentWs);
      const closedRec = closedEngine.remember('decision', 'Fact with closed fence:\n```ts\nconst x = 1;\n```\nEnd fact');
      expect(fs.readFileSync(closedContentMd, 'utf-8')).toBe(closedAuthored);
      expect(closedEngine.getContextBlock()).toContain('const x = 1;');
      closedEngine.forget(closedRec.id);
      expect(fs.readFileSync(closedContentMd, 'utf-8')).toBe(closedAuthored);
      expect(closedEngine.getContextBlock()).not.toContain('const x = 1;');

      const legacyClosedFenceDoc = [
        '# Notes',
        'Keep authored line.',
        MEMORY_INDEX_START_MARKER,
        '## Persistent Memory Index',
        '- **[DECISION]** (10:00:00 AM) [active]: Fact with closed fence:',
        '```ts',
        'const x = 1;',
        '```',
        MEMORY_INDEX_END_MARKER
      ].join('\n');
      expect(analyzeMemoryProjection(legacyClosedFenceDoc.split(/\r?\n/)).kind).toBe('single_bounded');
      expect(sanitizeMemoryLogProjection(legacyClosedFenceDoc)).not.toContain('const x = 1;');

      const openContentWs = tmpDir('hm-r8-gen-unclosed-');
      const openContentMd = path.join(openContentWs, 'Memory.md');
      const brokenFenceLegacy = [
        '# Notes',
        'Keep authored line.',
        '',
        MEMORY_INDEX_START_MARKER,
        '## Persistent Memory Index',
        '- **[DECISION]** (10:00:00 AM) [active]: Fact containing broken fence:',
        '```ts',
        'R8_GENERATED_BROKEN_FENCE_SECRET',
        MEMORY_INDEX_END_MARKER,
        ''
      ].join('\n');
      fs.writeFileSync(openContentMd, brokenFenceLegacy, 'utf-8');
      const openEngine = new TemporalMemoryEngine(openContentWs);
      const openRec = openEngine.remember('decision', 'Fact containing broken fence:\n```ts\nR8_GENERATED_BROKEN_FENCE_SECRET');
      openEngine.forget(openRec.id);
      const frozenBroken = fs.readFileSync(openContentMd, 'utf-8');
      expect(frozenBroken).toBe(brokenFenceLegacy);
      const sanitizedBroken = sanitizeMemoryLogProjection(frozenBroken);
      expect(sanitizedBroken).toContain('Keep authored line.');
      expect(sanitizedBroken).not.toContain('R8_GENERATED_BROKEN_FENCE_SECRET');
      expect(openEngine.getContextBlock()).not.toContain('R8_GENERATED_BROKEN_FENCE_SECRET');

      // E. Ordinary authored docs with closed backtick/tilde fences and inline ```code``` remain clean and preserved byte-for-byte.
      const ordinaryDoc = [
        '# Ordinary Architecture Notes',
        '',
        'Inline ```triple backtick snippet``` should not trip EOF fence detection.',
        '',
        '```json',
        '{ "ok": true }',
        '```',
        '',
        '~~~bash',
        'echo ok',
        '~~~',
        ''
      ].join('\n');
      expect(analyzeMemoryProjection(ordinaryDoc.split(/\r?\n/))).toEqual({ kind: 'clean', omitSpans: [] });
      expect(sanitizeMemoryLogProjection(ordinaryDoc)).toBe(ordinaryDoc);
      const ordWs = tmpDir('hm-r8-ordinary-');
      const ordMd = path.join(ordWs, 'Memory.md');
      fs.writeFileSync(ordMd, ordinaryDoc, 'utf-8');
      const ordEngine = new TemporalMemoryEngine(ordWs);
      ordEngine.remember('decision', 'R8_ORDINARY_SYNC_WORKS');
      const ordAfter = fs.readFileSync(ordMd, 'utf-8');
      expect(ordAfter).toBe(ordinaryDoc);
      expect(ordEngine.getContextBlock()).toContain('R8_ORDINARY_SYNC_WORKS');
      expect(sanitizeMemoryLogProjection(ordAfter)).toContain('Inline ```triple backtick snippet```');
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Skipping Memory.md projection sync'));
    },
    30_000
  );

  it('R7 (9): agent guidance across tracked skills, adapters, ContextHarness, and MCP metadata distinguishes authoritative Context Block from historical Memory.md and non-authoritative snapshots while preserving custom text', async () => {
    const trackedSkill = fs.readFileSync(
      path.join(repoRoot, '.agents', 'skills', 'hypersabmemory', 'SKILL.md'),
      'utf-8'
    );
    const trackedCopilot = fs.readFileSync(
      path.join(repoRoot, '.github', 'copilot-instructions.md'),
      'utf-8'
    );
    for (const tracked of [trackedSkill, trackedCopilot]) {
      expect(tracked).not.toContain('Read Memory.md on session start');
      expect(tracked).toContain('hypersabmemory://context-block');
      expect(tracked).toContain('authoritative current memory');
      expect(tracked).toContain('historical or potentially outdated');
      expect(tracked).toContain('non-authoritative point-in-time snapshot');
    }

    const dir = tmpDir('hm-r7-guidance-');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Custom Team Rules\nPreserve custom guidance line.\n', 'utf-8');
    const adapters = new UniversalAdaptersEngine(dir);
    adapters.syncAllAdapters({
      contextBlock: '[CONTEXT BLOCK]\nFacts:\n- 2026-12-04 [decision] Guidance parity check',
      all: true
    });

    const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf-8');
    const skill = fs.readFileSync(path.join(dir, '.agents', 'skills', 'hypersabmemory', 'SKILL.md'), 'utf-8');
    const copilot = fs.readFileSync(path.join(dir, '.github', 'copilot-instructions.md'), 'utf-8');
    expect(agents).toContain('Preserve custom guidance line.');
    for (const generated of [agents, skill, copilot]) {
      expect(generated).not.toContain('Read Memory.md on session start');
      expect(generated).toContain('authoritative source of current memory');
      expect(generated).toContain('historical or potentially outdated material');
      expect(generated).toContain('non-authoritative point-in-time snapshot');
    }

    const harnessHeader = new ContextHarness().generateHeader({
      workspaceName: 'demo',
      modifiedFiles: [],
      contextBlock: '[CONTEXT BLOCK]\nActive fact'
    });
    expect(harnessHeader).toContain('live Context Block for authoritative current memory');
    expect(harnessHeader).toContain('historical or potentially outdated');
    expect(harnessHeader).not.toContain('preserve persistent Memory.md state');

    const mcp = new HyperSABMemoryMcpServer(dir);
    const client = new Client({ name: 'r7-meta-client', version: '0.0.0' });
    const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(sTransport), client.connect(cTransport)]);
    try {
      const [{ tools }, { resources }] = await Promise.all([client.listTools(), client.listResources()]);
      const ctxTool = tools.find((t) => t.name === 'hypersabmemory_context_block');
      const injectTool = tools.find((t) => t.name === 'hypersabmemory_inject_adapters');
      const ctxRes = resources.find((r) => r.uri === 'hypersabmemory://context-block');
      const memRes = resources.find((r) => r.uri === 'hypersabmemory://memory-log');
      expect(ctxTool?.description).toContain('authoritative');
      expect(injectTool?.description).toContain('non-authoritative point-in-time');
      expect(ctxRes?.description).toContain('Authoritative live');
      expect(memRes?.description).toContain('Historical or potentially outdated');
      expect(memRes?.description).toContain('hypersabmemory://context-block');
    } finally {
      await client.close();
    }
  });

  it(
    'R9 (11): enforces write-side projection validation and read-side contiguous ambiguous-envelope withholding across all retrieval surfaces',
    async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const codexPayload = [
        'Synthetic record',
        MEMORY_INDEX_END_MARKER,
        'Decision: SyntheticMarkerGap',
        MEMORY_INDEX_START_MARKER,
        'Synthetic tail'
      ].join('\n');

      // 11A. Exact Codex reproduction via MCP remember -> forget (clean start AND pre-existing bounded Memory.md).
      for (const variant of ['clean-doc', 'existing-bounded'] as const) {
        const ws = tmpDir(`hm-r9-codex-live-${variant}-`);
        const mdPath = path.join(ws, 'Memory.md');
        const initialText =
          variant === 'clean-doc'
            ? '# Workspace Notes\nAuthored baseline stays byte-for-byte intact.\n'
            : [
                '# Workspace Notes',
                'Authored baseline stays byte-for-byte intact.',
                '',
                MEMORY_INDEX_START_MARKER,
                '## Persistent Memory Index',
                '- **[DECISION]** (09:00:00 AM) [active]: R9_EXISTING_SAFE_FACT',
                MEMORY_INDEX_END_MARKER,
                ''
              ].join('\n');
        const initialBytes = Buffer.from(initialText, 'utf-8');
        const initialSha = sha256Hex(initialBytes);
        fs.writeFileSync(mdPath, initialBytes);

        const mcp = new HyperSABMemoryMcpServer(ws);
        const client = new Client({ name: `r9-live-${variant}`, version: '0.0.0' });
        const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([mcp.connect(sTransport), client.connect(cTransport)]);
        try {
          const remRes = await client.callTool({
            name: 'hypersabmemory_remember',
            arguments: { category: 'decision', content: codexPayload, artifacts: ['Memory.md'] }
          });
          expect(remRes.isError).not.toBe(true);
          const recId = (((remRes.content as Array<{ text?: string }>)[0]?.text ?? '').match(/Saved memory ID \[([^\]]+)\]/)?.[1])!;
          expect(recId).toBeTruthy();

          // Write-side validation MUST skip writing unsafe projection and preserve disk bytes unchanged.
          const duringBytes = fs.readFileSync(mdPath);
          expect(duringBytes.equals(initialBytes)).toBe(true);
          expect(sha256Hex(duringBytes)).toBe(initialSha);

          // Authoritative Context Block STILL serves the acknowledged record while active.
          const ctxDuring = (await client.readResource({ uri: 'hypersabmemory://context-block' })).contents[0].text as string;
          expect(ctxDuring).toContain('Decision: SyntheticMarkerGap');

          // Forget acknowledged record; ordinary sync recovers cleanly afterwards.
          const forgetRes = await client.callTool({ name: 'hypersabmemory_forget', arguments: { id: recId } });
          expect(forgetRes.isError).not.toBe(true);

          const afterForgetDisk = fs.readFileSync(mdPath, 'utf-8');
          expect(afterForgetDisk).toBe(initialText);
          expect(afterForgetDisk).toContain('Authored baseline stays byte-for-byte intact.');
          expect(afterForgetDisk).not.toContain('Decision: SyntheticMarkerGap');
          expect(afterForgetDisk).not.toContain('Synthetic tail');
          expect(analyzeMemoryProjection(afterForgetDisk.split(/\r?\n/)).kind).toBe(
            variant === 'clean-doc' ? 'clean' : 'single_bounded'
          );

          const ctxAfter = (await client.readResource({ uri: 'hypersabmemory://context-block' })).contents[0].text as string;
          expect(ctxAfter).not.toContain('Decision: SyntheticMarkerGap');

          const taskRes = await client.callTool({
            name: 'hypersabmemory_task_create',
            arguments: {
              goal: 'Verify R9 live write-side prevention and retrieval safety',
              acceptanceCriteria: ['Forgotten gap markers must never leak anywhere'],
              sourceRefs: ['Memory.md']
            }
          });
          const taskId = JSON.parse(((taskRes.content as Array<{ text?: string }>)[0]?.text ?? '{}')).taskId as string;

          const memLog = (await client.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
          const getCtxRoot = ((await client.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: 'Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
          const getCtxDot = ((await client.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: './Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
          const queryEvRaw = ((await client.callTool({ name: 'hypersabmemory_query_evidence', arguments: { query: 'SyntheticMarkerGap Synthetic tail' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
          const queryEvPayload = JSON.parse(queryEvRaw) as {
            records?: unknown[];
            evidence?: unknown[];
            claims?: unknown[];
            assertions?: unknown[];
          };
          expect(queryEvPayload.evidence).toEqual([]);
          const queryEvBody = JSON.stringify({
            records: queryEvPayload.records,
            evidence: queryEvPayload.evidence,
            claims: queryEvPayload.claims,
            assertions: queryEvPayload.assertions
          });
          const taskCtx = ((await client.callTool({ name: 'hypersabmemory_task_context', arguments: { taskId, compact: false } })).content as Array<{ text?: string }>)[0]?.text ?? '';
          const taskGrounded = ((await client.callTool({
            name: 'hypersabmemory_task_grounded_query',
            arguments: { taskId, query: 'Does `Memory.md` contain `Decision: SyntheticMarkerGap`?' }
          })).content as Array<{ text?: string }>)[0]?.text ?? '';
          const tgPayload = JSON.parse(taskGrounded) as {
            status?: string;
            evidence?: unknown[];
            claims?: unknown[];
            assertions?: unknown[];
          };
          expect(tgPayload.status).not.toBe('SUPPORTED');
          expect(tgPayload.evidence ?? []).toEqual([]);
          const tgBody = JSON.stringify({
            evidence: tgPayload.evidence,
            claims: tgPayload.claims,
            assertions: tgPayload.assertions
          });

          for (const view of [memLog, getCtxRoot, getCtxDot, queryEvBody, taskCtx, tgBody]) {
            expect(view).not.toContain('SyntheticMarkerGap');
            expect(view).not.toContain('Synthetic record');
            expect(view).not.toContain('Synthetic tail');
          }
          expect(memLog).toContain('Authored baseline stays byte-for-byte intact.');
        } finally {
          await client.close();
        }
      }

      // 11B. Pre-existing polluted R8 Memory.md containing END -> SyntheticMarkerGap -> START on disk:
      // read-side MUST withhold the entire ambiguous envelope including the gap across EVERY retrieval surface.
      const pollutedWs = tmpDir('hm-r9-polluted-gap-');
      const pollutedPath = path.join(pollutedWs, 'Memory.md');
      const pollutedDoc = [
        '# Authored Preamble',
        'Safe authored line before generated block.',
        '',
        MEMORY_INDEX_START_MARKER,
        '## Persistent Memory Index',
        '- **[GENERAL]** (06:00:00 PM) [active]: Synthetic record',
        MEMORY_INDEX_END_MARKER,
        'Decision: SyntheticMarkerGap',
        MEMORY_INDEX_START_MARKER,
        'Synthetic tail',
        MEMORY_INDEX_END_MARKER,
        ''
      ].join('\n');
      const pollutedBytes = Buffer.from(pollutedDoc, 'utf-8');
      const pollutedSha = sha256Hex(pollutedBytes);
      fs.writeFileSync(pollutedPath, pollutedBytes);

      const pollutedAnalysis = analyzeMemoryProjection(pollutedDoc.split(/\r?\n/));
      expect(pollutedAnalysis).toMatchObject({ kind: 'malformed_or_duplicate', reason: 'duplicate_markers' });
      expect(pollutedAnalysis.omitSpans).toHaveLength(1);

      const pMcp = new HyperSABMemoryMcpServer(pollutedWs);
      const pClient = new Client({ name: 'r9-polluted-client', version: '0.0.0' });
      const [pcTransport, psTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([pMcp.connect(psTransport), pClient.connect(pcTransport)]);
      try {
        const safeRec = await pClient.callTool({
          name: 'hypersabmemory_remember',
          arguments: { category: 'decision', content: 'R9_AUTHORITATIVE_LIVE_ONLY', artifacts: ['Memory.md'] }
        });
        const safeId = (((safeRec.content as Array<{ text?: string }>)[0]?.text ?? '').match(/Saved memory ID \[([^\]]+)\]/)?.[1])!;
        new TemporalMemoryEngine(pollutedWs).syncToMemoryFile();
        expect(sha256Hex(fs.readFileSync(pollutedPath))).toBe(pollutedSha);

        const taskRes = await pClient.callTool({
          name: 'hypersabmemory_task_create',
          arguments: {
            goal: 'Verify polluted END->START gap is completely withheld',
            acceptanceCriteria: ['Polluted gap markers are never surfaced or cited as SUPPORTED'],
            sourceRefs: ['Memory.md']
          }
        });
        const taskId = JSON.parse(((taskRes.content as Array<{ text?: string }>)[0]?.text ?? '{}')).taskId as string;

        const memLog = (await pClient.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
        const getCtxRoot = ((await pClient.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: 'Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const getCtxDot = ((await pClient.callTool({ name: 'hypersabmemory_get_context', arguments: { activeFile: './Memory.md' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const queryEvRaw = ((await pClient.callTool({ name: 'hypersabmemory_query_evidence', arguments: { query: 'SyntheticMarkerGap Synthetic tail' } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const queryEvPayload = JSON.parse(queryEvRaw) as {
          records?: unknown[];
          evidence?: unknown[];
          claims?: unknown[];
          assertions?: unknown[];
        };
        expect(queryEvPayload.evidence).toEqual([]);
        const queryEvBody = JSON.stringify({
          records: queryEvPayload.records,
          evidence: queryEvPayload.evidence,
          claims: queryEvPayload.claims,
          assertions: queryEvPayload.assertions
        });
        const taskCtx = ((await pClient.callTool({ name: 'hypersabmemory_task_context', arguments: { taskId, compact: false } })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const taskGrounded = ((await pClient.callTool({
          name: 'hypersabmemory_task_grounded_query',
          arguments: { taskId, query: 'Does `Memory.md` contain `Decision: SyntheticMarkerGap`?' }
        })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const tgPayload = JSON.parse(taskGrounded) as {
          status?: string;
          evidence?: unknown[];
          claims?: unknown[];
          assertions?: unknown[];
        };
        expect(tgPayload.status).not.toBe('SUPPORTED');
        expect(tgPayload.evidence ?? []).toEqual([]);
        const tgBody = JSON.stringify({
          evidence: tgPayload.evidence,
          claims: tgPayload.claims,
          assertions: tgPayload.assertions
        });

        for (const view of [memLog, getCtxRoot, getCtxDot, queryEvBody, taskCtx, tgBody]) {
          expect(view).not.toContain('SyntheticMarkerGap');
          expect(view).not.toContain('Synthetic record');
          expect(view).not.toContain('Synthetic tail');
        }
        expect(memLog).toContain('Safe authored line before generated block.');
        expect(memLog).toContain(MEMORY_LOG_MALFORMED_OMITTED_NOTICE);

        await pClient.callTool({ name: 'hypersabmemory_forget', arguments: { id: safeId } });
        expect(sha256Hex(fs.readFileSync(pollutedPath))).toBe(pollutedSha);
        const ctxBlock = (await pClient.readResource({ uri: 'hypersabmemory://context-block' })).contents[0].text as string;
        expect(ctxBlock).not.toContain('R9_AUTHORITATIVE_LIVE_ONLY');
      } finally {
        await pClient.close();
      }

      // 11C. Structural literals in metadata fields (intent, artifacts, errorsAndFixes, nextSteps) & supersession recovery.
      const metaWs = tmpDir('hm-r9-meta-collision-');
      const metaMd = path.join(metaWs, 'Memory.md');
      fs.writeFileSync(metaMd, '# Notes\nAuthored safe header.\n', 'utf-8');
      const metaEngine = new TemporalMemoryEngine(metaWs);
      const sharedSup = 'R9_META_SUPERSEDE_SHARED_PREFIX_48_CHARS_0123456789';
      const unsafeV1 = metaEngine.remember('decision', `${sharedSup}: V1_UNSAFE`, [], {
        nextSteps: `step1\n${MEMORY_INDEX_END_MARKER}\nGAP_VIA_METADATA`
      });
      expect(fs.readFileSync(metaMd, 'utf-8')).toBe('# Notes\nAuthored safe header.\n');
      expect(metaEngine.getContextBlock()).toContain('V1_UNSAFE');

      // Supersede unsafe V1 with V2 -> Memory.md remains byte-for-byte authored while Context Block serves V2 only.
      metaEngine.supersedeDecision(unsafeV1.id, { content: `${sharedSup}: V2_SAFE_SUCCESSOR` });
      const afterSafeSup = fs.readFileSync(metaMd, 'utf-8');
      expect(afterSafeSup).toBe('# Notes\nAuthored safe header.\n');
      const metaCtx = metaEngine.getContextBlock();
      expect(metaCtx).toContain('V2_SAFE_SUCCESSOR');
      expect(metaCtx).not.toContain('V1_UNSAFE');
      expect(metaCtx).not.toContain('GAP_VIA_METADATA');

      // 11D. Multi-gap, nested START, legacy + apparent modern markers, and mixed fence+marker cases.
      const structuralGapCases = [
        {
          name: 'three-blocks-two-gaps',
          preserved: 'Authored head preserved.',
          secrets: ['GAP_ONE_SECRET', 'GAP_TWO_SECRET', 'INNER_A', 'INNER_B', 'INNER_C'],
          doc: [
            '# Header',
            'Authored head preserved.',
            MEMORY_INDEX_START_MARKER,
            'INNER_A',
            MEMORY_INDEX_END_MARKER,
            'GAP_ONE_SECRET',
            MEMORY_INDEX_START_MARKER,
            'INNER_B',
            MEMORY_INDEX_END_MARKER,
            'GAP_TWO_SECRET',
            MEMORY_INDEX_START_MARKER,
            'INNER_C',
            MEMORY_INDEX_END_MARKER,
            ''
          ].join('\n')
        },
        {
          name: 'nested-start-tail-secret',
          preserved: 'Authored before nested start.',
          secrets: ['NESTED_INNER_SECRET', 'NESTED_OUTER_TAIL_SECRET'],
          doc: [
            '# Header',
            'Authored before nested start.',
            MEMORY_INDEX_START_MARKER,
            MEMORY_INDEX_START_MARKER,
            'NESTED_INNER_SECRET',
            MEMORY_INDEX_END_MARKER,
            'NESTED_OUTER_TAIL_SECRET',
            ''
          ].join('\n')
        },
        {
          name: 'legacy-followed-by-modern',
          preserved: 'Authored before legacy section.',
          secrets: ['LEGACY_BODY_SECRET', 'MODERN_AFTER_LEGACY_SECRET', 'TRAILING_AFTER_MODERN_SECRET'],
          doc: [
            '# Header',
            'Authored before legacy section.',
            '## Persistent Memory Index',
            '- **[DECISION]** (10:00:00 AM) [active]: LEGACY_BODY_SECRET',
            MEMORY_INDEX_START_MARKER,
            'MODERN_AFTER_LEGACY_SECRET',
            MEMORY_INDEX_END_MARKER,
            'TRAILING_AFTER_MODERN_SECRET',
            ''
          ].join('\n')
        },
        {
          name: 'modern-followed-by-legacy',
          preserved: 'Authored before first modern.',
          secrets: ['MODERN_FIRST_SECRET', 'GAP_BEFORE_LEGACY_SECRET', 'LEGACY_TAIL_SECRET'],
          doc: [
            '# Header',
            'Authored before first modern.',
            MEMORY_INDEX_START_MARKER,
            'MODERN_FIRST_SECRET',
            MEMORY_INDEX_END_MARKER,
            'GAP_BEFORE_LEGACY_SECRET',
            '## Persistent Memory Index',
            'LEGACY_TAIL_SECRET',
            ''
          ].join('\n')
        },
        {
          name: 'mixed-fence-gap-and-modern',
          preserved: 'Authored before fence.',
          secrets: ['FENCED_SECRET', 'GAP_AFTER_FENCE_SECRET', 'SECOND_MODERN_SECRET'],
          doc: [
            '# Header',
            'Authored before fence.',
            '```markdown',
            MEMORY_INDEX_START_MARKER,
            'FENCED_SECRET',
            MEMORY_INDEX_END_MARKER,
            '```',
            'GAP_AFTER_FENCE_SECRET',
            MEMORY_INDEX_START_MARKER,
            'SECOND_MODERN_SECRET',
            MEMORY_INDEX_END_MARKER,
            ''
          ].join('\n')
        },
        {
          name: 'stray-end-plus-unclosed-start-full-withhold',
          preserved: '',
          secrets: ['ORPHAN_START_SECRET', 'GAP_MIDDLE_SECRET', 'UNCLOSED_TAIL_SECRET'],
          doc: [
            'ORPHAN_START_SECRET',
            MEMORY_INDEX_END_MARKER,
            'GAP_MIDDLE_SECRET',
            MEMORY_INDEX_START_MARKER,
            'UNCLOSED_TAIL_SECRET'
          ].join('\n')
        }
      ];

      for (const tc of structuralGapCases) {
        const analysis = analyzeMemoryProjection(tc.doc.split(/\r?\n/));
        expect(analysis.kind === 'malformed_or_duplicate' || analysis.kind === 'ambiguous_legacy').toBe(true);
        expect(analysis.omitSpans).toHaveLength(1);
        const sanitized = sanitizeMemoryLogProjection(tc.doc);
        if (tc.preserved) {
          expect(sanitized).toContain(tc.preserved);
        }
        expect(sanitized).toContain(MEMORY_LOG_OMITTED_NOTICE);
        for (const secret of tc.secrets) {
          expect(sanitized).not.toContain(secret);
        }
      }

      expect(warnSpy).toHaveBeenCalled();
    },
    30_000
  );

  it(
    'R9 (12): deterministic generated-input regression matrix verifies read-side and write-side projection safety invariants',
    () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // 12A. Deterministic read-side ambiguous/malformed document matrix (24 combinations).
      const prefixes = [
        { name: 'empty-prefix', lines: [] as string[], sentinel: '' },
        { name: 'authored-intro', lines: ['# Project Notes', 'AUTH_PREFIX_SAFE_LINE', ''], sentinel: 'AUTH_PREFIX_SAFE_LINE' },
        { name: 'closed-fence-prefix', lines: ['# Notes', 'AUTH_FENCE_PREFIX', '```txt', 'ok', '```', ''], sentinel: 'AUTH_FENCE_PREFIX' }
      ];
      const badShapes = [
        {
          name: 'dup-end-start-gap',
          lines: (tag: string) => [
            MEMORY_INDEX_START_MARKER,
            `INNER1_${tag}`,
            MEMORY_INDEX_END_MARKER,
            `GAP_${tag}`,
            MEMORY_INDEX_START_MARKER,
            `INNER2_${tag}`,
            MEMORY_INDEX_END_MARKER
          ],
          secrets: (tag: string) => [`INNER1_${tag}`, `GAP_${tag}`, `INNER2_${tag}`]
        },
        {
          name: 'nested-start-tail',
          lines: (tag: string) => [
            MEMORY_INDEX_START_MARKER,
            MEMORY_INDEX_START_MARKER,
            `NESTED_${tag}`,
            MEMORY_INDEX_END_MARKER,
            `TAIL_${tag}`
          ],
          secrets: (tag: string) => [`NESTED_${tag}`, `TAIL_${tag}`]
        },
        {
          name: 'stray-end-then-modern',
          lines: (tag: string) => [
            `PRE_STRAY_${tag}`,
            MEMORY_INDEX_END_MARKER,
            `GAP_${tag}`,
            MEMORY_INDEX_START_MARKER,
            `TAIL_${tag}`,
            MEMORY_INDEX_END_MARKER
          ],
          secrets: (tag: string) => [`GAP_${tag}`, `TAIL_${tag}`]
        },
        {
          name: 'legacy-plus-modern-tail',
          lines: (tag: string) => [
            '## Persistent Memory Index',
            `LEGACY_${tag}`,
            MEMORY_INDEX_START_MARKER,
            `MODERN_${tag}`,
            MEMORY_INDEX_END_MARKER,
            `TAIL_${tag}`
          ],
          secrets: (tag: string) => [`LEGACY_${tag}`, `MODERN_${tag}`, `TAIL_${tag}`]
        },
        {
          name: 'fenced-markers-plus-gap',
          lines: (tag: string) => [
            '```markdown',
            MEMORY_INDEX_START_MARKER,
            `FENCE_BODY_${tag}`,
            MEMORY_INDEX_END_MARKER,
            '```',
            `GAP_${tag}`,
            MEMORY_INDEX_START_MARKER,
            `AFTER_${tag}`,
            MEMORY_INDEX_END_MARKER
          ],
          secrets: (tag: string) => [`FENCE_BODY_${tag}`, `GAP_${tag}`, `AFTER_${tag}`]
        },
        {
          name: 'tilde-unclosed-plus-markers',
          lines: (tag: string) => [
            '~~~yaml',
            MEMORY_INDEX_START_MARKER,
            `TILDE_SECRET_${tag}`,
            MEMORY_INDEX_END_MARKER,
            `TAIL_${tag}`
          ],
          secrets: (tag: string) => [`TILDE_SECRET_${tag}`, `TAIL_${tag}`]
        },
        {
          name: 'inline-marker-and-gap',
          lines: (tag: string) => [
            MEMORY_INDEX_START_MARKER,
            `prefix ${MEMORY_INDEX_END_MARKER} GAP_${tag}`,
            `TAIL_${tag}`,
            MEMORY_INDEX_START_MARKER,
            `AFTER_${tag}`,
            MEMORY_INDEX_END_MARKER
          ],
          secrets: (tag: string) => [`GAP_${tag}`, `TAIL_${tag}`, `AFTER_${tag}`]
        },
        {
          name: 'modern-then-legacy',
          lines: (tag: string) => [
            MEMORY_INDEX_START_MARKER,
            `MODERN_${tag}`,
            MEMORY_INDEX_END_MARKER,
            `GAP_${tag}`,
            '## Persistent Memory Index',
            `LEGACY_END_${tag}`
          ],
          secrets: (tag: string) => [`MODERN_${tag}`, `GAP_${tag}`, `LEGACY_END_${tag}`]
        }
      ];

      for (const prefix of prefixes) {
        for (const shape of badShapes) {
          const tag = `${prefix.name}_${shape.name}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
          const doc = [...prefix.lines, ...shape.lines(tag), ''].join('\n');
          const lines = doc.split(/\r?\n/);
          const analysis = analyzeMemoryProjection(lines);
          expect(
            analysis.kind === 'malformed_or_duplicate' || analysis.kind === 'ambiguous_legacy',
            `${tag} classified as ${analysis.kind}`
          ).toBe(true);
          expect(analysis.omitSpans, `${tag} must collapse ambiguous spans into 1 contiguous envelope`).toHaveLength(1);

          const sanitized = sanitizeMemoryLogProjection(doc);
          expect(sanitized).toContain(MEMORY_LOG_OMITTED_NOTICE);
          expect(sanitized).toContain('hypersabmemory://context-block');
          if (shape.name === 'stray-end-then-modern') {
            expect(analysis.omitSpans[0].start).toBe(0);
          } else if (prefix.sentinel) {
            expect(sanitized).toContain(prefix.sentinel);
          }
          for (const secret of shape.secrets(tag)) {
            expect(sanitized, `${tag} leaked ${secret}`).not.toContain(secret);
          }

          const ws = tmpDir(`hm-r9-mat-${shape.name}-`);
          const mdPath = path.join(ws, 'Memory.md');
          const origBytes = Buffer.from(doc, 'utf-8');
          fs.writeFileSync(mdPath, origBytes);
          const eng = new TemporalMemoryEngine(ws);
          eng.remember('general', `MAT_LIVE_${tag}`);
          eng.syncToMemoryFile();
          expect(fs.readFileSync(mdPath).equals(origBytes)).toBe(true);
        }
      }

      // 12B. Deterministic write-side payload validation matrix (unsafe vs safe payloads across fields).
      const writePayloads: Array<{
        name: string;
        safe: boolean;
        content: string;
        structured?: { intent?: string; artifacts?: string[]; errorsAndFixes?: string; nextSteps?: string };
      }> = [
        { name: 'content-end-start', safe: false, content: `A\n${MEMORY_INDEX_END_MARKER}\nGAP_X\n${MEMORY_INDEX_START_MARKER}\nB` },
        { name: 'content-start-only', safe: false, content: `A\n${MEMORY_INDEX_START_MARKER}\nB` },
        { name: 'content-end-only', safe: false, content: `A\n${MEMORY_INDEX_END_MARKER}\nB` },
        { name: 'content-inline-end', safe: false, content: `inline ${MEMORY_INDEX_END_MARKER} text` },
        { name: 'content-cr-injected-marker', safe: false, content: `line1\r${MEMORY_INDEX_END_MARKER}\rGAP_CR` },
        { name: 'content-heading-line', safe: false, content: `line1\n## Persistent Memory Index\nfake row` },
        { name: 'content-unclosed-backtick', safe: false, content: 'line1\n```ts\nunclosed' },
        { name: 'content-unclosed-tilde', safe: false, content: 'line1\n~~~bash\nunclosed' },
        { name: 'intent-marker', safe: false, content: 'safe body', structured: { intent: `ok\n${MEMORY_INDEX_END_MARKER}` } },
        { name: 'artifact-marker', safe: false, content: 'safe body', structured: { artifacts: [`a.ts`, MEMORY_INDEX_START_MARKER] } },
        { name: 'fix-marker', safe: false, content: 'safe body', structured: { errorsAndFixes: `fix\n${MEMORY_INDEX_END_MARKER}` } },
        { name: 'next-heading', safe: false, content: 'safe body', structured: { nextSteps: `step\n## Persistent Memory Index` } },
        { name: 'safe-multiline', safe: true, content: 'SAFE_LINE_1\nSAFE_LINE_2\nSAFE_LINE_3', structured: { intent: 'safe intent', nextSteps: 'safe next' } },
        { name: 'safe-closed-fence', safe: true, content: 'SAFE_CODE:\n```ts\nconst safe = 1;\n```\nDONE' }
      ];

      for (const wp of writePayloads) {
        const ws = tmpDir(`hm-r9-wp-${wp.name}-`);
        const mdPath = path.join(ws, 'Memory.md');
        const initText = '# Base Header\nPreserve me.\n';
        const initBytes = Buffer.from(initText, 'utf-8');
        fs.writeFileSync(mdPath, initBytes);

        const engine = new TemporalMemoryEngine(ws);
        const rec = engine.remember('decision', wp.content, [], wp.structured);
        expect(engine.getContextBlock()).toContain(wp.content.split(/\r?\n|\r/)[0]);

        // R10 retires generated Memory.md writes regardless of payload shape: bytes never change.
        const diskNow = fs.readFileSync(mdPath);
        expect(diskNow.equals(initBytes), `${wp.name} must not mutate Memory.md`).toBe(true);

        engine.forget(rec.id);
        engine.syncToMemoryFile();
        expect(fs.readFileSync(mdPath).equals(initBytes)).toBe(true);
        expect(engine.getContextBlock()).not.toContain(wp.content.split(/\r?\n|\r/)[0]);
      }

      // 12C. Pre-existing single_bounded legacy Memory.md fixtures remain safely sanitized on read.
      const legacySafeMd = [
        '# Base Header',
        'Preserve me.',
        '',
        MEMORY_INDEX_START_MARKER,
        '## Persistent Memory Index',
        '- **[DECISION]** (09:00:00 AM) [active]: SAFE_LEGACY_LINE',
        MEMORY_INDEX_END_MARKER,
        ''
      ].join('\n');
      expect(analyzeMemoryProjection(legacySafeMd.split(/\r?\n/)).kind).toBe('single_bounded');
      expect(sanitizeMemoryLogProjection(legacySafeMd)).not.toContain('SAFE_LEGACY_LINE');
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Skipping Memory.md projection sync'));
    },
    30_000
  );

  it(
    'R10 (13): retires automatic Memory.md projections, preserves authored/legacy bytes, enforces canonical safe source identity across aliases/surfaces, and keeps Dashboard & CLI authoritative',
    async () => {
      // 1. Clean workspace without Memory.md: remember, forget, supersede, syncToMemoryFile, and runGenesisRitual NEVER create Memory.md.
      const cleanWs = tmpDir('hm-r10-clean-no-md-');
      const cleanMemoryPath = path.join(cleanWs, 'Memory.md');
      const cleanEngine = new TemporalMemoryEngine(cleanWs);
      const cleanRec = cleanEngine.remember('decision', 'R10_CLEAN_ACTIVE_CANARY');
      cleanEngine.syncToMemoryFile();
      expect(fs.existsSync(cleanMemoryPath)).toBe(false);
      const cleanSetup = await new OneShotSetupEngine(cleanWs).executeSetup({ checkpoint: false, mcpOnly: true });
      expect(cleanSetup.success).toBe(true);
      expect(fs.existsSync(cleanMemoryPath)).toBe(false);
      cleanEngine.forget(cleanRec.id);
      expect(fs.existsSync(cleanMemoryPath)).toBe(false);

      // 2. Existing Memory.md with legacy bounded index & forgotten secret stays 100% byte-for-byte untouched across mutations & setup.
      const ws = tmpDir('hm-r10-auth-ws-');
      const outsideDir = tmpDir('hm-r10-outside-');
      const outsideSecret = 'R10_OUTSIDE_WORKSPACE_SECRET_DO_NOT_LEAK';
      const outsideFile = path.join(outsideDir, 'outside.md');
      fs.writeFileSync(outsideFile, `# Outside\n${outsideSecret}\n`, 'utf-8');

      const memoryMdPath = path.join(ws, 'Memory.md');
      const legacyForgottenSecret = 'R10_LEGACY_FORGOTTEN_SECRET_CANARY';
      const authoredNote = 'R10_AUTHORED_NOTE_PRESERVED';
      const legacyMemoryBytes = Buffer.from(
        [
          '# Authored Memory Log',
          authoredNote,
          '',
          MEMORY_INDEX_START_MARKER,
          '## Persistent Memory Index',
          `- **[DECISION]** (08:30:00 AM) [active]: ${legacyForgottenSecret}`,
          MEMORY_INDEX_END_MARKER,
          ''
        ].join('\n'),
        'utf-8'
      );
      const legacySha256 = sha256Hex(legacyMemoryBytes);
      fs.writeFileSync(memoryMdPath, legacyMemoryBytes);

      // Copied legacy projection under another filename and ordinary unrelated Markdown doc.
      fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
      fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
      fs.mkdirSync(path.join(ws, 'aliases'), { recursive: true });
      const copiedLegacyRel = 'docs/copied-memory.md';
      fs.writeFileSync(path.join(ws, copiedLegacyRel), legacyMemoryBytes);

      const designSentinel = 'R10_ORDINARY_DESIGN_SENTINEL';
      const designDoc = [
        '# System Design Notes',
        '',
        'Decision: Follow ordinary Markdown guidance.',
        `Detail token: ${designSentinel}`,
        '',
        '```ts',
        'export const ordinaryMarkdownWorks = true;',
        '```',
        ''
      ].join('\n');
      fs.writeFileSync(path.join(ws, 'docs', 'design.md'), designDoc, 'utf-8');

      // Mutate authoritative memory: active, forgotten, and superseded records.
      const eng = new TemporalMemoryEngine(ws);
      const liveForgottenSecret = 'R10_LIVE_FORGOTTEN_SECRET_9911';
      const activeDecision = 'R10_ACTIVE_AUTHORITATIVE_DECISION_7733';
      const supPrefix = 'R10_SUP_SHARED_PREFIX_48_CHARS_0123456789_ABCDEFGHIJ';
      const liveForgottenRec = eng.remember('decision', liveForgottenSecret);
      const oldV1Rec = eng.remember('architecture', `${supPrefix}: OLD_V1_TAIL`);
      eng.supersedeDecision(oldV1Rec.id, {
        category: 'architecture',
        content: `${supPrefix}: NEW_V2_TAIL`
      });
      eng.remember('decision', `${activeDecision} design guideline ${designSentinel}`, [], {
        artifacts: ['docs/design.md', 'Memory.md']
      });
      eng.forget(liveForgottenRec.id);
      eng.syncToMemoryFile();
      const wsSetup = await new OneShotSetupEngine(ws).executeSetup({ checkpoint: false, mcpOnly: true });
      expect(wsSetup.success).toBe(true);

      const diskAfterMutations = fs.readFileSync(memoryMdPath);
      expect(diskAfterMutations.equals(legacyMemoryBytes)).toBe(true);
      expect(sha256Hex(diskAfterMutations)).toBe(legacySha256);

      // 3. Direct path, relative aliases, case variant, copied legacy doc, ordinary doc, and escaping rejects via safe reader.
      const sourceRefsToWithhold: Array<{ label: string; ref: string; allowAbsolute?: boolean; expectProtected?: boolean }> = [
        { label: 'direct', ref: 'Memory.md', expectProtected: true },
        { label: 'dot-slash', ref: './Memory.md', expectProtected: true },
        { label: 'dotdot-unwind', ref: 'sub/../Memory.md', expectProtected: true },
        { label: 'absolute-root', ref: memoryMdPath, allowAbsolute: true, expectProtected: true },
        { label: 'copied-legacy', ref: copiedLegacyRel, expectProtected: false }
      ];
      if (process.platform === 'win32') {
        sourceRefsToWithhold.push({ label: 'case-variant', ref: 'memory.md', expectProtected: true });
      }

      // Probe optional filesystem aliases (directory junction, hard link, file symlink, escaping junction).
      const optionalAliasRefs: Array<{ label: string; ref: string }> = [];
      const junctionDir = path.join(ws, 'junc-self');
      try {
        fs.symlinkSync(ws, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
        optionalAliasRefs.push({ label: 'junction-alias', ref: 'junc-self/Memory.md' });
      } catch {
        // Skip junction alias probe if host blocks creating directory junctions/symlinks in this environment.
      }

      const hardLinkRel = 'aliases/hl-memory.md';
      try {
        fs.linkSync(memoryMdPath, path.join(ws, hardLinkRel));
        optionalAliasRefs.push({ label: 'hardlink-alias', ref: hardLinkRel });
      } catch {
        // Skip hard-link probe if filesystem blocks linkSync.
      }

      const fileSymlinkRel = 'aliases/sym-memory.md';
      try {
        fs.symlinkSync(memoryMdPath, path.join(ws, fileSymlinkRel), 'file');
        optionalAliasRefs.push({ label: 'file-symlink-alias', ref: fileSymlinkRel });
      } catch {
        // Unprivileged Windows without Developer Mode may return EPERM; tested & reported separately when supported.
      }

      const escapingJunctionDir = path.join(ws, 'junc-escape');
      let createdEscapingJunction = false;
      try {
        fs.symlinkSync(outsideDir, escapingJunctionDir, process.platform === 'win32' ? 'junction' : 'dir');
        createdEscapingJunction = true;
      } catch {
        // Host blocked creating escaping junction inside sandbox.
      }

      for (const alias of optionalAliasRefs) {
        expect(isProtectedMemoryFilePath(ws, alias.ref), `${alias.label} must resolve to protected Memory.md`).toBe(true);
        sourceRefsToWithhold.push({ label: alias.label, ref: alias.ref, expectProtected: true });
      }

      for (const item of sourceRefsToWithhold) {
        const res = readSafeWorkspaceSource(ws, item.ref, { allowAbsolute: item.allowAbsolute });
        expect(res.status, `${item.label} should read safely`).toBe('ok');
        if (res.status === 'ok') {
          expect(res.safeText).toContain(authoredNote);
          expect(res.safeText).not.toContain(legacyForgottenSecret);
          if (item.expectProtected !== undefined) {
            expect(res.isProtectedMemoryFile).toBe(item.expectProtected);
          }
        }
      }

      // Ordinary Markdown remains verbatim & unprotected.
      expect(isProtectedMemoryFilePath(ws, 'docs/design.md')).toBe(false);
      const ordinaryRes = readSafeWorkspaceSource(ws, 'docs/design.md');
      expect(ordinaryRes.status).toBe('ok');
      if (ordinaryRes.status === 'ok') {
        expect(ordinaryRes.isProtectedMemoryFile).toBe(false);
        expect(ordinaryRes.safeText).toBe(designDoc);
      }

      // Escaping paths are rejected without opening outside secrets.
      expect(readSafeWorkspaceSource(ws, '../outside.md').status).toBe('rejected');
      expect(readSafeWorkspaceSource(ws, outsideFile, { allowAbsolute: true }).status).toBe('rejected');
      if (createdEscapingJunction) {
        const escRes = readSafeWorkspaceSource(ws, 'junc-escape/outside.md');
        expect(escRes.status).toBe('rejected');
      }

      // 4. Verify all MCP retrieval, evidence, task-context, and grounded-query surfaces withhold legacy/forgotten secrets across all aliases.
      const mcp = new HyperSABMemoryMcpServer(ws);
      const client = new Client({ name: 'r10-mcp-client', version: '0.0.0' });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcp.connect(sTransport), client.connect(cTransport)]);
      try {
        const memLogRes = (await client.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
        expect(memLogRes).toContain(MEMORY_LOG_OMITTED_NOTICE);
        expect(memLogRes).toContain('hypersabmemory://context-block');
        expect(memLogRes).toContain(authoredNote);
        expect(memLogRes).not.toContain(legacyForgottenSecret);

        const authoredOnlyWs = tmpDir('hm-r10-authored-only-log-');
        fs.writeFileSync(path.join(authoredOnlyWs, 'Memory.md'), '# Notes\nOnly authored prose.\n', 'utf-8');
        const aMcp = new HyperSABMemoryMcpServer(authoredOnlyWs);
        const aClient = new Client({ name: 'r10-authored-client', version: '0.0.0' });
        const [acTransport, asTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([aMcp.connect(asTransport), aClient.connect(acTransport)]);
        try {
          const authoredLog = (await aClient.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
          expect(authoredLog).toContain(MEMORY_LOG_HISTORICAL_NOTICE);
          expect(authoredLog).toContain('Only authored prose.');
        } finally {
          await aClient.close();
        }

        const ctxBlockRes = (await client.readResource({ uri: 'hypersabmemory://context-block' })).contents[0].text as string;
        expect(ctxBlockRes).toContain(activeDecision);
        expect(ctxBlockRes).toContain('NEW_V2_TAIL');
        expect(ctxBlockRes).not.toContain(liveForgottenSecret);
        expect(ctxBlockRes).not.toContain('OLD_V1_TAIL');
        expect(ctxBlockRes).not.toContain(legacyForgottenSecret);

        for (const item of sourceRefsToWithhold) {
          const getCtxText = ((await client.callTool({
            name: 'hypersabmemory_get_context',
            arguments: { activeFile: item.ref }
          })).content as Array<{ text?: string }>)[0]?.text ?? '';
          expect(getCtxText, `get_context(${item.label}) leaked legacy secret`).not.toContain(legacyForgottenSecret);
          expect(getCtxText, `get_context(${item.label}) leaked forgotten secret`).not.toContain(liveForgottenSecret);
          expect(getCtxText).toContain(activeDecision);
        }

        const ordinaryCtxText = ((await client.callTool({
          name: 'hypersabmemory_get_context',
          arguments: { activeFile: 'docs/design.md' }
        })).content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(ordinaryCtxText).toContain(designSentinel);

        const taskSourceRefs = [
          'Memory.md',
          './Memory.md',
          'sub/../Memory.md',
          copiedLegacyRel,
          'docs/design.md',
          ...optionalAliasRefs.map((a) => a.ref)
        ];
        const taskCreated = await client.callTool({
          name: 'hypersabmemory_task_create',
          arguments: {
            goal: 'Verify R10 alias withholding and ordinary doc retention',
            acceptanceCriteria: ['All Memory.md aliases omit stale generated secrets while design.md stays retrievable'],
            sourceRefs: taskSourceRefs
          }
        });
        const taskId = JSON.parse(((taskCreated.content as Array<{ text?: string }>)?.[0]?.text ?? '{}')).taskId as string;
        expect(taskId).toBeTruthy();

        const taskCtx = ((await client.callTool({
          name: 'hypersabmemory_task_context',
          arguments: { taskId, compact: false }
        })).content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(taskCtx).not.toContain(legacyForgottenSecret);
        expect(taskCtx).not.toContain(liveForgottenSecret);
        expect(taskCtx).toContain(designSentinel);
        expect(taskCtx).toContain(activeDecision);

        const taskGroundedLegacy = JSON.parse(
          ((await client.callTool({
            name: 'hypersabmemory_task_grounded_query',
            arguments: { taskId, query: `Does Memory.md or copied-memory.md mention ${legacyForgottenSecret}?` }
          })).content as Array<{ text?: string }>)[0]?.text ?? '{}'
        ) as { status?: string; evidence?: unknown[] };
        expect(taskGroundedLegacy.status).not.toBe('SUPPORTED');
        expect(taskGroundedLegacy.evidence ?? []).toEqual([]);

        const taskGroundedDesign = JSON.parse(
          ((await client.callTool({
            name: 'hypersabmemory_task_grounded_query',
            arguments: { taskId, query: `Does \`docs/design.md\` contain \`${designSentinel}\`?` }
          })).content as Array<{ text?: string }>)[0]?.text ?? '{}'
        ) as { status?: string; evidence?: unknown[] };
        expect(taskGroundedDesign.status).toBe('SUPPORTED');
        expect(JSON.stringify(taskGroundedDesign.evidence ?? [])).toContain(designSentinel);

        const qEvLegacy = ((await client.callTool({
          name: 'hypersabmemory_query_evidence',
          arguments: { query: legacyForgottenSecret }
        })).content as Array<{ text?: string }>)[0]?.text ?? '';
        const qEvLegacyPayload = JSON.parse(qEvLegacy) as {
          records?: unknown[];
          evidence?: unknown[];
          claims?: unknown[];
          assertions?: unknown[];
        };
        expect(qEvLegacyPayload.evidence ?? []).toEqual([]);
        expect(
          JSON.stringify({
            records: qEvLegacyPayload.records,
            evidence: qEvLegacyPayload.evidence,
            claims: qEvLegacyPayload.claims,
            assertions: qEvLegacyPayload.assertions
          })
        ).not.toContain(legacyForgottenSecret);

        const qEvDesign = ((await client.callTool({
          name: 'hypersabmemory_query_evidence',
          arguments: { query: `design.md ${designSentinel}` }
        })).content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(qEvDesign).toContain(designSentinel);

        const badTask = await client.callTool({
          name: 'hypersabmemory_task_create',
          arguments: {
            goal: 'Reject escaping sourceRef',
            acceptanceCriteria: ['Must reject'],
            sourceRefs: ['../outside.md']
          }
        });
        expect(badTask.isError).toBe(true);
      } finally {
        await client.close();
      }

      // Escaping Memory.md symlink/junction must make memory-log fail closed with MEMORY_LOG_UNSAFE_NOTICE.
      const unsafeWs = tmpDir('hm-r10-unsafe-memlog-');
      let createdUnsafeRootLink = false;
      try {
        fs.symlinkSync(outsideFile, path.join(unsafeWs, 'Memory.md'), 'file');
        createdUnsafeRootLink = true;
      } catch {
        // Host may block unprivileged file symlinks.
      }
      if (createdUnsafeRootLink) {
        const uMcp = new HyperSABMemoryMcpServer(unsafeWs);
        const uClient = new Client({ name: 'r10-unsafe-memlog-client', version: '0.0.0' });
        const [ucTransport, usTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([uMcp.connect(usTransport), uClient.connect(ucTransport)]);
        try {
          const unsafeLog = (await uClient.readResource({ uri: 'hypersabmemory://memory-log' })).contents[0].text as string;
          expect(unsafeLog).toBe(MEMORY_LOG_UNSAFE_NOTICE);
          expect(unsafeLog).not.toContain(outsideSecret);
        } finally {
          await uClient.close();
        }
      }

      // 5. Dashboard endpoints serve authoritative memory only and never mutate Memory.md.
      const dashboard = new DashboardServer(0, ws);
      const dashPort = await dashboard.start();
      const getJson = (urlPath: string): Promise<string> =>
        new Promise((resolve, reject) => {
          http.get(`http://127.0.0.1:${dashPort}${urlPath}`, { agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => resolve(body));
          }).on('error', reject);
        });
      try {
        const statusJson = await getJson('/api/status');
        const searchJson = await getJson(`/api/search?q=${encodeURIComponent('R10_')}`);
        const ctxJson = await getJson('/api/context');
        for (const body of [statusJson, searchJson, ctxJson]) {
          expect(body).not.toContain(liveForgottenSecret);
          expect(body).not.toContain(legacyForgottenSecret);
          expect(body).not.toContain('OLD_V1_TAIL');
        }
        expect(statusJson).toContain(activeDecision);
        expect(searchJson).toContain(activeDecision);
        expect(ctxJson).toContain(activeDecision);
      } finally {
        dashboard.stop();
      }
      expect(fs.readFileSync(memoryMdPath).equals(legacyMemoryBytes)).toBe(true);

      // 6. Built CLI workflow reflects authoritative mutations without touching Memory.md.
      if (fs.existsSync(LOCAL_CLI)) {
        const cliRemember = await execFileAsync(
          process.execPath,
          [LOCAL_CLI, 'remember', '-c', 'decision', 'R10_CLI_ACTIVE_CANARY'],
          { cwd: ws, windowsHide: true }
        );
        expect(cliRemember.stdout).toContain('R10_CLI_ACTIVE_CANARY');
        const cliId = cliRemember.stdout.match(/Saved memory \[([^\]]+)\]/)?.[1];
        expect(cliId).toBeTruthy();

        const cliList = await execFileAsync(
          process.execPath,
          [LOCAL_CLI, 'list', '-q', 'R10_CLI_ACTIVE_CANARY'],
          { cwd: ws, windowsHide: true }
        );
        expect(cliList.stdout).toContain('R10_CLI_ACTIVE_CANARY');
        expect(cliList.stdout).not.toContain(liveForgottenSecret);
        expect(cliList.stdout).not.toContain(legacyForgottenSecret);

        const cliStatus = await execFileAsync(
          process.execPath,
          [LOCAL_CLI, 'status'],
          { cwd: ws, windowsHide: true }
        );
        expect(cliStatus.stdout).not.toContain(liveForgottenSecret);

        await execFileAsync(
          process.execPath,
          [LOCAL_CLI, 'forget', cliId!],
          { cwd: ws, windowsHide: true }
        );
        const cliListAfterForget = await execFileAsync(
          process.execPath,
          [LOCAL_CLI, 'list', '-q', 'R10_CLI_ACTIVE_CANARY'],
          { cwd: ws, windowsHide: true }
        );
        expect(cliListAfterForget.stdout).not.toContain('R10_CLI_ACTIVE_CANARY');
        expect(fs.readFileSync(memoryMdPath).equals(legacyMemoryBytes)).toBe(true);
      }
    },
    30_000
  );
});
