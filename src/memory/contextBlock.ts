import { observe } from '../harness/requestTrace.js';
/**
 * HyperSABMemory — Zep-style Context Block
 * Packs dated active facts into one string for the context harness token budget.
 * Selection is relevance-ranked (recency decay x category weight x noise penalty),
 * rendered chronologically.
 */

import { TokenCompressor, sliceUtf16Safe } from '../harness/tokenCompressor.js';
import { MemoryRecord } from './sqliteStore.js';
import { SEED_TAG } from './seeding.js';

const MAX_FACTS = 8;
const BLOCK_TOKEN_BUDGET = 400;

/** Exponential half-life for fact recency decay (7 days). */
export const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

/** Category importance weights used during Context Block ranking. */
export const CATEGORY_WEIGHTS: Record<MemoryRecord['category'], number> = {
  decision: 1.2,
  bug: 1.1,
  architecture: 1.0,
  symbol: 1.0,
  general: 1.0
};

/** Optional relevance hints for task-aware Context Block ranking. */
export interface ContextBlockOptions {
  /** Active task or focus file paths to boost via artifact/evidence affinity. */
  activePaths?: string[];
  /** Active task goal/next-action terms for soft relevance ranking. */
  taskTerms?: string[];
  /** Source paths currently verified (matching SHA-256) in the workspace. */
  verifiedPaths?: string[];
  /** Maximum estimated token budget (defaults to 400). */
  maxTokens?: number;
  /** Maximum number of fact lines (defaults to 8). */
  maxFacts?: number;
}

/** Matches ephemeral file-watcher facts so they can be down-ranked. */
export const FILE_EVENT_FACT_PATTERN = /^File (change|add|unlink): /;

/** Single source of truth for watcher fact strings (pinned against drift). */
export function formatFileEventFact(
  type: 'change' | 'add' | 'unlink',
  relativePath: string
): string {
  return `File ${type}: ${relativePath}`;
}

function recencyDecay(timestamp: string): number {
  const ts = Date.parse(timestamp);
  if (Number.isNaN(ts)) return 0;
  const ageMs = Math.max(0, Date.now() - ts);
  return 0.5 ** (ageMs / HALF_LIFE_MS);
}

function noisePenalty(content: string): number {
  return FILE_EVENT_FACT_PATTERN.test(content) ? 0.1 : 1.0;
}

