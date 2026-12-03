/**
 * HyperSABMemory — Temporal Persistent Memory Layer
 * Serves as the persistent reference memory engine, maintaining cross-session state,
 * semantic memory indexing, and live Memory.md context synchronization.
 */

import * as fs from 'fs';
import * as path from 'path';
import { buildContextBlock } from './contextBlock.js';
import { LockAcquireError } from './fileLock.js';
import {
  MemoryStoreIntegrityError,
  type MemoryStoreStateClassification,
  SqliteStore,
  MemoryRecord,
  StructuredMemory,
  hasMemoryStoreArtifacts
} from './sqliteStore.js';
import { SEED_TAG } from './seeding.js';

export const MEMORY_INDEX_START_MARKER = '<!-- HYPERSABMEMORY:MEMORY_INDEX:START -->';
export const MEMORY_INDEX_END_MARKER = '<!-- HYPERSABMEMORY:MEMORY_INDEX:END -->';
export const MEMORY_INDEX_HEADING = '## Persistent Memory Index';
export const MEMORY_INDEX_NON_AUTH_COMMENT =
  '<!-- Non-authoritative generated projection. Use hypersabmemory://context-block for authoritative current memory. -->';
export const MEMORY_LOG_OMITTED_NOTICE =
  '<!-- HyperSABMemory generated Persistent Memory Index omitted from memory-log to prevent stale projections. Query hypersabmemory://context-block for authoritative current memory. -->';

