import { observe } from '../harness/requestTrace.js';
/**
 * HyperSABMemory — Quad-Hybrid Search Engine
 * Combines structural knowledge graph nodes, temporal memory records,
 * and BM25 token matching into a unified Reciprocal Rank Fusion (RRF) search pipeline.
 */

import { TemporalMemoryEngine, type ActiveMemorySnapshotToken } from './temporalMemory.js';
import { StructuralGraphEngine } from './structuralGraph.js';
import { MemoryRecord, cloneMemoryRecord } from './sqliteStore.js';
import type { FtsStore } from './ftsStore.js';
import {
  COMMON_QUERY_TERMS,
  normalizeToken,
  tokenizeSearchText,
  tokenizeSearchQuery,
  collectRecordPaths,
  recordSearchText,
  queryIdentifiers,
  expandQueryConservative
} from './retrievalPrimitives.js';
import { performance } from 'node:perf_hooks';
import * as path from 'node:path';

export {
  COMMON_QUERY_TERMS,
  tokenizeSearchText,
  tokenizeSearchQuery,
  recordSearchText,
  queryIdentifiers
};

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
const FTS_SHORTLIST_LIMIT = 200;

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

export interface SearchRankingOptions {
  /** Active task or focused workspace paths to boost via artifact/evidence affinity. */
  activePaths?: string[];
  /** Currently source-verified paths (matching SHA-256) to gently prefer over unverified paths. */
  verifiedPaths?: string[];
  /** Apply soft 7-day exponential freshness decay as a ranking tie-breaker. */
  boostFreshness?: boolean;
  /** Opt-in conservative single-pass vocabulary expansion (default: false). */
  expandVocabulary?: boolean;
}

interface CorpusIndex {
  token: ActiveMemorySnapshotToken;
  documents: Array<{ record: MemoryRecord; cached: CachedDocumentEntry }>;
  postings: Map<string, number[]>;
  totalLen: number;
}

const FRESHNESS_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

function termScore(tf: number, df: number, length: number, stats: CorpusStats) {
  const idf = Math.log(1 + (stats.n - df + 0.5) / (df + 0.5));
  const denominator = tf + BM25_K1 * (1 - BM25_B + BM25_B * (length / (stats.avgLen || 1)));
  return idf * ((tf * (BM25_K1 + 1)) / denominator);
}

export class HybridSearchEngine {
  private memory: Pick<TemporalMemoryEngine, 'getActive'>;
  private graph: StructuralGraphEngine;
  private cachePrefix: string;
  private lastActiveRecords?: MemoryRecord[];
  private lastSnapshotToken?: ActiveMemorySnapshotToken;
  private corpusIndex?: CorpusIndex;
  private cacheHits = 0;
  private cacheMisses = 0;

  constructor(workspaceDir: string = process.cwd(), memory?: Pick<TemporalMemoryEngine, 'getActive'>, graph?: StructuralGraphEngine) {
    this.memory = memory ?? new TemporalMemoryEngine(workspaceDir);
    this.graph = graph ?? new StructuralGraphEngine(workspaceDir);
    this.cachePrefix = `${path.resolve(workspaceDir)}\0`;
  }

  /** Returns cache hit/miss counters for diagnostics and evaluation. */
  public getCacheStats(): { hits: number; misses: number; cachedRecords: number } {
    return {
      hits: this.cacheHits,
      misses: this.cacheMisses,
      cachedRecords: this.corpusIndex?.documents.length ?? 0
    };
  }

