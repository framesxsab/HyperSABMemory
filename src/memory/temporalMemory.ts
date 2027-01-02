import { observe } from '../harness/requestTrace.js';
/**
 * HyperSABMemory — Temporal Persistent Memory Layer
 * Serves as the persistent reference memory engine, maintaining cross-session state,
 * semantic memory indexing, and conservative read-side Memory.md boundary protection.
 */

import * as path from 'path';
import {
  applyWorkspaceSourcePolicy,
  isProtectedMemoryFilePath
} from '../harness/safeWorkspaceSource.js';
import { normalizeMemoryEvidenceInput } from '../harness/memoryEvidence.js';
import { buildContextBlock } from './contextBlock.js';
import {
  type ActiveMemorySnapshotToken,
  type MemoryStoreStateClassification,
  SqliteStore,
  MemoryRecord,
  StructuredMemory,
  hasMemoryStoreArtifacts
} from './sqliteStore.js';
import { FtsStore, hasFtsStoreArtifacts, type SupersessionCandidateGroup } from './ftsStore.js';
import { resolveStorageBackend, type StorageBackendKind } from './storageBackend.js';
import { normalizePathKey } from './retrievalPrimitives.js';
import { SEED_TAG } from './seeding.js';

export const MEMORY_INDEX_START_MARKER = '<!-- HYPERSABMEMORY:MEMORY_INDEX:START -->';
export const MEMORY_INDEX_END_MARKER = '<!-- HYPERSABMEMORY:MEMORY_INDEX:END -->';
export const MEMORY_INDEX_HEADING = '## Persistent Memory Index';
export const MEMORY_INDEX_NON_AUTH_COMMENT =
  '<!-- Non-authoritative generated projection. Use hypersabmemory://context-block for authoritative current memory. -->';
export const MEMORY_LOG_HISTORICAL_NOTICE =
  '<!-- Historical workspace notes from Memory.md (automatic projection retired). Query hypersabmemory://context-block for authoritative current memory. -->';
export const MEMORY_LOG_UNSAFE_NOTICE =
  '<!-- Historical Memory.md could not be safely verified within workspace boundaries and was withheld. Query hypersabmemory://context-block for authoritative current memory. -->';
export const MEMORY_LOG_OMITTED_NOTICE =
  '<!-- HyperSABMemory generated Persistent Memory Index omitted from memory-log to prevent stale projections. Query hypersabmemory://context-block for authoritative current memory. -->';
export const MEMORY_LOG_LEGACY_OMITTED_NOTICE =
  '<!-- Ambiguous legacy unmarked Persistent Memory Index section withheld through end of file to prevent leaking stale or unverified entries (original Memory.md bytes preserved on disk). Query hypersabmemory://context-block for authoritative current memory. -->';
export const MEMORY_LOG_MALFORMED_OMITTED_NOTICE =
  '<!-- Incomplete, malformed, or duplicate generated index markers withheld conservatively to prevent leaking stale entries (original Memory.md bytes preserved on disk). Query hypersabmemory://context-block for authoritative current memory. -->';

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;

export type { ActiveMemorySnapshotToken } from './sqliteStore.js';

export interface LineSpan {
  start: number;
  end: number;
}

export interface InvalidationHistoryEntry {
  record: MemoryRecord;
  status: 'forgotten' | 'superseded';
  invalidAt?: string;
  supersededBy?: string;
  invalidationReason?: string;
  replacedBy?: MemoryRecord;
}

export type MalformedProjectionReason =
  | 'duplicate_markers'
  | 'nested_start'
  | 'unclosed_start'
  | 'stray_end'
  | 'fenced_markers'
  | 'malformed_marker';

export type MemoryProjectionAnalysis =
  | { kind: 'clean'; omitSpans: [] }
  | { kind: 'unclosed_fence'; fenceStart: number; omitSpans: [] }
  | { kind: 'single_bounded'; span: LineSpan; omitSpans: [LineSpan] }
  | { kind: 'ambiguous_legacy'; legacySpans: LineSpan[]; boundedSpans: LineSpan[]; omitSpans: LineSpan[] }
  | { kind: 'malformed_or_duplicate'; reason: MalformedProjectionReason; omitSpans: LineSpan[] };

/**
 * Classifies generated-index boundaries in Memory.md conservatively without building a full Markdown parser.
 * Never treats fenced markers/headings as safe; detects unclosed EOF fences, single validated START..END spans,
 * ambiguous unmarked legacy sections, and malformed/duplicate/fenced boundary markers.
 */
