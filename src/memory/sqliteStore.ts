/**
 * HyperSABMemory — Local Memory Store (Temporal Memory Base)
 * Fast, lightweight key-value & document memory storage for AI agent state persistence.
 */

import * as fs from 'fs';
import * as path from 'path';
import { withFileLock, writeAtomicText } from './fileLock.js';

export type MemoryStatus = 'active' | 'forgotten' | 'superseded';

export interface StructuredMemory {
  intent?: string;
  artifacts?: string[];
  errorsAndFixes?: string;
  nextSteps?: string;
}

export interface MemoryRecord extends StructuredMemory {
  id: string;
  category: 'architecture' | 'decision' | 'bug' | 'symbol' | 'general';
  content: string;
  timestamp: string;
  tags?: string[];
  status?: MemoryStatus;
  invalidAt?: string;
  supersedes?: string;
  source?: 'seed' | 'auto' | 'user';
}

interface DurableTombstone {
  id: string;
  status: 'forgotten' | 'superseded';
  invalidAt: string;
  supersededBy?: string;
}

export class SqliteStore {
  private storagePath: string;
  private memoryMap: Map<string, MemoryRecord> = new Map();
  private loadedFile?: string;
  private loadedBuffer?: Buffer;
  private loadedTombstonesBuffer?: Buffer;
  private cachedActive?: MemoryRecord[];
  private failedTemporaryContents?: string;
  private initialized = false;

  constructor(baseDir: string = '.hypersabmemory', deferLoad = false) {
    this.storagePath = path.join(baseDir, 'memory_store.json');
    this.ensureStorageDir(baseDir);
    if (!deferLoad) this.loadStore();
  }

  private ensureStorageDir(dir: string): void {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  private get lockPath(): string {
    return `${this.storagePath}.lock`;
  }

  private get tombstonePath(): string {
    return `${this.storagePath}.tombstones.ndjson`;
  }

  private readTombstonesRaw(): Buffer | undefined {
    try {
      return fs.readFileSync(this.tombstonePath);
    } catch {
      return undefined;
    }
  }

  private parseTombstones(rawBuf: Buffer | undefined): Map<string, DurableTombstone> {
    const tombstones = new Map<string, DurableTombstone>();
    if (!rawBuf) return tombstones;
    for (const line of rawBuf.toString('utf-8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<DurableTombstone> | null;
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          typeof parsed.id !== 'string' ||
          parsed.id.length === 0 ||
          (parsed.status !== 'forgotten' && parsed.status !== 'superseded') ||
          typeof parsed.invalidAt !== 'string'
        ) {
          continue;
        }
        const existing = tombstones.get(parsed.id);
        if (existing?.status === 'forgotten' && parsed.status !== 'forgotten') {
          continue;
        }
        tombstones.set(parsed.id, {
          id: parsed.id,
          status: parsed.status,
          invalidAt: parsed.invalidAt,
          ...(typeof parsed.supersededBy === 'string' && parsed.supersededBy.length > 0
            ? { supersededBy: parsed.supersededBy }
            : {})
        });
      } catch {
        // Ignore truncated/corrupt trailing journal lines without discarding prior tombstones.
      }
    }
    return tombstones;
  }

  private applyTombstones(tombstoneBuf?: Buffer): void {
    const tombstones = this.parseTombstones(tombstoneBuf ?? this.readTombstonesRaw());
    for (const [id, tomb] of tombstones) {
      const rec = this.memoryMap.get(id);
      if (!rec) continue;
      if (rec.status === 'forgotten') continue;
      if (rec.status !== tomb.status) {
        const tags = tomb.supersededBy && !(rec.tags ?? []).includes(`superseded-by:${tomb.supersededBy}`)
          ? [...(rec.tags ?? []), `superseded-by:${tomb.supersededBy}`]
          : rec.tags;
        this.memoryMap.set(id, {
          ...rec,
          status: tomb.status,
          invalidAt: rec.invalidAt ?? tomb.invalidAt,
          ...(tags !== undefined ? { tags } : {})
        });
      }
    }
    this.cachedActive = Array.from(this.memoryMap.values()).filter(
      (record) => (record.status ?? 'active') === 'active'
    );
  }

