import { sourceKey } from '../memory/groundedSearch.js';
import type { MemoryEvidenceRef } from '../memory/sqliteStore.js';
import type { TaskRecord } from '../memory/taskLedger.js';
import type { RestoredTaskContext } from './taskContext.js';

export interface CheckpointPromotionItem {
  category?: 'decision' | 'bug' | 'architecture';
  statement: string;
  rationale?: string;
  errorsAndFixes?: string;
  evidencePaths?: string[];
  supersedesIds?: string[];
  invalidationReason?: string;
  tags?: string[];
}

const EXPERIENCE_ARTIFACT_RE = /^\.hypersabmemory\/experience\//i;
const VALID_PROMOTION_CATEGORIES = new Set(['decision', 'bug', 'architecture']);
const BOILERPLATE_INTENT_RE = /^(?:Agent-reported (?:decision|experience) by |Synthesized from )/i;

/** Return genuine author-supplied rationale without repeating auto-generated boilerplate or statement text. */
export function extractNonBoilerplateRationale(intent?: string, statement?: string): string | undefined {
  const trimmed = intent?.trim();
  if (!trimmed || BOILERPLATE_INTENT_RE.test(trimmed)) return undefined;
  if (statement && statement.includes(trimmed)) return undefined;
  return trimmed;
}

export function validatePromotionItems(raw: unknown, fieldName = 'rememberItems'): CheckpointPromotionItem[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 32) {
    throw new Error(`${fieldName} must be an array of at most 32 promotion objects.`);
  }
  return raw.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${fieldName}[${idx}] must be an object.`);
    }
    const item = entry as Record<string, unknown>;
    const allowed = new Set(['category', 'statement', 'rationale', 'errorsAndFixes', 'evidencePaths', 'supersedesIds', 'invalidationReason', 'tags']);
    for (const k of Object.keys(item)) {
      if (!allowed.has(k)) {
        throw new Error(`${fieldName}[${idx}] contains unsupported field "${k}".`);
      }
    }
    if (item.category !== undefined && (typeof item.category !== 'string' || !VALID_PROMOTION_CATEGORIES.has(item.category))) {
      throw new Error(`${fieldName}[${idx}].category must be one of: decision, bug, architecture.`);
    }
    if (typeof item.statement !== 'string' || !item.statement.trim() || item.statement.includes('\0') || item.statement.length > 2400) {
      throw new Error(`${fieldName}[${idx}].statement must be a non-empty string (<= 2400 chars).`);
    }
    for (const optTextField of ['rationale', 'errorsAndFixes', 'invalidationReason'] as const) {
      const val = item[optTextField];
      if (val !== undefined && (typeof val !== 'string' || !val.trim() || val.includes('\0') || val.length > 2400)) {
        throw new Error(`${fieldName}[${idx}].${optTextField} must be a non-empty string (<= 2400 chars).`);
      }
    }
    let evidencePaths: string[] | undefined;
    if (item.evidencePaths !== undefined) {
      if (!Array.isArray(item.evidencePaths) || item.evidencePaths.length > 32 || item.evidencePaths.some((p) => typeof p !== 'string' || !p.trim())) {
        throw new Error(`${fieldName}[${idx}].evidencePaths must be an array of non-empty path strings.`);
      }
      evidencePaths = item.evidencePaths.map((p: string) => p.trim());
    }
    let supersedesIds: string[] | undefined;
    if (item.supersedesIds !== undefined) {
      if (!Array.isArray(item.supersedesIds) || item.supersedesIds.length > 32 || item.supersedesIds.some((id) => typeof id !== 'string' || !id.trim())) {
        throw new Error(`${fieldName}[${idx}].supersedesIds must be an array of non-empty memory ID strings.`);
      }
      supersedesIds = [...new Set(item.supersedesIds.map((id: string) => id.trim()))];
    }
    let tags: string[] | undefined;
    if (item.tags !== undefined) {
      if (!Array.isArray(item.tags) || item.tags.length > 16 || item.tags.some((t) => typeof t !== 'string' || !t.trim())) {
        throw new Error(`${fieldName}[${idx}].tags must be an array of non-empty strings.`);
      }
      tags = item.tags.map((t: string) => t.trim());
    }
    return {
      category: (item.category as CheckpointPromotionItem['category']) ?? 'decision',
      statement: item.statement.trim(),
      ...(typeof item.rationale === 'string' ? { rationale: item.rationale.trim() } : {}),
      ...(typeof item.errorsAndFixes === 'string' ? { errorsAndFixes: item.errorsAndFixes.trim() } : {}),
      ...(evidencePaths ? { evidencePaths } : {}),
      ...(supersedesIds?.length ? { supersedesIds } : {}),
      ...(typeof item.invalidationReason === 'string' ? { invalidationReason: item.invalidationReason.trim() } : {}),
      ...(tags ? { tags } : {})
    };
  });
}

function findStatementCitedPaths(
  statement: string,
  candidatePaths: ReadonlyArray<string>,
  extraText?: string
): string[] {
  const normalizedHaystack = `${statement} ${extraText ?? ''}`.replace(/\\/g, '/').toLowerCase();
  const matched: string[] = [];
  for (const refPath of candidatePaths) {
    const clean = refPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const lowerClean = clean.toLowerCase();
    if (!lowerClean) continue;
    const escaped = lowerClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^\\w./-])${escaped}(?:$|[^\\w./-])`, 'i');
    if (re.test(normalizedHaystack)) {
      matched.push(refPath);
    }
  }
  return [...new Set(matched)];
}