function normalizePathKey(p: string): string {
  const norm = p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function normalizeFactKey(content: string): string {
  return content.toLowerCase().replace(/\s+/g, ' ').trim();
}

function affinityBoost(
  record: MemoryRecord,
  activePathSet: Set<string>,
  verifiedPathSet: Set<string>,
  taskTermSet: Set<string>
): number {
  let boost = 1.0;
  if (activePathSet.size > 0 || verifiedPathSet.size > 0) {
    const recPaths = [
      ...(record.artifacts ?? []),
      ...((record.evidence ?? []).map((ref) => ref.path))
    ].map(normalizePathKey);
    if (recPaths.some((p) => activePathSet.has(p))) {
      boost *= 1.8;
    }
    if (recPaths.some((p) => verifiedPathSet.has(p))) {
      boost *= 1.25;
    }
  }
  if (taskTermSet.size > 0) {
    const hay = `${record.content} ${record.intent ?? ''} ${record.nextSteps ?? ''}`.toLowerCase();
    let hits = 0;
    for (const term of taskTermSet) {
      if (hay.includes(term)) hits += 1;
    }
    if (hits > 0) {
      boost *= 1 + Math.min(hits, 4) * 0.2;
    }
  }
  return boost;
}

function scoreRecord(
  record: MemoryRecord,
  activePathSet: Set<string>,
  verifiedPathSet: Set<string>,
  taskTermSet: Set<string>
): number {
  const weight = CATEGORY_WEIGHTS[record.category] ?? 1.0;
  return (
    recencyDecay(record.timestamp) *
    weight *
    noisePenalty(record.content) *
    affinityBoost(record, activePathSet, verifiedPathSet, taskTermSet)
  );
}

const SEGMENT_CLIP = 80;

function clipSegment(text: string): string {
  return text.length > SEGMENT_CLIP ? sliceUtf16Safe(text, SEGMENT_CLIP) : text;
}

function structuredSuffix(record: MemoryRecord): string {
  const segments: string[] = [];
  if (record.intent) segments.push(`intent: ${clipSegment(record.intent)}`);
  if (record.artifacts?.length) segments.push(`artifacts: ${clipSegment(record.artifacts.join(','))}`);
  if (record.errorsAndFixes) segments.push(`fix: ${clipSegment(record.errorsAndFixes)}`);
  if (record.nextSteps) segments.push(`next: ${clipSegment(record.nextSteps)}`);
  return segments.length > 0 ? ` | ${segments.join(' | ')}` : '';
}

function formatFactLine(record: MemoryRecord): string {
  const day = record.timestamp.slice(0, 10);
  const seedMark = record.tags?.includes(SEED_TAG) ? '[seeded] ' : '';
  return `- ${day} [${record.category}] ${seedMark}${record.content}${structuredSuffix(record)}`;
}

export function buildContextBlock(
  records: MemoryRecord[],
  projectSummary?: string,
  options?: ContextBlockOptions
): string {
  const maxTokens = options?.maxTokens ?? BLOCK_TOKEN_BUDGET;
  const maxFacts = options?.maxFacts ?? MAX_FACTS;
  const budget = Number.isFinite(maxTokens) ? Math.floor(maxTokens) : 0;
  if (budget <= 0) return '';

  const activePathSet = new Set((options?.activePaths ?? []).map(normalizePathKey).filter(Boolean));
  const verifiedPathSet = new Set((options?.verifiedPaths ?? []).map(normalizePathKey).filter(Boolean));
  const taskTermSet = new Set(
    (options?.taskTerms ?? [])
      .map((term) => term.toLowerCase().trim())
      .filter((term) => term.length > 2)
  );

  // Rank active records and deduplicate identical normalized fact statements
  // so redundant copies cannot crowd out distinct decisions/bugs.
  const seenContent = new Set<string>();
  const ranked = records
    .filter((record) => (record.status ?? 'active') === 'active')
    .map((record) => ({
      record,
      score: scoreRecord(record, activePathSet, verifiedPathSet, taskTermSet)
    }))
    .sort((a, b) =>
      b.score - a.score || a.record.timestamp.localeCompare(b.record.timestamp)
    )
    .filter(({ record }) => {
      const key = `${record.category}\0${normalizeFactKey(record.content)}\0${(record.nextSteps ?? '').trim()}`;
      if (seenContent.has(key)) return false;
      seenContent.add(key);
      return true;
    });

  const report = (prefix: string) => observe('facts', t => {
    let offset = prefix.length + 1;
    t.facts = [...selected].sort((a, b) => a.timestamp.localeCompare(b.timestamp)).slice(0, 8).map(record => {
      const start = offset;
      offset += formatFactLine(record).length + 1;
      return { member: t.member(record.id), start, end: offset - 1 };
    });
    return { budget, considered: records.length, unique: ranked.length,
      deduplicated: records.filter(r => (r.status ?? 'active') === 'active').length - ranked.length,
      excluded: ranked.length - selected.length, retained: t.facts.map(r => r.member) };
  });
  const summary = projectSummary?.trim() || 'HyperSABMemory local-first harness';
  const header = `[CONTEXT BLOCK]\nSummary: ${summary}\nFacts:`;

  // Priority-based selection of complete fact lines (never truncate mid-fact or mid-codepoint).
  const selected: MemoryRecord[] = [];
  for (const { record } of ranked) {
    if (selected.length >= maxFacts) break;
    const candidateLines = [...selected, record]
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      .map(formatFactLine);
    const candidateBlock = `${header}\n${candidateLines.join('\n')}`;
    if (TokenCompressor.estimateTokens(candidateBlock) <= budget) {
      selected.push(record);
    }
  }

  // If no full fact fit with the full summary, try again with a compact summary before giving up.
  if (selected.length === 0 && ranked.length > 0 && budget >= 24) {
    const compactSummary = sliceUtf16Safe(summary, Math.max(16, Math.min(80, budget * 2)));
    const compactHeader = `[CONTEXT BLOCK]\nSummary: ${compactSummary}\nFacts:`;
    for (const { record } of ranked) {
      if (selected.length >= maxFacts) break;
      const line = formatFactLine(record);
      const candidateBlock = `${compactHeader}\n${[...selected.map(formatFactLine), line].join('\n')}`;
      if (TokenCompressor.estimateTokens(candidateBlock) <= budget) {
        selected.push(record);
      }
    }
    if (selected.length > 0) {
      selected.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      report(compactHeader);
      return `${compactHeader}\n${selected.map(formatFactLine).join('\n')}`;
    }
  }

  const facts = selected.length === 0
    ? '- (none)'
    : selected
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
        .map(formatFactLine)
        .join('\n');

  report(header);
  const raw = `${header}\n${facts}`;
  if (TokenCompressor.estimateTokens(raw) <= budget) {
    return raw;
  }

  return TokenCompressor.compressText(raw, budget);
}