  private getSnapshotIndex(): {
    documents: Array<{ record: MemoryRecord; cached: CachedDocumentEntry }>;
    postings: Map<string, number[]>;
    totalLen: number;
    n: number;
    reused: boolean;
  } {
    const snapshotFn = (this.memory as Partial<TemporalMemoryEngine>).getActiveSnapshot;
    let records: MemoryRecord[];
    let token: ActiveMemorySnapshotToken | undefined;
    let reused = false;

    if (typeof snapshotFn === 'function') {
      const snapshot = snapshotFn.call(this.memory, this.corpusIndex ? this.lastSnapshotToken : undefined);
      if (snapshot.reused && this.corpusIndex && this.lastSnapshotToken) {
        this.cacheHits += 1;
        return {
          documents: this.corpusIndex.documents,
          postings: this.corpusIndex.postings,
          totalLen: this.corpusIndex.totalLen,
          n: this.corpusIndex.documents.length,
          reused: true
        };
      }
      records = snapshot.records;
      token = snapshot.token;
      this.lastActiveRecords = token ? records : undefined;
      this.lastSnapshotToken = token;
      reused = snapshot.reused;
    } else {
      records = this.memory.getActive();
    }

    this.cacheMisses += 1;
    const normalizePath = (filename: string) => {
      const normalized = path.posix.normalize(filename.replace(/\\/g, '/'));
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    };

    const postings = new Map<string, number[]>();
    let totalLen = 0;
    const documents = records.map((record, docIdx) => {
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
        for (const t of tokens) {
          termFrequency.set(t, (termFrequency.get(t) ?? 0) + 1);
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
      for (const term of cached.termFrequency.keys()) {
        let list = postings.get(term);
        if (!list) {
          list = [];
          postings.set(term, list);
        }
        list.push(docIdx);
      }
      return { record, cached };
    });

    if (token) {
      this.corpusIndex = { token, documents, postings, totalLen };
    } else {
      this.corpusIndex = undefined;
    }

    return { documents, postings, totalLen, n: documents.length, reused };
  }

  /**
   * Executes a hybrid search combining structural AST graph nodes and temporal decision records.
   */
  public search(query: string, limit: number = 10, options?: SearchRankingOptions): HybridSearchResult[] {
    const qLower = query.toLowerCase().trim();
    if (!qLower) return [];

    const memoryLeg = this.scoreMemoryLeg(query.trim(), options);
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
  public searchRecords(query: string, limit: number = 10, options?: SearchRankingOptions): MemoryRecord[] {
    return this.searchRecordsWithScores(query, limit, undefined, options).map(result => result.record);
  }

  /** Per-call score diagnostics for evaluation; this does not alter default result shapes. */
  public searchRecordsWithScores(
    query: string,
    limit: number = 10,
    timing?: { candidateMs: number; rankingMs: number; indexingMs?: number },
    options?: SearchRankingOptions
  ): ScoredMemoryRecord[] {
    const trimmed = query.trim();
    const qLower = trimmed.toLowerCase();
    if (!qLower) return [];

    const effectiveQuery = options?.expandVocabulary ? expandQueryConservative(trimmed).query : trimmed;
    const ftsStoreGetter = (this.memory as Partial<TemporalMemoryEngine>).getFtsStore;
    const ftsStore: FtsStore | undefined = typeof ftsStoreGetter === 'function' ? ftsStoreGetter.call(this.memory) : undefined;
    const storageBackend: 'fts5' | 'json' = ftsStore ? 'fts5' : 'json';

    let started = timing ? performance.now() : 0;
    const indexStarted = timing ? performance.now() : 0;
    const queryTokens = tokenizeSearchQuery(effectiveQuery);
    const queryTerms = new Set(queryTokens);
    const identifiers = queryIdentifiers(trimmed);
    const normalizePath = (filename: string) => {
      const normalized = path.posix.normalize(filename.replace(/\\/g, '/'));
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    };

    const docFreq = new Map<string, number>();
    const documents: Array<{ record: MemoryRecord; cached: CachedDocumentEntry; exactPhraseBoost: number }> = [];
    let stats: CorpusStats;
    let cacheHit = false;
    let shortlistCount: number | undefined;
    let allActiveDocs: Array<{ record: MemoryRecord }> | undefined;

    if (ftsStore) {
      const fetched = ftsStore.searchCandidates(effectiveQuery, FTS_SHORTLIST_LIMIT);
      shortlistCount = fetched.records.length;
      if (timing && timing.indexingMs !== undefined) timing.indexingMs += performance.now() - indexStarted;
      for (const [term, df] of fetched.stats.docFreq) docFreq.set(term, df);
      stats = { docFreq, avgLen: fetched.stats.avgLen, n: fetched.stats.totalDocs };
      for (const record of fetched.records) {
        const artifacts = collectRecordPaths(record);
        const text = recordSearchText(record);
        const tokens = tokenizeSearchText(text);
        const termFrequency = new Map<string, number>();
        for (const t of tokens) termFrequency.set(t, (termFrequency.get(t) ?? 0) + 1);
        const paths = artifacts.map(artifact => artifact.replace(/\\/g, '/'));
        const cached: CachedDocumentEntry = {
          content: record.content,
          category: record.category,
          tagsKey: record.tags?.length ? record.tags.join('\0') : '',
          intent: record.intent ?? '',
          artifactsKey: artifacts.length ? artifacts.join('\0') : '',
          errorsAndFixes: record.errorsAndFixes ?? '',
          nextSteps: record.nextSteps ?? '',
          tokensLength: tokens.length,
          termFrequency,
          lowerContent: record.content.toLowerCase(),
          paths,
          lowerPaths: paths.map(artifact => artifact.toLowerCase()),
          normalizedPaths: artifacts.map(normalizePath),
          pathTerms: new Set(paths.flatMap(artifact => tokenizeSearchText(artifact)))
        };
        const exactPhraseBoost = cached.lowerContent.includes(qLower) ? SUBSTRING_BOOST : 0;
        documents.push({ record, cached, exactPhraseBoost });
      }
    } else {
      const snapshot = this.getSnapshotIndex();
      allActiveDocs = snapshot.documents;
      cacheHit = snapshot.reused;
      if (timing && timing.indexingMs !== undefined) timing.indexingMs += performance.now() - indexStarted;

      const candidateIndices = new Set<number>();
      if (queryTerms.size > 0) {
        for (const term of queryTerms) {
          const list = snapshot.postings.get(term);
          if (list && list.length > 0) {
            docFreq.set(term, list.length);
            for (const docIdx of list) candidateIndices.add(docIdx);
          }
        }
      } else {
        // Stopword / phrase-only queries (e.g. "the") scan cached lowerContent without re-tokenizing.
        for (let docIdx = 0; docIdx < snapshot.documents.length; docIdx++) {
          if (snapshot.documents[docIdx].cached.lowerContent.includes(qLower)) {
            candidateIndices.add(docIdx);
          }
        }
      }

      for (const docIdx of candidateIndices) {
        const entry = snapshot.documents[docIdx];
        const exactPhraseBoost = entry.cached.lowerContent.includes(qLower) ? SUBSTRING_BOOST : 0;
        documents.push({ record: entry.record, cached: entry.cached, exactPhraseBoost });
      }
      stats = { docFreq, avgLen: snapshot.n ? snapshot.totalLen / snapshot.n : 0, n: snapshot.n };
    }
    if (timing) { timing.candidateMs += performance.now() - started; started = performance.now(); }

    const activePathSet = options?.activePaths?.length
      ? new Set(options.activePaths.map(normalizePath).filter(Boolean))
      : undefined;
    const verifiedPathSet = options?.verifiedPaths?.length
      ? new Set(options.verifiedPaths.map(normalizePath).filter(Boolean))
      : undefined;
    const boostFreshness = options?.boostFreshness === true;
    const nowMs = boostFreshness ? Date.now() : 0;

    const pathQuery = qLower.replace(/\\/g, '/');
    const scored = documents
      .map(({ record, cached, exactPhraseBoost }) => {
        let bm25Score = 0;
        const documentLength = cached.tokensLength;
        for (const token of queryTokens) {
          const frequency = cached.termFrequency.get(token) ?? 0;
          if (!frequency) continue;
          const documentFrequency = stats.docFreq.get(token) ?? 0;
          bm25Score += termScore(frequency, documentFrequency, documentLength, stats);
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
        let contextBoost = 0;
        if (activePathSet && cached.normalizedPaths.some(artifact => activePathSet.has(artifact))) {
          contextBoost += 0.35;
        }
        if (verifiedPathSet && record.evidence?.some(ref => verifiedPathSet.has(normalizePath(ref.path)))) {
          contextBoost += 0.15;
        }
        if (boostFreshness) {
          const ts = Date.parse(record.timestamp);
          if (!Number.isNaN(ts)) {
            contextBoost += 0.15 * 0.5 ** (Math.max(0, nowMs - ts) / FRESHNESS_HALF_LIFE_MS);
          }
        }
        return { record, cached, bm25Score, exactPathMatch, identifierDefinitions, runtimeIdentifierCount, exactPhraseBoost, pathCoverage, contextBoost, score: bm25Score + exactPhraseBoost };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const maximumScore = scored.reduce((maximum, entry) => Math.max(maximum, entry.score), 1);
    type Rank = typeof scored[number] & { rankingScore: number };
    const compare = (a: Rank, b: Rank) =>
      Number(b.exactPathMatch) - Number(a.exactPathMatch) ||
      b.runtimeIdentifierCount - a.runtimeIdentifierCount ||
      b.identifierDefinitions.length - a.identifierDefinitions.length ||
      b.rankingScore - a.rankingScore;
    const ranked = scored
      .map(entry => ({ ...entry, rankingScore: entry.score / maximumScore + entry.pathCoverage + entry.contextBoost }))
      .sort(compare);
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
      .sort(compare) : ranked;
    observe('BM25', trace => {
      const limitUsed = clampLimit(limit);
      const position = trace.expected ? reranked.findIndex(e => e.record.id === trace.expected) : -1;
      const active = trace.expected
        ? (ftsStore ? ftsStore.get(trace.expected)?.status === 'active' : allActiveDocs?.some(d => d.record.id === trace.expected))
        : false;
      return {
        storageBackend,
        ...(shortlistCount !== undefined ? { shortlistCandidates: shortlistCount, shortlistLimit: FTS_SHORTLIST_LIMIT } : {}),
        active: stats.n, cacheHit, candidates: documents.length, ranked: reranked.length, limit: limitUsed,
        excluded: stats.n - Math.min(limitUsed, reranked.length),
        target: !trace.expected ? undefined : !active ? 'UNAVAILABLE' : position < 0 ? 'NO_LEXICAL_MATCH' : position >= limitUsed ? 'RESULT_LIMIT' : 'RANKED',
        precedence: 'exact path > runtime definitions > definitions > adjusted score > stable posting order',
        maximumScore, targetPosition: position >= 0 ? position + 1 : undefined, omittedRanks: Math.max(0, reranked.length - 5),
        rows: reranked.slice(0, 5).map((e, i) => {
          const initial = ranked.findIndex(x => x.record === e.record);
          const next = reranked[i + 1];
          const aheadBy = !next ? undefined : e.exactPathMatch !== next.exactPathMatch ? 'exact path' :
            e.runtimeIdentifierCount !== next.runtimeIdentifierCount ? 'runtime definitions' :
            e.identifierDefinitions.length !== next.identifierDefinitions.length ? 'identifier definitions' :
            e.rankingScore !== next.rankingScore ? 'adjusted score' : 'stable order';
          return { member: trace.member(e.record.id), aheadBy, rank: i + 1, initial: initial + 1,
            exactPath: e.exactPathMatch, runtime: e.runtimeIdentifierCount, definitions: e.identifierDefinitions.length,
            bm25: e.bm25Score, phrase: e.exactPhraseBoost, raw: e.score, path: e.pathCoverage,
            context: e.contextBoost, links: e.rankingScore - ranked[initial].rankingScore, adjusted: e.rankingScore,
            omittedTerms: Math.max(0, queryTokens.length - 8),
            terms: queryTokens.slice(0, 8).map(term => {
              const tf = e.cached.termFrequency.get(term) ?? 0;
              const df = stats.docFreq.get(term) ?? 0;
              return termScore(tf, df, e.cached.tokensLength, stats);
            }) };
        })
      };
    });
    const results = reranked
      .slice(0, clampLimit(limit))
      .map(({ cached, runtimeIdentifierCount: _runtimeIdentifierCount, contextBoost: _contextBoost, ...entry }) => {
        const queryTermEvidence = [...queryTerms].map(term => {
          const frequency = stats.docFreq.get(term) ?? 0;
          return { term, idf: Math.log(1 + (stats.n - frequency + 0.5) / (frequency + 0.5)), matched: cached.termFrequency.has(term) };
        });
        return { ...entry, record: cloneMemoryRecord(entry.record), queryTermEvidence };
      });
    if (timing) timing.rankingMs += performance.now() - started;
    return results;
  }

  private scoreMemoryLeg(query: string, options?: SearchRankingOptions): HybridSearchResult[] {
    // Reuse the snapshot-cached BM25 + inverted-posting pipeline instead of re-reading and double-tokenizing.
    const scored = this.searchRecordsWithScores(query, 100, undefined, options);
    const seen = new Set<string>();
    const results: HybridSearchResult[] = [];
    for (const item of scored) {
      const dedupeKey = `${item.record.category}\0${item.record.content.toLowerCase().replace(/\s+/g, ' ').trim()}`;
      if (seen.has(dedupeKey)) {
        observe('DUPLICATE', t => ({ member: t.member(item.record.id), target: t.expected === item.record.id }));
        continue;
      }
      seen.add(dedupeKey);
      results.push({
        score: item.rankingScore ?? item.score,
        source: 'memory',
        title: `[${item.record.category.toUpperCase()}] ${item.record.id}`,
        snippet: item.record.content,
        category: item.record.category
      });
    }
    return results;
  }

  private scoreGraphLeg(qLower: string): HybridSearchResult[] {
    const graphData = this.graph.getGraphData();
    const results: HybridSearchResult[] = [];

    observe('graph', () => ({ nodes: graphData.nodes.length, corrupt: !!graphData.corrupt, strategy: 'name or type substring' }));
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

    observe('RRF', () => ({ legs: legs.map(l => l.length), limit, constant: RRF_K, key: 'source + title' }));
    return Array.from(fused.values())
      .map(entry => ({ ...entry.result, score: entry.score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}
