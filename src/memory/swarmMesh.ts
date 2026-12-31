/**
 * HyperSABMemory — Swarm Shared Memory Mesh
 * Shared cross-agent state (broadcasts + file locks) for parallel subagents,
 * persisted to a local JSON file. Zero dependencies, single-process MCP.
 */

import * as fs from 'fs';
import * as path from 'path';
import { withFileLock, writeAtomicText } from './fileLock.js';

export interface SwarmBroadcast {
  id: string;
  sessionId: string;
  message: string;
  category?: string;
  createdAt: string;
  expiresAt: string;
}

export interface SwarmFileLock {
  filePath: string;
  sessionId: string;
  acquiredAt: string;
  expiresAt: string;
  generation?: number;
}

export interface SwarmState {
  broadcasts: SwarmBroadcast[];
  fileLocks: SwarmFileLock[];
  sessions: string[];
  nextGeneration?: number;
}

export interface SwarmMeshOptions {
  broadcastTtlMs?: number;
  lockTtlMs?: number;
  now?: () => Date;
}

export interface ClaimResult {
  ok: boolean;
  lock?: SwarmFileLock;
  heldBy?: string;
  reason?: string;
}

const DEFAULT_BROADCAST_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000;

function randomId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export class SwarmMeshEngine {
  private swarmStatePath: string;
  private state: SwarmState;
  private broadcastTtlMs: number;
  private lockTtlMs: number;
  private now: () => Date;
  private defaultSessionId: string;
  private ownedLockGenerations = new Map<string, number>();

  constructor(workspaceDir: string, options: SwarmMeshOptions = {}) {
    this.swarmStatePath = path.join(workspaceDir, '.hypersabmemory', 'swarm_state.json');
    this.broadcastTtlMs = options.broadcastTtlMs ?? DEFAULT_BROADCAST_TTL_MS;
    this.lockTtlMs = options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
    this.now = options.now ?? (() => new Date());
    this.defaultSessionId = randomId('swarm');
    fs.mkdirSync(path.dirname(this.swarmStatePath), { recursive: true });
    try {
      this.state = this.loadState();
    } catch {
      // Defer corrupt-state errors to explicit swarm operations so server startup is not blocked.
      this.state = { broadcasts: [], fileLocks: [], sessions: [] };
    }
  }

  private loadState(): SwarmState {
    if (!fs.existsSync(this.swarmStatePath)) {
      return { broadcasts: [], fileLocks: [], sessions: [], nextGeneration: 1 };
    }
    const raw = fs.readFileSync(this.swarmStatePath, 'utf-8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`SWARM_STATE_CORRUPT: Failed to parse ${this.swarmStatePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`SWARM_STATE_CORRUPT: Invalid swarm state shape in ${this.swarmStatePath}`);
    }
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.broadcasts) || !Array.isArray(obj.fileLocks) || !Array.isArray(obj.sessions)) {
      throw new Error(`SWARM_STATE_CORRUPT: broadcasts, fileLocks, and sessions must all be arrays in ${this.swarmStatePath}`);
    }
    const isValidDateString = (v: unknown): v is string =>
      typeof v === 'string' && v.trim().length > 0 && Number.isFinite(Date.parse(v));

    const broadcasts: SwarmBroadcast[] = [];
    for (let i = 0; i < obj.broadcasts.length; i++) {
      const b = obj.broadcasts[i];
      if (!b || typeof b !== 'object' || Array.isArray(b)) {
        throw new Error(`SWARM_STATE_CORRUPT: Invalid broadcast entry at index ${i}`);
      }
      const entry = b as Record<string, unknown>;
      if (
        typeof entry.id !== 'string' || !entry.id.trim() ||
        typeof entry.sessionId !== 'string' || !entry.sessionId.trim() ||
        typeof entry.message !== 'string' ||
        !isValidDateString(entry.createdAt) ||
        !isValidDateString(entry.expiresAt) ||
        (entry.category !== undefined && typeof entry.category !== 'string')
      ) {
        throw new Error(`SWARM_STATE_CORRUPT: Malformed broadcast fields at index ${i}`);
      }
      broadcasts.push(entry as unknown as SwarmBroadcast);
    }

    const fileLocks: SwarmFileLock[] = [];
    const seenLockPaths = new Set<string>();
    let maxGen = 0;
    for (let i = 0; i < obj.fileLocks.length; i++) {
      const l = obj.fileLocks[i];
      if (!l || typeof l !== 'object' || Array.isArray(l)) {
        throw new Error(`SWARM_STATE_CORRUPT: Invalid fileLock entry at index ${i}`);
      }
      const entry = l as Record<string, unknown>;
      if (
        typeof entry.filePath !== 'string' || !entry.filePath.trim() ||
        typeof entry.sessionId !== 'string' || !entry.sessionId.trim() ||
        !isValidDateString(entry.acquiredAt) ||
        !isValidDateString(entry.expiresAt)
      ) {
        throw new Error(`SWARM_STATE_CORRUPT: Malformed fileLock fields at index ${i}`);
      }
      if (
        entry.generation !== undefined &&
        (typeof entry.generation !== 'number' || !Number.isSafeInteger(entry.generation) || entry.generation < 1)
      ) {
        throw new Error(`SWARM_STATE_CORRUPT: Invalid fileLock generation at index ${i}`);
      }
      const canonical = this.canonicalKey(entry.filePath);
      if (seenLockPaths.has(canonical)) {
        throw new Error(`SWARM_STATE_CORRUPT: Duplicate fileLock entry for ${canonical}`);
      }
      seenLockPaths.add(canonical);
      const gen = typeof entry.generation === 'number' ? entry.generation : 1;
      if (gen > maxGen) maxGen = gen;
      fileLocks.push({
        filePath: canonical,
        sessionId: entry.sessionId,
        acquiredAt: entry.acquiredAt,
        expiresAt: entry.expiresAt,
        generation: gen
      });
    }

    const sessions: string[] = [];
    for (let i = 0; i < obj.sessions.length; i++) {
      const s = obj.sessions[i];
      if (typeof s !== 'string' || !s.trim()) {
        throw new Error(`SWARM_STATE_CORRUPT: Invalid session entry at index ${i}`);
      }
      sessions.push(s);
    }

    let nextGeneration = maxGen + 1;
    if (obj.nextGeneration !== undefined) {
      if (typeof obj.nextGeneration !== 'number' || !Number.isSafeInteger(obj.nextGeneration) || obj.nextGeneration < 1) {
        throw new Error(`SWARM_STATE_CORRUPT: Invalid nextGeneration in ${this.swarmStatePath}`);
      }
      if (obj.nextGeneration > nextGeneration) nextGeneration = obj.nextGeneration;
    }

    return { broadcasts, fileLocks, sessions, nextGeneration };
  }

  private get lockPath(): string {
    return `${this.swarmStatePath}.lock`;
  }

  private canonicalKey(filePath: string): string {
    if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) throw new Error('Invalid swarm filePath');
    const normalized = path.normalize(filePath);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  }

  private mutate<T>(fn: () => T): T {
    return withFileLock(this.lockPath, () => {
      this.state = this.loadState();
      return fn();
    });
  }

  private saveState(): void {
    const payload = JSON.stringify(this.state, null, 2);
    writeAtomicText(this.swarmStatePath, payload);
  }

  private pruneExpired(cutoff = this.now().getTime()): void {
    this.state.broadcasts = this.state.broadcasts.filter((b) => new Date(b.expiresAt).getTime() > cutoff);
    this.state.fileLocks = this.state.fileLocks.filter((l) => new Date(l.expiresAt).getTime() > cutoff);
    const liveSessions = new Set<string>();
    for (const b of this.state.broadcasts) liveSessions.add(b.sessionId);
    for (const l of this.state.fileLocks) liveSessions.add(l.sessionId);
    this.state.sessions = this.state.sessions.filter((s) => liveSessions.has(s));
  }

  private registerSession(sessionId: string): void {
    if (!this.state.sessions.includes(sessionId)) {
      this.state.sessions.push(sessionId);
    }
  }

  private toIso(ms: number): string {
    return new Date(ms).toISOString();
  }

  public getOrCreateSessionId(sessionId?: string): string {
    if (sessionId === undefined) return this.defaultSessionId;
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')) {
      throw new Error('Invalid swarm sessionId');
    }
    return sessionId.trim();
  }

  public broadcast(sessionId: string | undefined, message: string, category?: string): SwarmBroadcast {
    return this.mutate(() => {
      this.pruneExpired();
      const id = this.getOrCreateSessionId(sessionId);
      this.registerSession(id);
      const trimmed = message.trim();
      const nowMs = this.now().getTime();
      const expiresAt = this.toIso(nowMs + this.broadcastTtlMs);

      const existing = this.state.broadcasts.find(
        (b) => b.message === trimmed && (b.category ?? undefined) === (category?.trim() || undefined) && new Date(b.expiresAt).getTime() > nowMs
      );
      if (existing) {
        this.saveState();
        return existing;
      }

      const record: SwarmBroadcast = {
        id: randomId('brc'),
        sessionId: id,
        message: trimmed,
        category: category?.trim() || undefined,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt
      };
      this.state.broadcasts.push(record);
      this.saveState();
      return record;
    });
  }

  private allocateGeneration(): number {
    const gen = this.state.nextGeneration && this.state.nextGeneration >= 1 ? this.state.nextGeneration : 1;
    if (gen >= Number.MAX_SAFE_INTEGER) throw new Error('SWARM_GENERATION_EXHAUSTED');
    this.state.nextGeneration = gen + 1;
    return gen;
  }

  private ownershipKey(sessionId: string, canonicalPath: string): string {
    return `${sessionId}\0${canonicalPath}`;
  }

  public claimFile(sessionId: string | undefined, filePath: string, ttlMs?: number, expectedGeneration?: number): ClaimResult {
    if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs < 1)) throw new Error('Invalid swarm lifetime');
    return this.mutate(() => {
      const nowMs = this.now().getTime();
      this.pruneExpired(nowMs);
      const id = this.getOrCreateSessionId(sessionId);
      const normalized = this.canonicalKey(filePath);
      const key = this.ownershipKey(id, normalized);
      const existing = this.state.fileLocks.find(l => l.filePath === normalized);
      // Only an unbound request may allocate a new generation.
      if (!existing && expectedGeneration !== undefined) return { ok: false, reason: 'stale-generation' };
      const expiresAt = this.toIso(nowMs + (ttlMs ?? this.lockTtlMs));
      if (existing) {
        const requiredGen = expectedGeneration === undefined ? this.ownedLockGenerations.get(key) : expectedGeneration;
        if (existing.sessionId !== id || requiredGen === undefined) {
          return { ok: false, lock: existing, heldBy: existing.sessionId, reason: 'locked' };
        }
        if (existing.generation !== requiredGen) {
          return { ok: false, lock: existing, heldBy: existing.sessionId, reason: 'stale-generation' };
        }
        existing.acquiredAt = new Date(nowMs).toISOString();
        existing.expiresAt = expiresAt;
        this.saveState();
        this.ownedLockGenerations.set(key, requiredGen);
        return { ok: true, lock: existing };
      }

      this.registerSession(id);
      const lock: SwarmFileLock = {
        filePath: normalized,
        sessionId: id,
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt,
        generation: this.allocateGeneration()
      };
      this.state.fileLocks.push(lock);
      this.saveState();
      this.ownedLockGenerations.set(key, lock.generation!);
      return { ok: true, lock };
    });
  }

  public releaseFile(sessionId: string | undefined, filePath: string, expectedGeneration?: number): ClaimResult {
    return this.mutate(() => {
      this.pruneExpired();
      const id = this.getOrCreateSessionId(sessionId);
      const normalized = this.canonicalKey(filePath);
      const key = this.ownershipKey(id, normalized);
      const existing = this.state.fileLocks.find((l) => l.filePath === normalized);
      if (!existing) {
        this.ownedLockGenerations.delete(key);
        this.saveState();
        return { ok: true, reason: 'not-locked' };
      }
      if (existing.sessionId !== id) {
        return { ok: false, lock: existing, heldBy: existing.sessionId, reason: 'not-owner' };
      }
      const requiredGen = expectedGeneration === undefined ? this.ownedLockGenerations.get(key) : expectedGeneration;
      if (requiredGen === undefined) {
        return { ok: false, lock: existing, heldBy: existing.sessionId, reason: 'generation-required' };
      }
      if (existing.generation !== requiredGen) {
        return { ok: false, lock: existing, heldBy: existing.sessionId, reason: 'stale-generation' };
      }
      this.state.fileLocks = this.state.fileLocks.filter((l) => l.filePath !== normalized);
      this.saveState();
      this.ownedLockGenerations.delete(key);
      return { ok: true };
    });
  }

  public sync(sessionId?: string): { sessionId: string; broadcasts: SwarmBroadcast[]; fileLocks: SwarmFileLock[] } {
    // Read-only: atomic tmp+rename writes mean a plain read never sees torn
    // state, so no lock is taken and nothing is persisted. Session ids are
    // registered lazily on the next true mutation instead.
    const id = this.getOrCreateSessionId(sessionId);
    const state = this.loadState();
    const cutoff = this.now().getTime();
    return {
      sessionId: id,
      broadcasts: state.broadcasts
        .filter((b) => new Date(b.expiresAt).getTime() > cutoff)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      fileLocks: state.fileLocks.filter((l) => new Date(l.expiresAt).getTime() > cutoff)
    };
  }
}
