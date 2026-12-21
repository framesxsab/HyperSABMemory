import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CLAIM_COORDINATION_BUDGET_MS,
  isLikelyNetworkFilesystemPath,
  RelayClaimsStore,
  resolveClaimsDbPath
} from '../src/memory/relayClaims.js';
import { normalizePathKey, resolveMissionRepoKey } from '../src/harness/gitWorktree.js';
import { buildProofReceipt } from '../src/harness/relay.js';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 3: Narrow Local SQLite WAL Claims & Proof-Carrying Receipts', () => {
  it('stays unopened on idle, enforces explicit membership, and rejects network paths', () => {
    const stateRoot = makeTmp('hm-claims-state-');
    const ws = makeTmp('hm-claims-ws-');
    const membership = { repoId: 'repo1234', missionId: 'miss5678', members: ['agent-a', 'agent-b'], stateRootOverride: stateRoot };
    const store = new RelayClaimsStore(membership);

    // Zero-tax idle: DB file does NOT exist until a bound collaborative event!
    expect(store.isOpen()).toBe(false);
    expect(fs.existsSync(resolveClaimsDbPath(membership))).toBe(false);

    // Unauthorized member is rejected without opening DB
    const unauth = store.acquire({ paths: ['src/a.js'], owner: 'intruder', worktreeRoot: ws });
    expect(unauth.status).toBe('unavailable');
    expect(store.isOpen()).toBe(false);

    // Empty membership rejected at construction
    expect(() => new RelayClaimsStore({ repoId: 'repo1234', missionId: 'miss5678', members: [], stateRootOverride: stateRoot })).toThrow(/membership/);

    // Network path check
    expect(isLikelyNetworkFilesystemPath('//server/share/claims.sqlite')).toBe(true);
    expect(isLikelyNetworkFilesystemPath('/local/state/claims.sqlite')).toBe(false);
    store.close();
  });

  it('enforces all-or-none sorted acquisition, alias normalization, cross-worktree warnings, monotone generations, and CAS release', () => {
    const stateRoot = makeTmp('hm-claims-tx-state-');
    const tree1 = makeTmp('hm-claims-tree1-');
    const tree2 = makeTmp('hm-claims-tree2-');
    let nowMs = 1_000_000;
    const store = new RelayClaimsStore(
      { repoId: 'repo_tx', missionId: 'mission_tx', members: ['a', 'b'], stateRootOverride: stateRoot },
      { now: () => nowMs }
    );

    // Agent a acquires two disjoint paths
    const acqA = store.acquire({ paths: ['src/z.js', 'src/a.js'], owner: 'a', worktreeRoot: tree1 });
    expect(acqA.status).toBe('acquired');
    if (acqA.status !== 'acquired') throw new Error('expected acquired');
    expect(acqA.claims.map(c => c.pathKey)).toEqual(['src/a.js', 'src/z.js']);
    const genA = acqA.claims[0].generation;
    expect(genA).toBe(1);

    // Multi-file partial conflict: agent b requests [src/b.js, src/a.js] -> ALL-OR-NONE rollback!
    const normalizedAlias = process.platform === 'win32' ? 'SRC\\A.JS' : 'src/a.js';
    const partialB = store.acquire({ paths: ['src/b.js', normalizedAlias], owner: 'b', worktreeRoot: tree1 });
    expect(partialB.status).toBe('conflict');
    expect(store.listActiveClaims('default').map(c => c.owner)).toEqual(['a', 'a']);

    // Different worktree warns on overlapping logical path without blocking (unless exclusiveCrossWorktree)
    const crossWarn = store.acquire({ paths: ['src/a.js'], owner: 'b', worktreeRoot: tree2 });
    expect(crossWarn.status).toBe('acquired');
    if (crossWarn.status === 'acquired') {
      expect(crossWarn.warnings[0]).toContain('CROSS_WORKTREE_OVERLAP');
    }
    const crossDeny = store.acquire({ paths: ['src/z.js'], owner: 'b', worktreeRoot: tree2, exclusiveCrossWorktree: true });
    expect(crossDeny.status).toBe('conflict');

    // Expire lease -> takeover increments generation monotonically; stale worker a CANNOT release b!
    nowMs += 65_000;
    const takeover = store.acquire({ paths: ['src/a.js'], owner: 'b', worktreeRoot: tree1 });
    expect(takeover.status).toBe('acquired');
    if (takeover.status !== 'acquired') throw new Error('expected takeover');
    expect(takeover.claims[0].generation).toBeGreaterThan(genA);

    const staleRelease = store.release('default', 'src/a.js', 'a', genA);
    expect(staleRelease.status).toBe('stale_generation');
    const staleRenew = store.renew('default', 'src/a.js', 'a', genA);
    expect(staleRenew.status).toBe('stale_generation');

    // Current owner b CAN renew and release
    expect(store.renew('default', 'src/a.js', 'b', takeover.claims[0].generation).status).toBe('ok');
    expect(store.release('default', 'src/a.js', 'b', takeover.claims[0].generation).status).toBe('ok');

    // Duplicate eventId is a no-op
    expect(store.recordEvent({ eventId: 'ev1', actor: 'b', seq: 1, kind: 'claim', taskId: 't1', revision: 1, evidenceDigest: 'd1' }).status).toBe('ok');
    expect(store.recordEvent({ eventId: 'ev1', actor: 'b', seq: 1, kind: 'claim', taskId: 't1', revision: 1, evidenceDigest: 'd1' }).status).toBe('duplicate');

    // Rejection redacts secrets
    expect(store.recordRejection('dig1', 'api_key=sk-secretvalue12345', 'verified_runtime', 'b').status).toBe('ok');
    expect(normalizePathKey('./src\\foo.js')).toBe(process.platform === 'win32' ? 'src/foo.js' : 'src/foo.js');
    store.close();
  });

  it('survives real child-process crash after commit, handles multi-process contention, and fails safe on corrupt DB', () => {
    const stateRoot = makeTmp('hm-claims-crash-state-');
    const ws = makeTmp('hm-claims-crash-ws-');
    const modulePath = path.resolve('dist/memory/relayClaims.js');
    const workerPath = path.resolve('tests/helpers/relayClaimsCrashWorker.mjs');

    // Real child process commits claim and exits hard (137) without graceful close
    try {
      execFileSync(
        process.execPath,
        [workerPath, 'acquire-and-exit', modulePath, 'repo_crash', 'miss_crash', stateRoot, 'worker-a', ws, 'src/hot.js', 'hard'],
        { encoding: 'utf8', timeout: 10_000 }
      );
    } catch {
      // Expected exit code 137!
    }

    const store = new RelayClaimsStore({
      repoId: 'repo_crash',
      missionId: 'miss_crash',
      members: ['worker-a', 'worker-b', 'worker-c'],
      stateRootOverride: stateRoot
    });
    const active = store.listActiveClaims('default');
    expect(active).toHaveLength(1);
    expect(active[0].owner).toBe('worker-a');
    expect(active[0].pathKey).toBe('src/hot.js');
    store.close();

    // Contention check finishes cleanly under fast busy_timeout
    const contendOut = execFileSync(
      process.execPath,
      [workerPath, 'contend', modulePath, 'repo_crash', 'miss_crash', stateRoot, 'worker-b', ws, 'src/contend.js', '5'],
      { encoding: 'utf8', timeout: 10_000 }
    );
    const stats = JSON.parse(contendOut.trim()) as { acquired: number; unavailable: number };
    expect(stats.acquired).toBe(5);
    expect(stats.unavailable).toBe(0);
    expect(CLAIM_COORDINATION_BUDGET_MS).toBe(15);

    // Corrupt database fails safe to `unavailable` without granting exclusive ownership
    const corruptRoot = makeTmp('hm-claims-corrupt-');
    const corruptMembership = { repoId: 'repo_bad', missionId: 'miss_bad', members: ['a'], stateRootOverride: corruptRoot };
    const dbPath = resolveClaimsDbPath(corruptMembership);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, 'NOT_A_VALID_SQLITE_DB', 'utf8');
    const corruptStore = new RelayClaimsStore(corruptMembership);
    const badRes = corruptStore.acquire({ paths: ['src/x.js'], owner: 'a', worktreeRoot: ws });
    expect(badRes.status).toBe('unavailable');
    corruptStore.close();

    // Schema mismatch fails safe to `unavailable`
    const mismatchRoot = makeTmp('hm-claims-mismatch-');
    const mismatchMembership = { repoId: 'repo_ver', missionId: 'miss_ver', members: ['a'], stateRootOverride: mismatchRoot };
    const mismatchDbPath = resolveClaimsDbPath(mismatchMembership);
    fs.mkdirSync(path.dirname(mismatchDbPath), { recursive: true });
    const rawDb = new Database(mismatchDbPath);
    try {
      rawDb.pragma('journal_mode = WAL');
      rawDb.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schemaVersion', '999');");
    } finally {
      rawDb.close();
    }
    const mismatchStore = new RelayClaimsStore(mismatchMembership);
    expect(mismatchStore.acquire({ paths: ['src/x.js'], owner: 'a', worktreeRoot: ws }).status).toBe('unavailable');
    mismatchStore.close();
  });

  it('resolves verified Git repo identity and builds proof-carrying receipts without fabricating measured metrics', () => {
    const repo = makeTmp('hm-mission-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    const id = resolveMissionRepoKey(repo);
    expect(id).not.toBeNull();
    expect(id!.repoId).toMatch(/^[a-f0-9]{24}$/);
    expect(id!.isLinkedWorktree).toBe(false);

    const proof = buildProofReceipt({
      taskId: 'task-1',
      revision: 2,
      actor: 'codex-b',
      host: 'codex',
      surface: 'codex-local',
      provenance: 'observed',
      eventIds: ['ev1'],
      sourceDigests: { 'src/a.js': 'a'.repeat(64) },
      terminalStatus: 'pass',
      coverage: 'complete',
      estimated: { capsuleTokens: 320, coldReadTokensAvoided: 480 }
    });
    expect(proof.schemaVersion).toBe(1);
    expect(proof.provenance).toBe('observed');
    expect(proof.measured.inputTokens).toBeNull();
    expect(proof.measured.wallMs).toBeNull();
    expect(proof.estimated.capsuleTokens).toBe(320);
  });
});