export function analyzeMemoryProjection(lines: string[]): MemoryProjectionAnalysis {
  const markers: Array<{ type: 'start' | 'end'; line: number }> = [];
  const headings: number[] = [];
  const fencedBoundarySpans: LineSpan[] = [];
  const inlineMarkerSpans: LineSpan[] = [];
  let hasFencedBoundary = false;
  let hasInlineMarker = false;

  let activeFence: { char: '`' | '~'; len: number; startLine: number; hasBoundary: boolean } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const isExactStart = trimmed === MEMORY_INDEX_START_MARKER;
    const isExactEnd = trimmed === MEMORY_INDEX_END_MARKER;
    const isExactHeading = trimmed === MEMORY_INDEX_HEADING;
    const hasStartSub = isExactStart || line.includes(MEMORY_INDEX_START_MARKER);
    const hasEndSub = isExactEnd || line.includes(MEMORY_INDEX_END_MARKER);

    if (isExactStart) {
      markers.push({ type: 'start', line: i });
    } else if (isExactEnd) {
      markers.push({ type: 'end', line: i });
    } else if (hasStartSub || hasEndSub) {
      hasInlineMarker = true;
      inlineMarkerSpans.push({ start: i, end: i });
      if (hasStartSub) markers.push({ type: 'start', line: i });
      if (hasEndSub) markers.push({ type: 'end', line: i });
    }

    if (isExactHeading) {
      headings.push(i);
    }

    const hasBoundaryOnLine = hasStartSub || hasEndSub || isExactHeading;
    if (hasBoundaryOnLine && activeFence !== null) {
      hasFencedBoundary = true;
      activeFence.hasBoundary = true;
    }

    if (activeFence) {
      const closeRe = new RegExp(`^\\s*${activeFence.char}{${activeFence.len},}\\s*$`);
      if (closeRe.test(line)) {
        if (activeFence.hasBoundary) {
          fencedBoundarySpans.push({ start: activeFence.startLine, end: i });
        }
        activeFence = null;
      }
      continue;
    }

    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const token = fenceMatch[1];
      const rest = line.slice(fenceMatch[0].length);
      // Avoid classifying single-line inline backtick spans (e.g. ```code```) as unclosed fences.
      if (token[0] !== '`' || !rest.includes('`')) {
        activeFence = {
          char: token[0] as '`' | '~',
          len: token.length,
          startLine: i,
          hasBoundary: hasBoundaryOnLine
        };
        if (hasBoundaryOnLine) {
          hasFencedBoundary = true;
        }
      }
    }
  }

  if (activeFence !== null && activeFence.hasBoundary && lines.length > 0) {
    fencedBoundarySpans.push({ start: activeFence.startLine, end: lines.length - 1 });
  }

  let openStart: number | null = null;
  let lastClosedEnd = -1;
  let startCount = 0;
  let endCount = 0;
  let hasNestedStart = false;
  let hasUnclosedStart = false;
  let hasStrayEnd = false;
  const boundedSpans: LineSpan[] = [];
  const malformedSpans: LineSpan[] = [];

  for (const marker of markers) {
    if (marker.type === 'start') {
      startCount += 1;
      if (openStart === null) {
        openStart = marker.line;
      } else {
        hasNestedStart = true;
      }
    } else {
      endCount += 1;
      if (openStart !== null) {
        boundedSpans.push({ start: openStart, end: marker.line });
        lastClosedEnd = marker.line;
        openStart = null;
      } else {
        hasStrayEnd = true;
        malformedSpans.push({ start: lastClosedEnd + 1, end: marker.line });
        lastClosedEnd = marker.line;
      }
    }
  }

  if (openStart !== null && lines.length > 0) {
    hasUnclosedStart = true;
    malformedSpans.push({ start: openStart, end: lines.length - 1 });
  }

  const coveredLines = new Set<number>();
  for (const span of [...boundedSpans, ...malformedSpans]) {
    for (let idx = span.start; idx <= span.end; idx++) {
      coveredLines.add(idx);
    }
  }

  const legacySpans: LineSpan[] = [];
  for (const headingLine of headings) {
    if (coveredLines.has(headingLine)) {
      continue;
    }
    let sectionEnd = lines.length;
    for (let k = headingLine + 1; k < lines.length; k++) {
      if (coveredLines.has(k)) {
        sectionEnd = k;
        break;
      }
    }
    legacySpans.push({ start: headingLine, end: sectionEnd - 1 });
  }

  if (
    hasFencedBoundary ||
    hasInlineMarker ||
    hasUnclosedStart ||
    hasStrayEnd ||
    hasNestedStart ||
    boundedSpans.length > 1
  ) {
    const reason: MalformedProjectionReason = hasFencedBoundary
      ? 'fenced_markers'
      : hasUnclosedStart
        ? 'unclosed_start'
        : hasStrayEnd
          ? 'stray_end'
          : hasNestedStart
            ? 'nested_start'
            : hasInlineMarker
              ? 'malformed_marker'
              : 'duplicate_markers';
    const allAmbiguousSpans = [
      ...boundedSpans,
      ...malformedSpans,
      ...legacySpans,
      ...fencedBoundarySpans,
      ...inlineMarkerSpans
    ];
    const lastLine = Math.max(0, lines.length - 1);
    const envelopeStart = allAmbiguousSpans.length > 0 ? Math.min(...allAmbiguousSpans.map(s => s.start)) : 0;
    const maxSpanEnd = allAmbiguousSpans.length > 0 ? Math.max(...allAmbiguousSpans.map(s => s.end)) : lastLine;
    const hasUnboundedTail =
      hasUnclosedStart ||
      hasInlineMarker ||
      legacySpans.length > 0 ||
      activeFence !== null ||
      startCount > endCount;
    const envelopeEnd = hasUnboundedTail ? lastLine : maxSpanEnd;
    return {
      kind: 'malformed_or_duplicate',
      reason,
      omitSpans: lines.length > 0 ? [{ start: envelopeStart, end: envelopeEnd }] : []
    };
  }

  if (legacySpans.length > 0) {
    const combinedSpans = [...boundedSpans, ...legacySpans];
    const envelopeStart = Math.min(...combinedSpans.map(s => s.start));
    const envelopeEnd = Math.max(envelopeStart, lines.length - 1);
    return {
      kind: 'ambiguous_legacy',
      legacySpans,
      boundedSpans,
      omitSpans: lines.length > 0 ? [{ start: envelopeStart, end: envelopeEnd }] : []
    };
  }

  if (boundedSpans.length === 1) {
    return {
      kind: 'single_bounded',
      span: boundedSpans[0],
      omitSpans: [boundedSpans[0]]
    };
  }

  if (activeFence !== null) {
    return { kind: 'unclosed_fence', fenceStart: activeFence.startLine, omitSpans: [] };
  }

  return { kind: 'clean', omitSpans: [] };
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
 * Withholds generated and ambiguous/malformed Persistent Memory Index spans from Memory.md
 * before exposing it through agent-facing resources or tools, without attempting line-level
 * parsing inside unmarked legacy sections and without modifying Memory.md on disk.
 */
