import * as fs from 'node:fs';
import { adaptiveTaskContext } from '../harness/adaptiveTaskContext.js';
import * as path from 'node:path';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { TaskError, TaskLedger, type TaskRecord } from '../memory/taskLedger.js';
import { restoreTaskContext, TASK_CAPSULE_TOKEN_BUDGET, markdownProseLineIndices } from '../harness/taskContext.js';
import { buildSurgicalEditSlice, resolveTaskReference } from '../harness/surgicalSlice.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';
import {
  captureTaskSourceContents,
  createTaskSourceContentInspector,
  discoverProjectSources,
  inspectTaskSourceContents,
  inspectTaskSources,
  TaskSourceError,
  type TaskSource,
  type TaskSourceInspection
} from '../harness/taskSources.js';
import {
  aggregateMemoryFreshness,
  evaluateMemoryEvidence,
  type HistoricalFreshnessState,
  type MemoryEvidenceSourceStatus
} from '../harness/memoryEvidence.js';
import {
  buildPromotionEvidenceRefs,
  extractNonBoilerplateRationale,
  resolveAndValidateExplicitPromotionPaths,
  resolveScopedPromotionArtifacts,
  validatePromotionItems,
  type CheckpointPromotionItem
} from '../harness/experiencePromotion.js';
import { HybridSearchEngine, recordSearchText, tokenizeSearchQuery, tokenizeSearchText } from '../memory/hybridSearch.js';
import { excerptFor, isExplicitGroundedQuery, searchGrounded, sourceKey, type GroundedResult } from '../memory/groundedSearch.js';
import { FILE_EVENT_FACT_PATTERN } from '../memory/contextBlock.js';
import { sanitizeWorkspaceMarkdownSource, TemporalMemoryEngine } from '../memory/temporalMemory.js';
import { MemoryStoreIntegrityError, type MemoryRecord } from '../memory/sqliteStore.js';
import { findDecisionClaims } from '../memory/claimVerification.js';

const text = { type: 'string' };
const nonemptyText = { type: 'string', minLength: 1 };
const textList = { type: 'array', items: nonemptyText };

