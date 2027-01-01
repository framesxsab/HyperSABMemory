import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SwarmMeshEngine } from '../src/memory/swarmMesh.js';

describe('HyperSABMemory — Swarm Shared Memory Mesh', () => {
  function makeDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'hm-swarm-'));
  }

  function makeEngine(dir: string, startMs: number): { engine: SwarmMeshEngine; advance: (ms: number) => void } {
    let current = startMs;
    const engine = new SwarmMeshEngine(dir, {
      lockTtlMs: 10_000,
      broadcastTtlMs: 60_000,
      now: () => new Date(current)
    });
    return { engine, advance: (ms) => { current += ms; } };
  }

  it('assigns a stable session id per caller', () => {
    const dir = makeDir();
    try {
      const { engine } = makeEngine(dir, 1_000);
      const a = engine.getOrCreateSessionId('agent-a');
      const a2 = engine.getOrCreateSessionId('agent-a');
      const b = engine.getOrCreateSessionId();
      expect(a).toBe('agent-a');
      expect(a2).toBe('agent-a');
      expect(b).not.toBe('agent-a');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('locks a file exclusively and denies other sessions', () => {
    const dir = makeDir();
    try {
      const { engine } = makeEngine(dir, 1_000);
      const first = engine.claimFile('agent-a', 'src/foo.ts');
      expect(first.ok).toBe(true);
      const denied = engine.claimFile('agent-b', 'src/foo.ts');
      expect(denied.ok).toBe(false);
      expect(denied.heldBy).toBe('agent-a');
      expect(denied.reason).toBe('locked');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets the owner renew and re-locks after expiry (stale takeover)', () => {
    const dir = makeDir();
    try {
      const { engine, advance } = makeEngine(dir, 1_000);
      const first = engine.claimFile('agent-a', 'src/foo.ts');
      expect(first.ok).toBe(true);
      const renewed = engine.claimFile('agent-a', 'src/foo.ts');
      expect(renewed.ok).toBe(true);

      advance(11_000);
      const takeover = engine.claimFile('agent-b', 'src/foo.ts');
      expect(takeover.ok).toBe(true);
      expect(takeover.lock?.sessionId).toBe('agent-b');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('only the owner can release a lock', () => {
    const dir = makeDir();
    try {
      const { engine } = makeEngine(dir, 1_000);
      engine.claimFile('agent-a', 'src/foo.ts');
      const denied = engine.releaseFile('agent-b', 'src/foo.ts');
      expect(denied.ok).toBe(false);
      expect(denied.reason).toBe('not-owner');
      const released = engine.releaseFile('agent-a', 'src/foo.ts');
      expect(released.ok).toBe(true);
      expect(engine.sync().fileLocks).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dedupes identical broadcasts within the TTL window', () => {
    const dir = makeDir();
    try {
      const { engine } = makeEngine(dir, 1_000);
      const first = engine.broadcast('agent-a', 'Found the auth middleware');
      const second = engine.broadcast('agent-b', 'Found the auth middleware');
      expect(second.id).toBe(first.id);
      const distinct = engine.broadcast('agent-a', 'A different finding');
      expect(distinct.id).not.toBe(first.id);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes expired broadcasts and locks from sync()', () => {
    const dir = makeDir();
    try {
      const { engine, advance } = makeEngine(dir, 1_000);
      engine.broadcast('agent-a', 'transient finding');
      engine.claimFile('agent-a', 'src/bar.ts');
      advance(120_000);
      const snapshot = engine.sync();
      expect(snapshot.broadcasts).toHaveLength(0);
      expect(snapshot.fileLocks).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sync() is read-only: no bytes written and no session persisted', () => {
    const dir = makeDir();
    try {
      const writer = makeEngine(dir, 1_000).engine;
      writer.broadcast('agent-a', 'seed broadcast');

      const statePath = path.join(dir, '.hypersabmemory', 'swarm_state.json');
      const before = fs.readFileSync(statePath, 'utf-8');

      const reader = new SwarmMeshEngine(dir, { now: () => new Date(2_000) });
      reader.sync();

      const after = fs.readFileSync(statePath, 'utf-8');
      expect(after).toBe(before);
      const parsed = JSON.parse(after) as { sessions: string[] };
      expect(parsed.sessions).toEqual(['agent-a']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes dead sessions from persisted state during a mutation', () => {
    const dir = makeDir();
    try {
      const { engine, advance } = makeEngine(dir, 1_000);
      engine.broadcast('agent-a', 'short-lived finding');
      advance(120_000);
      engine.broadcast('agent-b', 'replacement finding');

      const statePath = path.join(dir, '.hypersabmemory', 'swarm_state.json');
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as { sessions: string[] };
      expect(parsed.sessions).toEqual(['agent-b']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists state across engine instances on the same workspace', () => {
    const dir = makeDir();
    try {
      const { engine } = makeEngine(dir, 1_000);
      engine.broadcast('agent-a', 'persisted across restart');
      const fresh = new SwarmMeshEngine(dir, { now: () => new Date(5_000) });
      const snapshot = fresh.sync();
      expect(snapshot.broadcasts.some((b) => b.message === 'persisted across restart')).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed swarm state structures explicitly instead of resetting to empty', () => {
    const dir = makeDir();
    try {
      const stateDir = path.join(dir, '.hypersabmemory');
      fs.mkdirSync(stateDir, { recursive: true });
      const statePath = path.join(stateDir, 'swarm_state.json');

      const badPayloads = [
        { fileLocks: { malformed: true }, sessions: [], broadcasts: [] },
        { fileLocks: [{ filePath: '', sessionId: 'a', acquiredAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T01:00:00.000Z' }], sessions: [], broadcasts: [] },
        { fileLocks: [{ filePath: 'a.ts', sessionId: 'a', acquiredAt: 'bad-date', expiresAt: '2026-01-01T01:00:00.000Z' }], sessions: [], broadcasts: [] },
        { fileLocks: [{ filePath: 'a.ts', sessionId: 'a', acquiredAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T01:00:00.000Z', generation: 0 }], sessions: [], broadcasts: [] },
        { fileLocks: [
          { filePath: 'a.ts', sessionId: 'a', acquiredAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T01:00:00.000Z' },
          { filePath: 'a.ts', sessionId: 'b', acquiredAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T01:00:00.000Z' }
        ], sessions: [], broadcasts: [] },
        { fileLocks: [], sessions: [123], broadcasts: [] }
      ];

      for (const payload of badPayloads) {
        fs.writeFileSync(statePath, JSON.stringify(payload), 'utf-8');
        const engine = new SwarmMeshEngine(dir);
        expect(() => engine.sync()).toThrow(/SWARM_STATE_CORRUPT/);
        expect(() => engine.claimFile('agent-a', 'src/x.ts')).toThrow(/SWARM_STATE_CORRUPT/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces monotonic generation fencing on delayed and stale releases', () => {
    const dir = makeDir();
    try {
      const { engine, advance } = makeEngine(dir, 1_000);
      const first = engine.claimFile('agent-a', 'src/shared.ts');
      expect(first.ok).toBe(true);
      expect(first.lock?.generation).toBe(1);

      // Expire agent-a's lock and let agent-b acquire gen 2.
      advance(120_000);
      const second = engine.claimFile('agent-b', 'src/shared.ts');
      expect(second.ok).toBe(true);
      expect(second.lock?.generation).toBe(2);

      // Delayed release from agent-a with gen 1 is denied.
      const staleOwnerRelease = engine.releaseFile('agent-a', 'src/shared.ts', 1);
      expect(staleOwnerRelease.ok).toBe(false);
      expect(staleOwnerRelease.reason).toBe('not-owner');

      // Same owner using stale generation 1 is denied.
      const staleGenRelease = engine.releaseFile('agent-b', 'src/shared.ts', 1);
      expect(staleGenRelease.ok).toBe(false);
      expect(staleGenRelease.reason).toBe('stale-generation');

      // Matching owner + generation 2 succeeds.
      const validRelease = engine.releaseFile('agent-b', 'src/shared.ts', 2);
      expect(validRelease.ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents generation-less release and renewal from adopting newer ownership across instances (exact Codex repro)', () => {
    const dir = makeDir();
    try {
      const a = new SwarmMeshEngine(dir, { lockTtlMs: 10_000, now: () => new Date(1_000) });
      const b = new SwarmMeshEngine(dir, { lockTtlMs: 10_000, now: () => new Date(2_000) });

      const c1 = a.claimFile('alice', 'demo.ts');
      expect(c1.ok).toBe(true);
      expect(c1.lock?.generation).toBe(1);

      const r1 = a.releaseFile('alice', 'demo.ts', 1);
      expect(r1.ok).toBe(true);

      const c2 = b.claimFile('alice', 'demo.ts');
      expect(c2.ok).toBe(true);
      expect(c2.lock?.generation).toBe(2);

      // Instance A releasing with gen 1 is rejected.
      const staleGen = a.releaseFile('alice', 'demo.ts', 1);
      expect(staleGen.ok).toBe(false);
      expect(staleGen.reason).toBe('stale-generation');

      // Instance A releasing WITHOUT generation is rejected (cannot adopt gen 2).
      const genLess = a.releaseFile('alice', 'demo.ts');
      expect(genLess.ok).toBe(false);
      expect(genLess.reason).toBe('generation-required');

      // Instance A trying to renew gen 2 WITHOUT owning it is also rejected.
      const silentRenew = a.claimFile('alice', 'demo.ts');
      expect(silentRenew.ok).toBe(false);
      expect(silentRenew.reason).toBe('locked');

      // Instance B (the actual owner of gen 2) can still renew and release without passing generation explicitly.
      const bRenew = b.claimFile('alice', 'demo.ts');
      expect(bRenew.ok).toBe(true);
      const bRelease = b.releaseFile('alice', 'demo.ts');
      expect(bRelease.ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never turns a released or expired generation into a fresh acquisition', () => {
    const dir = makeDir();
    try {
      const { engine: a, advance } = makeEngine(dir, 1000);
      const b = makeEngine(dir, 1000).engine;
      for (const [i, owner] of [a, b].entries()) {
        expect(owner.claimFile('alice', 'demo.ts').lock?.generation).toBe(i + 1);
        expect(owner.releaseFile('alice', 'demo.ts', i + 1).ok).toBe(true);
      }
      const state = path.join(dir, '.hypersabmemory', 'swarm_state.json');
      const before = fs.readFileSync(state);
      expect(a.claimFile('alice', 'demo.ts', undefined, 1)).toEqual({ ok: false, reason: 'stale-generation' });
      expect(fs.readFileSync(state)).toEqual(before);
      expect(a.claimFile('alice', 'demo.ts').lock?.generation).toBe(3);
      advance(10_000);
      expect(a.claimFile('alice', 'demo.ts', undefined, 3).ok).toBe(false);
      expect(a.sync().fileLocks).toHaveLength(0);
      expect(a.claimFile('alice', 'demo.ts').lock?.generation).toBe(4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