const GENERATED_RECORD_LINE_RE = /^- \*\*\[[A-Z]+\]\*\* \([^)]+\) \[(?:active|forgotten|superseded)\]: /;
const GENERATED_META_LINE_RE = /^  - (?:intent|artifacts|fix|next): /;
const FENCE_TOGGLE_RE = /^\s*(?:```|~~~)/;
const HEADING_L1_L2_RE = /^#{1,2}\s+\S/;

function isGeneratedIndexLine(line: string, prevWasRecord: boolean): { recognized: boolean; isRecord: boolean } {
  const trimmed = line.trim();
  if (
    trimmed === MEMORY_INDEX_START_MARKER ||
    trimmed === MEMORY_INDEX_END_MARKER ||
    trimmed === MEMORY_INDEX_NON_AUTH_COMMENT ||
    trimmed === MEMORY_INDEX_HEADING ||
    trimmed === 'No records logged yet.'
  ) {
    return { recognized: true, isRecord: false };
  }
  if (GENERATED_RECORD_LINE_RE.test(trimmed)) {
    return { recognized: true, isRecord: true };
  }
  if (prevWasRecord && GENERATED_META_LINE_RE.test(line)) {
    return { recognized: true, isRecord: true };
  }
  return { recognized: false, isRecord: false };
}

function collapseSurroundingBlanks(lines: string[]): string[] {
  const collapsed: string[] = [];
  let blankStreak = 0;
  for (const line of lines) {
    if (line.trim() === '') {
      blankStreak += 1;
      if (blankStreak <= 2) {
        collapsed.push(line);
      }
    } else {
      blankStreak = 0;
      collapsed.push(line);
    }
  }
  return collapsed;
}

/**
 * Strips the cached generated Persistent Memory Index section from Memory.md before
 * exposing it as an agent-facing resource/projection, preserving all user-authored
 * content and handling malformed/ambiguous generated-section boundaries conservatively.
 */
export function sanitizeMemoryLogProjection(raw: string): string {
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  const endsWithNewline = raw.endsWith('\n') || raw.endsWith('\r');
  const lines = raw.split(/\r?\n/);

  let hasGeneratedArtifact = false;
  let inFence = false;
  let openStart: number | null = null;
  let malformedMarkers = false;
  const boundedSpans: Array<{ start: number; end: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_TOGGLE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (trimmed === MEMORY_INDEX_START_MARKER) {
      hasGeneratedArtifact = true;
      if (openStart !== null) {
        malformedMarkers = true;
      } else {
        openStart = i;
      }
    } else if (trimmed === MEMORY_INDEX_END_MARKER) {
      hasGeneratedArtifact = true;
      if (openStart === null) {
        malformedMarkers = true;
      } else {
        boundedSpans.push({ start: openStart, end: i });
        openStart = null;
      }
    } else if (trimmed === MEMORY_INDEX_HEADING) {
      hasGeneratedArtifact = true;
    }
  }
  if (openStart !== null) {
    malformedMarkers = true;
  }

  if (!hasGeneratedArtifact) {
    return raw;
  }

  let noticeInserted = false;
  const appendNoticeOnce = (target: string[], extraNote?: string): void => {
    if (noticeInserted) return;
    noticeInserted = true;
    target.push(MEMORY_LOG_OMITTED_NOTICE);
    if (extraNote) {
      target.push(extraNote);
    }
  };

  let working: string[];
  if (malformedMarkers) {
    // Conservative fallback: strip ONLY recognized generated index/marker lines so user-authored
    // history after an unclosed START or before a stray END is never deleted.
    working = [];
    inFence = false;
    let prevWasRecord = false;
    for (const line of lines) {
      if (FENCE_TOGGLE_RE.test(line)) {
        inFence = !inFence;
        prevWasRecord = false;
        working.push(line);
        continue;
      }
      if (!inFence) {
        const match = isGeneratedIndexLine(line, prevWasRecord);
        if (match.recognized) {
          prevWasRecord = match.isRecord;
          appendNoticeOnce(
            working,
            '<!-- Ambiguous or malformed generated-section boundary encountered; user-authored lines preserved. -->'
          );
          continue;
        }
      }
      prevWasRecord = false;
      working.push(line);
    }
  } else {
    // Strip well-formed [START..END] spans first.
    const spanSet = new Map<number, number>();
    for (const span of boundedSpans) {
      spanSet.set(span.start, span.end);
    }
    const afterBounded: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const end = spanSet.get(i);
      if (end !== undefined) {
        appendNoticeOnce(afterBounded);
        i = end;
        continue;
      }
      afterBounded.push(lines[i]);
    }

    // Also strip any legacy unmarked `## Persistent Memory Index` sections conservatively.
    working = [];
    inFence = false;
    for (let i = 0; i < afterBounded.length; i++) {
      const line = afterBounded[i];
      if (FENCE_TOGGLE_RE.test(line)) {
        inFence = !inFence;
        working.push(line);
        continue;
      }
      if (!inFence && line.trim() === MEMORY_INDEX_HEADING) {
        let sectionEnd = i + 1;
        let sectionFence = false;
        while (sectionEnd < afterBounded.length) {
          const nextLine = afterBounded[sectionEnd];
          if (FENCE_TOGGLE_RE.test(nextLine)) {
            sectionFence = !sectionFence;
          } else if (!sectionFence && HEADING_L1_L2_RE.test(nextLine)) {
            break;
          }
          sectionEnd += 1;
        }
        appendNoticeOnce(working);
        let prevWasRecord = false;
        const preservedUserLines: string[] = [];
        for (let j = i + 1; j < sectionEnd; j++) {
          const bodyLine = afterBounded[j];
          const match = isGeneratedIndexLine(bodyLine, prevWasRecord);
          if (match.recognized) {
            prevWasRecord = match.isRecord;
            continue;
          }
          prevWasRecord = false;
          if (bodyLine.trim() !== '' || preservedUserLines.length > 0) {
            preservedUserLines.push(bodyLine);
          }
        }
        if (preservedUserLines.length > 0) {
          working.push(...preservedUserLines);
        }
        i = sectionEnd - 1;
        continue;
      }
      working.push(line);
    }
  }

  const finalLines = collapseSurroundingBlanks(working);
  while (finalLines.length > 0 && finalLines[finalLines.length - 1] === '' && !endsWithNewline) {
    finalLines.pop();
  }
  const joined = finalLines.join(newline);
  return endsWithNewline && !joined.endsWith(newline) ? `${joined}${newline}` : joined;
}

export class TemporalMemoryEngine {
  private store: SqliteStore;
  private memoryFilePath: string;

  constructor(workspaceDir: string = '.') {
    const memoryDir = path.join(workspaceDir, '.hypersabmemory');
    this.store = new SqliteStore(memoryDir, true);
    this.memoryFilePath = path.join(workspaceDir, 'Memory.md');
  }