/**
 * Scope a promoted decision/experience strictly to the files that support THAT specific
 * statement rather than dumping all unrelated task sourceRefs across future tasks.
 */
export function resolveScopedPromotionArtifacts(
  statement: string,
  task: Pick<TaskRecord, 'sourceRefs' | 'evidenceRefs'>,
  context?: Pick<RestoredTaskContext, 'decisionEvidence'>,
  extraText?: string
): string[] {
  const nonExpEvidence = task.evidenceRefs
    .map((ref) => ref.path)
    .filter((p) => !EXPERIENCE_ARTIFACT_RE.test(p));
  const allCandidatePaths = [...new Set([...nonExpEvidence, ...task.sourceRefs.map((ref) => ref.path)])];

  const evidenceCited = (context?.decisionEvidence ?? [])
    .filter((ev) => ev.decision === statement)
    .map((ev) => ev.sourcePath);
  const proseCited = findStatementCitedPaths(statement, allCandidatePaths, extraText);
  const combinedCited = [...new Set([...evidenceCited, ...proseCited])];
  if (combinedCited.length > 0) {
    return combinedCited.slice(0, 8);
  }
  if (nonExpEvidence.length > 0) {
    return nonExpEvidence.slice(0, 8);
  }
  return allCandidatePaths.slice(0, 8);
}

/**
 * Resolve and validate explicit caller-supplied promotion evidencePaths against current task
 * references, failing closed if any requested path is uncaptured or stale/missing/unavailable.
 */
export function resolveAndValidateExplicitPromotionPaths(
  requestedPaths: ReadonlyArray<string>,
  context: Pick<RestoredTaskContext, 'sources' | 'evidence'>
): { resolvedPaths: string[]; stalePaths: string[]; uncapturedPaths: string[] } {
  const byKey = new Map<string, { path: string; status: string }>();
  for (const item of [...context.evidence, ...context.sources]) {
    const key = sourceKey(item.path);
    if (!byKey.has(key)) {
      byKey.set(key, { path: item.path, status: item.status });
    }
  }

  const resolvedPaths: string[] = [];
  const stalePaths: string[] = [];
  const uncapturedPaths: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of requestedPaths) {
    const normalizedInput = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const key = sourceKey(normalizedInput);
    const entry = byKey.get(key);
    if (!entry) {
      uncapturedPaths.push(rawPath);
      continue;
    }
    if (entry.status !== 'current') {
      stalePaths.push(entry.path);
      continue;
    }
    if (!seen.has(key)) {
      seen.add(key);
      resolvedPaths.push(entry.path);
    }
  }

  return { resolvedPaths, stalePaths, uncapturedPaths };
}

/**
 * Build creation-time MemoryEvidenceRef[] for scoped promoted artifacts from verified current
 * task sources/evidence without backfilling unverified or non-current entries.
 */
export function buildPromotionEvidenceRefs(
  artifactPaths: ReadonlyArray<string>,
  context: Pick<RestoredTaskContext, 'sources' | 'evidence'>,
  capturedAt: string = new Date().toISOString()
): MemoryEvidenceRef[] {
  const currentByKey = new Map<string, { path: string; sha256: string; sourceKind: 'task_evidence' | 'task_source' }>();
  for (const item of context.evidence) {
    if (item.status === 'current' && item.sha256) {
      const key = sourceKey(item.path);
      if (!currentByKey.has(key)) {
        currentByKey.set(key, { path: item.path, sha256: item.sha256, sourceKind: 'task_evidence' });
      }
    }
  }
  for (const item of context.sources) {
    if (item.status === 'current' && item.sha256) {
      const key = sourceKey(item.path);
      if (!currentByKey.has(key)) {
        currentByKey.set(key, { path: item.path, sha256: item.sha256, sourceKind: 'task_source' });
      }
    }
  }

  const refs: MemoryEvidenceRef[] = [];
  const seen = new Set<string>();
  for (const p of artifactPaths) {
    const key = sourceKey(p);
    if (seen.has(key)) continue;
    const hit = currentByKey.get(key);
    if (!hit) continue;
    seen.add(key);
    refs.push({
      path: hit.path,
      sha256: hit.sha256,
      capturedAt,
      sourceKind: hit.sourceKind
    });
  }
  return refs;
}