const CROSS_FILE_QUERY = /^\s*what constraint in `([^`\r\n]+\.md)` is recorded for the decision in `([^`\r\n]+\.md)`\s*\??\s*$/i;
const CONSTRAINT_DOCUMENT = /^Decision-Source: ([^\r\n]{1,2048})\r?\nConstraint: ([^\r\n]{1,280})\r?\n?$/;

function crossFileAnswer(workspaceDir: string, task: TaskRecord, sources: TaskSource[], query: string, conflicts: string[]) {
  const match = query.match(CROSS_FILE_QUERY);
  if (!match) return undefined;
  const empty = (status: GroundedResult['status'], reason: string, extra: Record<string, unknown> = {}) => ({ status, reason, canAssert: false, candidates: [], evidence: [], assertions: [], claims: [], relationships: [], staleSources: [], requirements: [], ...extra });
  if (conflicts.length) return empty('CONFLICTING_EVIDENCE', 'The caller reported conflicting sources.', { conflictOrigin: 'caller_declared', conflictPaths: conflicts });
  if ([...task.openIssues, ...task.blockers].some(issue => /\b(?:conflict\w*|contradict\w*|inconsistent|disagree\w*)\b/i.test(issue))) return empty('CONFLICTING_EVIDENCE', 'The task records an unresolved conflict.', { conflictDetails: 'task_reported' });
  const keys = [sourceKey(match[2]), sourceKey(match[1])];
  if (keys[0] === keys[1]) return empty('INSUFFICIENT_EVIDENCE', 'The decision and constraint must be in separate captured sources.');
  const refs: TaskSource[] = [];
  for (const key of keys) {
    const found = sources.filter(source => sourceKey(source.path) === key);
    if (!found.length) return empty('INSUFFICIENT_EVIDENCE', 'Both named files must be captured task sources.');
    if (new Set(found.map(source => source.sha256)).size !== 1) return empty('CONFLICTING_EVIDENCE', 'The task has conflicting captured hashes for a source.', { conflictOrigin: 'source_hash_mismatch', conflictPaths: [found[0].path] });
    refs.push(found[0]);
  }
  const inspected = inspectTaskSourceContents(workspaceDir, refs);
  const stale = inspected.filter(item => item.status !== 'current').map(({ content: _content, ...item }) => item);
  if (stale.length) return empty('STALE_EVIDENCE', 'A supporting source is changed, missing or unavailable.', { staleSources: stale });
  const verified = findDecisionClaims(workspaceDir, refs, 'decision rationale constraint');
  if (!verified) {
    const changed = inspectTaskSourceContents(workspaceDir, refs).filter(item => item.status !== 'current').map(({ content: _content, ...item }) => item);
    return changed.length ? empty('STALE_EVIDENCE', 'A supporting source changed during verification.', { staleSources: changed }) : empty('INSUFFICIENT_EVIDENCE', 'The required single decision and explicit source-linked constraint were not established.');
  }
  const uniqueClaims = new Map(verified.claims.map(claim => [sourceKey(claim.source.path), claim]));
  const evidence = [...uniqueClaims.values()].map(claim => {
    const source = { path: claim.source.path, sha256: claim.source.sha256, currentSha256: claim.source.sha256, status: 'current' as const };
    const record: MemoryRecord = { id: `source_ref:${source.path}`, category: 'general', content: claim.source.excerpt, artifacts: [source.path], status: 'active', timestamp: new Date().toISOString() };
    return { record, source, lexicalSupport: 1, excerpt: claim.source.excerpt, line: claim.source.line };
  });
  const decision = verified.claims.find(claim => claim.type === 'recorded_decision')!;
  const constraint = verified.claims.find(claim => claim.type === 'recorded_constraint')!;
  const citations = [decision.source, verified.relationships[0].evidence, constraint.source].map(({ path, sha256, line, excerpt }) => ({ path, sha256, line, excerpt }));
  return { status: 'SUPPORTED', canAssert: true, candidates: [], evidence, assertions: [
    { claim: `The source records the decision: ${decision.value}`, sourcePath: decision.source.path, excerpt: decision.source.excerpt },
    { claim: `The source records the constraint and explicitly references ${decision.source.path}: ${constraint.value}`, sourcePath: constraint.source.path, excerpt: `${verified.relationships[0].evidence.excerpt}\n${constraint.source.excerpt}` }
  ], claims: verified.claims, relationships: verified.relationships, staleSources: [], requirements: [], answer: { text: verified.text, relationship: 'explicit_source_reference', sources: citations, limitation: verified.limitation } };
}

const HANDOFF_CATEGORY_RANK: Record<MemoryRecord['category'], number> = {
  decision: 0,
  bug: 1,
  architecture: 2,
  symbol: 3,
  general: 4
};

function briefCategoryRank(category: string): number {
  if (category === 'errors') return 1;
  return HANDOFF_CATEGORY_RANK[category as MemoryRecord['category']] ?? 4;
}

type TaskContextMode = 'full' | 'compact' | 'brief';

export type TaskLinkedMemoryEvaluation =
  | 'evaluated_with_matches'
  | 'evaluated_zero_matches'
  | 'partial_retrieval'
  | 'unavailable';

export type HistoricalEvidenceStatus =
  | 'current'
  | 'modified'
  | 'missing'
  | 'unavailable'
  | 'unknown_unhashed'
  | 'none';

export type RetrievalScopeMode = 'explicit' | 'explicit_empty' | 'inferred' | 'unspecified';

export interface ExplicitRetrievalScope {
  mode: RetrievalScopeMode;
  readOnly: true;
  includePaths?: string[];
  excludePaths?: string[];
  nonexistentPaths?: string[];
  uncapturedPaths?: string[];
}

export interface TaskContextCoverage {
  scope: 'task_linked_memories_only';
  scopeMode: RetrievalScopeMode;
  evaluation: TaskLinkedMemoryEvaluation;
  relevantReturned: boolean;
  historicalEvidenceStatus: HistoricalEvidenceStatus;
  additionalRetrievalRecommended: boolean;
  suggestedTools?: Array<'query_evidence' | 'get_context' | 'grounded_query'>;
  reasons: string[];
}

interface BriefCollectedMemory {
  id: string;
  category: MemoryRecord['category'];
  statement: string;
  matchedSources: string[];
  guidance?: string;
  rationale?: string;
  supersedesIds?: string[];
  evidenceOrigin: 'captured_evidence' | 'unknown_unhashed';
  evidenceState: HistoricalFreshnessState;
  evidenceSources?: MemoryEvidenceSourceStatus[];
  relevanceScore: number;
  relevant: boolean;
}

interface NormalizedExplicitScope {
  includePaths?: string[];
  excludePaths?: string[];
  nonexistentPaths: string[];
}

interface BriefTaskContextOptions {
  explicitScope?: NormalizedExplicitScope;
}

const PATH_STOP_TERMS = new Set([
  'src', 'dist', 'lib', 'pkg', 'test', 'tests', 'spec', 'docs', 'doc', 'config',
  'mjs', 'cjs', 'ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'md', 'json', 'yaml', 'yml', 'toml', 'ini', 'txt',
  'before', 'after', 'while', 'when', 'until', 'unless', 'without', 'using', 'must', 'should', 'could', 'would',
  'stay', 'remain', 'wait', 'check', 'checks', 'all', 'any', 'every', 'each', 'other'
]);

function collectKnownPaths(texts: Array<string | undefined>, known: Set<string>): Set<string> {
  const matched = new Set<string>();
  const joined = texts.filter(Boolean).join(' ').replace(/\\/g, '/');
  for (const token of joined.split(/[\s"'`(),;\[\]]+/)) {
    const key = sourceKey(token.replace(/^[^/\w.]+|[.:!?`]+$/g, ''));
    if (key && known.has(key)) matched.add(key);
  }
  return matched;
}

function resolveBriefScopeSpec(
  task: TaskRecord,
  allKnownSources: TaskSource[],
  explicitScope?: NormalizedExplicitScope
): {
  mode: RetrievalScopeMode;
  includeKeys?: Set<string>;
  excludeKeys: Set<string>;
  focusPaths: Set<string>;
  queryText: string;
  uncapturedPaths: string[];
  nonexistentPaths: string[];
} {
  const knownKeys = new Set(allKnownSources.map(source => sourceKey(source.path)));
  const nonexistentPaths = explicitScope?.nonexistentPaths ?? [];
  const queryText = [task.goal, task.nextAction, ...task.constraints, ...task.acceptanceCriteria].filter(Boolean).join(' ');

  if (explicitScope && (explicitScope.includePaths !== undefined || explicitScope.excludePaths !== undefined)) {
    const includePaths = explicitScope.includePaths;
    const excludePaths = explicitScope.excludePaths ?? [];
    const excludeKeys = new Set(excludePaths.map(sourceKey));
    if (includePaths !== undefined && includePaths.length === 0) {
      const missingSet = new Set(nonexistentPaths.map(sourceKey));
      return {
        mode: 'explicit_empty',
        includeKeys: new Set<string>(),
        excludeKeys,
        focusPaths: new Set<string>(),
        queryText,
        uncapturedPaths: [],
        nonexistentPaths: nonexistentPaths.filter(p => missingSet.has(sourceKey(p)))
      };
    }
    const includeKeys = includePaths !== undefined ? new Set(includePaths.map(sourceKey)) : undefined;
    const missingSet = new Set(nonexistentPaths.map(sourceKey));
    const uncapturedPaths = (includePaths ?? []).filter(
      p => !missingSet.has(sourceKey(p)) && !knownKeys.has(sourceKey(p))
    );
    return {
      mode: 'explicit',
      includeKeys,
      excludeKeys,
      focusPaths: includeKeys ?? new Set<string>(),
      queryText,
      uncapturedPaths,
      nonexistentPaths
    };
  }

  const focusPaths = collectKnownPaths([task.goal, task.nextAction], knownKeys);
  const anyKnownMentioned = focusPaths.size > 0 || collectKnownPaths([...task.constraints, ...task.acceptanceCriteria], knownKeys).size > 0;
  const inferredQueryText = focusPaths.size > 0
    ? [task.goal, task.nextAction].filter(Boolean).join(' ')
    : queryText;
  return {
    mode: anyKnownMentioned ? 'inferred' : 'unspecified',
    excludeKeys: new Set<string>(),
    focusPaths,
    queryText: inferredQueryText,
    uncapturedPaths: [],
    nonexistentPaths: []
  };
}

function collectBriefTaskMemoryAnalysis(
  workspaceDir: string,
  task: TaskRecord,
  currentSources: TaskSource[],
  allKnownSources: TaskSource[],
  explicitScope?: NormalizedExplicitScope,
  inspect?: (sources: TaskSource[]) => TaskSourceInspection[]
): {
  unavailableReason?: 'no_memory_store_artifacts' | 'no_task_sources_captured' | 'no_current_task_sources';
  hasStoreArtifacts: boolean;
  validMemories: BriefCollectedMemory[];
  workspaceActiveCount: number;
  unlinkedWorkspaceCount: number;
  scopeSpec: ReturnType<typeof resolveBriefScopeSpec>;
} {
  const scopeSpec = resolveBriefScopeSpec(task, allKnownSources, explicitScope);
  const hasStoreArtifacts = TemporalMemoryEngine.hasStoreArtifacts(workspaceDir);
  if (!hasStoreArtifacts) {
    return {
      unavailableReason: 'no_memory_store_artifacts',
      hasStoreArtifacts: false,
      validMemories: [],
      workspaceActiveCount: 0,
      unlinkedWorkspaceCount: 0,
      scopeSpec
    };
  }
  const currentMap = new Map(currentSources.map(source => [sourceKey(source.path), source.path]));
  if (!currentMap.size) {
    return {
      unavailableReason: allKnownSources.length === 0 ? 'no_task_sources_captured' : 'no_current_task_sources',
      hasStoreArtifacts: true,
      validMemories: [],
      workspaceActiveCount: 0,
      unlinkedWorkspaceCount: 0,
      scopeSpec
    };
  }

  // Authoritative read required: let MemoryStoreIntegrityError propagate fail-closed.
  const active = new TemporalMemoryEngine(workspaceDir).getActive()
    .filter(record => record.source !== 'auto' && !FILE_EVENT_FACT_PATTERN.test(record.content));
  const workspaceActiveCount = active.length;
  if (!workspaceActiveCount || scopeSpec.mode === 'explicit_empty') {
    return {
      hasStoreArtifacts: true,
      validMemories: [],
      workspaceActiveCount,
      unlinkedWorkspaceCount: 0,
      scopeSpec
    };
  }

  const knownKeys = new Set(allKnownSources.map(source => sourceKey(source.path)));
  const queryTerms = new Set(tokenizeSearchQuery(scopeSpec.queryText).filter(term => !PATH_STOP_TERMS.has(term)));
  const runInspect = inspect ?? createTaskSourceContentInspector(workspaceDir);

  let unlinkedWorkspaceCount = 0;
  const candidates: Array<{ record: MemoryRecord; matchedSources: string[]; relevanceScore: number; relevant: boolean }> = [];
  for (const record of active) {
    const artifacts = [
      ...new Set([
        ...(record.artifacts ?? []),
        ...((record.evidence ?? []).map(ref => ref.path))
      ])
    ];
    const matchedSources = [...new Set(
      artifacts
        .map(item => currentMap.get(sourceKey(item)))
        .filter((item): item is string => Boolean(item))
    )];
    const onlyExcludedArtifact = scopeSpec.excludeKeys.size > 0 && artifacts.length > 0 && artifacts.every(item => scopeSpec.excludeKeys.has(sourceKey(item)));
    const touchesAnyKnown = artifacts.some(item => knownKeys.has(sourceKey(item)));
    if (!touchesAnyKnown && !onlyExcludedArtifact) {
      unlinkedWorkspaceCount += 1;
    }
    if (!matchedSources.length) continue;

    let searchable = [record.content, (record.tags ?? []).join(' '), record.intent ?? '', record.errorsAndFixes ?? '', record.nextSteps ?? '']
      .filter(Boolean)
      .join(' ');
    for (const artifactPath of matchedSources) {
      if (!scopeSpec.focusPaths.has(sourceKey(artifactPath))) {
        searchable = searchable.split(artifactPath).join(' ');
      }
    }
    let matchedTerms = 0;
    for (const term of new Set(tokenizeSearchText(searchable))) {
      if (queryTerms.has(term)) matchedTerms += 1;
    }

    let relevant: boolean;
    let relevanceScore: number;
    const isFailedApproach =
      record.category === 'bug' ||
      Boolean(record.errorsAndFixes?.trim()) ||
      (record.tags ?? []).includes('rejected-approach');
    const genuineRationale = extractNonBoilerplateRationale(record.intent, record.content);
    if (scopeSpec.mode === 'explicit') {
      if (scopeSpec.includeKeys) {
        const matchesInclude = matchedSources.some(item => scopeSpec.includeKeys!.has(sourceKey(item)));
        relevant = matchesInclude;
        relevanceScore = (matchesInclude ? 10 : 0) + matchedTerms * 2;
      } else {
        const onlyExcluded = scopeSpec.excludeKeys.size > 0 && matchedSources.every(item => scopeSpec.excludeKeys.has(sourceKey(item)));
        relevant = !onlyExcluded;
        relevanceScore = relevant ? 10 + matchedTerms * 2 : 0;
      }
    } else {
      const matchesFocusPath = scopeSpec.focusPaths.size > 0 && matchedSources.some(item => scopeSpec.focusPaths.has(sourceKey(item)));
      relevanceScore = (matchesFocusPath ? 10 : 0) + matchedTerms * 2;
      relevant = scopeSpec.focusPaths.size > 0
        ? (matchesFocusPath || matchedTerms >= 2 || (matchedTerms >= 1 && active.length <= 5))
        : (matchedTerms >= 1);
    }
    if (relevant) {
      if (isFailedApproach) relevanceScore += 2;
      if (genuineRationale) relevanceScore += 1;
    }
    candidates.push({ record, matchedSources, relevanceScore, relevant });
  }

  candidates.sort((a, b) =>
    briefCategoryRank(a.record.category) - briefCategoryRank(b.record.category) ||
    b.record.timestamp.localeCompare(a.record.timestamp) ||
    a.record.id.localeCompare(b.record.id)
  );
  return {
    hasStoreArtifacts: true,
    workspaceActiveCount,
    unlinkedWorkspaceCount,
    scopeSpec,
    validMemories: candidates.map(({ record, matchedSources, relevanceScore, relevant }) => {
      const assessment = evaluateMemoryEvidence(workspaceDir, record, runInspect);
      const guidance = record.errorsAndFixes?.trim();
      const rationale = extractNonBoilerplateRationale(record.intent, record.content);
      const supersedesIds = record.supersedesIds?.length
        ? record.supersedesIds
        : record.supersedes
          ? [record.supersedes]
          : undefined;
      return {
        id: record.id,
        category: record.category,
        statement: record.content,
        matchedSources,
        ...(guidance && !record.content.includes(guidance) ? { guidance } : {}),
        ...(rationale ? { rationale } : {}),
        ...(supersedesIds ? { supersedesIds } : {}),
        evidenceOrigin: assessment.evidenceOrigin,
        evidenceState: assessment.evidenceState,
        ...(assessment.evidenceSources ? { evidenceSources: assessment.evidenceSources } : {}),
        relevanceScore,
        relevant
      };
    })
  };
}

/** Exact Development R10 task memory collection preserved for compact, full, and adaptive modes. */
function collectTaskMemories(
  workspaceDir: string,
  currentSources: TaskSource[]
): Array<{
  id: string;
  category: MemoryRecord['category'];
  statement: string;
  matchedSources: string[];
  attribution: 'recorded_memory';
}> {
  if (!TemporalMemoryEngine.hasStoreArtifacts(workspaceDir)) {
    return [];
  }
  const currentMap = new Map(currentSources.map(source => [sourceKey(source.path), source.path]));
  if (!currentMap.size) return [];
  const active = new TemporalMemoryEngine(workspaceDir).getActive();
  const candidates = active.flatMap(record => {
    if (record.source === 'auto' || FILE_EVENT_FACT_PATTERN.test(record.content)) return [];
    const matchedSources = [...new Set(
      (record.artifacts ?? [])
        .map(item => currentMap.get(sourceKey(item)))
        .filter((item): item is string => Boolean(item))
    )];
    if (!matchedSources.length) return [];
    return [{ record, matchedSources }];
  });
  candidates.sort((a, b) =>
    HANDOFF_CATEGORY_RANK[a.record.category] - HANDOFF_CATEGORY_RANK[b.record.category] ||
    b.record.timestamp.localeCompare(a.record.timestamp) ||
    a.record.id.localeCompare(b.record.id)
  );
  return candidates.map(({ record, matchedSources }) => ({
    id: record.id,
    category: record.category,
    statement: record.content,
    matchedSources,
    attribution: 'recorded_memory' as const
  }));
}

function normalizeScopePaths(
  workspaceDir: string,
  paths: string[] | undefined,
  field: 'includePaths' | 'excludePaths'
): { normalized: string[]; missing: string[] } | undefined {
  if (paths === undefined) return undefined;
  try {
    const inspected = captureTaskSourceContents(workspaceDir, paths);
    return {
      normalized: inspected.map(item => item.path),
      missing: inspected.filter(item => item.status === 'missing').map(item => item.path)
    };
  } catch (error) {
    if (error instanceof TaskSourceError) {
      throw new TaskError('INVALID_ARGUMENT', `${field}: ${error.message}`, { field, reason: error.code });
    }
    throw error;
  }
}

function taskAnswerBundle(
  workspaceDir: string,
  task: TaskRecord,
  modeOrCompact: boolean | TaskContextMode = false,
  briefOptions?: BriefTaskContextOptions
) {
  const mode: TaskContextMode = typeof modeOrCompact === 'string'
    ? modeOrCompact
    : (modeOrCompact ? 'compact' : 'full');
  const sources = [...task.sourceRefs, ...task.evidenceRefs];
  const inspect = createTaskSourceContentInspector(workspaceDir);
  const seen = new Set<string>();
  const links: Array<{ decision: string; constraint: string; attribution: 'source_recorded'; taskDecisionMatch: 'exact_text_unverified'; answer: string; sources: Array<{ path: string; sha256: string; line: number; excerpt: string }> }> = [];
  const discovered: Array<{ source: TaskSource; decisionPath: string; constraint: string }> = [];
  const context = restoreTaskContext(workspaceDir, task, task.decisions.length ? inspected => {
    const source = { path: inspected.path, sha256: inspected.sha256 };
    const key = sourceKey(source.path);
    if (seen.has(key) || !/\.md$/i.test(source.path) || source.path.includes('`')) return;
    seen.add(key);
    const parsed = inspected.content!.toString('utf8').match(CONSTRAINT_DOCUMENT);
    if (parsed && !parsed[1].includes('`')) discovered.push({ source, decisionPath: parsed[1], constraint: parsed[2] });
  } : undefined);
  for (const { source, decisionPath, constraint } of discovered) {
    const query = `What constraint in \`${source.path}\` is recorded for the decision in \`${decisionPath}\`?`;
    const result = crossFileAnswer(workspaceDir, task, sources, query, []);
    if (!result?.canAssert || !('answer' in result)) continue;
    const answer = result.answer as { text: string; sources: Array<{ path: string; sha256: string; line: number; excerpt: string }> } | undefined;
    if (!answer) continue;
    const decision = result.claims.find(claim => claim.type === 'recorded_decision')?.value;
    if (!decision || !task.decisions.includes(decision)) continue;
    links.push({ decision, constraint, attribution: 'source_recorded', taskDecisionMatch: 'exact_text_unverified', answer: answer.text, sources: answer.sources });
  }
  const references = new Map<string, TaskSource>();
  for (const item of discovered) references.set(`${sourceKey(item.source.path)}\0${item.source.sha256}`, item.source);
  for (const item of context.decisionEvidence) references.set(`${sourceKey(item.sourcePath)}\0${item.sha256}`, { path: item.sourcePath, sha256: item.sha256 });
  for (const link of links) for (const item of link.sources) references.set(`${sourceKey(item.path)}\0${item.sha256}`, { path: item.path, sha256: item.sha256 });
  const checked = new Map<string, TaskSourceInspection>();
  for (const [key, reference] of references) {
    const { content: _content, ...inspection } = inspect([reference])[0];
    checked.set(key, inspection);
    if (inspection.status !== 'current') {
      for (const item of [...context.sources, ...context.evidence]) if (sourceKey(item.path) === sourceKey(reference.path) && item.sha256 === reference.sha256) Object.assign(item, inspection);
      if (!context.warnings.some(warning => warning.startsWith(`${reference.path}:`))) context.warnings.push(`${reference.path}: ${inspection.status}; re-read before relying on its recorded conclusions`);
    }
  }
  const current = (path: string, sha256: string) => checked.get(`${sourceKey(path)}\0${sha256}`)?.status === 'current';
  context.decisionEvidence = context.decisionEvidence.filter(item => current(item.sourcePath, item.sha256));
  const validLinks = links.filter(link => link.sources.every(item => current(item.path, item.sha256)));
  const selectedLinks: typeof validLinks = [];
  for (const link of validLinks) {
    if (selectedLinks.length < 5 && TokenCompressor.estimateTokens(JSON.stringify([...selectedLinks, link])) <= TASK_CAPSULE_TOKEN_BUDGET) selectedLinks.push(link);
  }
  if ([...checked.values()].some(item => item.status !== 'current')) {
    context.decisionsStatus = 'historical_unverified';
    const warning = 'Recorded decisions have no guarantee of current source support; treat them as historical/unverified until sources are re-read.';
    if (!context.unsupportedAssumptions.includes(warning)) context.unsupportedAssumptions.push(warning);
  }
  const currentTaskSources = [...context.sources, ...context.evidence]
    .filter(item => item.status === 'current')
    .map(item => ({ path: item.path, sha256: item.sha256 }));

  if (mode === 'brief') {
    const analysis = collectBriefTaskMemoryAnalysis(
      workspaceDir,
      task,
      currentTaskSources,
      sources,
      briefOptions?.explicitScope,
      inspect
    );
    const { scopeSpec } = analysis;
    const candidatePool = [...analysis.validMemories]
      .filter(item => item.relevant)
      .sort((a, b) => b.relevanceScore - a.relevanceScore);
    const toBudgetShape = (item: BriefCollectedMemory) => ({
      id: item.id,
      category: item.category,
      statement: item.statement,
      matchedSources: item.matchedSources,
      evidenceState: item.evidenceState,
      attribution: 'recorded_memory' as const
    });
    const selectedCandidateMeta: BriefCollectedMemory[] = [];
    for (const item of candidatePool) {
      if (
        selectedCandidateMeta.length < 5 &&
        TokenCompressor.estimateTokens(JSON.stringify({
          linkedConstraints: selectedLinks,
          relatedMemories: [...selectedCandidateMeta.map(toBudgetShape), toBudgetShape(item)]
        })) <= TASK_CAPSULE_TOKEN_BUDGET
      ) {
        selectedCandidateMeta.push(item);
      }
    }

    const omittedLowRelevanceCount = analysis.validMemories.filter(item => !item.relevant).length;
    const totalRelevantSourceMatched = candidatePool.length;
    const returnedRelevantMemoryCount = selectedCandidateMeta.length;
    const missedRelevantMemories = totalRelevantSourceMatched - returnedRelevantMemoryCount;
    const truncated = selectedLinks.length < validLinks.length || selectedCandidateMeta.length < candidatePool.length;
    const staleSourceItems = [...context.sources, ...context.evidence].filter(item => item.status !== 'current');
    const relevantReturned = returnedRelevantMemoryCount > 0 || context.decisionEvidence.length > 0 || selectedLinks.length > 0;
    let historicalEvidenceStatus: HistoricalEvidenceStatus = 'none';
    if (selectedCandidateMeta.length > 0) {
      const aggregated = aggregateMemoryFreshness(selectedCandidateMeta.map(item => item.evidenceState));
      historicalEvidenceStatus = aggregated === 'unknown' ? 'unknown_unhashed' : aggregated;
    }
    const isExplicit = scopeSpec.mode === 'explicit' || scopeSpec.mode === 'explicit_empty';

    const suggestedToolsSet = new Set<'query_evidence' | 'get_context' | 'grounded_query'>();
    const coverageReasons: string[] = [];

    if (scopeSpec.mode === 'explicit_empty') {
      coverageReasons.push('explicit_empty_include_scope');
    }
    if (analysis.unavailableReason) {
      coverageReasons.push(analysis.unavailableReason);
      if (analysis.unavailableReason === 'no_task_sources_captured' && scopeSpec.mode !== 'explicit_empty') {
        suggestedToolsSet.add('get_context');
        if (analysis.hasStoreArtifacts) suggestedToolsSet.add('query_evidence');
      } else if (analysis.unavailableReason === 'no_current_task_sources' && scopeSpec.mode !== 'explicit_empty') {
        suggestedToolsSet.add('grounded_query');
        suggestedToolsSet.add('query_evidence');
      }
    }

    if (scopeSpec.nonexistentPaths.length > 0) {
      coverageReasons.push('explicit_scope_path_nonexistent');
      suggestedToolsSet.add('query_evidence');
      suggestedToolsSet.add('get_context');
    }
    if (scopeSpec.uncapturedPaths.length > 0) {
      coverageReasons.push('explicit_scope_outside_task_sources');
      suggestedToolsSet.add('query_evidence');
      suggestedToolsSet.add('get_context');
    }
    if (staleSourceItems.length > 0) {
      coverageReasons.push('stale_or_missing_sources');
      suggestedToolsSet.add('grounded_query');
    }
    if (context.conflicts.length > 0) {
      coverageReasons.push('unresolved_conflicts');
      suggestedToolsSet.add('grounded_query');
    }
    if (analysis.unlinkedWorkspaceCount > 0) {
      coverageReasons.push('unlinked_workspace_memories_exist');
      suggestedToolsSet.add('query_evidence');
      suggestedToolsSet.add('get_context');
    }
    if (missedRelevantMemories > 0 || selectedLinks.length < validLinks.length) {
      coverageReasons.push('relevant_items_truncated');
      suggestedToolsSet.add('query_evidence');
    }
    if (historicalEvidenceStatus === 'unknown_unhashed') {
      coverageReasons.push('historical_memory_origin_unverified');
      suggestedToolsSet.add('grounded_query');
    } else if (historicalEvidenceStatus === 'modified') {
      coverageReasons.push('historical_evidence_modified');
      suggestedToolsSet.add('grounded_query');
    } else if (historicalEvidenceStatus === 'missing') {
      coverageReasons.push('historical_evidence_missing');
      suggestedToolsSet.add('grounded_query');
    } else if (historicalEvidenceStatus === 'unavailable') {
      coverageReasons.push('historical_evidence_unavailable');
      suggestedToolsSet.add('grounded_query');
    } else if (historicalEvidenceStatus === 'current') {
      coverageReasons.push('historical_evidence_hashes_current');
    }
    if ((!analysis.unavailableReason || analysis.unavailableReason === 'no_memory_store_artifacts') && !isExplicit) {
      coverageReasons.push(scopeSpec.mode === 'inferred' ? 'inferred_scope_best_effort' : 'unspecified_retrieval_scope');
      if (analysis.workspaceActiveCount > 0) {
        suggestedToolsSet.add('query_evidence');
        suggestedToolsSet.add('get_context');
      } else {
        if (currentTaskSources.length === 0) suggestedToolsSet.add('get_context');
        suggestedToolsSet.add('grounded_query');
      }
    }
    if (!analysis.unavailableReason && analysis.workspaceActiveCount === 0 && scopeSpec.mode !== 'explicit_empty') {
      coverageReasons.push('evaluated_task_sources_store_empty');
    } else if (!analysis.unavailableReason && scopeSpec.mode === 'explicit') {
      if (!relevantReturned && suggestedToolsSet.size === 0 && coverageReasons.length === 0) {
        coverageReasons.push('explicit_scope_no_matches');
      } else if (
        relevantReturned &&
        (historicalEvidenceStatus === 'unknown_unhashed' || historicalEvidenceStatus === 'current') &&
        coverageReasons.length === 1
      ) {
        coverageReasons.push('explicit_scope_matches_returned');
      }
    } else if (!analysis.unavailableReason && !isExplicit && omittedLowRelevanceCount > 0) {
      coverageReasons.push(
        returnedRelevantMemoryCount > 0
          ? 'low_relevance_source_memories_omitted'
          : 'evaluated_task_sources_no_relevant_matches'
      );
    }

    const hasStaleHistoricalEvidence =
      historicalEvidenceStatus === 'modified' ||
      historicalEvidenceStatus === 'missing' ||
      historicalEvidenceStatus === 'unavailable';
    const hasUncertainty =
      scopeSpec.nonexistentPaths.length > 0 ||
      scopeSpec.uncapturedPaths.length > 0 ||
      staleSourceItems.length > 0 ||
      hasStaleHistoricalEvidence ||
      analysis.unlinkedWorkspaceCount > 0 ||
      missedRelevantMemories > 0 ||
      selectedLinks.length < validLinks.length ||
      !isExplicit;

    const evaluation: TaskLinkedMemoryEvaluation = analysis.unavailableReason
      ? 'unavailable'
      : hasUncertainty
        ? 'partial_retrieval'
        : relevantReturned
          ? 'evaluated_with_matches'
          : 'evaluated_zero_matches';

    const coverage: TaskContextCoverage = {
      scope: 'task_linked_memories_only',
      scopeMode: scopeSpec.mode,
      evaluation,
      relevantReturned,
      historicalEvidenceStatus,
      additionalRetrievalRecommended: suggestedToolsSet.size > 0,
      ...(suggestedToolsSet.size ? { suggestedTools: [...suggestedToolsSet] } : {}),
      reasons: coverageReasons
    };

    const retrievalScope: ExplicitRetrievalScope | undefined = isExplicit
      ? {
          mode: scopeSpec.mode,
          readOnly: true,
          ...(briefOptions?.explicitScope?.includePaths !== undefined
            ? { includePaths: briefOptions.explicitScope.includePaths }
            : {}),
          ...(briefOptions?.explicitScope?.excludePaths !== undefined
            ? { excludePaths: briefOptions.explicitScope.excludePaths }
            : {}),
          ...(scopeSpec.nonexistentPaths.length ? { nonexistentPaths: scopeSpec.nonexistentPaths } : {}),
          ...(scopeSpec.uncapturedPaths.length ? { uncapturedPaths: scopeSpec.uncapturedPaths } : {})
        }
      : undefined;

    const staleSources = staleSourceItems.map(source => ({
      path: source.path,
      status: source.status,
      ...(source.currentSha256 ? { currentSha256: source.currentSha256 } : {}),
      ...(source.detail ? { detail: source.detail } : {})
    }));
    const currentPaths = context.sources.filter(item => item.status === 'current').map(item => item.path);
    const currentEvidencePaths = context.evidence.filter(item => item.status === 'current').map(item => item.path);
    const briefWarnings = [...context.warnings];
    for (const item of selectedCandidateMeta) {
      for (const src of item.evidenceSources ?? []) {
        if (src.status !== 'current') {
          const msg = `Historical memory evidence ${src.path}: ${src.status}; re-read current source before relying on this memory`;
          if (!briefWarnings.includes(msg)) briefWarnings.push(msg);
        }
      }
    }
    const briefMemories = selectedCandidateMeta.map(item => {
      const unnamedRefs = item.matchedSources.filter(
        ref =>
          !item.statement.includes(ref) &&
          !(item.guidance && item.guidance.includes(ref)) &&
          !(item.rationale && item.rationale.includes(ref))
      );
      const projectedSources =
        item.evidenceSources && (item.evidenceState !== 'current' || item.evidenceSources.length > 1)
          ? item.evidenceSources.map(({ path: srcPath, status, detail }) => ({
              path: srcPath,
              status,
              ...(detail ? { detail } : {})
            }))
          : undefined;
      return {
        category: item.category,
        statement: item.statement,
        evidenceOrigin: item.evidenceOrigin,
        evidenceState: item.evidenceState,
        ...(projectedSources ? { evidenceSources: projectedSources } : {}),
        ...(item.supersedesIds ? { supersedesIds: item.supersedesIds } : {}),
        ...(item.rationale ? { rationale: item.rationale } : {}),
        ...(item.guidance ? { guidance: item.guidance } : {}),
        ...(unnamedRefs.length ? { refs: unnamedRefs } : {})
      };
    });
    const briefDecisionEvidence = context.decisionEvidence.map(item => ({
      decision: item.decision,
      source: `${item.sourcePath}:${item.line}`,
      ...(item.rationale ? { rationale: item.rationale.text } : {})
    }));
    const briefLinks = selectedLinks.map(link => ({
      decision: link.decision,
      constraint: link.constraint,
      sources: link.sources.map(source => `${source.path}:${source.line}`)
    }));
    const includeDecisionsStatus = task.decisions.length > 0 || staleSourceItems.length > 0 || context.sources.length === 0;
    const hasOmittedProvenance =
      currentPaths.length > 0 ||
      currentEvidencePaths.length > 0 ||
      selectedCandidateMeta.length > 0 ||
      briefDecisionEvidence.length > 0 ||
      briefLinks.length > 0 ||
      omittedLowRelevanceCount > 0;
    const includeLease = context.lease.status !== 'unclaimed' || Boolean(context.lease.recordedOwner);
    const { snapshotRevision: _rev, evaluatedAt: _evalAt, ...briefLease } = context.lease;
    return {
      mode: 'brief' as const,
      receipt: context.receipt,
      ...(!briefOptions?.explicitScope ? { relayMetadata: {
        sources: context.sources, evidence: context.evidence, decisionPins: context.decisionPins, quarantines: context.quarantines
      } } : {}),
      taskId: task.id,
      revision: task.revision,
      state: task.state,
      ...(includeLease ? { lease: briefLease } : {}),
      goal: task.goal,
      ...(task.nextAction ? { nextAction: task.nextAction } : {}),
      ...(task.summary ? { summary: task.summary } : {}),
      ...(task.constraints.length ? { constraints: task.constraints } : {}),
      ...(task.acceptanceCriteria.length ? { acceptanceCriteria: task.acceptanceCriteria } : {}),
      ...(task.decisions.length ? { decisions: task.decisions } : {}),
      ...(includeDecisionsStatus ? { decisionsStatus: context.decisionsStatus } : {}),
      ...(briefDecisionEvidence.length ? { decisionEvidence: briefDecisionEvidence } : {}),
      ...(briefLinks.length ? { linkedConstraints: briefLinks } : {}),
      ...(task.completedWork.length ? { completedWork: task.completedWork } : {}),
      ...(task.openIssues.length ? { openIssues: task.openIssues } : {}),
      ...(task.blockers.length ? { blockers: task.blockers } : {}),
      ...(task.checks.length ? { checks: task.checks } : {}),
      ...(briefMemories.length ? { memories: briefMemories } : {}),
      ...(currentPaths.length ? { sources: currentPaths } : {}),
      ...(currentEvidencePaths.length ? { evidence: currentEvidencePaths } : {}),
      ...(staleSources.length ? { staleSources } : {}),
      ...(briefWarnings.length ? { warnings: briefWarnings } : {}),
      ...(context.conflicts.length ? { conflicts: context.conflicts } : {}),
      ...(context.unsupportedAssumptions.length ? { unsupportedAssumptions: context.unsupportedAssumptions } : {}),
      ...(retrievalScope ? { retrievalScope } : {}),
      coverage,
      ...(truncated ? { truncated: true } : {}),
      ...(hasOmittedProvenance ? { details: 'compact|full' as const } : {}),
      unverified: true as const
    };
  }

  // Exact Development R10 compact and full path.
  const validMemories = collectTaskMemories(workspaceDir, currentTaskSources);
  const selectedMemories: typeof validMemories = [];
  for (const item of validMemories) {
    if (
      selectedMemories.length < 5 &&
      TokenCompressor.estimateTokens(JSON.stringify({ linkedConstraints: selectedLinks, relatedMemories: [...selectedMemories, item] })) <= TASK_CAPSULE_TOKEN_BUDGET
    ) {
      selectedMemories.push(item);
    }
  }
  const truncated = selectedLinks.length < validLinks.length || selectedMemories.length < validMemories.length;

  if (mode === 'compact') {
    const projectSource = (source: TaskSourceInspection) => source.status === 'current'
      ? { path: source.path, sha256: source.sha256, status: source.status, classification: source.classification }
      : { path: source.path, sha256: source.sha256, status: source.status, classification: source.classification, ...(source.diff ? { diff: source.diff } : {}), ...(source.currentSha256 ? { currentSha256: source.currentSha256 } : {}), ...(source.detail ? { detail: source.detail } : {}) };
    const compactSources = context.sources.map(projectSource);
    const compactEvidence = context.evidence.map(projectSource);
    const changedReread = [...context.sources, ...context.evidence].filter(item => item.status !== 'current').map(item => item.path);
    const implementationReread = context.sources.filter(item => !/\.md$/i.test(item.path)).map(item => item.path);
    const compactReread = [...new Set(changedReread.length ? [...changedReread, ...implementationReread] : (implementationReread.length ? implementationReread : context.sources.map(item => item.path)))];
    const compactDecisionEvidence = context.decisionEvidence.map(item => ({
      decision: item.decision,
      sourcePath: item.sourcePath,
      line: item.line,
      ...(item.rationale ? { rationale: { text: item.rationale.text, line: item.rationale.line } } : {})
    }));
    const compactLinks = selectedLinks.map(link => ({
      decision: link.decision,
      constraint: link.constraint,
      sources: link.sources.map(source => `${source.path}:${source.line}`)
    }));
    const compactMemories = selectedMemories.map(({ attribution: _attribution, ...memory }) => memory);
    const { snapshotRevision: _rev, evaluatedAt: _evalAt, ...compactLease } = context.lease;
    return {
      compact: true as const,
      receipt: context.receipt,
      ...(context.quarantines.length ? { quarantines: context.quarantines } : {}),
      ...(context.decisionPins.length ? { decisionPins: context.decisionPins } : {}),
      taskId: task.id,
      revision: task.revision,
      state: task.state,
      lease: compactLease,
      goal: task.goal,
      nextAction: task.nextAction || null,
      ...(task.summary ? { summary: task.summary } : {}),
      ...(task.completedWork.length ? { completedWork: task.completedWork } : {}),
      ...(task.openIssues.length ? { openIssues: task.openIssues } : {}),
      ...(task.blockers.length ? { blockers: task.blockers } : {}),
      ...(task.checks.length ? { checks: task.checks } : {}),
      constraints: task.constraints,
      acceptanceCriteria: task.acceptanceCriteria,
      decisions: task.decisions,
      decisionsStatus: context.decisionsStatus,
      decisionEvidence: compactDecisionEvidence,
      linkedConstraints: compactLinks,
      relatedMemories: compactMemories,
      sources: compactSources,
      ...(compactEvidence.length ? { evidence: compactEvidence } : {}),
      ...(compactReread.length ? { reread: compactReread } : {}),
      ...(context.warnings.length ? { warnings: context.warnings } : {}),
      ...(context.conflicts.length ? { conflicts: context.conflicts } : {}),
      ...(context.unsupportedAssumptions.length ? { unsupportedAssumptions: context.unsupportedAssumptions } : {}),
      attribution: {
        task: 'agent_reported' as const,
        decisionEvidence: 'source_recorded' as const,
        linkedConstraints: 'source_recorded' as const,
        relatedMemories: 'recorded_memory' as const
      },
      ...(truncated ? { truncated: true } : {}),
      limitation: 'Recorded task/memory statements are unverified; source links match text and SHA-256 only, not compliance.'
    };
  }
  return { ...context, answerBundle: {
    recordedTask: { attribution: 'agent_reported', provenance: { path: '.hypersabmemory/tasks.json', taskId: task.id, revision: task.revision, updatedAt: task.updatedAt }, state: task.state, goal: task.goal, acceptanceCriteria: task.acceptanceCriteria, constraints: task.constraints, decisions: task.decisions, summary: task.summary || null, completedWork: task.completedWork, openIssues: task.openIssues, blockers: task.blockers, checks: task.checks, nextAction: task.nextAction || null },
    linkedConstraints: selectedLinks,
    relatedMemories: selectedMemories,
    truncated,
    limitation: 'Task decisions match source text without a stable identity. Recorded statements and explicit references do not prove compliance; absent links are unverified.'
  } };
}

function evidenceBundle(query: string, grounded: GroundedResult, hybrid: HybridSearchEngine, workspaceDir: string, sources: TaskSource[]) {
  const focused = query.replace(/\b(?:find|implementation|implementations|implemented|implementing|tests?|tested|testing|verify|verified|verification|routes?|routed|endpoints?|interfaces?|mcp|exposed|expose|exposes|configuration|config|settings?|decisions?|rationale)\b/gi, ' ');
  const roleQuery = tokenizeSearchQuery(focused).length >= 2 ? focused : query;
  const subjectTerms = new Set(tokenizeSearchQuery(roleQuery));
  const requirements = [
    { role: 'implementation', requested: /\b(implement\w*|code|handler)\b/i.test(query), matches: (filename: string) => /\.[cm]?[jt]sx?$/i.test(filename) && !/(^|\/)(tests?|__tests__)(\/|$)|\.(test|spec)\./i.test(filename) },
    { role: 'test', requested: /\b(tests?|tested|testing|verify|verified|verification)\b/i.test(query), matches: (filename: string) => /(^|\/)(tests?|__tests__)(\/|$)|\.(test|spec)\./i.test(filename) },
    { role: 'interface', requested: /\b(mcp|route\w*|endpoint\w*|interface\w*|expos\w*)\b/i.test(query), matches: (filename: string) => /(^|\/)(mcp|routes?|api)(\/|$)|(?:route|server|interface)/i.test(filename) },
    { role: 'configuration', requested: /\b(config\w*|setting\w*)\b/i.test(query), matches: (filename: string) => /(^|\/)(config|settings)|\.(json|ya?ml|toml|ini)$/i.test(filename) },
    { role: 'decision', requested: /\b(decision\w*|rationale|why)\b/i.test(query), matches: (filename: string) => /\.md$/i.test(filename) || /(^|\/)(docs|decisions?|adr)(\/|$)|(?:architecture|decision)/i.test(filename) }
  ];
  return requirements.filter(item => item.requested).map(item => {
    const roleSources = sources.filter(source => item.matches(source.path));
    let evidence = grounded.evidence.filter(entry => item.matches(entry.source.path));
    if (!evidence.length && grounded.status !== 'CONFLICTING_EVIDENCE') {
      if (roleSources.length) evidence = searchGrounded(hybrid, workspaceDir, roleQuery, roleSources).evidence.filter(entry => item.matches(entry.source.path));
    }
    const candidates = evidence.map(entry => ({ path: entry.source.path, sha256: entry.source.currentSha256, ...(entry.line ? { line: entry.line } : {}), ...(entry.excerpt ? { excerpt: entry.excerpt } : {}), freshness: entry.source.status }));
    const candidateKeys = new Set(candidates.map(candidate => sourceKey(candidate.path)));
    const conflictKeys = new Set((grounded.conflictPaths ?? []).map(sourceKey));
    const references = new Map((candidates.length ? [] : roleSources).filter(source => !candidateKeys.has(sourceKey(source.path)) && !conflictKeys.has(sourceKey(source.path))).map(source => [sourceKey(source.path), source]));
    const unrankedReferences = [...references.values()].slice(0, 5).map(source => ({ path: source.path, sha256: source.sha256, status: 'unverified' as const }));
    const verifiedFacts = [];
    for (const candidate of evidence) {
      if (grounded.status === 'CONFLICTING_EVIDENCE') continue;
      const source = roleSources.find(reference => sourceKey(reference.path) === sourceKey(candidate.source.path));
      if (!source || conflictKeys.has(sourceKey(source.path))) continue;
      const inspection = inspectTaskSourceContents(workspaceDir, [source])[0];
      if (inspection.status !== 'current' || !inspection.content) continue;
      const content = inspection.safeText ?? sanitizeWorkspaceMarkdownSource(workspaceDir, source.path, inspection.content.toString('utf8'));
      if (item.role === 'configuration') {
        for (const assertion of grounded.assertions.filter(entry => entry.claim.startsWith('Configuration ') && sourceKey(entry.sourcePath) === sourceKey(source.path))) {
          const position = content.indexOf(assertion.excerpt);
          if (position < 0 || content.indexOf(assertion.excerpt, position + 1) >= 0) continue;
          verifiedFacts.push({ status: 'verified' as const, role: item.role, verification: 'json_scalar', claim: assertion.claim, sourcePath: source.path, sha256: source.sha256, currentSha256: inspection.currentSha256, excerpt: assertion.excerpt, line: content.slice(0, position).split('\n').length });
        }
        continue;
      }
      const lines = content.split(/\r?\n/);
      const proseLines = item.role === 'decision' && /\.md$/i.test(source.path) ? new Set(markdownProseLineIndices(lines)) : undefined;
      const lineCounts = new Map<string, number>();
      for (const line of lines) { const key = line.trim(); if (key) lineCounts.set(key, (lineCounts.get(key) ?? 0) + 1); }
      const codeLines = /\.[cm]?[jt]sx?$/i.test(source.path) ? content.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`\\])*`|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"/g, part => part.replace(/[^\r\n]/g, ' ')).split(/\r?\n/) : [];
      for (const [index, line] of lines.entries()) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.length > 320 || lineCounts.get(trimmed) !== 1) continue;
        let claim: string | undefined;
        let verification: string | undefined;
        if (item.role === 'implementation') {
          const declaration = codeLines[index]?.match(/^\s*(?:(?:export|declare|abstract|default)\s+)*(?:class|function|interface|type|const|let|var|enum)\s+([A-Za-z_$][\w$]*)\b/);
          if (declaration && tokenizeSearchText(declaration[1]).some(term => subjectTerms.has(term))) {
            const checked = searchGrounded(hybrid, workspaceDir, `Where is \`${declaration[1]}\` defined?`, [source]);
            if (checked.assertions.some(assertion => assertion.sourcePath === source.path)) {
              claim = `Identifier ${declaration[1]} is declared in ${source.path}.`;
              verification = 'source_declaration';
            }
          }
        } else if (item.role === 'interface' && /^\s*(?:router|app)\.(?:get|post|put|patch|delete|all)\s*\(/i.test(codeLines[index] ?? '')) {
          claim = `Source contains this router call statement: ${trimmed}`;
          verification = 'route_registration_statement';
        } else if (item.role === 'test' && /^\s*(?:it|test)\s*\(/.test(codeLines[index] ?? '') && /\b(?:expect|assert)\s*\(/.test(codeLines[index] ?? '') && /\.(?:toBe|toEqual|toMatch|toMatchObject)\s*\(/.test(codeLines[index] ?? '')) {
          claim = `Test source contains this call and assertion statement: ${trimmed}`;
          verification = 'test_statement_present';
        } else if (item.role === 'decision' && (!proseLines || proseLines.has(index)) && /^\s*(?:Decision|Rationale):\s*\S/i.test(trimmed)) {
          claim = `Decision source records this statement: ${trimmed}`;
          verification = 'decision_statement_present';
        }
        if (!claim || !verification) continue;
        if (item.role === 'decision') {
          if (/[`\r\n]/.test(source.path) || trimmed.includes('`')) continue;
        } else {
          const quoted = searchGrounded(hybrid, workspaceDir, `Does \`${source.path}\` contain \`${trimmed}\`?`, [source]);
          if (!quoted.assertions.some(assertion => assertion.sourcePath === source.path)) continue;
        }
        verifiedFacts.push({ status: 'verified' as const, role: item.role, verification, claim, sourcePath: source.path, sha256: source.sha256, currentSha256: inspection.currentSha256, excerpt: trimmed, line: index + 1 });
        break;
      }
    }
    const sourceConflict = roleSources.some(source => conflictKeys.has(sourceKey(source.path)));
    const verificationState = sourceConflict ? 'conflict' : verifiedFacts.length ? 'verified' : candidates.length || unrankedReferences.length ? 'candidate' : 'missing';
    const unresolvedRelationships = verifiedFacts.length ? ({
      implementation: 'A verified declaration does not establish that it satisfies the full behavioral requirement.',
      test: 'A test statement is present; execution and pass status are not established by reading its source.',
      interface: 'A route registration is present; its handler-to-implementation relationship is not established.',
      decision: 'A decision statement is recorded; implementation compliance is not established.'
    }[item.role] ?? 'The complete requested relationship is not established.') : 'No directly verifiable role fact was established.';
    return { role: item.role, status: 'unresolved' as const, verificationState, verifiedFacts, unresolvedRelationships, candidates, unrankedReferences };
  });
}

function finishGroundedQuery(query: string, grounded: GroundedResult, hybrid: HybridSearchEngine, workspaceDir: string, sources: TaskSource[]) {
  const requirements = evidenceBundle(query, grounded, hybrid, workspaceDir, sources);
  const referenceKey = (source: TaskSource) => `${sourceKey(source.path)}\0${source.sha256}`;
  const references = [
    ...grounded.evidence.map(item => item.source),
    ...requirements.flatMap(item => [
      ...item.candidates.map(candidate => ({ path: candidate.path, sha256: candidate.sha256 ?? '' })),
      ...item.verifiedFacts.map(fact => ({ path: fact.sourcePath, sha256: fact.sha256 }))
    ])
  ];
  const unique = new Map(references.map(source => [referenceKey(source), source]));
  const checks = inspectTaskSourceContents(workspaceDir, [...unique.values()]);
  const current = new Set(checks.filter(item => item.status === 'current').map(referenceKey));
  const stale = checks.filter(item => item.status !== 'current').map(({ content: _content, ...item }) => item);
  const staleKeys = new Set(grounded.staleSources.map(item => sourceKey(item.path)));
  grounded.staleSources.push(...stale.filter(item => !staleKeys.has(sourceKey(item.path))));
  grounded.evidence = grounded.evidence.filter(item => current.has(referenceKey(item.source)));
  const sourceFactKeys = new Set([
    ...(grounded.claims ?? []).filter(item => item.type.startsWith('recorded_')).map(item => `${sourceKey(item.source.path)}\0${item.source.excerpt}`),
    ...(grounded.relationships ?? []).map(item => `${sourceKey(item.evidence.path)}\0${item.evidence.excerpt}`)
  ]);
  grounded.assertions = grounded.assertions.filter(item => !sourceFactKeys.has(`${sourceKey(item.sourcePath)}\0${item.excerpt}`));
  grounded.assertions = grounded.assertions.filter(item => grounded.evidence.some(evidence => sourceKey(evidence.source.path) === sourceKey(item.sourcePath)));
  grounded.canAssert = grounded.assertions.length > 0 && grounded.status !== 'CONFLICTING_EVIDENCE';
  if (grounded.status !== 'CONFLICTING_EVIDENCE') {
    grounded.status = grounded.canAssert ? 'SUPPORTED' : grounded.evidence.length ? 'INSUFFICIENT_EVIDENCE' : grounded.staleSources.length ? 'STALE_EVIDENCE' : 'INSUFFICIENT_EVIDENCE';
  }
  for (const requirement of requirements) {
    requirement.candidates = requirement.candidates.filter(item => current.has(referenceKey({ path: item.path, sha256: item.sha256 ?? '' })));
    requirement.verifiedFacts = requirement.verifiedFacts.filter(item => current.has(referenceKey({ path: item.sourcePath, sha256: item.sha256 })));
    if (requirement.verificationState !== 'conflict') {
      requirement.verificationState = requirement.verifiedFacts.length ? 'verified' : requirement.candidates.length || requirement.unrankedReferences.length ? 'candidate' : 'missing';
    }
    if (!requirement.verifiedFacts.length) requirement.unresolvedRelationships = 'No directly verifiable role fact was established.';
  }
  const { implementationEvidence: _implementation, ...taskGrounded } = grounded;
  return { ...taskGrounded, requirements };
}
const progressProperties = {
  summary: text,
  decisions: textList,
  completedWork: textList,
  evidencePaths: textList,
  openIssues: textList,
  blockers: textList,
  nextAction: text,
  checks: textList,
  supersededPaths: textList,
  supersededDecisions: textList,
  rejectedApproaches: { type: 'array', maxItems: 8, items: {
    type: 'object', additionalProperties: false, required: ['hypothesis', 'failureSignature', 'targetFiles'],
    properties: { hypothesis: text, failureSignature: text, targetFiles: textList }
  } },
  sourcePaths: textList
};

export const TASK_TOOLS: Tool[] = [
  {
    name: 'hypersabmemory_scope_sources',
    description: 'Discover existing project scope documents with local content hashes. Returns paths and source status, not document contents.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'hypersabmemory_task_create',
    description: 'Create a durable task capsule from an explicit goal, constraints, acceptance criteria, and existing project source paths. Supply optional agentId (and optional leaseMinutes) to create and claim atomically in one operation, and optional rejectDuplicateGoal: true to fail closed on an unfinished duplicate goal. No transcripts are stored.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: nonemptyText,
        constraints: textList,
        acceptanceCriteria: { ...textList, minItems: 1 },
        sourceRefs: textList,
        nextAction: text,
        agentId: nonemptyText,
        leaseMinutes: { type: 'number', exclusiveMinimum: 0, maximum: 1440 },
        rejectDuplicateGoal: { type: 'boolean' }
      },
      required: ['goal', 'acceptanceCriteria'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_claim',
    description: 'Acquire, renew, or release a durable task claim with a stable explicit agent ID. Default lease is 10 minutes; claims coordinate separate local processes.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: nonemptyText,
        agentId: nonemptyText,
        action: { type: 'string', enum: ['acquire', 'renew', 'release'] },
        leaseGeneration: { type: 'integer', minimum: 1 },
        leaseMinutes: { type: 'number', exclusiveMinimum: 0, maximum: 1440 }
      },
      required: ['taskId', 'agentId'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_checkpoint',
    description: 'Checkpoint owned work using the expected task revision. Stale revisions fail visibly. Set release: true to checkpoint and release the lease atomically in one operation. reported_complete requires local evidence paths and agent-reported check results; it is not independent verification. sourcePaths explicitly rebaselines sources after rereading them.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: nonemptyText,
        agentId: nonemptyText,
        expectedRevision: { type: 'integer', minimum: 0 },
        leaseGeneration: { type: 'integer', minimum: 1 },
        state: { type: 'string', enum: ['claimed', 'blocked', 'reported_complete'] },
        release: { type: 'boolean' },
        rememberDecisions: { type: 'boolean' },
        rememberItems: {
          type: 'array',
          description: 'Optional scoped decisions, failed approaches, and rationale bound to current evidencePaths (and optional supersedesIds)',
          items: {
            type: 'object',
            properties: {
              category: { type: 'string', enum: ['decision', 'bug', 'architecture'] },
              statement: nonemptyText,
              rationale: nonemptyText,
              errorsAndFixes: nonemptyText,
              evidencePaths: textList,
              supersedesIds: textList,
              invalidationReason: nonemptyText,
              tags: textList
            },
            required: ['statement'],
            additionalProperties: false
          }
        },
        ...progressProperties
      },
      required: ['taskId', 'agentId', 'expectedRevision', 'leaseGeneration'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_grounded_query',
    description: 'Find candidate evidence from task source references and verify only explicitly supported deterministic claims. Source hashes and caller-declared conflicts are checked; lexical similarity is not proof. For a recorded cross-file constraint, ask: What constraint in `constraint.md` is recorded for the decision in `decision.md`? The decision source must contain a Decision line with an optional heading and adjacent Rationale line; the constraint source must contain a Decision-Source line naming the captured decision path followed by a Constraint line.',
    inputSchema: {
      type: 'object',
      properties: { taskId: nonemptyText, query: nonemptyText, conflictingPaths: textList },
      required: ['taskId', 'query'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_context',
    description: 'One-call cross-session task restoration within 600 estimated tokens. Omit taskId to restore the sole active task automatically without reading .hypersabmemory/tasks.json, or pass a full taskId or unambiguous taskId prefix (>= 8 characters). Set brief: true for a lean read-only continuation view prioritizing goal, nextAction, decisions, constraints, rejected approaches, warnings, and task-linked coverage semantics while omitting empty boilerplate and current SHA-256 hashes (detailed provenance remains in compact/full). Optional includePaths and excludePaths require brief: true and act as authoritative read-only retrieval scope filters (not file-modification authorization); conflicting overlap fails closed. Set compact: true for a non-duplicative handoff projection with full hashes. Set adaptive: true with optional focus for a ranked first view, then use ordinary compact context or grounded query for details. Optional selection chooses lightweight or git; both require adaptive: true. includeExperience also opts into a separate bounded attempt report. Returns task snapshot and verification warnings (plus explicit brief coverage semantics when brief: true).',
    inputSchema: {
      type: 'object',
      properties: { taskId: nonemptyText, compact: { type: 'boolean' }, brief: { type: 'boolean' }, surgical: { type: 'boolean' }, sliceMode: { type: 'string', enum: ['full', 'framing-only'] }, experimentalAst: { type: 'boolean' }, includePaths: textList, excludePaths: textList, adaptive: { type: 'boolean' }, includeExperience: { type: 'boolean' }, focus: { type: 'string', maxLength: 512 }, selection: { type: 'string', enum: ['lightweight', 'git'] } },
      required: [],
      additionalProperties: false
    }
  }
];

export const TASK_LIST_RESOURCE = {
  uri: 'hypersabmemory://tasks',
  name: 'Active Tasks',
  description: 'Read-only metadata for ready, claimed, and blocked local tasks. Completion reporting is agent-reported, not independently verified.',
  mimeType: 'application/json'
};

interface TaskToolResult {
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

function result(data: Record<string, unknown>, isError = false, compact = false): TaskToolResult {
  const { receipt, relayMetadata, ...payload } = data;
  return {
    content: [{ type: 'text', text: compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(receipt ? { _meta: { receipt, ...(relayMetadata as Record<string, unknown> | undefined) } } : {}),
    ...(isError ? { isError: true } : {})
  };
}

function input(name: string, raw: unknown): Record<string, unknown> {
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    throw new TaskError('INVALID_ARGUMENT', 'arguments must be an object');
  }
  const args = (raw ?? {}) as Record<string, unknown>;
  const schema = TASK_TOOLS.find((tool) => tool.name === name)!.inputSchema;
  const allowed = Object.keys(schema.properties ?? {});
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new TaskError('INVALID_ARGUMENT', `unsupported argument: ${key}`);
  }
  return args;
}

function stringArg(args: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = args[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || (required && !value.trim())) {
    throw new TaskError('INVALID_ARGUMENT', `${key} must be ${required ? 'a non-empty' : 'a'} string`);
  }
  return value.trim();
}

function listArg(args: Record<string, unknown>, key: string, required = false): string[] | undefined {
  const value = args[key];
  if (value === undefined && !required) return undefined;
  if (!Array.isArray(value) || (required && value.length === 0) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new TaskError('INVALID_ARGUMENT', `${key} must be an array of non-empty strings`);
  }
  return value.map((item: string) => item.trim());
}

function taskMetadata(task: TaskRecord): Record<string, unknown> {
  return {
    taskId: task.id,
    revision: task.revision,
    leaseGeneration: task.leaseGeneration,
    state: task.state,
    ...(task.owner ? { owner: task.owner } : {}),
    ...(task.leaseExpiresAt ? { leaseExpiresAt: task.leaseExpiresAt } : {}),
    updatedAt: task.updatedAt
  };
}

export function listActiveTasks(ledger: TaskLedger): Record<string, unknown> {
  const tasks = ledger.list().filter((task) => task.state !== 'reported_complete')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return {
    total: tasks.length,
    limit: 50,
    truncated: tasks.length > 50,
    tasks: tasks.slice(0, 50).map((task) => ({
      ...taskMetadata(task),
      goal: task.goal,
      nextAction: task.nextAction
    }))
  };
}

function resolveContextTask(ledger: TaskLedger, requestedTaskId?: string): TaskRecord {
  return resolveTaskReference(ledger, requestedTaskId);
}

export function executeTaskTool(
  workspaceDir: string,
  ledger: TaskLedger,
  name: string,
  raw: unknown
): TaskToolResult | undefined {
  if (!TASK_TOOLS.some((tool) => tool.name === name)) return undefined;
  try {
    const args = input(name, raw);
    if (name === 'hypersabmemory_scope_sources') {
      return result({ sources: discoverProjectSources(workspaceDir) });
    }
    if (name === 'hypersabmemory_task_create') {
      const createAgentId = stringArg(args, 'agentId');
      const leaseMinutes = args.leaseMinutes;
      if (leaseMinutes !== undefined) {
        if (!createAgentId) throw new TaskError('INVALID_ARGUMENT', 'leaseMinutes requires agentId');
        if (typeof leaseMinutes !== 'number' || !Number.isFinite(leaseMinutes) || leaseMinutes <= 0 || leaseMinutes > 1440) {
          throw new TaskError('INVALID_ARGUMENT', 'leaseMinutes must be a positive finite number no greater than 1440');
        }
      }
      const rejectDuplicateGoal = args.rejectDuplicateGoal;
      if (rejectDuplicateGoal !== undefined && typeof rejectDuplicateGoal !== 'boolean') {
        throw new TaskError('INVALID_ARGUMENT', 'rejectDuplicateGoal must be a boolean');
      }
      const baseCreate = {
        goal: stringArg(args, 'goal', true)!,
        acceptanceCriteria: listArg(args, 'acceptanceCriteria', true)!,
        constraints: listArg(args, 'constraints'),
        sourceRefs: listArg(args, 'sourceRefs'),
        nextAction: stringArg(args, 'nextAction'),
        ...(rejectDuplicateGoal !== undefined ? { rejectDuplicateGoal } : {})
      };
      const created = createAgentId
        ? ledger.createAndClaim({ ...baseCreate, agentId: createAgentId, leaseMinutes })
        : ledger.create(baseCreate);
      return result(taskMetadata(created));
    }
    if (name === 'hypersabmemory_task_context') {
      const requestedTaskId = stringArg(args, 'taskId', false);
      const compact = args.compact;
      if (compact !== undefined && typeof compact !== 'boolean') {
        throw new TaskError('INVALID_ARGUMENT', 'compact must be a boolean');
      }
      const brief = args.brief;
      if (brief !== undefined && typeof brief !== 'boolean') {
        throw new TaskError('INVALID_ARGUMENT', 'brief must be a boolean');
      }
      const adaptive = args.adaptive;
      if (brief === true && compact === true) {
        throw new TaskError('INVALID_ARGUMENT', 'brief and compact cannot both be true');
      }
      if (brief === true && adaptive === true) {
        throw new TaskError('INVALID_ARGUMENT', 'brief and adaptive cannot both be true');
      }
      const surgical = args.surgical;
      if (surgical !== undefined && typeof surgical !== 'boolean') {
        throw new TaskError('INVALID_ARGUMENT', 'surgical must be a boolean');
      }
      const sliceMode = args.sliceMode;
      const experimentalAst = args.experimentalAst;
      if (experimentalAst !== undefined && typeof experimentalAst !== 'boolean') {
        throw new TaskError('INVALID_ARGUMENT', 'experimentalAst must be a boolean');
      }
      if (sliceMode !== undefined && (surgical !== true || (sliceMode !== 'full' && sliceMode !== 'framing-only'))) {
        throw new TaskError('INVALID_ARGUMENT', 'sliceMode must be full or framing-only and requires surgical: true');
      }
      if (sliceMode === 'full' && experimentalAst !== true) {
        throw new TaskError('INVALID_ARGUMENT', 'sliceMode "full" requires experimentalAst: true');
      }
      if (surgical === true && (compact === true || brief === true || adaptive === true)) {
        throw new TaskError('INVALID_ARGUMENT', 'surgical cannot be combined with compact, brief, or adaptive');
      }
      if (surgical === true && (args.includePaths !== undefined || args.excludePaths !== undefined || args.focus !== undefined || args.selection !== undefined || args.includeExperience !== undefined)) {
        throw new TaskError('INVALID_ARGUMENT', 'surgical cannot be combined with includePaths, excludePaths, focus, selection, or includeExperience');
      }
      if (surgical === true) {
        const task = resolveContextTask(ledger, requestedTaskId);
        const resolvedMode: 'full' | 'framing-only' = sliceMode === 'full' ? 'full' : 'framing-only';
        const baseOpts = {
          sliceMode: resolvedMode,
          ...(experimentalAst === true ? { experimentalAst: true } : {})
        };
        const buildStructured = (s: ReturnType<typeof buildSurgicalEditSlice>, estTokens: number) => ({
          taskId: task.id,
          revision: task.revision,
          sliceMode: s.sliceMode,
          incomplete: s.incomplete,
          drifted: s.drifted,
          estimatedTokens: estTokens,
          edgeCount: s.edges.length,
          unresolvedCount: s.unresolved.length,
          dirtyStatus: s.dirtyStatus.status,
          ...(s.readTarget ? { readTarget: s.readTarget } : {}),
          ...(s.checkPlan.scriptCommand ? { checkScript: s.checkPlan.scriptCommand } : {})
        });
        // First build with CLI-identical options so slices that fit <=600 combined tokens stay byte-identical to CLI.
        let slice = buildSurgicalEditSlice(workspaceDir, task, baseOpts);
        let structuredContent = buildStructured(slice, slice.estimatedTokens);
        let combinedJson = JSON.stringify({ content: [{ type: 'text', text: slice.text }], structuredContent });
        let combinedTokens = TokenCompressor.estimateTokens(combinedJson);

        // If actual dynamic {content, structuredContent} serialization pushes past 600 est. tokens,
        // rebuild with the real measured wrapper overhead (never a hardcoded underestimate).
        let wrapperChars = 0;
        for (let attempt = 0; attempt < 3 && combinedTokens > TASK_CAPSULE_TOKEN_BUDGET; attempt += 1) {
          const measuredOverhead = Math.max(0, combinedJson.length - slice.text.length);
          wrapperChars = Math.max(wrapperChars + 16, measuredOverhead);
          slice = buildSurgicalEditSlice(workspaceDir, task, { ...baseOpts, extraWrapperChars: wrapperChars });
          structuredContent = buildStructured(slice, slice.estimatedTokens);
          combinedJson = JSON.stringify({ content: [{ type: 'text', text: slice.text }], structuredContent });
          combinedTokens = TokenCompressor.estimateTokens(combinedJson);
        }
        structuredContent = buildStructured(slice, combinedTokens);

        // Keep model-visible structuredContent tiny: do NOT duplicate slice text or dump unbounded edge arrays!
        return {
          content: [{ type: 'text', text: slice.text }],
          structuredContent,
          _meta: {
            receipt: slice.receipt,
            edges: slice.edges,
            unresolved: slice.unresolved,
            coverage: slice.coverage,
            warnings: slice.warnings,
            sources: slice.sources,
            evidence: slice.evidence,
            quarantines: slice.quarantines
          }
        };
      }
      const rawIncludePaths = listArg(args, 'includePaths');
      const rawExcludePaths = listArg(args, 'excludePaths');
      if ((rawIncludePaths !== undefined || rawExcludePaths !== undefined) && brief !== true) {
        throw new TaskError('INVALID_ARGUMENT', 'includePaths and excludePaths require brief: true');
      }
      const includeInfo = normalizeScopePaths(workspaceDir, rawIncludePaths, 'includePaths');
      const excludeInfo = normalizeScopePaths(workspaceDir, rawExcludePaths, 'excludePaths');
      if (includeInfo && excludeInfo) {
        const includeMap = new Map(includeInfo.normalized.map(item => [sourceKey(item), item]));
        const overlapping = excludeInfo.normalized.filter(item => includeMap.has(sourceKey(item)));
        if (overlapping.length > 0) {
          throw new TaskError(
            'INVALID_ARGUMENT',
            `Conflicting explicit retrieval scope: path(s) cannot appear in both includePaths and excludePaths: ${overlapping.join(', ')}`,
            { conflictingPaths: overlapping }
          );
        }
      }
      const explicitScope: NormalizedExplicitScope | undefined =
        includeInfo || excludeInfo
          ? {
              ...(includeInfo ? { includePaths: includeInfo.normalized } : {}),
              ...(excludeInfo ? { excludePaths: excludeInfo.normalized } : {}),
              nonexistentPaths: [...new Set([...(includeInfo?.missing ?? []), ...(excludeInfo?.missing ?? [])])]
            }
          : undefined;
      const selection = args.selection;
      if (selection !== undefined && (adaptive !== true || (selection !== 'lightweight' && selection !== 'git'))) {
        throw new TaskError('INVALID_ARGUMENT', 'selection must be lightweight or git and requires adaptive: true');
      }
      const includeExperience = args.includeExperience;
      if (includeExperience !== undefined && (typeof includeExperience !== 'boolean' || adaptive !== true)) {
        throw new TaskError('INVALID_ARGUMENT', 'includeExperience must be a boolean and requires adaptive: true');
      }
      const focus = stringArg(args, 'focus');
      if ((adaptive !== undefined && typeof adaptive !== 'boolean') ||
          (args.focus !== undefined && (adaptive !== true || (focus?.length ?? 0) > 512))) {
        throw new TaskError('INVALID_ARGUMENT', 'adaptive must be a boolean; focus requires adaptive: true and at most 512 characters');
      }
      const task = resolveContextTask(ledger, requestedTaskId);
      if (adaptive) {
        const view = adaptiveTaskContext(workspaceDir, task, focus ?? '',
          current => collectTaskMemories(workspaceDir, current), includeExperience === true, undefined,
          { selection });
        const { receipt, sources, evidence, quarantines, decisionPins } = restoreTaskContext(workspaceDir, task);
        return { ...result(view, false, true), _meta: { receipt, sources, evidence, quarantines, decisionPins } };
      }
      const mode: TaskContextMode = brief === true ? 'brief' : compact === true ? 'compact' : 'full';
      return result(
        taskAnswerBundle(workspaceDir, task, mode, mode === 'brief' && explicitScope ? { explicitScope } : undefined),
        false,
        mode !== 'full'
      );
    }
    const taskId = stringArg(args, 'taskId', true)!;
    if (name === 'hypersabmemory_task_grounded_query') {
      const task = ledger.get(taskId);
      const sources = [...task.sourceRefs, ...task.evidenceRefs];
      const query = stringArg(args, 'query', true)!;
      const conflicts = listArg(args, 'conflictingPaths') ?? [];
      const crossFile = crossFileAnswer(workspaceDir, task, sources, query, conflicts);
      if (crossFile) return result(crossFile);
      if (isExplicitGroundedQuery(query)) {
        const snapshot = new TemporalMemoryEngine(workspaceDir).getActiveSnapshot();
        const hybrid = new HybridSearchEngine(workspaceDir, { getActive: () => snapshot.records });
        const grounded = searchGrounded(hybrid, workspaceDir, query, sources, conflicts);
        return result(finishGroundedQuery(query, grounded, hybrid, workspaceDir, sources));
      }
      const memory = new TemporalMemoryEngine(workspaceDir);
      const active = memory.getActive();
      const scope = new Set(sources.map(source => sourceKey(source.path)));
      const queryTerms = new Set(tokenizeSearchQuery(query));
      const indexed = new Map<string, Array<Set<string>>>();
      for (const record of active) {
        const keys = (record.artifacts ?? []).map(sourceKey).filter(key => scope.has(key));
        if (!keys.length) continue;
        const terms = new Set(tokenizeSearchText(recordSearchText(record)));
        for (const key of keys) indexed.set(key, [...(indexed.get(key) ?? []), terms]);
      }
      const seen = new Set<string>();
      const records: MemoryRecord[] = [];
      const stale: TaskSourceInspection[] = [];
      const inspect = createTaskSourceContentInspector(workspaceDir);
      for (const source of sources) {
        const key = sourceKey(source.path);
        if (seen.has(key)) continue;
        seen.add(key);
        const { content, safeText, ...inspection } = inspect([source])[0];
        if (inspection.status !== 'current' || !content) { stale.push(inspection); continue; }
        const sanitizedContent = safeText ?? sanitizeWorkspaceMarkdownSource(workspaceDir, source.path, content.toString('utf8'));
        const excerpt = excerptFor(query, sanitizedContent, source.path) ?? '';
        const excerptTerms = [...new Set(tokenizeSearchText(excerpt).filter(term => queryTerms.has(term)))];
        if (indexed.get(key)?.some(terms => excerptTerms.every(term => terms.has(term)))) continue;
        records.push({ id: `source_ref:${source.path}`, category: 'general', content: excerpt, artifacts: [source.path], status: 'active', timestamp: new Date().toISOString() });
      }
      const hybrid = new HybridSearchEngine(workspaceDir, { getActive: () => [...active, ...records] });
      const grounded = searchGrounded(hybrid, workspaceDir, query, sources, conflicts);
      const reported = new Set(grounded.staleSources.map(source => sourceKey(source.path)));
      grounded.staleSources.push(...stale.filter(source => !reported.has(sourceKey(source.path))));
      if (grounded.status === 'INSUFFICIENT_EVIDENCE' && !grounded.evidence.length && grounded.staleSources.length) grounded.status = 'STALE_EVIDENCE';
      return result(finishGroundedQuery(query, grounded, hybrid, workspaceDir, sources));
    }
    const agentId = stringArg(args, 'agentId', true)!;
    if (name === 'hypersabmemory_task_claim') {
      const action = stringArg(args, 'action') ?? 'acquire';
      if (!['acquire', 'renew', 'release'].includes(action)) throw new TaskError('INVALID_ARGUMENT', 'invalid claim action');
      const leaseMinutes = args.leaseMinutes;
      if (leaseMinutes !== undefined && (typeof leaseMinutes !== 'number' || !Number.isFinite(leaseMinutes) || leaseMinutes <= 0 || leaseMinutes > 1440)) {
        throw new TaskError('INVALID_ARGUMENT', 'leaseMinutes must be a positive finite number no greater than 1440');
      }
      const leaseGeneration = args.leaseGeneration;
      if (action !== 'acquire' && (!Number.isSafeInteger(leaseGeneration) || (leaseGeneration as number) < 1)) throw new TaskError('INVALID_ARGUMENT', 'leaseGeneration is required for renewal and release');
      return result(taskMetadata(ledger.claim({ taskId, agentId, action: action as 'acquire' | 'renew' | 'release', leaseMinutes, leaseGeneration: leaseGeneration as number | undefined })));
    }
    const expectedRevision = args.expectedRevision;
    if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw new TaskError('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
    }
    const state = stringArg(args, 'state');
    if (state !== undefined && !['claimed', 'blocked', 'reported_complete'].includes(state)) {
      throw new TaskError('INVALID_ARGUMENT', 'invalid checkpoint state');
    }
    const release = args.release;
    if (release !== undefined && typeof release !== 'boolean') {
      throw new TaskError('INVALID_ARGUMENT', 'release must be a boolean');
    }
    const rememberDecisions = args.rememberDecisions;
    if (rememberDecisions !== undefined && typeof rememberDecisions !== 'boolean') {
      throw new TaskError('INVALID_ARGUMENT', 'rememberDecisions must be a boolean');
    }
    let validatedRememberItems: CheckpointPromotionItem[] | undefined;
    if (args.rememberItems !== undefined) {
      try {
        validatedRememberItems = validatePromotionItems(args.rememberItems, 'rememberItems');
      } catch (err) {
        throw new TaskError('INVALID_ARGUMENT', err instanceof Error ? err.message : String(err));
      }
    }
    const decisions = listArg(args, 'decisions');
    const sourcePaths = listArg(args, 'sourcePaths');
    const evidencePaths = listArg(args, 'evidencePaths');
    if (rememberDecisions === true && (!decisions || decisions.length === 0)) {
      throw new TaskError('INVALID_ARGUMENT', 'rememberDecisions requires at least one entry in decisions');
    }

    if (rememberDecisions === true || validatedRememberItems?.length) {
      // Fail closed before mutating task revision/ownership if durable memory store is already corrupt/unreadable.
      new TemporalMemoryEngine(workspaceDir).inspectStoreHealth();

      const preTask = ledger.get(taskId);
      const repinnedKeys = new Set([...(sourcePaths ?? []), ...(evidencePaths ?? [])].map(sourceKey));
      const existingRefs = [...preTask.sourceRefs, ...preTask.evidenceRefs].filter(
        ref => !repinnedKeys.has(sourceKey(ref.path))
      );
      if (existingRefs.length > 0) {
        const inspected = inspectTaskSources(workspaceDir, existingRefs);
        const stale = inspected.filter(item => item.status !== 'current').map(item => item.path);
        if (stale.length > 0) {
          throw new TaskError(
            'STALE_SOURCES_FOR_PROMOTION',
            `Cannot promote decisions/experience while task sources are stale (${stale.join(', ')}); re-read and re-pin them first.`,
            { stalePaths: stale }
          );
        }
      }
      if (validatedRememberItems?.length) {
        const projectedKeys = new Set<string>([
          ...preTask.sourceRefs.map(ref => sourceKey(ref.path)),
          ...preTask.evidenceRefs.map(ref => sourceKey(ref.path)),
          ...(sourcePaths ?? []).map(sourceKey),
          ...(evidencePaths ?? []).map(sourceKey)
        ]);
        const targetSupersedeIds = validatedRememberItems.flatMap(item => item.supersedesIds ?? []);
        const preMemoryMap = targetSupersedeIds.length
          ? new Map(new TemporalMemoryEngine(workspaceDir).getAll().map(rec => [rec.id, rec]))
          : undefined;
        for (const item of validatedRememberItems) {
          for (const p of item.evidencePaths ?? []) {
            if (!projectedKeys.has(sourceKey(p))) {
              throw new TaskError(
                'INVALID_ARGUMENT',
                `rememberItems evidencePath "${p}" must reference a captured current task source or evidence path`,
                { uncapturedPath: p }
              );
            }
          }
          for (const sid of item.supersedesIds ?? []) {
            const target = preMemoryMap?.get(sid);
            if (!target || (target.status ?? 'active') !== 'active') {
              throw new TaskError(
                'INVALID_ARGUMENT',
                `rememberItems supersedesIds target "${sid}" must reference an active existing memory ID`
              );
            }
          }
        }
      }
    }

    const checkpointInput = {
      taskId,
      agentId,
      expectedRevision,
      leaseGeneration: args.leaseGeneration as number,
      state: state as 'claimed' | 'blocked' | 'reported_complete' | undefined,
      summary: stringArg(args, 'summary'),
      decisions,
      completedWork: listArg(args, 'completedWork'),
      evidencePaths,
      openIssues: listArg(args, 'openIssues'),
      blockers: listArg(args, 'blockers'),
      nextAction: stringArg(args, 'nextAction'),
      checks: listArg(args, 'checks'),
      sourcePaths,
      rejectedApproaches: args.rejectedApproaches as import('../harness/relay.js').Rejection[] | undefined,
      supersededPaths: listArg(args, 'supersededPaths'),
      supersededDecisions: listArg(args, 'supersededDecisions')
    };
    const updated = release === true
      ? ledger.checkpointAndRelease(checkpointInput)
      : ledger.checkpoint(checkpointInput);

    const rememberedDecisions: string[] = [];
    const rememberedItems: Array<{ id: string; category: string; statement: string; artifacts: string[]; evidenceCount: number }> = [];
    if ((rememberDecisions === true && decisions?.length) || validatedRememberItems?.length) {
      const postContext = restoreTaskContext(workspaceDir, updated);
      const memory = new TemporalMemoryEngine(workspaceDir);
      const shortId = updated.id.replace(/^task_/, '').slice(0, 8);
      const capturedAt = new Date().toISOString();
      try {
        if (rememberDecisions === true && decisions?.length) {
          for (const cleaned of decisions) {
            const scopedArtifacts = resolveScopedPromotionArtifacts(cleaned, updated, postContext);
            const evidence = buildPromotionEvidenceRefs(scopedArtifacts, postContext, capturedAt);
            memory.remember(
              'decision',
              cleaned,
              ['agent-reported', 'task-decision', shortId, `agent:${agentId}`],
              {
                intent: `Agent-reported decision by ${agentId} on task ${shortId} (r${updated.revision}, ${postContext.decisionsStatus}): ${updated.goal}`,
                ...(scopedArtifacts.length > 0 ? { artifacts: scopedArtifacts } : {}),
                ...(evidence.length > 0 ? { evidence } : {}),
                ...(updated.nextAction ? { nextSteps: updated.nextAction } : {})
              }
            );
            rememberedDecisions.push(cleaned);
          }
        }
        for (const item of validatedRememberItems ?? []) {
          let scopedArtifacts: string[];
          if (item.evidencePaths?.length) {
            const check = resolveAndValidateExplicitPromotionPaths(item.evidencePaths, postContext);
            if (check.uncapturedPaths.length > 0 || check.stalePaths.length > 0) {
              throw new TaskError(
                check.stalePaths.length > 0 ? 'STALE_SOURCES_FOR_PROMOTION' : 'INVALID_ARGUMENT',
                `Scoped promotion item "${item.statement}" failed validation (${[...check.uncapturedPaths, ...check.stalePaths].join(', ')})`,
                { uncapturedPaths: check.uncapturedPaths, stalePaths: check.stalePaths }
              );
            }
            scopedArtifacts = check.resolvedPaths;
          } else {
            scopedArtifacts = resolveScopedPromotionArtifacts(item.statement, updated, postContext, item.errorsAndFixes);
          }
          const evidence = buildPromotionEvidenceRefs(scopedArtifacts, postContext, capturedAt);
          const category = item.category ?? 'decision';
          const isFailure = category === 'bug' || Boolean(item.errorsAndFixes);
          const tags = [
            ...new Set([
              'agent-reported',
              isFailure ? 'rejected-approach' : 'task-decision',
              shortId,
              `agent:${agentId}`,
              ...(item.tags ?? [])
            ])
          ];
          const saved = memory.remember(category, item.statement, tags, {
            ...(item.rationale
              ? { intent: item.rationale }
              : { intent: `Agent-reported experience by ${agentId} on task ${shortId} (r${updated.revision}, ${postContext.decisionsStatus}): ${updated.goal}` }),
            ...(scopedArtifacts.length > 0 ? { artifacts: scopedArtifacts } : {}),
            ...(evidence.length > 0 ? { evidence } : {}),
            ...(item.errorsAndFixes ? { errorsAndFixes: item.errorsAndFixes } : {}),
            ...(item.supersedesIds?.length ? { supersedesIds: item.supersedesIds } : {}),
            ...(item.invalidationReason ? { invalidationReason: item.invalidationReason } : {}),
            ...(updated.nextAction ? { nextSteps: updated.nextAction } : {})
          });
          rememberedItems.push({
            id: saved.id,
            category: saved.category,
            statement: saved.content,
            artifacts: saved.artifacts ?? [],
            evidenceCount: saved.evidence?.length ?? 0
          });
        }
      } catch (promoErr) {
        const ownershipState = updated.owner ? 'claimed' : 'released';
        throw new TaskError(
          promoErr instanceof MemoryStoreIntegrityError ? promoErr.code : 'PARTIAL_DECISION_PROMOTION',
          `Task ${shortId} checkpoint persisted (persistedRevision=${updated.revision}, ownershipState=${ownershipState}) before durable memory promotion failed: ${promoErr instanceof Error ? promoErr.message : String(promoErr)}`,
          {
            persistedRevision: updated.revision,
            ownershipState,
            leaseGeneration: updated.leaseGeneration,
            completedPromotions: [...rememberedItems, ...rememberedDecisions.map((statement) => ({ statement }))],
            ...(promoErr instanceof TaskError ? promoErr.details : {})
          }
        );
      }
    }

    return result({
      ...taskMetadata(updated),
      receipt: restoreTaskContext(workspaceDir, updated).receipt,
      ...(rememberedDecisions.length ? { rememberedDecisions } : {}),
      ...(rememberedItems.length ? { rememberedItems } : {})
    });
  } catch (error) {
    if (error instanceof TaskError) {
      const { currentTask: _currentTask, ...details } = error.details;
      return result({ error: { code: error.code, message: error.message, details } }, true);
    }
    if (error instanceof MemoryStoreIntegrityError) {
      return result({ error: { code: error.code, message: error.message } }, true);
    }
    return result({ error: { code: 'TASK_OPERATION_FAILED', message: error instanceof Error ? error.message : 'Task operation failed' } }, true);
  }
}