  /**
   * Remembers a new key architectural insight or decision.
   * Duplicate/overlapping active facts are superseded (merge/forget).
   */
  public remember(
    category: MemoryRecord['category'],
    content: string,
    tags: string[] = [],
    structured?: StructuredMemory,
    options?: { syncMemoryFile?: boolean }
  ): MemoryRecord {
    if (!content || !content.trim()) {
      throw new Error('content must be a non-empty string');
    }
    const id = `mem_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const record = this.store.setAndSupersede({
      id,
      category,
      content,
      tags,
      status: 'active',
      ...(structured?.intent ? { intent: structured.intent } : {}),
      ...(structured?.artifacts?.length ? { artifacts: structured.artifacts } : {}),
      ...(structured?.errorsAndFixes ? { errorsAndFixes: structured.errorsAndFixes } : {}),
      ...(structured?.nextSteps ? { nextSteps: structured.nextSteps } : {})
    }, (existing, incoming) =>
      existing.category === incoming.category &&
      !(existing.tags ?? []).includes(SEED_TAG) &&
      this.isDuplicateOrContradiction(existing.content, incoming.content)
    );

    if (options?.syncMemoryFile !== false) {
      this.syncToMemoryFile();
    }
    return record;
  }

  public forget(id: string): MemoryRecord | undefined {
    const forgotten = this.store.forget(id);
    if (forgotten) this.syncToMemoryFile();
    return forgotten;
  }

  /**
   * Searches persistent memory records by query (active facts only).
   */
  public query(searchTerm: string, limit: number = 25): MemoryRecord[] {
    return this.store.search(searchTerm)
      .filter((record) => (record.status ?? 'active') === 'active')
      .slice(0, limit);
  }

  /**
   * Returns true if `.hypersabmemory/` contains any memory store persistence artifact
   * (primary, `.bak`, `.tmp`, `.pending.json`, `.tombstones.ndjson`, or `.lock`).
   */
  public static hasStoreArtifacts(workspaceDir: string = '.'): boolean {
    return hasMemoryStoreArtifacts(path.join(workspaceDir, '.hypersabmemory'));
  }

  /**
   * Returns all memory records (active, superseded, forgotten) from one locked authoritative snapshot.
   */
  public getAll(): MemoryRecord[] {
    return this.store.getAll();
  }

  /**
   * Authoritative read-only store health check under the exclusive lock.
   */
  public inspectStoreHealth(): {
    records: MemoryRecord[];
    primaryPresent: boolean;
    primaryValid: boolean;
    storageState: MemoryStoreStateClassification;
    recoveredFrom?: string;
  } {
    return this.store.inspectHealth();
  }

  /**
   * Returns all active memory records (unranked) for corpus-level scoring.
   */
  public getActive(): MemoryRecord[] {
    return this.store.getActive();
  }

  private formatSummary(active: MemoryRecord[]): string {
    if (active.length === 0) return 'No stored memories yet.';
    const latest = active.slice(-3).map(m => `[${m.category}] ${m.content}`).join(' | ');
    return `${active.length} items recorded. Latest: ${latest}`;
  }

  /**
   * Returns a concise summary of persistent memory for agent context headers.
   */
  public getSummary(): string {
    return this.formatSummary(this.store.getActive());
  }

  /** Newest-first ledger rows for the dashboard memory pane. */
  public getLedger(limit = 4): Array<{ date: string; tag: string; text: string }> {
    return this.store.getActive().slice(-50).reverse().slice(0, limit).map(r => ({
      date: r.timestamp.slice(0, 10),
      tag: r.category,
      text: r.content
    }));
  }

  /** Total vs active record counts for the dashboard stats strip. */
  public getCounts(): { recorded: number; active: number } {
    const all = this.store.getAll();
    return {
      recorded: all.length,
      active: all.filter(r => (r.status ?? 'active') === 'active').length
    };
  }

  /** Capture one coherent active snapshot under lock before computing summary and context block. */
  public getContextSnapshot(): { active: MemoryRecord[]; summary: string; contextBlock: string } {
    const active = this.store.getActive();
    const summary = this.formatSummary(active);
    return {
      active,
      summary,
      contextBlock: buildContextBlock(active, summary)
    };
  }

  /** Capture one coherent snapshot under lock for dashboard status rendering. */
  public getDashboardSnapshot(limit = 24): {
    summary: string;
    records: Array<{ date: string; tag: string; text: string }>;
    counts: { recorded: number; active: number };
  } {
    const all = this.store.getAll();
    const active = all.filter(r => (r.status ?? 'active') === 'active');
    return {
      summary: this.formatSummary(active),
      records: active.slice(-50).reverse().slice(0, limit).map(r => ({
        date: r.timestamp.slice(0, 10),
        tag: r.category,
        text: r.content
      })),
      counts: {
        recorded: all.length,
        active: active.length
      }
    };
  }

  public getContextBlock(): string {
    return this.getContextSnapshot().contextBlock;
  }

  private isDuplicateOrContradiction(existing: string, incoming: string): boolean {
    const a = existing.toLowerCase().replace(/\s+/g, ' ').trim();
    const b = incoming.toLowerCase().replace(/\s+/g, ' ').trim();
    if (a === b) return true;
    const prefixLen = Math.min(48, b.length, a.length);
    if (prefixLen < 16) return false;
    return a.includes(b.slice(0, prefixLen)) || b.includes(a.slice(0, prefixLen));
  }

  /**
   * Synchronizes current active memory state to project Memory.md file.
   */
  public syncToMemoryFile(): void {
    if (!fs.existsSync(this.memoryFilePath)) {
      return;
    }

    try {
      const records = this.store.getActive();
      const recordsFormatted = records.map(r => {
        const lines = [
          `- **[${r.category.toUpperCase()}]** (${new Date(r.timestamp).toLocaleTimeString()}) [${r.status ?? 'active'}]: ${r.content}`
        ];
        if (r.intent) lines.push(`  - intent: ${r.intent}`);
        if (r.artifacts?.length) lines.push(`  - artifacts: ${r.artifacts.join(', ')}`);
        if (r.errorsAndFixes) lines.push(`  - fix: ${r.errorsAndFixes}`);
        if (r.nextSteps) lines.push(`  - next: ${r.nextSteps}`);
        return lines.join('\n');
      }).join('\n');

      const content = fs.readFileSync(this.memoryFilePath, 'utf-8');
      const newline = content.includes('\r\n') ? '\r\n' : '\n';
      const newSection = [
        MEMORY_INDEX_START_MARKER,
        MEMORY_INDEX_NON_AUTH_COMMENT,
        MEMORY_INDEX_HEADING,
        recordsFormatted || 'No records logged yet.',
        MEMORY_INDEX_END_MARKER
      ].join(newline);

      const lines = content.split(/\r?\n/);
      let inFence = false;
      let boundedStart = -1;
      let boundedEnd = -1;
      let unmarkedStart = -1;
      let unmarkedEnd = lines.length;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (FENCE_TOGGLE_RE.test(line)) {
          inFence = !inFence;
          continue;
        }
        if (inFence) continue;
        const trimmed = line.trim();
        if (boundedStart === -1 && trimmed === MEMORY_INDEX_START_MARKER) {
          boundedStart = i;
        } else if (boundedStart !== -1 && boundedEnd === -1 && trimmed === MEMORY_INDEX_END_MARKER) {
          boundedEnd = i;
          break;
        } else if (unmarkedStart === -1 && trimmed === MEMORY_INDEX_HEADING) {
          unmarkedStart = i;
        } else if (unmarkedStart !== -1 && unmarkedEnd === lines.length && HEADING_L1_L2_RE.test(line)) {
          unmarkedEnd = i;
        }
      }

      let updated: string;
      if (boundedStart !== -1 && boundedEnd !== -1) {
        const nextLines = [
          ...lines.slice(0, boundedStart),
          ...newSection.split(newline),
          ...lines.slice(boundedEnd + 1)
        ];
        updated = nextLines.join(newline);
      } else if (unmarkedStart !== -1) {
        const tail = lines.slice(unmarkedEnd);
        const replacementLines = newSection.split(newline);
        if (tail.length > 0 && tail[0].trim() !== '') {
          replacementLines.push('');
        }
        const nextLines = [...lines.slice(0, unmarkedStart), ...replacementLines, ...tail];
        updated = nextLines.join(newline);
      } else {
        const trimmedEnd = content.trimEnd();
        updated = trimmedEnd
          ? `${trimmedEnd}${newline}${newline}${newSection}${newline}`
          : `${newSection}${newline}`;
      }

      fs.writeFileSync(this.memoryFilePath, updated, 'utf-8');
    } catch (err) {
      if (err instanceof MemoryStoreIntegrityError || err instanceof LockAcquireError) {
        throw err;
      }
      console.error('[HyperSABMemory :: TemporalMemoryEngine] Failed to sync Memory.md:', err);
    }
  }
}