  private appendTombstones(entries: DurableTombstone[]): void {
    if (entries.length === 0) return;
    const lines = entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    fs.appendFileSync(this.tombstonePath, lines, 'utf-8');
  }

  private loadStore(warnWhenMissing: boolean = true): void {
    warnWhenMissing ||= !this.initialized;
    this.initialized = true;
    const tmpPath = `${this.storagePath}.tmp`;
    const bakPath = `${this.storagePath}.bak`;

    // 1) Primary store
    if (this.tryLoadFrom(this.storagePath)) return;

    // 2) Interrupted atomic write (.tmp holds a complete payload only if the
    //    process died between write and rename; partial writes fail JSON.parse)
    if (this.tryLoadFrom(tmpPath)) {
      console.warn(`[HyperSABMemory :: SqliteStore] Primary store unreadable — recovered from ${tmpPath}`);
      return;
    }

    // 3) Post-save mirror of the last known-good state
    if (this.tryLoadFrom(bakPath)) {
      console.warn(`[HyperSABMemory :: SqliteStore] Primary store unreadable — recovered from ${bakPath}`);
      return;
    }

    this.memoryMap.clear();
    this.loadedFile = undefined;
    this.loadedBuffer = undefined;
    this.loadedTombstonesBuffer = undefined;
    this.cachedActive = [];
    if (warnWhenMissing) {
      console.warn('[HyperSABMemory :: SqliteStore] No readable memory store found — starting clean.');
    }
  }

  private tryLoadFrom(file: string): boolean {
    try {
      const rawBuf = fs.readFileSync(file);
      if (file === `${this.storagePath}.tmp` && rawBuf.toString('utf-8') === this.failedTemporaryContents) return false;
      const tombstoneBuf = this.readTombstonesRaw();
      const tombstonesSame =
        (tombstoneBuf === undefined && this.loadedTombstonesBuffer === undefined) ||
        (tombstoneBuf !== undefined &&
          this.loadedTombstonesBuffer !== undefined &&
          tombstoneBuf.equals(this.loadedTombstonesBuffer));
      if (file === this.loadedFile && this.loadedBuffer && rawBuf.equals(this.loadedBuffer) && tombstonesSame) {
        return true;
      }
      const raw = rawBuf.toString('utf-8');
      const data: MemoryRecord[] = JSON.parse(raw);
      if (!Array.isArray(data)) return false;
      this.memoryMap.clear();
      for (const record of data) {
        this.memoryMap.set(record.id, record);
      }
      this.loadedFile = file;
      this.loadedBuffer = rawBuf;
      this.loadedTombstonesBuffer = tombstoneBuf;
      this.applyTombstones(tombstoneBuf);
      return true;
    } catch {
      return false;
    }
  }

  private writeRecords(records: Iterable<MemoryRecord>): void {
    let payload: string | undefined;
    try {
      const arrayData = Array.from(records);
      payload = JSON.stringify(arrayData, null, 2);
      writeAtomicText(this.storagePath, payload);
      this.failedTemporaryContents = undefined;
      this.loadedFile = undefined;
      this.loadedBuffer = undefined;
      this.loadedTombstonesBuffer = undefined;
      this.cachedActive = undefined;

      try {
        fs.copyFileSync(this.storagePath, `${this.storagePath}.bak`);
      } catch {
        // Mirror failure is non-fatal, but remove any stale .bak so it cannot resurrect old state.
        try {
          fs.rmSync(`${this.storagePath}.bak`, { force: true });
        } catch {
          // Best-effort stale mirror cleanup.
        }
      }
    } catch (err) {
      this.failedTemporaryContents = payload;
      console.error('[HyperSABMemory :: SqliteStore] Failed to write memory store:', err);
      throw err;
    }
  }

  public saveStore(): void {
    withFileLock(this.lockPath, () => {
      if (!this.initialized) this.loadStore();
      this.writeRecords(this.memoryMap.values());
    });
  }

  public set(record: Omit<MemoryRecord, 'timestamp'> & { timestamp?: string }): MemoryRecord {
    return withFileLock(this.lockPath, () => {
      this.loadStore(false);
      return this.applySetUnderLock(record);
    });
  }

