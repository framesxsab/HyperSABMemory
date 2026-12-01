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

export type MemoryStoreIntegrityErrorCode =
  | 'TOMBSTONE_JOURNAL_UNREADABLE'
  | 'TOMBSTONE_JOURNAL_CORRUPT'
  | 'TOMBSTONE_JOURNAL_WRITE_FAILED';

export class MemoryStoreIntegrityError extends Error {
  public readonly code: MemoryStoreIntegrityErrorCode;

  constructor(code: MemoryStoreIntegrityErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MemoryStoreIntegrityError';
    this.code = code;
  }
}

function isValidDurableTombstone(parsed: unknown): parsed is DurableTombstone {
  if (!parsed || typeof parsed !== 'object') return false;
  const candidate = parsed as Partial<DurableTombstone>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    (candidate.status === 'forgotten' || candidate.status === 'superseded') &&
    typeof candidate.invalidAt === 'string' &&
    candidate.invalidAt.length > 0
  );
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
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw new MemoryStoreIntegrityError(
        'TOMBSTONE_JOURNAL_UNREADABLE',
        `Unable to read tombstone journal "${this.tombstonePath}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  }

  private parseTombstones(rawBuf: Buffer | undefined): Map<string, DurableTombstone> {
    const tombstones = new Map<string, DurableTombstone>();
    if (!rawBuf) return tombstones;
    const lines = rawBuf.toString('utf-8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].replace(/\r$/, '').trim();
      if (!trimmed) continue;
      const isFinalUnterminatedLine = i === lines.length - 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        if (isFinalUnterminatedLine) {
          console.warn(
            `[HyperSABMemory :: SqliteStore] Ignoring incomplete trailing tombstone line in ${this.tombstonePath}.`
          );
          continue;
        }
        throw new MemoryStoreIntegrityError(
          'TOMBSTONE_JOURNAL_CORRUPT',
          `Corrupt interior tombstone entry at line ${i + 1} in "${this.tombstonePath}".`,
          { cause: err }
        );
      }
      if (!isValidDurableTombstone(parsed)) {
        if (isFinalUnterminatedLine) {
          console.warn(
            `[HyperSABMemory :: SqliteStore] Ignoring invalid trailing tombstone entry in ${this.tombstonePath}.`
          );
          continue;
        }
        throw new MemoryStoreIntegrityError(
          'TOMBSTONE_JOURNAL_CORRUPT',
          `Malformed interior tombstone entry at line ${i + 1} in "${this.tombstonePath}".`
        );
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
    let prefix = '';
    const existingBuf = this.readTombstonesRaw();
    if (existingBuf && existingBuf.length > 0 && existingBuf[existingBuf.length - 1] !== 0x0a) {
      const lastNl = existingBuf.lastIndexOf(0x0a);
      const tail = existingBuf.subarray(lastNl + 1).toString('utf-8').trim();
      if (tail.length > 0) {
        let validTail = false;
        try {
          validTail = isValidDurableTombstone(JSON.parse(tail));
        } catch {
          validTail = false;
        }
        if (validTail) {
          prefix = '\n';
        } else {
          // Discard only the uncommitted truncated trailing fragment before appending.
          fs.truncateSync(this.tombstonePath, lastNl + 1);
        }
      }
    }
    const lines = prefix + entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    const fd = fs.openSync(this.tombstonePath, 'a');
    try {
      fs.writeSync(fd, lines, undefined, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  private appendTombstonesSafely(entries: DurableTombstone[], removeBackupOnFail: boolean): void {
    try {
      this.appendTombstones(entries);
    } catch (err) {
      if (removeBackupOnFail) {
        this.removeStaleBackup();
      }
      throw new MemoryStoreIntegrityError(
        'TOMBSTONE_JOURNAL_WRITE_FAILED',
        `Failed to append durable invalidation journal "${this.tombstonePath}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  }

  private reconcileTombstonesUnderLock(): void {
    const tombstones = this.parseTombstones(this.readTombstonesRaw());
    const missing: DurableTombstone[] = [];
    for (const rec of this.memoryMap.values()) {
      if (rec.status !== 'forgotten' && rec.status !== 'superseded') continue;
      const recorded = tombstones.get(rec.id);
      if (recorded?.status === 'forgotten') continue;
      if (recorded?.status === 'superseded' && rec.status === 'superseded') continue;
      const supersededByTag = rec.tags?.find((t) => t.startsWith('superseded-by:'));
      missing.push({
        id: rec.id,
        status: rec.status,
        invalidAt: rec.invalidAt ?? rec.timestamp,
        ...(supersededByTag ? { supersededBy: supersededByTag.slice('superseded-by:'.length) } : {})
      });
    }
    if (missing.length > 0) {
      this.appendTombstonesSafely(missing, false);
    }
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
      this.applyTombstones(tombstoneBuf);
      this.loadedFile = file;
      this.loadedBuffer = rawBuf;
      this.loadedTombstonesBuffer = tombstoneBuf;
      return true;
    } catch (err) {
      if (err instanceof MemoryStoreIntegrityError) {
        throw err;
      }
      return false;
    }
  }

  private writePrimary(records: Iterable<MemoryRecord>): void {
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
    } catch (err) {
      this.failedTemporaryContents = payload;
      console.error('[HyperSABMemory :: SqliteStore] Failed to write memory store:', err);
      throw err;
    }
  }

  private removeStaleBackup(): void {
    try {
      fs.rmSync(`${this.storagePath}.bak`, { force: true });
    } catch {
      // Best-effort stale mirror cleanup.
    }
  }

  private updateBackup(): void {
    try {
      fs.copyFileSync(this.storagePath, `${this.storagePath}.bak`);
    } catch {
      // Mirror failure is non-fatal, but remove any stale .bak so it cannot resurrect old state.
      this.removeStaleBackup();
    }
  }

  private writeRecords(records: Iterable<MemoryRecord>): void {
    this.writePrimary(records);
    this.updateBackup();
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
      if (fs.existsSync(this.tombstonePath)) {
        this.reconcileTombstonesUnderLock();
      }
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

      this.reconcileTombstonesUnderLock();
      this.writePrimary(nextRecords.values());
      this.appendTombstonesSafely(supersededEntries, true);
      this.updateBackup();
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
      this.reconcileTombstonesUnderLock();
      const invalidAt = new Date().toISOString();
      // Append durable tombstone before rewriting primary/.bak so forgetting fails closed on mirror or write errors.
      this.appendTombstonesSafely([{ id: existing.id, status: 'forgotten', invalidAt }], false);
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
      this.reconcileTombstonesUnderLock();
      const invalidAt = new Date().toISOString();
      const nextRecords = new Map(this.memoryMap);
      const updated: MemoryRecord = {
        ...existing,
        status: 'superseded',
        invalidAt,
        tags: [...(existing.tags ?? []), `superseded-by:${successorId}`]
      };
      nextRecords.set(existing.id, updated);
      this.writePrimary(nextRecords.values());
      this.appendTombstonesSafely(
        [{ id: existing.id, status: 'superseded', invalidAt, supersededBy: successorId }],
        true
      );
      this.updateBackup();
      this.memoryMap = nextRecords;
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
