import * as fs from 'node:fs';
import {
  createTaskSourceContentInspector,
  normalizeWorkspaceSourcePath,
  type TaskSource,
  type TaskSourceInspection
} from './taskSources.js';
import type { MemoryEvidenceOrigin, MemoryEvidenceRef, MemoryRecord } from '../memory/sqliteStore.js';

export type HistoricalFreshnessState = 'current' | 'modified' | 'missing' | 'unavailable' | 'unknown';

export interface MemoryEvidenceSourceStatus {
  path: string;
  capturedSha256: string;
  capturedAt: string;
  sourceKind?: MemoryEvidenceOrigin;
  status: 'current' | 'modified' | 'missing' | 'unavailable';
  currentSha256?: string;
  detail?: string;
}

export interface MemoryEvidenceAssessment {
  evidenceOrigin: 'captured_evidence' | 'unknown_unhashed';
  evidenceState: HistoricalFreshnessState;
  evidenceSources?: MemoryEvidenceSourceStatus[];
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const VALID_ORIGINS = new Set<MemoryEvidenceOrigin>([
  'task_source',
  'task_evidence',
  'workspace_capture',
  'caller_pinned'
]);

const FRESHNESS_PRECEDENCE: Record<HistoricalFreshnessState, number> = {
  unavailable: 4,
  modified: 3,
  missing: 2,
  unknown: 1,
  current: 0
};

function pathKey(relativePath: string): string {
  return process.platform === 'win32' ? relativePath.toLowerCase() : relativePath;
}

/**
 * Validate, normalize, and deep-clone caller-supplied MemoryEvidenceRef objects without
 * ever backfilling or mutating origin sha256 digests from live disk contents.
 */
export function normalizeMemoryEvidenceInput(
  workspaceDir: string,
  evidence: ReadonlyArray<MemoryEvidenceRef>
): MemoryEvidenceRef[] {
  if (!Array.isArray(evidence)) {
    throw new Error('evidence must be an array of MemoryEvidenceRef objects');
  }
  const hasWorkspaceDir = fs.existsSync(workspaceDir);
  const parentRealCache = new Map<string, string>();
  const deduped = new Map<string, MemoryEvidenceRef>();

  for (const raw of evidence) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('each evidence entry must be a plain MemoryEvidenceRef object');
    }
    if (typeof raw.path !== 'string' || !raw.path.trim() || raw.path.includes('\0')) {
      throw new Error('evidence ref path must be a non-empty workspace-relative string');
    }
    if (typeof raw.sha256 !== 'string') {
      throw new Error(`evidence ref "${raw.path}" sha256 must be a string`);
    }
    const sha256 = raw.sha256.trim().toLowerCase();
    if (sha256 !== '' && !SHA256_HEX_RE.test(sha256)) {
      throw new Error(`evidence ref "${raw.path}" sha256 must be empty or a 64-character hex digest`);
    }
    if (typeof raw.capturedAt !== 'string' || !raw.capturedAt.trim() || Number.isNaN(Date.parse(raw.capturedAt))) {
      throw new Error(`evidence ref "${raw.path}" capturedAt must be a valid ISO-8601 timestamp string`);
    }
    if (raw.sourceKind !== undefined && !VALID_ORIGINS.has(raw.sourceKind)) {
      throw new Error(`evidence ref "${raw.path}" has unsupported sourceKind "${String(raw.sourceKind)}"`);
    }

    const normalizedPath = hasWorkspaceDir
      ? normalizeWorkspaceSourcePath(workspaceDir, raw.path, parentRealCache)
      : raw.path.trim().replace(/\\/g, '/');
    const key = pathKey(normalizedPath);
    const existing = deduped.get(key);
    if (existing) {
      if (existing.sha256 !== sha256) {
        throw new Error(`conflicting evidence digests for path "${normalizedPath}"`);
      }
      continue;
    }

    deduped.set(key, {
      path: normalizedPath,
      sha256,
      capturedAt: raw.capturedAt.trim(),
      ...(raw.sourceKind !== undefined ? { sourceKind: raw.sourceKind } : {})
    });
  }

  return Array.from(deduped.values(), (ref) => ({ ...ref }));
}

export function aggregateMemoryFreshness(states: ReadonlyArray<HistoricalFreshnessState>): HistoricalFreshnessState {
  if (states.length === 0) return 'unknown';
  let worst: HistoricalFreshnessState = 'current';
  for (const state of states) {
    if (FRESHNESS_PRECEDENCE[state] > FRESHNESS_PRECEDENCE[worst]) {
      worst = state;
    }
  }
  return worst;
}

/**
 * Evaluate a historical memory's creation-time evidence references against current
 * canonical workspace bytes without mutating or backfilling historical hashes.
 */
export function evaluateMemoryEvidence(
  workspaceDir: string,
  record: Pick<MemoryRecord, 'evidence'>,
  inspect?: (sources: TaskSource[]) => TaskSourceInspection[]
): MemoryEvidenceAssessment {
  const refs = record.evidence;
  if (!refs || refs.length === 0) {
    return {
      evidenceOrigin: 'unknown_unhashed',
      evidenceState: 'unknown'
    };
  }

  const runInspect = inspect ?? createTaskSourceContentInspector(workspaceDir);
  const evidenceSources: MemoryEvidenceSourceStatus[] = [];

  for (const ref of refs) {
    const normalizedSha = typeof ref.sha256 === 'string' ? ref.sha256.toLowerCase() : '';
    if (!SHA256_HEX_RE.test(normalizedSha)) {
      evidenceSources.push({
        path: ref.path,
        capturedSha256: normalizedSha,
        capturedAt: ref.capturedAt,
        ...(ref.sourceKind ? { sourceKind: ref.sourceKind } : {}),
        status: 'unavailable',
        detail: 'no readable source digest was captured when memory was recorded'
      });
      continue;
    }

    const inspected = runInspect([{ path: ref.path, sha256: normalizedSha }])[0];
    evidenceSources.push({
      path: inspected.path,
      capturedSha256: normalizedSha,
      capturedAt: ref.capturedAt,
      ...(ref.sourceKind ? { sourceKind: ref.sourceKind } : {}),
      status: inspected.status,
      ...(inspected.currentSha256 ? { currentSha256: inspected.currentSha256 } : {}),
      ...(inspected.detail ? { detail: inspected.detail } : {})
    });
  }

  const evidenceState = aggregateMemoryFreshness(evidenceSources.map((s) => s.status));
  return {
    evidenceOrigin: 'captured_evidence',
    evidenceState,
    evidenceSources: evidenceSources.map((s) => ({ ...s }))
  };
}