  private applySetUnderLock(record: Omit<MemoryRecord, 'timestamp'> & { timestamp?: string }): MemoryRecord {
    const fullRecord: MemoryRecord = {
      ...record,
      status: record.status ?? 'active',
      timestamp: record.timestamp ?? new Date().toISOString()
    };
    const nextRecords = new Map(this.memoryMap);
    nextRecords.set(fullRecord.id, fullRecord);
    this.writeRecords(nextRecords.values());
    this.memoryMap = nextRecords;
    return fullRecord;
  }

  /** Persist a new fact and all matching supersedes as one locked JSON-store update. */
  public setAndSupersede(
    record: Omit<MemoryRecord, 'timestamp'> & { timestamp?: string },
    shouldSupersede: (existing: MemoryRecord, incoming: MemoryRecord) => boolean
  ): MemoryRecord {
    return withFileLock(this.lockPath, () => {
      this.loadStore(false);
      const incoming: MemoryRecord = {
        ...record,
        status: record.status ?? 'active',
        timestamp: record.timestamp ?? new Date().toISOString()
      };
      const nextRecords = new Map(this.memoryMap);
      nextRecords.set(incoming.id, incoming);
      const invalidAt = new Date().toISOString();
      const supersededEntries: DurableTombstone[] = [];

      for (const existing of this.memoryMap.values()) {
        if (
          existing.id === incoming.id ||
          (existing.status ?? 'active') !== 'active' ||
          !shouldSupersede(existing, incoming)
        ) continue;

        nextRecords.set(existing.id, {
          ...existing,
          status: 'superseded',
          invalidAt,
          tags: [...(existing.tags ?? []), `superseded-by:${incoming.id}`]
        });
        supersededEntries.push({
          id: existing.id,
          status: 'superseded',
          invalidAt,
          supersededBy: incoming.id
        });
      }

      this.writeRecords(nextRecords.values());
      this.appendTombstones(supersededEntries);
      this.memoryMap = nextRecords;
      return incoming;
    });
  }

  public get(id: string): MemoryRecord | undefined {
    this.loadStore(false);
    return this.memoryMap.get(id);
  }

  public search(query: string): MemoryRecord[] {
    const q = query.toLowerCase();
    return this.getAll().filter(record =>
      record.content.toLowerCase().includes(q) ||
      record.category.toLowerCase().includes(q) ||
      record.tags?.some(t => t.toLowerCase().includes(q))
    );
  }

  public getAll(): MemoryRecord[] {
    this.loadStore(false);
    return Array.from(this.memoryMap.values());
  }

  public getActive(): MemoryRecord[] {
    this.loadStore(false);
    if (!this.cachedActive) {
      this.cachedActive = Array.from(this.memoryMap.values()).filter((record) => (record.status ?? 'active') === 'active');
    }
    return this.cachedActive.slice();
  }

  public forget(id: string): MemoryRecord | undefined {
    return withFileLock(this.lockPath, () => {
      this.loadStore(false);
      const existing = this.memoryMap.get(id);
      if (!existing) return undefined;
      const invalidAt = new Date().toISOString();
      // Append durable tombstone before rewriting primary/.bak so forgetting fails closed on mirror or write errors.
      this.appendTombstones([{ id: existing.id, status: 'forgotten', invalidAt }]);
      return this.applySetUnderLock({
        ...existing,
        status: 'forgotten',
        invalidAt
      });
    });
  }

  public supersede(id: string, successorId: string): MemoryRecord | undefined {
    return withFileLock(this.lockPath, () => {
      this.loadStore(false);
      const existing = this.memoryMap.get(id);
      if (!existing) return undefined;
      const invalidAt = new Date().toISOString();
      const updated = this.applySetUnderLock({
        ...existing,
        status: 'superseded',
        invalidAt,
        tags: [...(existing.tags ?? []), `superseded-by:${successorId}`]
      });
      this.appendTombstones([
        { id: existing.id, status: 'superseded', invalidAt, supersededBy: successorId }
      ]);
      return updated;
    });
  }

  public clear(): void {
    withFileLock(this.lockPath, () => {
      this.loadStore(false);
      this.writeRecords([]);
      this.memoryMap = new Map();
    });
  }
}
