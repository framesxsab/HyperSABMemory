/**
 * HyperSABMemory — Quad-Hybrid Search Engine
 * Combines structural knowledge graph nodes, temporal memory records,
 * and BM25 token matching into a unified Reciprocal Rank Fusion (RRF) search pipeline.
 */

import { TemporalMemoryEngine, type ActiveMemorySnapshotToken } from './temporalMemory.js';
import { StructuralGraphEngine } from './structuralGraph.js';
import { MemoryRecord, cloneMemoryRecord } from './sqliteStore.js';
import { performance } from 'node:perf_hooks';
import * as path from 'node:path';
import { stemmer } from 'stemmer';

export interface HybridSearchResult {
  score: number;
  source: 'graph' | 'memory';
  title: string;
  snippet: string;
  category?: string;
}

export interface ScoredMemoryRecord {
  record: MemoryRecord;
  bm25Score: number;
  queryTermEvidence: Array<{ term: string; idf: number; matched: boolean }>;
  exactPathMatch: boolean;
  identifierDefinitions: string[];
  exactPhraseBoost: number;
  score: number;
  pathCoverage?: number;
  rankingScore?: number;
}

interface CorpusStats {
  docFreq: Map<string, number>;
  avgLen: number;
  n: number;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const RRF_K = 60;
const SUBSTRING_BOOST = 0.5;
interface CachedDocumentEntry {
  content: string;
  category: MemoryRecord['category'];
  tagsKey: string;
  intent: string;
  artifactsKey: string;
  errorsAndFixes: string;
  nextSteps: string;
  tokensLength: number;
  termFrequency: Map<string, number>;
  lowerContent: string;
  paths: string[];
  lowerPaths: string[];
  normalizedPaths: string[];
  pathTerms: Set<string>;
  staticImports?: string[];
}
const documentCache = new Map<string, { size: number; entry: CachedDocumentEntry }>();
let documentCacheSize = 0;
const importCache = new Map<string, string[]>();
let importCacheSize = 0;
const TOKEN_CACHE_LIMIT = 8 * 1024 * 1024;
const stemCache = new Map<string, string>();
export const COMMON_QUERY_TERMS = new Set('a an and are as at be by does for from how in into is of on or the through to what where which who with'.split(' '));

function normalizeToken(token: string): string {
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

export function tokenizeSearchText(text: string): string[] {
  const split = /[a-z0-9][A-Z]|[A-Z]{2}[a-z]/.test(text)
    ? text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    : text;
  return (split.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(normalizeToken);
}

export function tokenizeSearchQuery(text: string): string[] {
  return tokenizeSearchText(text).filter(token => token.length > 2 && !COMMON_QUERY_TERMS.has(token));
}

function collectRecordPaths(record: MemoryRecord): string[] {
  if (!record.artifacts?.length && !record.evidence?.length) return [];
  const seen = new Set<string>();
  const combined: string[] = [];
  for (const item of [...(record.artifacts ?? []), ...((record.evidence ?? []).map(ref => ref.path))]) {
    if (typeof item === 'string' && item && !seen.has(item)) {
      seen.add(item);
      combined.push(item);
    }
  }
  return combined;
}

export function recordSearchText(record: MemoryRecord): string {
  const paths = collectRecordPaths(record);
  return [record.content, (record.tags ?? []).join(' '), record.category, record.intent ?? '', paths.join(' '), record.errorsAndFixes ?? '', record.nextSteps ?? ''].filter(Boolean).join(' ');
}

export function queryIdentifiers(text: string): string[] {
  return [...new Set([
    ...(text.match(/\b[A-Za-z][A-Za-z0-9_$]*[A-Z][A-Za-z0-9_$]*\b/g) ?? []),
    ...(text.match(/\b[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+\b/g) ?? []),
    ...(text.match(/(?<!\.)\b[A-Za-z_$][A-Za-z0-9_$]{1,}(?=\(\))/g) ?? [])
  ])];
}

const CODE_EXT_RE = /\.[cm]?[jt]sx?$/i;
const DECL_EXT_RE = /\.d\.[cm]?[jt]sx?$/i;
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)(?:-d)?\.[cm]?[jt]sx?$/i;

function declaresIdentifier(text: string, identifier: string): boolean {
  const escaped = identifier.replace(/[$]/g, '\\$');
  return new RegExp(`\\b(?:class|function\\*?|interface|type|const|let|var|enum)\\s+${escaped}(?![\\w$])`).test(text);
}

function staticImports(content: string): string[] {
  if (!content.includes('import') && !content.includes('export')) return [];
  const imports: string[] = [];
  let lineStart = true;
  for (let index = 0; index < content.length;) {
    const character = content[index];
    const next = content[index + 1];
    if (character === '\n' || character === '\r') { lineStart = true; index++; continue; }
    if (lineStart && (character === ' ' || character === '\t')) { index++; continue; }
    if (character === '/' && next === '/') {
      const end = content.indexOf('\n', index + 2);
      if (end < 0) break;
      index = end;
      continue;
    }
    if (character === '/' && next === '*') {
      const end = content.indexOf('*/', index + 2);
      if (end < 0) break;
      index = end + 2;
      lineStart = false;
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      const quote = character;
      index++;
      while (index < content.length && content[index] !== quote) index += content[index] === '\\' ? 2 : 1;
      if (index < content.length) index++;
      lineStart = false;
      continue;
    }
    if (lineStart && (content.startsWith('import', index) || content.startsWith('export', index))) {
      // shortcut: imports longer than 4096 characters are ignored; use a parser if they matter.
      const match = content.slice(index, index + 4096).match(/^(?:import|export)\s+(?:[\w*$,\s{}]+?\s+from\s+)?(['"])(\.{1,2}\/[^'"\\\r\n]+)\1/);
      if (match) imports.push(match[2]);
    }
    lineStart = false;
    index++;
  }
  return imports;
}

function containsPath(query: string, candidate: string, basename: boolean): boolean {
  if (!candidate) return false;
  for (let index = query.indexOf(candidate); index >= 0; index = query.indexOf(candidate, index + 1)) {
    const before = query[index - 1] ?? '';
    const after = query[index + candidate.length] ?? '';
    const next = query[index + candidate.length + 1] ?? '';
    const left = !before || !/[a-z0-9_.\/-]/i.test(before) || (!basename && before === '/');
    const right = !after || (!/[a-z0-9_\/-]/i.test(after) && !(after === '.' && /[a-z0-9_]/i.test(next)));
    if (left && right) return true;
  }
  return false;
}

function clampLimit(limit: number): number {
  return Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 100) : 10;
}

export class HybridSearchEngine {
  private memory: Pick<TemporalMemoryEngine, 'getActive'>;
  private graph: StructuralGraphEngine;
  private cachePrefix: string;
  private lastActiveRecords?: MemoryRecord[];
  private lastSnapshotToken?: ActiveMemorySnapshotToken;

  constructor(workspaceDir: string = process.cwd(), memory?: Pick<TemporalMemoryEngine, 'getActive'>, graph?: StructuralGraphEngine) {
    this.memory = memory ?? new TemporalMemoryEngine(workspaceDir);
    this.graph = graph ?? new StructuralGraphEngine(workspaceDir);
    this.cachePrefix = `${path.resolve(workspaceDir)}\0`;
  }

  private getActiveRecords(): MemoryRecord[] {
    const snapshotFn = (this.memory as Partial<TemporalMemoryEngine>).getActiveSnapshot;
    if (typeof snapshotFn !== 'function') {
      return this.memory.getActive();
    }
    const snapshot = snapshotFn.call(this.memory, this.lastActiveRecords ? this.lastSnapshotToken : undefined);
    if (snapshot.reused && this.lastActiveRecords !== undefined) {
      return this.lastActiveRecords;
    }
    this.lastActiveRecords = snapshot.token ? snapshot.records : undefined;
    this.lastSnapshotToken = snapshot.token;
    return snapshot.records;
  }

  /**
   * Executes a hybrid search combining structural AST graph nodes and temporal decision records.
   */
  public search(query: string, limit: number = 10): HybridSearchResult[] {
    const qLower = query.toLowerCase().trim();
    if (!qLower) return [];

    const memoryLeg = this.scoreMemoryLeg(query.trim());
    const graphLeg = this.scoreGraphLeg(qLower);

    return this.fuseRRF([memoryLeg, graphLeg], clampLimit(limit));
  }

  /**
   * Searches structural AST graph nodes only without acquiring the memory store lock.
   */
  public searchGraph(query: string, limit: number = 10): HybridSearchResult[] {
    const qLower = query.toLowerCase().trim();
    if (!qLower) return [];
    return this.fuseRRF([this.scoreGraphLeg(qLower)], clampLimit(limit));
  }

  /**
   * Ranked active memory records (BM25 over the full corpus) for MCP query compatibility.
   */
  public searchRecords(query: string, limit: number = 10): MemoryRecord[] {
    return this.searchRecordsWithScores(query, limit).map(result => result.record);
  }

  /** Per-call score diagnostics for evaluation; this does not alter default result shapes. */
  public searchRecordsWithScores(query: string, limit: number = 10, timing?: { candidateMs: number; rankingMs: number; indexingMs?: number }): ScoredMemoryRecord[] {
    const trimmed = query.trim();
    const qLower = trimmed.toLowerCase();
    if (!qLower) return [];

    let started = timing ? performance.now() : 0;
    const records = this.getActiveRecords();
    const queryTokens = tokenizeSearchQuery(trimmed);
    const queryTerms = new Set(queryTokens);
    const identifiers = queryIdentifiers(trimmed);
    const docFreq = new Map<string, number>();
    let totalLen = 0;
    const normalizePath = (filename: string) => {
      const normalized = path.posix.normalize(filename.replace(/\\/g, '/'));
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    };
    const indexStarted = timing ? performance.now() : 0;
    const documents = records.map(record => {
      const tagsKey = record.tags?.length ? record.tags.join('\0') : '';
      const artifacts = collectRecordPaths(record);
      const artifactsKey = artifacts.length ? artifacts.join('\0') : '';
      const intent = record.intent ?? '';
      const errorsAndFixes = record.errorsAndFixes ?? '';
      const nextSteps = record.nextSteps ?? '';
      const cacheKey = `${this.cachePrefix}${record.id}\0${record.timestamp}\0${record.category}\0${record.content.length}\0${artifactsKey}`;
      const hit = documentCache.get(cacheKey);
      let cached = hit?.entry;
      if (
        !cached ||
        cached.content !== record.content ||
        cached.category !== record.category ||
        cached.tagsKey !== tagsKey ||
        cached.intent !== intent ||
        cached.artifactsKey !== artifactsKey ||
        cached.errorsAndFixes !== errorsAndFixes ||
        cached.nextSteps !== nextSteps
      ) {
        const text = recordSearchText(record);
        const tokens = tokenizeSearchText(text);
        const termFrequency = new Map<string, number>();
        for (const token of tokens) {
          termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
        }
        const paths = artifacts.map(artifact => artifact.replace(/\\/g, '/'));
        const lowerPaths = paths.map(artifact => artifact.toLowerCase());
        const normalizedPaths = artifacts.map(normalizePath);
        const pathTerms = new Set(paths.flatMap(artifact => tokenizeSearchText(artifact)));
        cached = {
          content: record.content,
          category: record.category,
          tagsKey,
          intent,
          artifactsKey,
          errorsAndFixes,
          nextSteps,
          tokensLength: tokens.length,
          termFrequency,
          lowerContent: record.content.toLowerCase(),
          paths,
          lowerPaths,
          normalizedPaths,
          pathTerms
        };
        const entrySize = text.length + cacheKey.length + 512;
        if (entrySize <= TOKEN_CACHE_LIMIT) {
          if (hit) {
            documentCache.delete(cacheKey);
            documentCacheSize -= hit.size;
          }
          while (documentCacheSize + entrySize > TOKEN_CACHE_LIMIT) {
            const oldestKey = documentCache.keys().next().value!;
            const oldest = documentCache.get(oldestKey)!;
            documentCache.delete(oldestKey);
            documentCacheSize -= oldest.size;
          }
          documentCache.set(cacheKey, { size: entrySize, entry: cached });
          documentCacheSize += entrySize;
        }
      }
      totalLen += cached.tokensLength;
      let hasTermMatch = false;
      for (const term of queryTerms) {
        if (cached.termFrequency.has(term)) {
          hasTermMatch = true;
          docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
        }
      }
      const exactPhraseBoost = cached.lowerContent.includes(qLower) ? SUBSTRING_BOOST : 0;
      if (!hasTermMatch && !exactPhraseBoost) return null;
      return { record, cached, exactPhraseBoost };
    }).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    if (timing && timing.indexingMs !== undefined) timing.indexingMs += performance.now() - indexStarted;
    const stats: CorpusStats = { docFreq, avgLen: records.length ? totalLen / records.length : 0, n: records.length };
    if (timing) { timing.candidateMs += performance.now() - started; started = performance.now(); }

    const pathQuery = qLower.replace(/\\/g, '/');
    const scored = documents
      .map(({ record, cached, exactPhraseBoost }) => {
        let bm25Score = 0;
        const documentLength = cached.tokensLength;
        for (const token of queryTokens) {
          const frequency = cached.termFrequency.get(token) ?? 0;
          if (!frequency) continue;
          const documentFrequency = stats.docFreq.get(token) ?? 0;
          const idf = Math.log(1 + (stats.n - documentFrequency + 0.5) / (documentFrequency + 0.5));
          const denominator = frequency + BM25_K1 * (1 - BM25_B + BM25_B * (documentLength / (stats.avgLen || 1)));
          bm25Score += idf * ((frequency * (BM25_K1 + 1)) / denominator);
        }
        if (bm25Score + exactPhraseBoost <= 0) return null;
        const exactPathMatch = cached.lowerPaths.some(artifact => containsPath(pathQuery, artifact, !artifact.includes('/')) || containsPath(pathQuery, artifact.split('/').at(-1)!, true));
        let pathMatches = 0;
        for (const term of queryTerms) {
          if (cached.pathTerms.has(term)) pathMatches++;
        }
        const pathCoverage = pathMatches / Math.max(1, queryTerms.size);
        const hasAnyCode = cached.normalizedPaths.some(artifact => CODE_EXT_RE.test(artifact));
        const hasRuntimeCode = cached.normalizedPaths.some(artifact => CODE_EXT_RE.test(artifact) && !DECL_EXT_RE.test(artifact) && !TEST_PATH_RE.test(artifact));
        const identifierDefinitions = hasAnyCode ? identifiers.filter(identifier => declaresIdentifier(record.content, identifier)) : [];
        const runtimeIdentifierCount = hasRuntimeCode ? identifierDefinitions.length : 0;
        return { record, cached, bm25Score, exactPathMatch, identifierDefinitions, runtimeIdentifierCount, exactPhraseBoost, pathCoverage, score: bm25Score + exactPhraseBoost };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const maximumScore = scored.reduce((maximum, entry) => Math.max(maximum, entry.score), 1);
    const ranked = scored
      .map(entry => ({ ...entry, rankingScore: entry.score / maximumScore + entry.pathCoverage }))
      .sort((a, b) => Number(b.exactPathMatch) - Number(a.exactPathMatch) || b.runtimeIdentifierCount - a.runtimeIdentifierCount || b.identifierDefinitions.length - a.identifierDefinitions.length || b.rankingScore - a.rankingScore);
    const paths = new Set<string>();
    for (const entry of ranked) for (const artifact of entry.cached.normalizedPaths) paths.add(artifact);
    const links = new Map<string, Set<string>>();
    for (const entry of ranked) {
      const normalizedArtifacts = entry.cached.normalizedPaths;
      if (!normalizedArtifacts.some(artifact => /\.[cm]?[jt]sx?$/i.test(artifact))) continue;
      if (!entry.cached.staticImports) {
        const cacheKey = this.cachePrefix + entry.record.content;
        let imports = importCache.get(cacheKey);
        if (!imports) {
          imports = staticImports(entry.record.content);
          if (cacheKey.length <= TOKEN_CACHE_LIMIT) {
            while (importCacheSize + cacheKey.length > TOKEN_CACHE_LIMIT) {
              const oldest = importCache.keys().next().value!;
              importCache.delete(oldest);
              importCacheSize -= oldest.length;
            }
            importCache.set(cacheKey, imports);
            importCacheSize += cacheKey.length;
          }
        }
        entry.cached.staticImports = imports;
      }
      const imports = entry.cached.staticImports;
      if (!imports.length) continue;
      for (const filename of normalizedArtifacts) {
        if (!/\.[cm]?[jt]sx?$/i.test(filename)) continue;
        for (const specifier of imports) {
          const resolved = normalizePath(path.posix.join(path.posix.dirname(filename), specifier));
          const targets = [resolved, resolved.replace(/\.js$/i, '.ts'), resolved.replace(/\.mjs$/i, '.mts'), resolved.replace(/\.cjs$/i, '.cts')];
          for (const target of new Set(targets)) {
            if (!paths.has(target) || target === filename) continue;
            if (!links.has(filename)) links.set(filename, new Set());
            if (!links.has(target)) links.set(target, new Set());
            links.get(filename)!.add(target);
            links.get(target)!.add(filename);
          }
        }
      }
    }
    const anchors = ranked.slice(0, 3).map(entry => new Set(entry.cached.normalizedPaths.flatMap(artifact => [...(links.get(artifact) ?? [])])));
    const reranked = anchors.some(anchor => anchor.size) ? ranked
      .map(entry => {
        const normalized = entry.cached.normalizedPaths;
        if (!normalized.length) return entry;
        const relationship = anchors.reduce((sum, anchor, index) => sum + (normalized.some(artifact => anchor.has(artifact)) ? 1 / (index + 1) : 0), 0);
        return relationship ? { ...entry, rankingScore: entry.rankingScore + 0.3 * relationship } : entry;
      })
      .sort((a, b) => Number(b.exactPathMatch) - Number(a.exactPathMatch) || b.runtimeIdentifierCount - a.runtimeIdentifierCount || b.identifierDefinitions.length - a.identifierDefinitions.length || b.rankingScore - a.rankingScore) : ranked;
    const results = reranked
      .slice(0, clampLimit(limit))
      .map(({ cached, runtimeIdentifierCount: _runtimeIdentifierCount, ...entry }) => {
        const queryTermEvidence = [...queryTerms].map(term => {
          const frequency = stats.docFreq.get(term) ?? 0;
          return { term, idf: Math.log(1 + (stats.n - frequency + 0.5) / (frequency + 0.5)), matched: cached.termFrequency.has(term) };
        });
        return { ...entry, record: cloneMemoryRecord(entry.record), queryTermEvidence };
      });
    if (timing) timing.rankingMs += performance.now() - started;
    return results;
  }

  private scoreMemoryLeg(query: string): HybridSearchResult[] {
    const qLower = query.toLowerCase();
    const records = this.memory.getActive();
    const queryTokens = tokenizeSearchQuery(query);
    const queryTerms = new Set(queryTokens);
    const stats = this.corpusStats(records, queryTokens);

    const results: HybridSearchResult[] = [];
    for (const record of records) {
      const docTokens = tokenizeSearchText(recordSearchText(record));
      let score = this.bm25(queryTokens, docTokens, stats, queryTerms);
      if (record.content.toLowerCase().includes(qLower)) score += SUBSTRING_BOOST;
      if (score <= 0) continue;

      results.push({
        score,
        source: 'memory',
        title: `[${record.category.toUpperCase()}] ${record.id}`,
        snippet: record.content,
        category: record.category
      });
    }
    return results;
  }

  private scoreGraphLeg(qLower: string): HybridSearchResult[] {
    const graphData = this.graph.getGraphData();
    const results: HybridSearchResult[] = [];

    for (const node of graphData.nodes) {
      const nameLower = node.name.toLowerCase();
      const typeLower = node.type.toLowerCase();
      if (!nameLower.includes(qLower) && !typeLower.includes(qLower)) continue;

      results.push({
        score: 1,
        source: 'graph',
        title: `[${node.type.toUpperCase()}] ${node.name}`,
        snippet: `AST Node: ${node.name} (${node.type}) ${node.dependencies ? `| Dependencies: ${node.dependencies.join(', ')}` : ''}`,
        category: node.type
      });
    }
    return results;
  }

  private fuseRRF(legs: HybridSearchResult[][], limit: number): HybridSearchResult[] {
    const fused = new Map<string, { result: HybridSearchResult; score: number }>();

    for (const leg of legs) {
      leg.forEach((result, rank) => {
        const key = `${result.source}|${result.title}`;
        const contribution = 1 / (RRF_K + rank + 1);
        const existing = fused.get(key);
        if (existing) {
          existing.score += contribution;
        } else {
          fused.set(key, { result, score: contribution });
        }
      });
    }

    return Array.from(fused.values())
      .map(entry => ({ ...entry.result, score: entry.score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  private corpusStats(records: MemoryRecord[], queryTokens: string[]): CorpusStats {
    return this.tokenStats(records.map(record => tokenizeSearchText(recordSearchText(record))), queryTokens);
  }

  private tokenStats(documents: string[][], queryTokens: string[]): CorpusStats {
    const docFreq = new Map<string, number>();
    const terms = new Set(queryTokens);
    let totalLen = 0;

    for (const tokens of documents) {
      totalLen += tokens.length;
      const seen = new Set<string>();
      for (const token of tokens) {
        if (terms.has(token) && !seen.has(token)) {
          seen.add(token);
          docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
        }
      }
    }

    return {
      docFreq,
      avgLen: documents.length > 0 ? totalLen / documents.length : 0,
      n: documents.length
    };
  }

  private bm25(queryTokens: string[], docTokens: string[], stats: CorpusStats, queryTerms: Set<string>): number {
    const dl = docTokens.length;
    const tf = new Map<string, number>();
    for (const token of docTokens) {
      if (queryTerms.has(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
    }

    let score = 0;
    for (const token of queryTokens) {
      const freq = tf.get(token) ?? 0;
      if (freq === 0) continue;

      const n = stats.docFreq.get(token) ?? 0;
      const idf = Math.log(1 + (stats.n - n + 0.5) / (n + 0.5));
      const denominator = freq + BM25_K1 * (1 - BM25_B + BM25_B * (dl / (stats.avgLen || 1)));
      score += idf * ((freq * (BM25_K1 + 1)) / denominator);
    }
    return score;
  }

}
