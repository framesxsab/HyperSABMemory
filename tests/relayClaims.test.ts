import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CLAIM_COORDINATION_BUDGET_MS,
  ClaimsUnavailableError,
  enrollVerifiedMission,
  isLikelyNetworkFilesystemPath,
  isSqliteVersionSupported,
  RelayClaimsStore,
  resolveClaimsDbPath
} from '../src/memory/relayClaims.js';
import { normalizePathKey, resolveMissionRepoKey, resolvePhysicalTargetKey } from '../src/harness/gitWorktree.js';
import { appendPersistedTaskTrace, buildProofReceipt } from '../src/harness/relay.js';
import { DashboardServer } from '../src/server/dashboardServer.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function waitForLine(child: ReturnType<typeof spawn>, expected: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for "${expected}", got "${buf}"`)), 8000);
    child.stdout?.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.includes(expected)) {
        clearTimeout(timer);
        resolve(buf);
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      if (!buf.includes(expected)) {
        clearTimeout(timer);
        reject(new Error(`Worker exited (${String(code)}) before "${expected}": ${buf}`));
      }
    });
  });
}

function waitForExit(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 3: Hardened Local SQLite WAL Claims & Real Trace History (P5, P10)', () => {
  it('stays unopened on idle, enforces membership, SQLite >=3.51.3 guard, physical realpaths, and verified mission enrollment', () => {
    const stateRoot = makeTmp('hm-claims-state-');
    const ws = makeTmp('hm-claims-ws-');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'export const a = 1;\n');
    const membership = { repoId: 'repo1234', missionId: 'miss5678', members: ['agent-a', 'agent-b'], stateRootOverride: stateRoot };
    const store = new RelayClaimsStore(membership);
    try {
      expect(store.isOpen()).toBe(false);
      expect(fs.existsSync(resolveClaimsDbPath(membership))).toBe(false);
      expect(store.acquire({ paths: ['src/a.js'], owner: 'intruder', worktreeRoot: ws }).status).toBe('unavailable');
      expect(store.isOpen()).toBe(false);
      expect(() => new RelayClaimsStore({ repoId: 'repo1234', missionId: 'miss5678', members: [], stateRootOverride: stateRoot })).toThrow(/membership/);

      // SQLite WAL version guard
      expect(isSqliteVersionSupported('3.51.2')).toBe(false);
      expect(isSqliteVersionSupported('3.51.3')).toBe(true);
      expect(isSqliteVersionSupported('3.53.0')).toBe(true);

      // Physical path resolution rejects escaping paths and handles non-existent new files via nearest ancestor
      expect(resolvePhysicalTargetKey(ws, '../escape.js').ok).toBe(false);
      const newFile = resolvePhysicalTargetKey(ws, 'src/brand-new/file.js');
      expect(newFile.ok).toBe(true);
      if (newFile.ok) expect(newFile.canonicalPathKey).toContain('brand-new/file.js');

      // Verified mission enrollment rejects state roots inside the repo worktree
      execFileSync('git', ['init', '-b', 'main'], { cwd: ws, stdio: 'ignore' });
      const enrolled = enrollVerifiedMission(ws, 'mission-ok', ['agent-a'], stateRoot);
      expect(enrolled).not.toBeNull();
      expect(() => enrollVerifiedMission(ws, 'mission-bad', ['agent-a'], path.join(ws, 'inside-state'))).toThrow(/outside/);

      expect(isLikelyNetworkFilesystemPath('//server/share/claims.sqlite')).toBe(true);
      expect(isLikelyNetworkFilesystemPath('/local/state/claims.sqlite')).toBe(false);
    } finally {
      store.close();
    }
  });

  it('P5 regression: preserves BOTH cross-worktree owners, blocks double-grant on tree 1, enforces monotone fences, validates event/rejection schemas, and never returns [] on read error', () => {
    const stateRoot = makeTmp('hm-claims-p5-state-');
    const tree1 = makeTmp('hm-claims-tree1-');
    const tree2 = makeTmp('hm-claims-tree2-');
    fs.mkdirSync(path.join(tree1, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tree2, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tree1, 'src', 'a.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(tree1, 'src', 'z.js'), 'export const z = 1;\n');
    fs.writeFileSync(path.join(tree2, 'src', 'a.js'), 'export const a = 2;\n');

    let nowMs = 1_000_000;
    const store = new RelayClaimsStore(
      { repoId: 'repo_p5', missionId: 'mission_p5', members: ['a', 'b', 'c'], stateRootOverride: stateRoot },
      { now: () => nowMs }
    );
    try {
      expect(store.prewarm().status).toBe('ok');

      // 1. A claims src/a.js + src/z.js in tree 1.
      const acqA = store.acquire({ paths: ['src/z.js', 'src/a.js'], owner: 'a', worktreeRoot: tree1, baseSha256ByPath: { 'src/a.js': 'a'.repeat(64) } });
      expect(['acquired', 'acquired_over_budget']).toContain(acqA.status);
      if (acqA.status !== 'acquired' && acqA.status !== 'acquired_over_budget') throw new Error('expected acquired');
      if (acqA.status === 'acquired_over_budget') {
        expect(acqA.committed).toBe(true);
        expect(acqA.overBudget).toBe(true);
      }
      const genA = acqA.claims[0].generation;

      // 2. Partial conflict in tree 1 rolls back ALL paths atomically.
      const normalizedAlias = process.platform === 'win32' ? 'SRC\\A.JS' : 'src/a.js';
      const partialB = store.acquire({ paths: ['src/b.js', normalizedAlias], owner: 'b', worktreeRoot: tree1 });
      expect(partialB.status).toBe('conflict');

      // 3. B acquires src/a.js in tree 2 -> warning emitted AND BOTH A (tree 1) and B (tree 2) remain active!
      const crossB = store.acquire({ paths: ['src/a.js'], owner: 'b', worktreeRoot: tree2 });
      expect(['acquired', 'acquired_over_budget']).toContain(crossB.status);
      if (crossB.status === 'acquired' || crossB.status === 'acquired_over_budget') {
        expect(crossB.warnings[0]).toContain('CROSS_WORKTREE_OVERLAP');
        if (crossB.status === 'acquired_over_budget') {
          expect(crossB.committed).toBe(true);
          expect(crossB.overBudget).toBe(true);
        }
      }
      const afterCross = store.queryActiveClaims('default');
      expect(afterCross.status).toBe('ok');
      if (afterCross.status === 'ok') {
        const aOwners = afterCross.claims.filter((cl) => cl.pathKey === 'src/a.js').map((cl) => cl.owner).sort();
        expect(aOwners).toEqual(['a', 'b']);
        expect(afterCross.notices.length).toBeGreaterThanOrEqual(1);
      }

      // 4. C attempting to acquire src/a.js in tree 1 BEFORE expiry MUST be DENIED (no double grant!).
      const doubleC = store.acquire({ paths: ['src/a.js'], owner: 'c', worktreeRoot: tree1 });
      expect(doubleC.status).toBe('conflict');

      // 5. Exclusive cross-tree reservation is enforced symmetrically.
      expect(store.acquire({ paths: ['src/z.js'], owner: 'b', worktreeRoot: tree2, exclusiveCrossWorktree: true }).status).toBe('conflict');

      // 6. Write fence checks owner, generation, and baseSha256 preimage!
      expect(store.validateWriteFence({ worktreeRoot: tree1, path: 'src/a.js', owner: 'a', generation: genA, expectedBaseSha256: 'a'.repeat(64) }).allowed).toBe(true);
      expect(store.validateWriteFence({ worktreeRoot: tree1, path: 'src/a.js', owner: 'a', generation: genA, expectedBaseSha256: 'b'.repeat(64) }).allowed).toBe(false);
      expect(store.validateWriteFence({ worktreeRoot: tree1, path: 'src/a.js', owner: 'c', generation: genA }).allowed).toBe(false);

      // 7. Expiry + takeover increments generation; stale owner A cannot release or renew B!
      nowMs += 65_000;
      const takeover = store.acquire({ paths: ['src/a.js'], owner: 'b', worktreeRoot: tree1 });
      expect(['acquired', 'acquired_over_budget']).toContain(takeover.status);
      if (takeover.status !== 'acquired' && takeover.status !== 'acquired_over_budget') throw new Error('expected takeover');
      if (takeover.status === 'acquired_over_budget') {
        expect(takeover.committed).toBe(true);
        expect(takeover.overBudget).toBe(true);
      }
      expect(takeover.claims[0].generation).toBeGreaterThan(genA);
      expect(store.release('default', 'src/a.js', 'a', genA, { worktreeRoot: tree1 }).status).toBe('stale_generation');
      expect(store.renew('default', 'src/a.js', 'a', genA, 60_000, { worktreeRoot: tree1 }).status).toBe('stale_generation');
      expect(store.renew('default', 'src/a.js', 'b', takeover.claims[0].generation, 60_000, { worktreeRoot: tree1 }).status).toBe('ok');
      expect(store.release('default', 'src/a.js', 'b', takeover.claims[0].generation, { worktreeRoot: tree1 }).status).toBe('ok');

      // 8. Validated event & rejection schemas reject malformed digests/kinds.
      const validDigest = 'd'.repeat(64);
      expect(store.recordEvent({ eventId: 'ev1', actor: 'b', seq: 1, kind: 'claim', taskId: 't1', revision: 1, evidenceDigest: 'bad' }).status).toBe('unavailable');
      expect(store.recordEvent({ eventId: 'ev1', actor: 'b', seq: 1, kind: 'claim', taskId: 't1', revision: 1, evidenceDigest: validDigest }).status).toBe('ok');
      expect(store.recordEvent({ eventId: 'ev1', actor: 'b', seq: 1, kind: 'claim', taskId: 't1', revision: 1, evidenceDigest: validDigest }).status).toBe('duplicate');
      expect(store.recordRejection('not-a-sha', 'E_FAIL', 'verified_runtime', 'b').status).toBe('unavailable');
      expect(store.recordRejection('1'.repeat(64), 'api_key=sk-secretvalue12345', 'verified_runtime', 'b').status).toBe('ok');
      expect(normalizePathKey('./src\\foo.js')).toBe('src/foo.js');
    } finally {
      store.close();
    }

    // 9. Corrupt DB fails explicitly — listActiveClaims THROWS ClaimsUnavailableError instead of returning []!
    const corruptRoot = makeTmp('hm-claims-corrupt-');
    const corruptMembership = { repoId: 'repo_bad', missionId: 'miss_bad', members: ['a'], stateRootOverride: corruptRoot };
    const dbPath = resolveClaimsDbPath(corruptMembership);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, 'NOT_A_VALID_SQLITE_DB', 'utf8');
    const corruptStore = new RelayClaimsStore(corruptMembership);
    try {
      expect(corruptStore.acquire({ paths: ['src/x.js'], owner: 'a', worktreeRoot: tree1 }).status).toBe('unavailable');
      expect(corruptStore.queryActiveClaims().status).toBe('unavailable');
      expect(() => corruptStore.listActiveClaims()).toThrow(ClaimsUnavailableError);
    } finally {
      corruptStore.close();
    }

    // Schema mismatch also fails closed.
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
    try {
      expect(mismatchStore.acquire({ paths: ['src/x.js'], owner: 'a', worktreeRoot: tree1 }).status).toBe('unavailable');
    } finally {
      mismatchStore.close();
    }
  });

  it('survives externally controlled kills before commit, after commit, before ack, and handles genuinely simultaneous racing workers', async () => {
    const stateRoot = makeTmp('hm-claims-kill-state-');
    const ws = makeTmp('hm-claims-kill-ws-');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'hot.js'), 'export const h = 1;\n');
    const modulePath = path.resolve('dist/memory/relayClaims.js');
    const workerPath = path.resolve('tests/helpers/relayClaimsCrashWorker.mjs');

    // 1. Externally controlled kill BEFORE commit -> zero phantom claims!
    const preCommit = spawn(process.execPath, [workerPath, 'pause-before-commit', modulePath, 'repo_k1', 'miss_k1', stateRoot, 'worker-a', ws, 'src/hot.js'], { stdio: ['ignore', 'pipe', 'ignore'] });
    await waitForLine(preCommit, 'READY_BEFORE_COMMIT');
    preCommit.kill('SIGKILL');
    await waitForExit(preCommit);
    const s1 = new RelayClaimsStore({ repoId: 'repo_k1', missionId: 'miss_k1', members: ['worker-a', 'worker-b'], stateRootOverride: stateRoot });
    try {
      expect(s1.prewarm().status).toBe('ok');
      expect(s1.listActiveClaims('default')).toEqual([]);
    } finally {
      s1.close();
    }

    // 2. Externally controlled kill AFTER commit -> claim survives WAL reopen!
    const postCommit = spawn(process.execPath, [workerPath, 'commit-and-pause', modulePath, 'repo_k2', 'miss_k2', stateRoot, 'worker-a', ws, 'src/hot.js'], { stdio: ['ignore', 'pipe', 'ignore'] });
    await waitForLine(postCommit, 'COMMITTED:acquired');
    postCommit.kill('SIGKILL');
    await waitForExit(postCommit);
    const s2 = new RelayClaimsStore({ repoId: 'repo_k2', missionId: 'miss_k2', members: ['worker-a', 'worker-b'], stateRootOverride: stateRoot });
    try {
      expect(s2.prewarm().status).toBe('ok');
      const survived = s2.listActiveClaims('default');
      expect(survived).toHaveLength(1);
      expect(survived[0].owner).toBe('worker-a');
    } finally {
      s2.close();
    }

    // 3. Externally controlled kill BEFORE acknowledgement -> reopen reconciles actual owner!
    const preAck = spawn(process.execPath, [workerPath, 'commit-hold-ack', modulePath, 'repo_k3', 'miss_k3', stateRoot, 'worker-a', ws, 'src/hot.js'], { stdio: ['ignore', 'pipe', 'ignore'] });
    await waitForLine(preAck, 'PRE_ACK');
    preAck.kill('SIGKILL');
    await waitForExit(preAck);
    const s3 = new RelayClaimsStore({ repoId: 'repo_k3', missionId: 'miss_k3', members: ['worker-a', 'worker-b'], stateRootOverride: stateRoot });
    try {
      expect(s3.prewarm().status).toBe('ok');
      expect(s3.listActiveClaims('default')[0]?.owner).toBe('worker-a');
    } finally {
      s3.close();
    }

    // 4. Genuinely simultaneous competing workers via shared start-barrier file!
    const raceBarrier = path.join(ws, 'go.barrier');
    const spawnRacer = (workerOwner: string) => {
      const child = spawn(process.execPath, [workerPath, 'race-barrier', modulePath, 'repo_race', 'miss_race', stateRoot, workerOwner, ws, 'src/hot.js', raceBarrier], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout?.on('data', (c) => { out += c.toString('utf8'); });
      return new Promise<{ owner: string; status: string }>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', () => {
          try { resolve(JSON.parse(out.trim())); } catch (e) { reject(new Error(`Bad racer output for ${workerOwner}: ${out}`)); }
        });
      });
    };
    const pA = spawnRacer('worker-a');
    const pB = spawnRacer('worker-b');
    const pC = spawnRacer('worker-c');
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(raceBarrier, 'GO\n', 'utf8');
    const outcomes = await Promise.all([pA, pB, pC]);
    const winners = outcomes.filter((o) => o.status === 'acquired' || o.status === 'acquired_over_budget');
    expect(winners).toHaveLength(1);
    const sRace = new RelayClaimsStore({ repoId: 'repo_race', missionId: 'miss_race', members: ['worker-a', 'worker-b', 'worker-c'], stateRootOverride: stateRoot });
    try {
      expect(sRace.prewarm().status).toBe('ok');
      expect(sRace.listActiveClaims('default')).toHaveLength(1);
      expect(sRace.listActiveClaims('default')[0].owner).toBe(winners[0].owner);
    } finally {
      sRace.close();
    }

    expect(CLAIM_COORDINATION_BUDGET_MS).toBe(15);
  }, 20_000);

  it('P10 regression: /api/tasks/traces serves real persisted parent/outcome/ProofReceiptV1 history and reports explicit gaps when absent', async () => {
    const ws = makeTmp('hm-p10-');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'export const a = 1;\n');
    const ledger = new TaskLedger(ws);
    const task = ledger.createAndClaim({
      goal: 'Trace history truth',
      acceptanceCriteria: ['Real trace persisted'],
      sourceRefs: ['src/a.js'],
      agentId: 'codex-a'
    });
    const receipt = buildProofReceipt({
      taskId: task.id,
      revision: task.revision,
      actor: 'codex-b',
      parentActor: 'codex-a',
      host: 'codex',
      surface: 'codex-local',
      provenance: 'observed',
      eventIds: ['ev-real-1'],
      sourceDigests: { 'src/a.js': 'a'.repeat(64) },
      terminalStatus: 'pass',
      coverage: 'complete',
      estimated: { capsuleTokens: 180, coldReadTokensAvoided: 420 }
    });
    appendPersistedTaskTrace(ws, {
      schemaVersion: 1,
      taskId: task.id,
      revision: task.revision,
      actor: 'codex-b',
      parentActor: 'codex-a',
      action: 'after:check',
      outcome: 'pass',
      at: new Date().toISOString(),
      eventId: 'ev-real-1',
      proofReceipt: receipt
    });

    const server = new DashboardServer(0, ws);
    await server.start();
    try {
      const addr = (server as any).server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/tasks/traces`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        schemaVersion: number;
        historyStatus: string;
        traces: Array<{
          shortId: string;
          attempts: Array<{ actor: string; parent: string | null; outcome: string }>;
          proofReceipts: Array<{ terminalStatus: string }>;
          gaps: string[];
        }>;
      };
      expect(body.schemaVersion).toBe(2);
      expect(body.historyStatus).toBe('ok');
      expect(body.traces[0].attempts[0]).toMatchObject({ actor: 'codex-b', parent: 'codex-a', outcome: 'pass' });
      expect(body.traces[0].proofReceipts[0]?.terminalStatus).toBe('pass');
      expect(body.traces[0].gaps).toEqual([]);
    } finally {
      await server.stop();
    }

    const repo = makeTmp('hm-mission-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    const id = resolveMissionRepoKey(repo);
    expect(id).not.toBeNull();
    expect(id!.repoId).toMatch(/^[a-f0-9]{24}$/);
  }, 20_000);

  it('reports acquired_over_budget honestly when commit succeeds past 15 ms and defers without committing when budget expires before BEGIN IMMEDIATE', () => {
    const stateRoot = makeTmp('hm-claims-budget-state-');
    const ws = makeTmp('hm-claims-budget-ws-');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'export const a = 1;\n');

    // 1. Cold un-prewarmed acquire() exceeds 15 ms during DB creation: MUST either defer WITHOUT committing
    // OR return acquired_over_budget WITH committed: true (NEVER 'deferred' after committing!).
    const coldStore = new RelayClaimsStore({
      repoId: 'repo_cold_honest',
      missionId: 'miss_cold_honest',
      members: ['a'],
      stateRootOverride: stateRoot
    });
    try {
      const coldRes = coldStore.acquire({ paths: ['src/a.js'], owner: 'a', worktreeRoot: ws });
      const liveRows = coldStore.queryActiveClaims('default');
      expect(liveRows.status).toBe('ok');
      const count = liveRows.status === 'ok' ? liveRows.claims.length : -1;
      if (coldRes.status === 'deferred') {
        expect(coldRes.committed).toBe(false);
        expect(count).toBe(0);
      } else {
        expect(['acquired', 'acquired_over_budget']).toContain(coldRes.status);
        expect(count).toBe(1);
        if (coldRes.status === 'acquired_over_budget') {
          expect(coldRes.committed).toBe(true);
          expect(coldRes.overBudget).toBe(true);
        }
      }
    } finally {
      coldStore.close();
    }

    // 2. Explicit 0 ms budget defers cleanly before BEGIN IMMEDIATE with zero committed rows!
    const zeroBudgetStore = new RelayClaimsStore(
      { repoId: 'repo_zero_b', missionId: 'miss_zero_b', members: ['a'], stateRootOverride: stateRoot },
      { budgetMs: 0 }
    );
    try {
      expect(zeroBudgetStore.prewarm().status).toBe('ok');
      const deferred = zeroBudgetStore.acquire({ paths: ['src/a.js'], owner: 'a', worktreeRoot: ws });
      expect(deferred.status).toBe('deferred');
      if (deferred.status === 'deferred') {
        expect(deferred.committed).toBe(false);
      }
    } finally {
      zeroBudgetStore.close();
    }
    const verifyStore = new RelayClaimsStore({
      repoId: 'repo_zero_b',
      missionId: 'miss_zero_b',
      members: ['a'],
      stateRootOverride: stateRoot
    });
    try {
      expect(verifyStore.prewarm().status).toBe('ok');
      expect(verifyStore.listActiveClaims('default')).toEqual([]);
    } finally {
      verifyStore.close();
    }
  });
});
