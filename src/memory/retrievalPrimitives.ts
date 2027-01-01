/**
 * HyperSABMemory — Shared Retrieval Primitives
 * Single canonical tokenization, identifier extraction, path collection, and
 * conservative opt-in query expansion shared across HybridSearchEngine and FtsStore.
 */

import { stemmer } from 'stemmer';
import type { MemoryRecord } from './sqliteStore.js';

export const COMMON_QUERY_TERMS = new Set(
  'a an and are as at be by does for from how in into is of on or the through to what where which who with'.split(' ')
);

const stemCache = new Map<string, string>();

/** Lowercase + Porter-stem pure alphabetic tokens (with bounded memoization). */
export function normalizeToken(token: string): string {
  if (COMMON_QUERY_TERMS.has(token) || !/^[a-z]+$/.test(token)) return token;
  const cached = stemCache.get(token);
  if (cached !== undefined) return cached;
  const result = stemmer(token);
  if (token.length <= 128) {
    if (stemCache.size >= 8192) stemCache.clear();
    stemCache.set(token, result);
  }
  return result;
}

/**
 * Splits camelCase, PascalCase, acronyms, snake_case, kebab-case, dot/slash paths,
 * and Rust `::` paths into normalized lowercase stemmed alphanumeric tokens.
 * Preserves existing v1.10.0 HybridSearchEngine tokenization contract identically.
 */
export function tokenizeSearchText(text: string): string[] {
  const split = /[a-z0-9][A-Z]|[A-Z]{2}[a-z]/.test(text)
    ? text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    : text;
  return (split.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(normalizeToken);
}

/** Removes stopwords and tokens <= 2 chars for BM25/FTS candidate selection. */
export function tokenizeSearchQuery(text: string): string[] {
  return tokenizeSearchText(text).filter((token) => token.length > 2 && !COMMON_QUERY_TERMS.has(token));
}

/**
 * Produces space-joined normalized tokens suitable for SQLite FTS5 `unicode61`
 * indexing so FTS5 and HybridSearchEngine share an identical term space (100%
 * camelCase/snake_case/stem parity with zero Porter-vs-stemmer mismatch).
 */
export function buildFtsNormalizedText(text: string): string {
  return tokenizeSearchText(text).join(' ');
}

/** Deduplicated artifact + evidence paths for a memory record. */
export function collectRecordPaths(record: MemoryRecord): string[] {
  if (!record.artifacts?.length && !record.evidence?.length) return [];
  const seen = new Set<string>();
  const combined: string[] = [];
  for (const item of [...(record.artifacts ?? []), ...((record.evidence ?? []).map((ref) => ref.path))]) {
    if (typeof item === 'string' && item && !seen.has(item)) {
      seen.add(item);
      combined.push(item);
    }
  }
  return combined;
}

/** Full searchable text representation of a memory record. */
export function recordSearchText(record: MemoryRecord): string {
  const paths = collectRecordPaths(record);
  return [
    record.content,
    (record.tags ?? []).join(' '),
    record.category,
    record.intent ?? '',
    paths.join(' '),
    record.errorsAndFixes ?? '',
    record.nextSteps ?? ''
  ]
    .filter(Boolean)
    .join(' ');
}

/** Extracts camelCase, snake_case, and function-call identifiers from a query. */
export function queryIdentifiers(text: string): string[] {
  return [
    ...new Set([
      ...(text.match(/\b[A-Za-z][A-Za-z0-9_$]*[A-Z][A-Za-z0-9_$]*\b/g) ?? []),
      ...(text.match(/\b[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+\b/g) ?? []),
      ...(text.match(/(?<!\.)\b[A-Za-z_$][A-Za-z0-9_$]{1,}(?=\(\))/g) ?? [])
    ])
  ];
}

/** Normalized lowercase POSIX-style path key (case-folded on Windows). */
export function normalizePathKey(filename: string): string {
  const normalized = filename.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Conservative, bounded single-pass synonym clusters for OPT-IN evaluation only.
 * Never enabled by default (see docs/KNOWN_LIMITATIONS.md and v1.11.0 research).
 */
const CONSERVATIVE_SYNONYMS: ReadonlyArray<readonly string[]> = [
  ['error', 'exception', 'failure'],
  ['argument', 'parameter', 'args'],
  ['parse', 'decode', 'read'],
  ['callback', 'hook', 'handler'],
  ['option', 'flag', 'switch'],
  ['file', 'path'],
  ['format', 'style'],
  ['command', 'cmd'],
  ['output', 'print', 'display'],
  ['remove', 'delete'],
  ['throw', 'raise'],
  ['cancel', 'abort'],
  ['limit', 'bound', 'max'],
  ['response', 'reply'],
  ['stream', 'iterator'],
  ['method', 'function'],
  ['client', 'caller'],
  ['timeout', 'deadline']
];

/**
 * Single-pass opt-in vocabulary expansion (capped at `maxAdded` extra terms).
 * Never mutates indexed documents and never runs recursively.
 */
export function expandQueryConservative(query: string, maxAdded: number = 6): { query: string; added: string[] } {
  const input = new Set(
    query
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[_/.-]+/g, ' ')
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? []
  );
  const added: string[] = [];
  const seen = new Set(input);
  for (const group of CONSERVATIVE_SYNONYMS) {
    if (!group.some((word) => input.has(word))) continue;
    for (const candidate of group) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      added.push(candidate);
      if (added.length >= Math.max(0, maxAdded)) {
        return { query: `${query} ${added.join(' ')}`, added };
      }
    }
  }
  return { query: added.length ? `${query} ${added.join(' ')}` : query, added };
}