export function sanitizeMemoryLogProjection(raw: string): string {
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  const endsWithNewline = raw.endsWith('\n') || raw.endsWith('\r');
  const lines = raw.split(/\r?\n/);

  const analysis = analyzeMemoryProjection(lines);
  if (analysis.kind === 'clean' || analysis.kind === 'unclosed_fence') {
    return raw;
  }

  const working: string[] = [];
  let noticeInserted = false;
  let spanIdx = 0;

  const appendNoticeOnce = (): void => {
    if (noticeInserted) return;
    noticeInserted = true;
    working.push(MEMORY_LOG_OMITTED_NOTICE);
    if (analysis.kind === 'ambiguous_legacy') {
      working.push(MEMORY_LOG_LEGACY_OMITTED_NOTICE);
    } else if (analysis.kind === 'malformed_or_duplicate') {
      working.push(MEMORY_LOG_MALFORMED_OMITTED_NOTICE);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    while (spanIdx < analysis.omitSpans.length && i > analysis.omitSpans[spanIdx].end) {
      spanIdx += 1;
    }
    const activeSpan = analysis.omitSpans[spanIdx];
    if (activeSpan && i >= activeSpan.start && i <= activeSpan.end) {
      appendNoticeOnce();
      i = activeSpan.end;
      continue;
    }
    working.push(lines[i]);
  }

  const finalLines = collapseSurroundingBlanks(working);
  while (finalLines.length > 0 && finalLines[finalLines.length - 1] === '' && !endsWithNewline) {
    finalLines.pop();
  }
  const joined = finalLines.join(newline);
  return endsWithNewline && !joined.endsWith(newline) ? `${joined}${newline}` : joined;
}

/**
 * Returns true when candidatePath resolves to the workspace root Memory.md file via canonical
 * containment or hard-link inode identity.
 */
export function isRootMemoryMarkdownPath(workspaceDir: string, candidatePath: string): boolean {
  return isProtectedMemoryFilePath(workspaceDir, candidatePath);
}

/**
 * Sanitizes root Memory.md aliases and copied generated/legacy projection text across every
 * agent-facing retrieval surface without altering on-disk bytes/SHA-256 hashes.
 */
export function sanitizeWorkspaceMarkdownSource(workspaceDir: string, sourcePath: string, rawText: string): string {
  return applyWorkspaceSourcePolicy(rawText, isProtectedMemoryFilePath(workspaceDir, sourcePath));
}

export class TemporalMemoryEngine {
  private workspaceDir: string;
  private store: SqliteStore | FtsStore;
  private backend: StorageBackendKind;

  constructor(workspaceDir: string = '.', options?: { backend?: StorageBackendKind }) {
    this.workspaceDir = workspaceDir;
    const memoryDir = path.join(workspaceDir, '.hypersabmemory');
    this.backend = resolveStorageBackend(memoryDir, options?.backend);
    this.store = this.backend === 'fts5' ? new FtsStore(memoryDir, true) : new SqliteStore(memoryDir, true);
  }

  public getStorageBackend(): StorageBackendKind {
    return this.backend;
  }

  public getFtsStore(): FtsStore | undefined {
    return this.store instanceof FtsStore ? this.store : undefined;
  }

  public close(): void {
    if (this.store instanceof FtsStore) {
      this.store.close();
    }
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
    options?: { syncMemoryFile?: boolean; exactDedupeOnly?: boolean }
  ): MemoryRecord {
    if (!content || !content.trim()) {
      throw new Error('content must be a non-empty string');
    }
    const normalizedEvidence = structured?.evidence !== undefined
      ? normalizeMemoryEvidenceInput(this.workspaceDir, structured.evidence)
      : undefined;
    if (structured?.supersedesIds !== undefined) {
      if (!Array.isArray(structured.supersedesIds) || structured.supersedesIds.some((item) => typeof item !== 'string' || !item.trim())) {
        throw new Error('supersedesIds must be an array of non-empty memory ID strings');
      }
    }
    const explicitIds = structured?.supersedesIds?.length
      ? [...new Set(structured.supersedesIds.map((item) => item.trim()))]
      : undefined;
    const reason = structured?.invalidationReason?.trim();
    const id = `mem_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    return this.store.setAndSupersede({
      id,
      category,
      content,
      tags,
      status: 'active',
      ...(structured?.intent ? { intent: structured.intent } : {}),
      ...(structured?.artifacts?.length ? { artifacts: structured.artifacts } : {}),
      ...(normalizedEvidence?.length ? { evidence: normalizedEvidence } : {}),
      ...(structured?.errorsAndFixes ? { errorsAndFixes: structured.errorsAndFixes } : {}),
      ...(structured?.nextSteps ? { nextSteps: structured.nextSteps } : {})
    }, explicitIds?.length
      ? () => false
      : (existing, incoming) => this.shouldAutoSupersede(existing, incoming), {
      ...(explicitIds?.length ? { explicitSupersedeIds: explicitIds } : {}),
      ...(reason ? { invalidationReason: reason } : {})
    });
  }

  /**
   * Explicitly replace one or more outdated active decisions/records with an acknowledged
   * successor, atomically superseding target IDs and preserving full invalidation history.
   */
  public supersedeDecision(
    targetIds: string | string[],
    replacement: {
      category?: MemoryRecord['category'];
      content: string;
      tags?: string[];
      structured?: Omit<StructuredMemory, 'supersedesIds' | 'invalidationReason'>;
      reason?: string;
    }
  ): MemoryRecord {
    const ids = (Array.isArray(targetIds) ? targetIds : [targetIds]).map((id) => id.trim()).filter(Boolean);
    if (!ids.length) {
      throw new Error('supersedeDecision requires at least one target memory ID');
    }
    return this.remember(
      replacement.category ?? 'decision',
      replacement.content,
      replacement.tags ?? [],
      {
        ...(replacement.structured ?? {}),
        supersedesIds: ids,
        ...(replacement.reason ? { invalidationReason: replacement.reason } : {})
      }
    );
  }

  /**
   * Returns preserved invalidation history (`superseded` and `forgotten` records with replacement links).
   * When `recordId` is provided, follows the replacement chain originating from or reaching `recordId`.
   */
  public getInvalidationHistory(recordId?: string): InvalidationHistoryEntry[] {
    const all = this.store.getAll();
    const byId = new Map(all.map((rec) => [rec.id, rec]));
    const resolveSupersededBy = (rec: MemoryRecord): string | undefined => {
      if (rec.supersededBy) return rec.supersededBy;
      const tag = rec.tags?.find((item) => item.startsWith('superseded-by:'));
      return tag ? tag.slice('superseded-by:'.length) : undefined;
    };
    const toEntry = (rec: MemoryRecord): InvalidationHistoryEntry => {
      const supersededBy = rec.status === 'superseded' ? resolveSupersededBy(rec) : undefined;
      return {
        record: rec,
        status: rec.status as 'forgotten' | 'superseded',
        ...(rec.invalidAt ? { invalidAt: rec.invalidAt } : {}),
        ...(supersededBy ? { supersededBy, ...(byId.get(supersededBy) ? { replacedBy: byId.get(supersededBy) } : {}) } : {}),
        ...(rec.invalidationReason ? { invalidationReason: rec.invalidationReason } : {})
      };
    };

    if (!recordId) {
      return all
        .filter((rec) => rec.status === 'superseded' || rec.status === 'forgotten')
        .map(toEntry);
    }

    const visited = new Set<string>();
    const chain: InvalidationHistoryEntry[] = [];
    const queue = [recordId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const rec = byId.get(id);
      if (!rec) continue;
      if (rec.status === 'superseded' || rec.status === 'forgotten') {
        chain.push(toEntry(rec));
      }
      const nextId = rec.status === 'superseded' ? resolveSupersededBy(rec) : undefined;
      if (nextId && !visited.has(nextId)) queue.push(nextId);
      for (const prevId of rec.supersedesIds ?? (rec.supersedes ? [rec.supersedes] : [])) {
        if (!visited.has(prevId)) queue.push(prevId);
      }
    }
    return chain;
  }

  public forget(id: string): MemoryRecord | undefined {
    return this.store.forget(id);
  }

  /** Reversibly archives an active memory (no deletion, no age-based expiry). */
  public archive(id: string, reason?: string): MemoryRecord | undefined {
    return this.store.archive(id, reason);
  }

  /** Restores an archived memory back to active (never resurrects forgotten or superseded). */
  public unarchive(id: string): MemoryRecord | undefined {
    return this.store.unarchive(id);
  }

  /** Returns all reversibly archived records. */
  public getArchived(): MemoryRecord[] {
    return this.store.getArchived();
  }

  /**
   * Read-only advisory helper listing groups of active records that share an exact
   * normalized artifact path or exact (category, intent). Never retires anything automatically.
   */
  public findSupersessionCandidates(): SupersessionCandidateGroup[] {
    const active = this.store.getActive();
    const byArtifact = new Map<string, MemoryRecord[]>();
    const byIntent = new Map<string, MemoryRecord[]>();
    for (const rec of active) {
      if ((rec.tags ?? []).includes(SEED_TAG)) continue;
      for (const art of rec.artifacts ?? []) {
        const key = normalizePathKey(art);
        if (!key) continue;
        const list = byArtifact.get(key) ?? [];
        list.push(rec);
        byArtifact.set(key, list);
      }
      if (rec.intent?.trim()) {
        const key = `${rec.category}\0${rec.intent.trim().toLowerCase()}`;
        const list = byIntent.get(key) ?? [];
        list.push(rec);
        byIntent.set(key, list);
      }
    }
    const groups: SupersessionCandidateGroup[] = [];
    for (const [key, list] of byArtifact) {
      if (list.length < 2) continue;
      groups.push({
        key,
        reason: 'shared_artifact',
        recordIds: list.map((r) => r.id),
        records: list.map((r) => ({ id: r.id, category: r.category, timestamp: r.timestamp, content: r.content }))
      });
    }
    for (const [key, list] of byIntent) {
      if (list.length < 2) continue;
      groups.push({
        key: key.replace('\0', ' · '),
        reason: 'shared_category_intent',
        recordIds: list.map((r) => r.id),
        records: list.map((r) => ({ id: r.id, category: r.category, timestamp: r.timestamp, content: r.content }))
      });
    }
    return groups;
  }

  /**
   * Searches persistent memory records by query (active facts only).
   */
  public query(searchTerm: string, limit: number = 25): MemoryRecord[] {
    const matches = this.store.search(searchTerm).filter(record => (record.status ?? 'active') === 'active');
    observe('substring', () => ({ candidates: matches.length, limit, excluded: Math.max(0, matches.length - limit) }));
    return matches.slice(0, limit);
  }

  /**
   * Returns true if `.hypersabmemory/` contains any memory store persistence artifact
   * (primary, `.bak`, `.tmp`, `.pending.json`, `.tombstones.ndjson`, or `.lock`).
   */
  public static hasStoreArtifacts(workspaceDir: string = '.'): boolean {
    const memoryDir = path.join(workspaceDir, '.hypersabmemory');
    return hasMemoryStoreArtifacts(memoryDir) || hasFtsStoreArtifacts(memoryDir);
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

  public getActiveSnapshot(prev?: ActiveMemorySnapshotToken): {
    reused: boolean;
    records: MemoryRecord[];
    token?: ActiveMemorySnapshotToken;
  } {
    return this.store.getActiveSnapshot(prev);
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

  /** Total vs active record counts (plus archived breakdown) for the dashboard stats strip. */
  public getCounts(): { recorded: number; active: number; archived: number } {
    const c = this.store.getCounts();
    return {
      recorded: c.recorded,
      active: c.active,
      archived: c.archived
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
    counts: { recorded: number; active: number; archived: number };
  } {
    const counts = this.store.getCounts();
    const active = this.store.getActive();
    return {
      summary: this.formatSummary(active),
      records: active.slice(-50).reverse().slice(0, limit).map(r => ({
        date: r.timestamp.slice(0, 10),
        tag: r.category,
        text: r.content
      })),
      counts: {
        recorded: counts.recorded,
        active: counts.active,
        archived: counts.archived
      }
    };
  }

  public getContextBlock(): string {
    return this.getContextSnapshot().contextBlock;
  }

  private shouldAutoSupersede(existing: MemoryRecord, incoming: MemoryRecord): boolean {
    if (existing.category !== incoming.category) return false;
    if ((existing.tags ?? []).includes(SEED_TAG)) return false;

    // Preserve case and exact internal whitespace so code-sensitive identifiers,
    // case-sensitive paths, and quoted literals are never silently merged.
    const normField = (value?: string) => (value ?? '').trim();
    // Automatic supersession is restricted to genuine normalized duplicates with equivalent
    // structured metadata. Materially different facts (including shared prefixes, embedded
    // shorter statements, or differing tags/evidence/guidance) require explicit supersession
    // via supersedeDecision() or supersedesIds.
    if (normField(existing.content) !== normField(incoming.content)) {
      return false;
    }

    const normEvidence = (refs?: MemoryRecord['evidence']) =>
      [...new Set(
        (refs ?? [])
          .map((ref) => `${ref.path.replace(/\\/g, '/').trim()}\0${ref.sha256.toLowerCase()}\0${ref.sourceKind ?? ''}`)
      )]
        .sort()
        .join('\n');
    const normArtifacts = (items?: string[]) =>
      [...new Set((items ?? []).map((item) => item.replace(/\\/g, '/').trim()).filter(Boolean))]
        .sort()
        .join('\0');
    const normTags = (items?: string[]) =>
      [...new Set((items ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean))]
        .sort()
        .join('\0');

    return (
      normEvidence(existing.evidence) === normEvidence(incoming.evidence) &&
      normArtifacts(existing.artifacts) === normArtifacts(incoming.artifacts) &&
      normTags(existing.tags) === normTags(incoming.tags) &&
      normField(existing.nextSteps) === normField(incoming.nextSteps) &&
      normField(existing.errorsAndFixes) === normField(incoming.errorsAndFixes) &&
      normField(existing.intent) === normField(incoming.intent)
    );
  }

  /**
   * Retained as a backward-compatible no-op.
   * Automatic Memory.md index projection is retired in R10 so existing documents stay byte-for-byte
   * preserved and authoritative memory lives solely in the Context Block and query/store APIs.
   */
  public syncToMemoryFile(): void {
    // Intentionally a no-op (R10 projection retirement).
  }
}
