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
export const MEMORY_LOG_LEGACY_OMITTED_NOTICE =
  '<!-- Ambiguous legacy unmarked Persistent Memory Index section withheld through end of file to prevent leaking stale or unverified entries (original Memory.md bytes preserved on disk). Query hypersabmemory://context-block for authoritative current memory. -->';
export const MEMORY_LOG_MALFORMED_OMITTED_NOTICE =
  '<!-- Incomplete, malformed, or duplicate generated index markers withheld conservatively to prevent leaking stale entries (original Memory.md bytes preserved on disk). Query hypersabmemory://context-block for authoritative current memory. -->';

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;

export interface LineSpan {
  start: number;
  end: number;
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
 * Validates generated projection body lines (including all interpolated record fields) before writing
 * so arbitrary memory payloads cannot introduce structural boundary markers, headings, or unclosed fences.
 */
export function validateGeneratedProjectionBody(
  bodyLines: string[]
): { safe: true } | { safe: false; reason: string } {
  let activeFence: { char: '`' | '~'; len: number } | null = null;
  for (const rawLine of bodyLines) {
    for (const line of rawLine.split(/\r?\n|\r/)) {
      if (line.includes(MEMORY_INDEX_START_MARKER)) {
        return { safe: false, reason: 'payload_contains_start_marker' };
      }
      if (line.includes(MEMORY_INDEX_END_MARKER)) {
        return { safe: false, reason: 'payload_contains_end_marker' };
      }
      if (line.trim() === MEMORY_INDEX_HEADING) {
        return { safe: false, reason: 'payload_contains_index_heading' };
      }
      if (activeFence) {
        const closeRe = new RegExp(`^\\s*${activeFence.char}{${activeFence.len},}\\s*$`);
        if (closeRe.test(line)) {
          activeFence = null;
        }
        continue;
      }
      const fenceMatch = line.match(FENCE_OPEN_RE);
      if (fenceMatch) {
        const token = fenceMatch[1];
        const rest = line.slice(fenceMatch[0].length);
        if (token[0] !== '`' || !rest.includes('`')) {
          activeFence = { char: token[0] as '`' | '~', len: token.length };
        }
      }
    }
  }
  if (activeFence !== null) {
    return { safe: false, reason: 'payload_contains_unclosed_fence' };
  }
  return { safe: true };
}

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
 * Returns true when candidatePath resolves to the workspace root Memory.md file.
 */
export function isRootMemoryMarkdownPath(workspaceDir: string, candidatePath: string): boolean {
  const rootMemoryPath = path.resolve(workspaceDir, 'Memory.md');
  const resolvedCandidate = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(workspaceDir, candidatePath);
  return process.platform === 'win32'
    ? resolvedCandidate.toLowerCase() === rootMemoryPath.toLowerCase()
    : resolvedCandidate === rootMemoryPath;
}

/**
 * Sanitizes root Memory.md text across every agent-facing retrieval surface without
 * affecting other Markdown documents or altering on-disk bytes/SHA-256 hashes.
 */
export function sanitizeWorkspaceMarkdownSource(workspaceDir: string, sourcePath: string, rawText: string): string {
  return isRootMemoryMarkdownPath(workspaceDir, sourcePath)
    ? sanitizeMemoryLogProjection(rawText)
    : rawText;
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
   * Only rewrites generated spans with validated START..END boundaries (or appends to a clean file).
   * Ambiguous legacy unmarked sections and malformed/duplicate markers are preserved unchanged.
   */
  public syncToMemoryFile(): void {
    if (!fs.existsSync(this.memoryFilePath)) {
      return;
    }

    try {
      const records = this.store.getActive();
      const content = fs.readFileSync(this.memoryFilePath, 'utf-8');
      const newline = content.includes('\r\n') ? '\r\n' : '\n';
      const lines = content.split(/\r?\n/);
      const analysis = analyzeMemoryProjection(lines);

      if (analysis.kind === 'ambiguous_legacy') {
        console.warn(
          '[HyperSABMemory :: TemporalMemoryEngine] Skipping Memory.md projection sync: ambiguous legacy "## Persistent Memory Index" section has no validated start/end markers. Original file preserved unchanged; authoritative current memory remains available via hypersabmemory://context-block.'
        );
        return;
      }

      if (analysis.kind === 'malformed_or_duplicate') {
        console.warn(
          `[HyperSABMemory :: TemporalMemoryEngine] Skipping Memory.md projection sync: malformed or duplicate generated index markers (${analysis.reason}). Original file preserved unchanged; authoritative current memory remains available via hypersabmemory://context-block.`
        );
        return;
      }

      if (analysis.kind === 'unclosed_fence') {
        console.warn(
          `[HyperSABMemory :: TemporalMemoryEngine] Skipping Memory.md projection sync: document ends inside an unclosed Markdown code fence (starting at line ${analysis.fenceStart + 1}). Original file preserved unchanged; authoritative current memory remains available via hypersabmemory://context-block.`
        );
        return;
      }

      const recordsFormatted = records.map(r => {
        const entryLines = [
          `- **[${r.category.toUpperCase()}]** (${new Date(r.timestamp).toLocaleTimeString()}) [${r.status ?? 'active'}]: ${r.content}`
        ];
        if (r.intent) entryLines.push(`  - intent: ${r.intent}`);
        if (r.artifacts?.length) entryLines.push(`  - artifacts: ${r.artifacts.join(', ')}`);
        if (r.errorsAndFixes) entryLines.push(`  - fix: ${r.errorsAndFixes}`);
        if (r.nextSteps) entryLines.push(`  - next: ${r.nextSteps}`);
        return entryLines.join(newline);
      }).join(newline);

      const bodyLines = recordsFormatted ? recordsFormatted.split(/\r?\n/) : ['No records logged yet.'];
      const bodyValidation = validateGeneratedProjectionBody(bodyLines);
      if (!bodyValidation.safe) {
        console.warn(
          `[HyperSABMemory :: TemporalMemoryEngine] Skipping Memory.md projection sync: unsafe record payload (${bodyValidation.reason}). Original file preserved unchanged; authoritative current memory remains available via hypersabmemory://context-block.`
        );
        return;
      }

      const newSectionLines = [
        MEMORY_INDEX_START_MARKER,
        MEMORY_INDEX_NON_AUTH_COMMENT,
        MEMORY_INDEX_HEADING,
        ...bodyLines,
        MEMORY_INDEX_END_MARKER
      ];

      let updated: string;
      let expectedStart: number;
      if (analysis.kind === 'single_bounded') {
        expectedStart = analysis.span.start;
        const nextLines = [
          ...lines.slice(0, analysis.span.start),
          ...newSectionLines,
          ...lines.slice(analysis.span.end + 1)
        ];
        updated = nextLines.join(newline);
      } else {
        const trimmedEnd = content.trimEnd();
        expectedStart = trimmedEnd ? trimmedEnd.split(/\r?\n/).length + 1 : 0;
        const newSection = newSectionLines.join(newline);
        updated = trimmedEnd
          ? `${trimmedEnd}${newline}${newline}${newSection}${newline}`
          : `${newSection}${newline}`;
      }
      const expectedEnd = expectedStart + newSectionLines.length - 1;
      const proposedAnalysis = analyzeMemoryProjection(updated.split(/\r?\n/));
      if (
        proposedAnalysis.kind !== 'single_bounded' ||
        proposedAnalysis.span.start !== expectedStart ||
        proposedAnalysis.span.end !== expectedEnd
      ) {
        console.warn(
          '[HyperSABMemory :: TemporalMemoryEngine] Skipping Memory.md projection sync: proposed_projection_invalid (proposed document failed boundary validation). Original file preserved unchanged; authoritative current memory remains available via hypersabmemory://context-block.'
        );
        return;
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
