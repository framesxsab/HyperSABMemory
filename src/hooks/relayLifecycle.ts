/**
 * HyperSABMemory — Unified Warm Lifecycle Engine & Trusted Codex Host Contract (Phase 2 / Pillar 2, hardened)
 *
 * Implements one real documented host contract end-to-end (Codex local hooks using nested
 * `{ matcher, hooks: [{ type: 'command', command }] }` schemas + an isolated, non-model-visible,
 * session-bound authenticated local host channel). Unproven hosts (Claude Code, Gemini CLI) are
 * explicitly marked advisory-only and refuse to emit broken hook plans.
 *
 * Trust & safety invariants (P3, P4):
 *   - Per-event authentication via timing-safe comparison against a non-model-visible channel
 *     credential; ordinary MCP submissions stay strictly advisory (`untrusted`).
 *   - Native tool payload decoding (`Bash`, `apply_patch`, `exit_code`) with local file SHA-256.
 *   - Complete-evidence requirement: incomplete single failures remain advisory.
 *   - Scoped `(canonicalRoot, taskId, taskRevision)` rejection store with TTL, immediate pass
 *     invalidation, override authority check, and strict cross-task isolation.
 *   - Persistent compaction snapshots in private local state (`0o600`) with verified `stateDigest`,
 *     authoritative `TaskLedger` rebuild on reload, full live target-byte hashing, and real
 *     `TASK_COMMIT_UNCERTAIN` reconciliation by rereading `tasks.json`.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TaskError, type TaskLedger, type TaskRecord } from '../memory/taskLedger.js';
import { projectTask } from '../harness/taskProjection.js';
import { canonicalPath, checkContainedWorkspacePath } from '../harness/gitWorktree.js';
import {
  enrollVerifiedMission,
  isExperimentalWriteFencingEnabled,
  RelayClaimsStore
} from '../memory/relayClaims.js';
import {
  appendPersistedTaskTrace,
  buildProofReceipt,
  type PersistedTaskTraceEvent
} from '../harness/relay.js';
import {
  applyInversePatch,
  computeBytesSha256,
  computeMinimalInversePatch,
  normalizeManagedKey,
  OwnedStateError,
  readOwnedEntries,
  readPrivateInversePatch,
  removePrivateInversePatch,
  resolvePrivateStateRoot,
  savePrivateInversePatch,
  withInstallLock,
  writeOwnedEntries,
  type OwnedEntry
} from '../harness/managedFiles.js';
import {
  decodeStrictUtf8,
  formatIndentedValue,
  lineIndentAt,
  parseJsonc,
  scanObject,
  skipWsAndComments
} from '../harness/jsonc.js';
import { inspectTaskSources } from '../harness/taskSources.js';
import { recordSessionSnapshot } from '../harness/sessionRecovery.js';
import {
  deleteSessionCredential,
  readSessionCredential,
  saveSessionCredential
} from '../memory/sessionCredentials.js';

export type EventKind =
  | 'start'
  | 'prompt'
  | 'before'
  | 'after'
  | 'compact'
  | 'resume'
  | 'childStart'
  | 'childStop'
  | 'stop'
  | 'end';

export type Outcome =
  | { kind: 'silent' }
  | { kind: 'context'; text: string; deferred?: boolean }
  | { kind: 'deny'; reason: string; receiptId: string };

export type HostTrustLevel = 'untrusted' | 'trusted_in_process' | 'host_isolated';
export type CompactionRecoveryMode = 'synchronous' | 'deferred' | 'unsupported';

export interface Profile {
  host: 'codex' | 'claude' | 'gemini-cli';
  surface: string;
  transport: 'warm_mcp' | 'in_process' | 'host_channel';
  configPaths: string[];
  events: string[];
  compactionRecovery: CompactionRecoveryMode;
  supportsDeny: boolean;
  requiresTrustReview: boolean;
  status: 'supported' | 'advisory_only';
  coldSpawnAllowed: false;
}

export class UnsupportedHostLifecycleError extends Error {
  public readonly host: string;
  constructor(host: string, message: string) {
    super(message);
    this.name = 'UnsupportedHostLifecycleError';
    this.host = host;
  }
}

export interface ConfigEdit {
  relativePath: string;
  locator: string;
  expectedPreimageSha256: string | null;
  intendedBytes: Buffer;
  mode?: number;
}

export interface SessionBinding {
  workspaceDir: string;
  canonicalRoot: string;
  sessionId: string;
  actor: string;
  parentActor?: string;
  taskId?: string;
  taskRevision?: number;
  trust: HostTrustLevel;
  /** Non-model-visible session channel credential; never exposed to model context. */
  channelToken?: string;
  /** Separate capability token authorizing explicit override bypasses. */
  overrideToken?: string;
  /** Optional session-bound TaskLedger ownership credential (prevents silent adoption of newer leases). */
  leaseToken?: string;
  expectedRevision?: number;
  leaseGeneration?: number;
  missionId?: string;
}

export interface RelayEventInput {
  eventId: string;
  kind: EventKind;
  sessionId: string;
  actor: string;
  parentActor?: string;
  turnId?: string;
  toolCallId?: string;
  toolClass?: 'shell' | 'edit' | 'write' | 'mcp' | 'read' | 'other';
  paths?: string[];
  preimageSha256ByPath?: Record<string, string>;
  candidatePostimageByPath?: Record<string, string>;
  runnerArgv?: string[];
  cwd?: string;
  runtimeInputs?: Record<string, string>;
  checkId?: string;
  resultKind?: 'pass' | 'fail' | 'timeout' | 'cancelled' | 'denied' | 'infra' | 'flaky' | 'partial' | 'unknown';
  diagnosticCode?: string;
  failingTestId?: string;
  overrideApproved?: boolean;
  compactionEpoch?: number;
  seq?: number;
}

export type HostReply = Record<string, unknown>;

export interface HarnessAdapter {
  readonly host: Profile['host'];
  detect(root: string): Profile | undefined;
  plan(
    profile: Profile,
    installed: OwnedEntry[],
    options?: { workspaceDir?: string; localBinPath?: string; pluginVersion?: string; channelId?: string }
  ): ConfigEdit[];
  decode(input: unknown, binding: SessionBinding): RelayEventInput | undefined;
  encode(outcome: Outcome, event: EventKind): HostReply;
}

export interface QuarantineExecutionInput {
  version: 'hsm-quarantine-v1';
  paths: Array<{ path: string; sha256: string }>;
  postimageHashes: Array<{ path: string; sha256: string }>;
  runnerArgv: string[];
  cwd: string;
  runtimeInputs: Array<{ key: string; value: string }>;
  checkId: string;
}

export interface StoredRejectionReceipt {
  receiptId: string;
  executionDigest: string;
  canonicalRoot: string;
  taskId: string;
  taskRevision: number;
  diagnosticCode: string;
  failingTestId?: string;
  paths: string[];
  preimageHashes: Record<string, string>;
  postimageHashes: Record<string, string>;
  checkId?: string;
  recordedAt: string;
  expiresAtMs: number;
  basis: 'verified_runtime' | 'repeated_deterministic' | 'advisory';
}

export interface CompactionSnapshot {
  schemaVersion: 2;
  canonicalRoot: string;
  taskId: string;
  actor: string;
  revision: number;
  generation: number;
  compactionEpoch: number;
  lastEventSeq: number;
  sourcePins: Array<{ path: string; sha256: string }>;
  activeRejectionIds: string[];
  unresolvedIssue?: string;
  checkReceiptIds: string[];
  nextValidAction?: string;
  stateDigest: string;
  flushedAt: string;
  recoveryMode: CompactionRecoveryMode;
  reconcileRequired?: boolean;
}

export interface ReserveWriteCheck {
  allowed: boolean;
  reason?: string;
  receiptId?: string;
}

export interface HandleEventOptions {
  /** Per-event authentication proof compared via timingSafeEqual against the non-model-visible channel secret. */
  channelToken?: string;
  /** Per-event override capability token required to authorize `overrideApproved: true`. */
  overrideToken?: string;
  recoveryMode?: CompactionRecoveryMode;
  expectedLedgerRevision?: number;
  /** Override rejection TTL ms (default: 30 minutes). */
  rejectionTtlMs?: number;
  /** Explicitly flag that the caller observed an uncertain commit requiring tasks.json reconciliation. */
  reconcileUncertain?: boolean;
  /** Clock override for deterministic TTL/expiry tests. */
  nowMs?: number;
}

export const DEFAULT_REJECTION_TTL_MS = 30 * 60_000;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const SECRET_DIAGNOSTIC_RE =
  /(?:-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:bearer|basic)\s+[a-z0-9+._~/-]{6,}|(?:api[_-]?key|password|passwd|secret|token|authorization)["']?\s*[:=]\s*\S|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16})/i;

export function redactDiagnosticCode(raw: string | undefined): string {
  if (!raw) return 'UNKNOWN';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (!cleaned || SECRET_DIAGNOSTIC_RE.test(cleaned)) return 'REDACTED_DIAGNOSTIC';
  return cleaned.slice(0, 80);
}

export function constantTimeTokenMatch(expected: string | undefined, provided: string | undefined): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function normRootKey(workspaceDir: string): string {
  const c = canonicalPath(workspaceDir);
  return process.platform === 'win32' ? c.toLowerCase() : c;
}

function computeSnapshotDigest(canonical: Omit<CompactionSnapshot, 'stateDigest' | 'flushedAt' | 'reconcileRequired'>): string {
  return createHash('sha256').update('HSM-COMPACT-V2\0', 'utf8').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function readLocalFileSha256(workspaceDir: string, relPath: string): string | null {
  try {
    const check = checkContainedWorkspacePath(workspaceDir, relPath, 'file');
    if (!check.ok || !check.exists) return null;
    const stat = fs.lstatSync(check.absPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return null;
    return computeBytesSha256(fs.readFileSync(check.absPath));
  } catch {
    return null;
  }
}

/**
 * Provisions a private local (`0o600`) non-model-visible session credential for an
 * isolated host lifecycle channel outside the repository.
 */
export function provisionHostChannelSecret(
  workspaceDir: string,
  sessionId: string,
  privateStateRoot?: string
): { token: string; tokenPath: string } {
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(sessionId)) {
    throw new Error(`Invalid host channel sessionId: ${sessionId}`);
  }
  const wsHash = createHash('sha256').update(normRootKey(workspaceDir)).digest('hex').slice(0, 24);
  const dir = path.join(resolvePrivateStateRoot(privateStateRoot, workspaceDir), 'channels', wsHash);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(dir, `${sessionId}.token`);
  const token = randomBytes(32).toString('hex');
  const tmp = `${tokenPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, tokenPath);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(tokenPath, 0o600); } catch {}
  }
  return { token, tokenPath };
}

export function readHostChannelSecret(
  workspaceDir: string,
  sessionId: string,
  privateStateRoot?: string
): string | null {
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(sessionId)) return null;
  const wsHash = createHash('sha256').update(normRootKey(workspaceDir)).digest('hex').slice(0, 24);
  const tokenPath = path.join(resolvePrivateStateRoot(privateStateRoot, workspaceDir), 'channels', wsHash, `${sessionId}.token`);
  const stat = fs.lstatSync(tokenPath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 256) return null;
  const token = fs.readFileSync(tokenPath, 'utf8').trim();
  return /^[a-f0-9]{64}$/.test(token) ? token : null;
}

/**
 * Computes a domain-separated SHA-256 over canonical versioned execution inputs
 * and failed proposed postimage bytes. Never lowercases arbitrary args or strips flags.
 */
export function computeExecutionQuarantineDigest(input: {
  paths: Array<{ path: string; sha256: string }>;
  postimageHashes?: Record<string, string>;
  runnerArgv?: string[];
  cwd?: string;
  runtimeInputs?: Record<string, string>;
  checkId?: string;
}): string {
  const canonical: QuarantineExecutionInput = {
    version: 'hsm-quarantine-v1',
    paths: [...input.paths]
      .map((p) => ({ path: p.path.replace(/\\/g, '/'), sha256: p.sha256 }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.sha256.localeCompare(b.sha256))),
    postimageHashes: Object.entries(input.postimageHashes ?? {})
      .map(([p, h]) => ({ path: p.replace(/\\/g, '/'), sha256: h }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    runnerArgv: [...(input.runnerArgv ?? [])],
    cwd: (input.cwd ?? '').replace(/\\/g, '/'),
    runtimeInputs: Object.entries(input.runtimeInputs ?? {})
      .map(([key, value]) => ({ key, value }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    checkId: input.checkId ?? ''
  };
  return createHash('sha256')
    .update('HSM-QUARANTINE-V1\0', 'utf8')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');
}

function extractApplyPatchPaths(patchText: string): string[] {
  const found = new Set<string>();
  for (const line of patchText.split(/\r?\n/)) {
    const m = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/);
    if (m && m[1]) found.add(m[1].replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  return [...found];
}

/**
 * Applies Codex `apply_patch` hunks strictly IN MEMORY against current contained workspace files
 * (zero disk writes) to derive authentic preimage and candidate postimage SHA-256 digests.
 */
export function computeApplyPatchPostimagesInMemory(
  workspaceDir: string,
  patchText: string
): { preimageSha256ByPath: Record<string, string>; candidatePostimageByPath: Record<string, string> } {
  const preimageSha256ByPath: Record<string, string> = {};
  const candidatePostimageByPath: Record<string, string> = {};
  if (!workspaceDir || !patchText) return { preimageSha256ByPath, candidatePostimageByPath };

  const lines = patchText.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const headerMatch = lines[i].match(/^\*\*\*\s+(Update|Add|Delete)\s+File:\s+(.+?)\s*$/);
    if (!headerMatch) {
      i += 1;
      continue;
    }
    const op = headerMatch[1];
    const relPath = headerMatch[2].replace(/\\/g, '/').replace(/^\.\//, '');
    i += 1;
    const bodyLines: string[] = [];
    while (i < lines.length && !lines[i].startsWith('*** ')) {
      bodyLines.push(lines[i]);
      i += 1;
    }
    if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) continue;

    if (op === 'Add') {
      const added = bodyLines
        .filter((l) => l.startsWith('+'))
        .map((l) => l.slice(1));
      const postBytes = Buffer.from(added.join('\n') + (added.length > 0 ? '\n' : ''), 'utf8');
      candidatePostimageByPath[relPath] = computeBytesSha256(postBytes);
      continue;
    }

    const check = checkContainedWorkspacePath(workspaceDir, relPath, 'file');
    if (!check.ok || !check.exists) continue;
    const stat = fs.lstatSync(check.absPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
    const originalBytes = fs.readFileSync(check.absPath);
    preimageSha256ByPath[relPath] = computeBytesSha256(originalBytes);

    if (op === 'Delete') {
      candidatePostimageByPath[relPath] = computeBytesSha256(Buffer.alloc(0));
      continue;
    }

    // op === 'Update': apply sequential @@ hunks in memory while preserving dominant EOL.
    const originalText = originalBytes.toString('utf8');
    const eol = originalText.includes('\r\n') ? '\r\n' : '\n';
    const hasTrailingNewline = originalText.endsWith('\n');
    const fileLines = originalText.length === 0
      ? []
      : originalText.replace(/\r?\n$/, '').split(/\r?\n/);

    let appliedAll = true;
    let searchFrom = 0;
    let h = 0;
    while (h < bodyLines.length) {
      if (bodyLines[h].startsWith('@@')) {
        h += 1;
        const hunkOld: string[] = [];
        const hunkNew: string[] = [];
        while (h < bodyLines.length && !bodyLines[h].startsWith('@@')) {
          const ln = bodyLines[h];
          if (ln.startsWith('-')) hunkOld.push(ln.slice(1));
          else if (ln.startsWith('+')) hunkNew.push(ln.slice(1));
          else if (ln.startsWith(' ')) {
            hunkOld.push(ln.slice(1));
            hunkNew.push(ln.slice(1));
          }
          h += 1;
        }
        if (hunkOld.length === 0 && hunkNew.length > 0) {
          fileLines.splice(searchFrom, 0, ...hunkNew);
          searchFrom += hunkNew.length;
          continue;
        }
        let matchIdx = -1;
        for (let pos = searchFrom; pos <= fileLines.length - hunkOld.length; pos += 1) {
          let ok = true;
          for (let k = 0; k < hunkOld.length; k += 1) {
            if (fileLines[pos + k] !== hunkOld[k]) {
              ok = false;
              break;
            }
          }
          if (ok) {
            matchIdx = pos;
            break;
          }
        }
        if (matchIdx === -1) {
          appliedAll = false;
          break;
        }
        fileLines.splice(matchIdx, hunkOld.length, ...hunkNew);
        searchFrom = matchIdx + hunkNew.length;
      } else {
        h += 1;
      }
    }

    if (appliedAll) {
      const nextText = fileLines.join(eol) + (hasTrailingNewline && fileLines.length > 0 ? eol : '');
      candidatePostimageByPath[relPath] = computeBytesSha256(Buffer.from(nextText, 'utf8'));
    }
  }

  return { preimageSha256ByPath, candidatePostimageByPath };
}

function tokenizeSimpleCommand(cmd: string): string[] {
  const tokens: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) {
    tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
    if (tokens.length >= 32) break;
  }
  return tokens;
}

function normalizeEventInput(raw: Record<string, unknown>, fallbackKind: EventKind, binding: SessionBinding): RelayEventInput | undefined {
  const eventId = typeof raw.eventId === 'string' && raw.eventId.trim()
    ? raw.eventId.trim()
    : typeof raw.tool_use_id === 'string' && raw.tool_use_id.trim()
      ? `${fallbackKind}:${raw.tool_use_id.trim()}`
      : `${fallbackKind}:${binding.sessionId}:${Date.now()}`;
  const toolClassRaw = typeof raw.toolClass === 'string' ? raw.toolClass : undefined;
  const toolName = typeof raw.tool_name === 'string' ? raw.tool_name : typeof raw.tool === 'string' ? raw.tool : '';
  let toolClass: RelayEventInput['toolClass'] = 'other';
  if (toolClassRaw && ['shell', 'edit', 'write', 'mcp', 'read', 'other'].includes(toolClassRaw)) {
    toolClass = toolClassRaw as RelayEventInput['toolClass'];
  } else if (/^(?:Bash|shell|run_command|exec)$/i.test(toolName)) {
    toolClass = 'shell';
  } else if (/^(?:Edit|apply_patch|replace_file)$/i.test(toolName)) {
    toolClass = 'edit';
  } else if (/^(?:Write|write_file|create_file)$/i.test(toolName)) {
    toolClass = 'write';
  } else if (/^(?:Read|view_file|read_file)$/i.test(toolName)) {
    toolClass = 'read';
  } else if (/^mcp__/i.test(toolName)) {
    toolClass = 'mcp';
  }

  // Decode real native tool_input and tool_response payloads (Bash, apply_patch, exit_code)!
  const toolInput = raw.tool_input && typeof raw.tool_input === 'object' && !Array.isArray(raw.tool_input)
    ? (raw.tool_input as Record<string, unknown>)
    : undefined;
  const toolResponse = raw.tool_response && typeof raw.tool_response === 'object' && !Array.isArray(raw.tool_response)
    ? (raw.tool_response as Record<string, unknown>)
    : undefined;

  let paths: string[] | undefined = Array.isArray(raw.paths)
    ? raw.paths.filter((p): p is string => typeof p === 'string')
    : undefined;
  let patchText: string | undefined;
  if (toolInput) {
    if (typeof toolInput.patch === 'string') patchText = toolInput.patch;
    else if (typeof toolInput.input === 'string' && toolName === 'apply_patch') patchText = toolInput.input;
  }
  if ((!paths || paths.length === 0) && toolInput) {
    if (patchText) {
      const extracted = extractApplyPatchPaths(patchText);
      if (extracted.length > 0) paths = extracted;
    } else if (typeof toolInput.file_path === 'string') {
      paths = [toolInput.file_path.replace(/\\/g, '/')];
    } else if (Array.isArray(toolInput.files)) {
      paths = toolInput.files.filter((f): f is string => typeof f === 'string').map((f) => f.replace(/\\/g, '/'));
    }
  }

  // Derive real preimage/postimage SHA-256 hashes IN MEMORY for native apply_patch payloads (zero disk writes).
  let derivedPreimage = raw.preimageSha256ByPath && typeof raw.preimageSha256ByPath === 'object'
    ? (raw.preimageSha256ByPath as Record<string, string>)
    : undefined;
  let derivedPostimage = raw.candidatePostimageByPath && typeof raw.candidatePostimageByPath === 'object'
    ? (raw.candidatePostimageByPath as Record<string, string>)
    : undefined;
  if (patchText && binding.workspaceDir && (!derivedPostimage || Object.keys(derivedPostimage).length === 0)) {
    const computed = computeApplyPatchPostimagesInMemory(binding.workspaceDir, patchText);
    if (Object.keys(computed.candidatePostimageByPath).length > 0) {
      derivedPostimage = { ...(derivedPostimage ?? {}), ...computed.candidatePostimageByPath };
    }
    if (Object.keys(computed.preimageSha256ByPath).length > 0) {
      derivedPreimage = { ...computed.preimageSha256ByPath, ...(derivedPreimage ?? {}) };
    }
  }

  let runnerArgv: string[] | undefined = Array.isArray(raw.runnerArgv)
    ? raw.runnerArgv.filter((a): a is string => typeof a === 'string')
    : undefined;
  if ((!runnerArgv || runnerArgv.length === 0) && toolInput && typeof toolInput.command === 'string') {
    const parsedArgv = tokenizeSimpleCommand(toolInput.command);
    if (parsedArgv.length > 0) runnerArgv = parsedArgv;
  }

  let resultKind: RelayEventInput['resultKind'] = typeof raw.resultKind === 'string'
    ? (raw.resultKind as RelayEventInput['resultKind'])
    : undefined;
  if (!resultKind && toolResponse) {
    const exitCode = typeof toolResponse.exit_code === 'number' && Number.isInteger(toolResponse.exit_code)
      ? toolResponse.exit_code
      : typeof toolResponse.exitCode === 'number' && Number.isInteger(toolResponse.exitCode)
        ? toolResponse.exitCode
        : undefined;
    if (exitCode !== undefined) {
      resultKind = exitCode === 0 ? 'pass' : 'fail';
    } else if (toolResponse.error) {
      resultKind = 'fail';
    }
  }

  let diagnosticCode: string | undefined = typeof raw.diagnosticCode === 'string' ? raw.diagnosticCode : undefined;
  if (!diagnosticCode && resultKind === 'fail' && toolResponse) {
    const exitCode = toolResponse.exit_code ?? toolResponse.exitCode;
    if (typeof exitCode === 'number' && Number.isInteger(exitCode) && exitCode !== 0) {
      diagnosticCode = `EXIT_${exitCode}`;
    } else if (typeof toolResponse.error === 'string') {
      diagnosticCode = redactDiagnosticCode(toolResponse.error);
    }
  }

  // Always bind sessionId/actor to the authenticated SessionBinding (never let raw payloads spoof another identity!).
  return {
    eventId,
    kind: fallbackKind,
    sessionId: binding.sessionId,
    actor: binding.actor,
    ...(binding.parentActor ? { parentActor: binding.parentActor } : {}),
    ...(typeof raw.toolCallId === 'string' ? { toolCallId: raw.toolCallId } : typeof raw.tool_use_id === 'string' ? { toolCallId: raw.tool_use_id } : {}),
    toolClass,
    ...(paths ? { paths } : {}),
    ...(derivedPreimage ? { preimageSha256ByPath: derivedPreimage } : {}),
    ...(derivedPostimage ? { candidatePostimageByPath: derivedPostimage } : {}),
    ...(runnerArgv ? { runnerArgv } : {}),
    ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : typeof toolInput?.cwd === 'string' ? { cwd: toolInput.cwd } : {}),
    ...(raw.runtimeInputs && typeof raw.runtimeInputs === 'object' ? { runtimeInputs: raw.runtimeInputs as Record<string, string> } : {}),
    ...(typeof raw.checkId === 'string' ? { checkId: raw.checkId } : {}),
    ...(resultKind ? { resultKind } : {}),
    ...(diagnosticCode ? { diagnosticCode } : {}),
    ...(typeof raw.failingTestId === 'string' ? { failingTestId: raw.failingTestId } : {}),
    ...(raw.overrideApproved === true ? { overrideApproved: true } : {}),
    ...(typeof raw.compactionEpoch === 'number' && Number.isInteger(raw.compactionEpoch) ? { compactionEpoch: raw.compactionEpoch } : {}),
    ...(typeof raw.seq === 'number' && Number.isInteger(raw.seq) ? { seq: raw.seq } : {})
  };
}

function pinExecutableVersion(localBinPath: string | undefined): string {
  const candidate = localBinPath ?? '';
  if (!candidate) throw new Error('A pinned local executable path is required (no per-hook npx/network fetch allowed).');
  if (/(?:^|[\\/])_npx(?:[\\/]|$)/.test(candidate)) {
    throw new Error('Refusing ephemeral _npx cache executable for lifecycle hook pinning.');
  }
  return candidate;
}

function hasPath(root: string, rel: string): boolean {
  return fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false }) !== undefined;
}

function safeReadBytes(root: string, rel: string): { bytes: Buffer | null; sha256: string | null } {
  const check = checkContainedWorkspacePath(root, rel, 'file');
  if (!check.ok) throw new Error(`Unsafe config path ${rel}: ${check.reason}`);
  if (!check.exists) return { bytes: null, sha256: null };
  const stat = fs.lstatSync(check.absPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    throw new Error(`Config path must be a regular single-link file: ${rel}`);
  }
  const bytes = fs.readFileSync(check.absPath);
  return { bytes, sha256: computeBytesSha256(bytes) };
}

export const LIFECYCLE_MCP_TOOL_NAME = 'hypersabmemory_lifecycle_event';

function applyJsoncHooksGroupUpdate(
  originalText: string,
  eventSpecs: Array<{ event: string; matcher?: string }>,
  groupEntry: Record<string, unknown>
): string {
  const parsed = parseJsonc<unknown>(originalText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object');
  }
  const hasBom = originalText.startsWith('\uFEFF');
  const body = hasBom ? originalText.slice(1) : originalText;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const rootOpen = skipWsAndComments(body, 0);
  const rootObj = scanObject(body, rootOpen);
  const marker = 'hypersabmemory-lifecycle';

  const isOwnedGroup = (g: unknown): boolean => {
    if (!g || typeof g !== 'object' || Array.isArray(g)) return false;
    const obj = g as { id?: unknown; hooks?: unknown };
    if (obj.id === marker) return true;
    if (Array.isArray(obj.hooks)) {
      return obj.hooks.some((h) => {
        if (!h || typeof h !== 'object') return false;
        const entry = h as { command?: unknown; type?: unknown; tool?: unknown };
        if (typeof entry.command === 'string' && entry.command.includes('--hsm-hook-channel')) return true;
        if (entry.type === 'mcp_tool' && entry.tool === LIFECYCLE_MCP_TOOL_NAME) return true;
        return false;
      });
    }
    return false;
  };

  const makeGroup = (matcher?: string) => (matcher ? { matcher, hooks: [groupEntry] } : { hooks: [groupEntry] });

  const hooksSpan = rootObj.entries.find((e) => e.key === 'hooks');
  if (!hooksSpan) {
    const newHooks: Record<string, unknown> = {};
    for (const spec of eventSpecs) newHooks[spec.event] = [makeGroup(spec.matcher)];
    const baseIndent = lineIndentAt(body, rootObj.openBrace);
    const propIndent = rootObj.entries.length > 0
      ? lineIndentAt(body, rootObj.entries[rootObj.entries.length - 1].keyStart)
      : baseIndent + '  ';
    let updated = body;
    let closePos = rootObj.closeBrace;
    if (rootObj.entries.length > 0) {
      const last = rootObj.entries[rootObj.entries.length - 1];
      if (last.commaAfter === undefined) {
        updated = updated.slice(0, last.valueEnd) + ',' + updated.slice(last.valueEnd);
        closePos += 1;
      }
    }
    let insertPos = closePos;
    while (insertPos > rootObj.openBrace && (updated[insertPos - 1] === ' ' || updated[insertPos - 1] === '\t')) {
      insertPos -= 1;
    }
    const precedesNewline = insertPos > rootObj.openBrace && (updated[insertPos - 1] === '\n' || updated[insertPos - 1] === '\r');
    const formatted = `"hooks": ${formatIndentedValue(newHooks, propIndent, eol)}${rootObj.hasTrailingComma ? ',' : ''}`;
    const nextBody = precedesNewline
      ? updated.slice(0, insertPos) + propIndent + formatted + eol + updated.slice(insertPos)
      : updated.slice(0, closePos) + eol + propIndent + formatted + eol + baseIndent + updated.slice(closePos);
    const finalText = (hasBom ? '\uFEFF' : '') + nextBody;
    parseJsonc(finalText);
    return finalText;
  }

  let currentBody = body;
  const parsedObj = parsed as Record<string, unknown>;
  const existingHooks = parsedObj.hooks;
  if (!existingHooks || typeof existingHooks !== 'object' || Array.isArray(existingHooks)) {
    throw new Error('hooks must be a JSON object');
  }
  const existingHooksObj = existingHooks as Record<string, unknown>;

  for (const spec of eventSpecs) {
    const ev = spec.event;
    const nestedGroup = makeGroup(spec.matcher);
    const rOpen = skipWsAndComments(currentBody, 0);
    const rObj = scanObject(currentBody, rOpen);
    const hSpan = rObj.entries.find((e) => e.key === 'hooks')!;
    const hOpen = skipWsAndComments(currentBody, hSpan.valueStart);
    const hObj = scanObject(currentBody, hOpen);
    const priorArr = Array.isArray(existingHooksObj[ev])
      ? (existingHooksObj[ev] as unknown[]).filter((g) => !isOwnedGroup(g))
      : [];
    const nextArr = [...priorArr, nestedGroup];
    const evSpan = hObj.entries.find((e) => e.key === ev);
    if (evSpan) {
      const indent = lineIndentAt(currentBody, evSpan.keyStart);
      currentBody = currentBody.slice(0, evSpan.valueStart) + formatIndentedValue(nextArr, indent, eol) + currentBody.slice(evSpan.valueEnd);
    } else {
      const baseIndent = lineIndentAt(currentBody, hObj.openBrace);
      const propIndent = hObj.entries.length > 0
        ? lineIndentAt(currentBody, hObj.entries[hObj.entries.length - 1].keyStart)
        : baseIndent + '  ';
      let closePos = hObj.closeBrace;
      if (hObj.entries.length > 0) {
        const last = hObj.entries[hObj.entries.length - 1];
        if (last.commaAfter === undefined) {
          currentBody = currentBody.slice(0, last.valueEnd) + ',' + currentBody.slice(last.valueEnd);
          closePos += 1;
        }
      }
      let insertPos = closePos;
      while (insertPos > hObj.openBrace && (currentBody[insertPos - 1] === ' ' || currentBody[insertPos - 1] === '\t')) {
        insertPos -= 1;
      }
      const precedesNewline = insertPos > hObj.openBrace && (currentBody[insertPos - 1] === '\n' || currentBody[insertPos - 1] === '\r');
      const formatted = `${JSON.stringify(ev)}: ${formatIndentedValue(nextArr, propIndent, eol)}${hObj.hasTrailingComma ? ',' : ''}`;
      currentBody = precedesNewline
        ? currentBody.slice(0, insertPos) + propIndent + formatted + eol + currentBody.slice(insertPos)
        : currentBody.slice(0, closePos) + eol + propIndent + formatted + eol + baseIndent + currentBody.slice(closePos);
    }
    existingHooksObj[ev] = nextArr;
  }

  const finalText = (hasBom ? '\uFEFF' : '') + currentBody;
  parseJsonc(finalText);
  return finalText;
}

function eventNameForKind(host: Profile['host'], kind: EventKind): string {
  if (host === 'gemini-cli') {
    if (kind === 'before') return 'BeforeTool';
    if (kind === 'after') return 'AfterTool';
    if (kind === 'compact') return 'PreCompress';
    if (kind === 'prompt') return 'BeforeAgent';
    if (kind === 'end') return 'SessionEnd';
    return 'SessionStart';
  }
  switch (kind) {
    case 'before': return 'PreToolUse';
    case 'after': return 'PostToolUse';
    case 'compact': return 'PreCompact';
    case 'resume': return 'PostCompact';
    case 'prompt': return 'UserPromptSubmit';
    case 'childStart': return 'SubagentStart';
    case 'childStop': return 'SubagentStop';
    case 'stop': return 'Stop';
    case 'end': return 'SessionEnd';
    case 'start':
    default: return 'SessionStart';
  }
}

/**
 * Codex local adapter (.codex/hooks.json).
 * Emits the documented nested `{ matcher, hooks: [{ type: 'command', command }] }`
 * schema bound to a pinned local executable and non-model-visible host channel ID.
 */
export function createCodexAdapter(): HarnessAdapter {
  const eventMap: Record<string, EventKind> = {
    SessionStart: 'start',
    PreToolUse: 'before',
    PostToolUse: 'after',
    PreCompact: 'compact',
    PostCompact: 'resume',
    SubagentStart: 'childStart',
    SubagentStop: 'childStop',
    Stop: 'stop',
    SessionEnd: 'end'
  };
  return {
    host: 'codex',
    detect(root: string): Profile | undefined {
      if (!hasPath(root, '.codex')) return undefined;
      return {
        host: 'codex',
        surface: 'codex-local',
        transport: 'host_channel',
        configPaths: ['.codex/hooks.json'],
        events: Object.keys(eventMap),
        compactionRecovery: 'synchronous',
        supportsDeny: true,
        requiresTrustReview: true,
        status: 'supported',
        coldSpawnAllowed: false
      };
    },
    plan(profile, _installed, options): ConfigEdit[] {
      if (options?.localBinPath && /(?:^|[\\/])_npx(?:[\\/]|$)/.test(options.localBinPath)) {
        throw new Error('Refusing ephemeral _npx cache executable for lifecycle hook pinning.');
      }
      const channelId = options?.channelId ?? 'default';
      if (!/^[a-zA-Z0-9._-]{1,80}$/.test(channelId)) {
        throw new Error(`Invalid host channelId: ${channelId}`);
      }
      const root = options?.workspaceDir ?? process.cwd();
      const existing = safeReadBytes(root, profile.configPaths[0]);
      const originalText = existing.bytes ? decodeStrictUtf8(existing.bytes) : '{}\n';
      // Emit documented nested warm mcp_tool contract (NEVER a cold CLI command hook!).
      // Apply tool matcher ONLY to PreToolUse / PostToolUse (never to SessionStart / PreCompact / PostCompact).
      // Security: NEVER embed plaintext channelToken secrets inside tracked/model-visible .codex/hooks.json;
      // only channelId is emitted here. The private 0o600 token is stored outside the repo via
      // provisionHostChannelSecret() and must be supplied by an authenticated non-model-visible host channel.
      // When channelToken is absent or invalid, hypersabmemory_lifecycle_event is strictly advisory/no-op.
      const out = applyJsoncHooksGroupUpdate(
        originalText,
        [
          { event: 'PreToolUse', matcher: 'Bash|apply_patch|Edit|Write' },
          { event: 'PostToolUse', matcher: 'Bash|apply_patch|Edit|Write' },
          { event: 'PreCompact' },
          { event: 'PostCompact' },
          { event: 'SessionStart' }
        ],
        {
          type: 'mcp_tool',
          server: 'hypersabmemory',
          tool: LIFECYCLE_MCP_TOOL_NAME,
          arguments: { channelId },
          timeout: 10
        }
      );
      return [{
        relativePath: profile.configPaths[0],
        locator: 'hypersabmemory.codex-lifecycle',
        expectedPreimageSha256: existing.sha256,
        intendedBytes: Buffer.from(out, 'utf8')
      }];
    },
    decode(input: unknown, binding: SessionBinding): RelayEventInput | undefined {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
      const raw = input as Record<string, unknown>;
      const hookEvent = typeof raw.hook_event_name === 'string' ? raw.hook_event_name : '';
      const mapped = eventMap[hookEvent] ?? (typeof raw.kind === 'string' ? (raw.kind as EventKind) : undefined);
      if (!mapped) return undefined;
      return normalizeEventInput(raw, mapped, binding);
    },
    encode(outcome: Outcome, event: EventKind): HostReply {
      if (outcome.kind === 'silent') return {};
      const hookEventName = eventNameForKind('codex', event);
      if (outcome.kind === 'context') {
        return {
          hookSpecificOutput: {
            hookEventName,
            additionalContext: outcome.text
          }
        };
      }
      return {
        hookSpecificOutput: {
          hookEventName,
          permissionDecision: 'deny',
          permissionDecisionReason: outcome.reason,
          receiptId: outcome.receiptId
        }
      };
    }
  };
}

/**
 * Claude Code adapter — ADVISORY ONLY until a verified host channel is proven.
 * Refuses to emit unproven hook plans.
 */
export function createClaudeCodeAdapter(): HarnessAdapter {
  const eventMap: Record<string, EventKind> = {
    SessionStart: 'start',
    UserPromptSubmit: 'prompt',
    PreToolUse: 'before',
    PostToolUse: 'after',
    PostToolUseFailure: 'after',
    PreCompact: 'compact',
    PostCompact: 'resume',
    SubagentStop: 'childStop',
    Stop: 'stop'
  };
  return {
    host: 'claude',
    detect(root: string): Profile | undefined {
      if (!hasPath(root, '.claude') && !hasPath(root, 'CLAUDE.md')) return undefined;
      return {
        host: 'claude',
        surface: 'claude-code-local',
        transport: 'warm_mcp',
        configPaths: ['.claude/settings.local.json', '.mcp.json'],
        events: Object.keys(eventMap),
        compactionRecovery: 'synchronous',
        supportsDeny: false,
        requiresTrustReview: true,
        status: 'advisory_only',
        coldSpawnAllowed: false
      };
    },
    plan(): ConfigEdit[] {
      throw new UnsupportedHostLifecycleError(
        'claude',
        'Claude Code lifecycle hook installation is advisory-only and disabled until verified end-to-end against a documented host contract.'
      );
    },
    decode(input: unknown, binding: SessionBinding): RelayEventInput | undefined {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
      const raw = input as Record<string, unknown>;
      const hookEvent = typeof raw.hook_event_name === 'string' ? raw.hook_event_name : '';
      const mapped = eventMap[hookEvent] ?? (typeof raw.kind === 'string' ? (raw.kind as EventKind) : undefined);
      if (!mapped) return undefined;
      const ev = normalizeEventInput(raw, mapped, binding);
      if (ev && hookEvent === 'PostToolUseFailure' && !ev.resultKind) ev.resultKind = 'fail';
      return ev;
    },
    encode(outcome: Outcome, event: EventKind): HostReply {
      if (outcome.kind === 'silent') return {};
      const hookEventName = eventNameForKind('claude', event);
      if (outcome.kind === 'context') {
        return {
          hookSpecificOutput: {
            hookEventName,
            additionalContext: outcome.text
          }
        };
      }
      return {
        hookSpecificOutput: {
          hookEventName,
          permissionDecision: 'deny',
          permissionDecisionReason: outcome.reason,
          receiptId: outcome.receiptId
        }
      };
    }
  };
}

/**
 * Gemini CLI adapter — ADVISORY ONLY (deferred compaction recovery).
 * Refuses to emit unproven hook plans.
 */
export function createGeminiCliAdapter(): HarnessAdapter {
  const eventMap: Record<string, EventKind> = {
    SessionStart: 'start',
    BeforeAgent: 'prompt',
    BeforeTool: 'before',
    AfterTool: 'after',
    PreCompress: 'compact',
    SessionEnd: 'end'
  };
  return {
    host: 'gemini-cli',
    detect(root: string): Profile | undefined {
      if (!hasPath(root, path.join('.gemini', 'settings.json'))) return undefined;
      return {
        host: 'gemini-cli',
        surface: 'gemini-cli-local',
        transport: 'warm_mcp',
        configPaths: ['.gemini/settings.json'],
        events: Object.keys(eventMap),
        compactionRecovery: 'deferred',
        supportsDeny: false,
        requiresTrustReview: true,
        status: 'advisory_only',
        coldSpawnAllowed: false
      };
    },
    plan(): ConfigEdit[] {
      throw new UnsupportedHostLifecycleError(
        'gemini-cli',
        'Gemini CLI lifecycle hook installation is advisory-only (deferred compaction) and disabled until verified end-to-end.'
      );
    },
    decode(input: unknown, binding: SessionBinding): RelayEventInput | undefined {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
      const raw = input as Record<string, unknown>;
      const hookEvent = typeof raw.hook_event_name === 'string' ? raw.hook_event_name : '';
      const mapped = eventMap[hookEvent] ?? (typeof raw.kind === 'string' ? (raw.kind as EventKind) : undefined);
      if (!mapped) return undefined;
      const ev = normalizeEventInput(raw, mapped, binding);
      if (ev && raw.tool_response && typeof raw.tool_response === 'object' && (raw.tool_response as Record<string, unknown>).error && !ev.resultKind) {
        ev.resultKind = 'fail';
      }
      return ev;
    },
    encode(outcome: Outcome): HostReply {
      if (outcome.kind === 'silent') return {};
      if (outcome.kind === 'context') {
        return {
          additionalContext: outcome.text,
          ...(outcome.deferred ? { recoveryMode: 'deferred' } : {})
        };
      }
      return {
        decision: 'deny',
        reason: outcome.reason,
        receiptId: outcome.receiptId
      };
    }
  };
}

export function buildHarnessAdapters(): HarnessAdapter[] {
  return [createCodexAdapter(), createClaudeCodeAdapter(), createGeminiCliAdapter()];
}

// --- Transactional reversible setup/remove with minimal authenticated inverses ---

export interface TransactionalInstallResult {
  applied: OwnedEntry[];
  conflicts: Array<{ relativePath: string; reason: string }>;
}

export interface TransactionalRemoveResult {
  restored: string[];
  removed: string[];
  pending: string[];
  conflicts: Array<{ relativePath: string; reason: string }>;
  errors: Array<{ relativePath: string; reason: string }>;
}

function pruneOwnedEmptyParents(workspaceDir: string, relativePath: string): void {
  const allowed = new Set(
    [
      '.cursor',
      '.cursor/rules',
      '.vscode',
      '.codex',
      '.github',
      '.agents',
      '.agents/skills',
      '.agents/skills/hypersabmemory'
    ].map(normalizeManagedKey)
  );
  let cur = path.dirname(relativePath.replace(/\\/g, '/'));
  while (cur && cur !== '.' && allowed.has(normalizeManagedKey(cur))) {
    const check = checkContainedWorkspacePath(workspaceDir, cur, 'dir');
    if (!check.ok || !check.exists) break;
    try {
      if (fs.readdirSync(check.absPath).length === 0) {
        fs.rmdirSync(check.absPath);
        cur = path.dirname(cur);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

function makeInverseId(relativePath: string, locator: string, postSha: string): string {
  const hash = createHash('sha256').update(`${relativePath}\0${locator}\0${postSha}`).digest('hex').slice(0, 24);
  return `inv_${hash}`;
}

function readCurrentFileSnapshot(absPath: string): { bytes: Buffer; sha256: string; mode: number } | { error: string } {
  const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (!stat) return { error: 'target disappeared before replace' };
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    return { error: 'target is not a regular single-link file' };
  }
  const bytes = fs.readFileSync(absPath);
  return { bytes, sha256: computeBytesSha256(bytes), mode: stat.mode & 0o777 };
}

export function applyTransactionalInstall(
  workspaceDir: string,
  edits: ConfigEdit[],
  options: {
    installId?: string;
    privateStateRoot?: string;
    interruptAfterStep?: number;
    interruptAt?: 'before_replace' | 'after_replace' | 'before_inverse_dispose';
    interruptOnFileIndex?: number;
  } = {}
): TransactionalInstallResult {
  const installId = options.installId ?? `hsm-${Date.now()}-${randomBytes(4).toString('hex')}`;
  return withInstallLock(workspaceDir, options.privateStateRoot, () => {
    const existing = readOwnedEntries(workspaceDir, options.privateStateRoot);
    const applied: OwnedEntry[] = [];
    const conflicts: Array<{ relativePath: string; reason: string }> = [];
    let step = 0;

    for (let editIdx = 0; editIdx < edits.length; editIdx += 1) {
      const edit = edits[editIdx];
      const fileNum = editIdx + 1;
      const relPosix = edit.relativePath.replace(/\\/g, '/');
      const check = checkContainedWorkspacePath(workspaceDir, relPosix, 'file');
      if (!check.ok) {
        conflicts.push({ relativePath: relPosix, reason: check.reason });
        continue;
      }
      let currentBytes: Buffer | null = null;
      let currentSha: string | null = null;
      let mode: number | undefined;
      if (check.exists) {
        const snap = readCurrentFileSnapshot(check.absPath);
        if ('error' in snap) {
          conflicts.push({ relativePath: relPosix, reason: snap.error });
          continue;
        }
        currentBytes = snap.bytes;
        currentSha = snap.sha256;
        mode = snap.mode;
      }

      const postSha = computeBytesSha256(edit.intendedBytes);
      const priorIdx = existing.findIndex(
        (e) => normalizeManagedKey(e.relativePath) === normalizeManagedKey(relPosix) && e.locator === edit.locator
      );
      const priorOwned = priorIdx >= 0 ? existing[priorIdx] : undefined;

      // Idempotent repeat setup / reused edit plan produces zero diff and zero conflicts
      // (as long as an existing owned record was not independently modified by the user).
      if (currentSha === postSha && (!priorOwned || priorOwned.postimageSha256 === currentSha)) {
        if (priorOwned && priorOwned.status === 'pending' && priorOwned.postimageSha256 === postSha) {
          priorOwned.status = 'committed';
          priorOwned.updatedAt = new Date().toISOString();
          writeOwnedEntries(workspaceDir, existing, options.privateStateRoot);
        }
        continue;
      }

      if (currentSha !== edit.expectedPreimageSha256) {
        conflicts.push({ relativePath: relPosix, reason: 'preimage hash changed before install replace' });
        continue;
      }

      // Preserve original ownership & first preimage across v1 -> v2 upgrades!
      let originCreatedByInstall = currentBytes === null;
      let originPreimageSha256: string | null = currentSha;
      let originMode = mode ?? edit.mode;
      let oldInverseToDispose: string | undefined;
      let newInverseId: string | undefined;
      let newInverseSha256: string | undefined;

      if (priorOwned) {
        if (priorOwned.postimageSha256 === currentSha) {
          originCreatedByInstall = priorOwned.createdByInstall;
          originPreimageSha256 = priorOwned.preimageSha256;
          originMode = priorOwned.mode ?? originMode;
          if (!originCreatedByInstall) {
            if (!priorOwned.inverseId || currentBytes === null) {
              conflicts.push({ relativePath: relPosix, reason: 'missing original inverse for owned file upgrade' });
              continue;
            }
            const priorPatch = readPrivateInversePatch(
              workspaceDir,
              priorOwned.inverseId,
              priorOwned.inverseSha256,
              options.privateStateRoot
            );
            const originalBytes = applyInversePatch(currentBytes, priorPatch);
            if (computeBytesSha256(originalBytes) !== priorOwned.preimageSha256) {
              conflicts.push({ relativePath: relPosix, reason: 'original preimage verification failed during upgrade' });
              continue;
            }
            const upgradedPatch = computeMinimalInversePatch(originalBytes, edit.intendedBytes);
            newInverseId = makeInverseId(relPosix, edit.locator, postSha);
            const saved = savePrivateInversePatch(workspaceDir, newInverseId, upgradedPatch, options.privateStateRoot);
            newInverseSha256 = saved.inverseSha256;
            if (priorOwned.inverseId !== newInverseId) {
              oldInverseToDispose = priorOwned.inverseId;
            }
          } else {
            oldInverseToDispose = priorOwned.inverseId;
          }
        } else if (priorOwned.status === 'pending' && priorOwned.preimageSha256 === currentSha) {
          originCreatedByInstall = priorOwned.createdByInstall;
          originPreimageSha256 = priorOwned.preimageSha256;
          originMode = priorOwned.mode ?? originMode;
          if (!originCreatedByInstall && currentBytes !== null) {
            const patch = computeMinimalInversePatch(currentBytes, edit.intendedBytes);
            newInverseId = makeInverseId(relPosix, edit.locator, postSha);
            const saved = savePrivateInversePatch(workspaceDir, newInverseId, patch, options.privateStateRoot);
            newInverseSha256 = saved.inverseSha256;
            if (priorOwned.inverseId && priorOwned.inverseId !== newInverseId) {
              oldInverseToDispose = priorOwned.inverseId;
            }
          }
        } else {
          conflicts.push({
            relativePath: relPosix,
            reason: 'owned file was modified outside installer; resolve or remove first'
          });
          continue;
        }
      } else if (currentBytes !== null) {
        const patch = computeMinimalInversePatch(currentBytes, edit.intendedBytes);
        newInverseId = makeInverseId(relPosix, edit.locator, postSha);
        const saved = savePrivateInversePatch(workspaceDir, newInverseId, patch, options.privateStateRoot);
        newInverseSha256 = saved.inverseSha256;
      }

      const pendingEntry: OwnedEntry = {
        installId,
        relativePath: relPosix,
        locator: edit.locator,
        preimageSha256: originPreimageSha256,
        postimageSha256: postSha,
        createdByInstall: originCreatedByInstall,
        ...(newInverseId ? { inverseId: newInverseId } : {}),
        ...(newInverseSha256 ? { inverseSha256: newInverseSha256 } : {}),
        ...(originMode !== undefined ? { mode: originMode } : {}),
        status: 'pending',
        updatedAt: new Date().toISOString()
      };

      const prevEntries = [...existing];
      const nextEntries = existing.filter(
        (e) => !(normalizeManagedKey(e.relativePath) === normalizeManagedKey(relPosix) && e.locator === edit.locator)
      );
      nextEntries.push(pendingEntry);
      writeOwnedEntries(workspaceDir, nextEntries, options.privateStateRoot);

      step += 1;
      const shouldInterruptHere =
        (options.interruptAfterStep !== undefined && step === options.interruptAfterStep) ||
        (options.interruptOnFileIndex !== undefined && fileNum === options.interruptOnFileIndex);
      if (
        (options.interruptAfterStep !== undefined && step === options.interruptAfterStep && !options.interruptAt) ||
        (shouldInterruptHere && options.interruptAt === 'before_replace')
      ) {
        throw new Error(`Simulated setup interruption at step ${step} (before_replace)`);
      }

      fs.mkdirSync(path.dirname(check.absPath), { recursive: true });
      const tmp = `${check.absPath}.hsm-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const writeMode = mode ?? edit.mode;
      fs.writeFileSync(tmp, edit.intendedBytes, writeMode !== undefined ? { mode: writeMode } : undefined);

      const liveCheck = checkContainedWorkspacePath(workspaceDir, relPosix, 'file');
      let recheckSha: string | null = null;
      if (!liveCheck.ok) {
        fs.rmSync(tmp, { force: true });
        writeOwnedEntries(workspaceDir, prevEntries, options.privateStateRoot);
        if (newInverseId && (!priorOwned || priorOwned.inverseId !== newInverseId)) {
          removePrivateInversePatch(workspaceDir, newInverseId, options.privateStateRoot);
        }
        conflicts.push({ relativePath: relPosix, reason: liveCheck.reason });
        continue;
      }
      if (liveCheck.exists) {
        const recheckSnap = readCurrentFileSnapshot(liveCheck.absPath);
        if ('error' in recheckSnap) {
          fs.rmSync(tmp, { force: true });
          writeOwnedEntries(workspaceDir, prevEntries, options.privateStateRoot);
          if (newInverseId && (!priorOwned || priorOwned.inverseId !== newInverseId)) {
            removePrivateInversePatch(workspaceDir, newInverseId, options.privateStateRoot);
          }
          conflicts.push({ relativePath: relPosix, reason: recheckSnap.error });
          continue;
        }
        recheckSha = recheckSnap.sha256;
      }
      if (recheckSha !== currentSha) {
        fs.rmSync(tmp, { force: true });
        writeOwnedEntries(workspaceDir, prevEntries, options.privateStateRoot);
        if (newInverseId && (!priorOwned || priorOwned.inverseId !== newInverseId)) {
          removePrivateInversePatch(workspaceDir, newInverseId, options.privateStateRoot);
        }
        conflicts.push({ relativePath: relPosix, reason: 'file changed concurrently immediately before replace' });
        continue;
      }

      fs.renameSync(tmp, liveCheck.absPath);

      if (shouldInterruptHere && options.interruptAt === 'after_replace') {
        throw new Error(`Simulated setup interruption at step ${step} (after_replace)`);
      }

      pendingEntry.status = 'committed';
      pendingEntry.updatedAt = new Date().toISOString();
      writeOwnedEntries(workspaceDir, nextEntries, options.privateStateRoot);
      existing.length = 0;
      existing.push(...nextEntries);

      if (shouldInterruptHere && options.interruptAt === 'before_inverse_dispose') {
        throw new Error(`Simulated setup interruption at step ${step} (before_inverse_dispose)`);
      }

      if (oldInverseToDispose) {
        removePrivateInversePatch(workspaceDir, oldInverseToDispose, options.privateStateRoot);
      }
      applied.push(pendingEntry);
    }

    return { applied, conflicts };
  });
}

export function applyTransactionalRemove(
  workspaceDir: string,
  options: { privateStateRoot?: string; interruptAt?: 'before_inverse_dispose' } = {}
): TransactionalRemoveResult {
  return withInstallLock(workspaceDir, options.privateStateRoot, () => {
    const restored: string[] = [];
    const removed: string[] = [];
    const pending: string[] = [];
    const conflicts: Array<{ relativePath: string; reason: string }> = [];
    const errors: Array<{ relativePath: string; reason: string }> = [];

    let entries: OwnedEntry[];
    try {
      entries = readOwnedEntries(workspaceDir, options.privateStateRoot);
    } catch (err) {
      const msg = err instanceof OwnedStateError ? `[${err.code}] ${err.message}` : (err instanceof Error ? err.message : String(err));
      errors.push({ relativePath: 'owned-entries.json', reason: msg });
      return { restored, removed, pending, conflicts, errors };
    }

    const remaining: OwnedEntry[] = [];

    for (const entry of entries) {
      const check = checkContainedWorkspacePath(workspaceDir, entry.relativePath, 'file');
      if (!check.ok) {
        conflicts.push({ relativePath: entry.relativePath, reason: check.reason });
        remaining.push(entry);
        continue;
      }
      if (!check.exists) {
        if (entry.inverseId) removePrivateInversePatch(workspaceDir, entry.inverseId, options.privateStateRoot);
        if (entry.createdByInstall) {
          pruneOwnedEmptyParents(workspaceDir, entry.relativePath);
        }
        continue;
      }
      const stat = fs.lstatSync(check.absPath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
        conflicts.push({ relativePath: entry.relativePath, reason: 'target is no longer a regular single-link file' });
        remaining.push(entry);
        continue;
      }
      const liveBytes = fs.readFileSync(check.absPath);
      const liveSha = computeBytesSha256(liveBytes);

      if (entry.preimageSha256 !== null && liveSha === entry.preimageSha256) {
        if (entry.status === 'pending' || entry.status === 'removing') {
          if (entry.inverseId) removePrivateInversePatch(workspaceDir, entry.inverseId, options.privateStateRoot);
          continue;
        }
      }

      if (liveSha === entry.postimageSha256) {
        if (entry.createdByInstall) {
          entry.status = 'removing';
          entry.updatedAt = new Date().toISOString();
          writeOwnedEntries(workspaceDir, [...remaining, entry, ...entries.slice(entries.indexOf(entry) + 1)], options.privateStateRoot);
          fs.rmSync(check.absPath, { force: true });
          pruneOwnedEmptyParents(workspaceDir, entry.relativePath);
          if (options.interruptAt === 'before_inverse_dispose') {
            throw new Error('Simulated remove interruption (before_inverse_dispose)');
          }
          if (entry.inverseId) removePrivateInversePatch(workspaceDir, entry.inverseId, options.privateStateRoot);
          removed.push(entry.relativePath);
        } else if (entry.inverseId) {
          let restoredBytes: Buffer;
          try {
            const patch = readPrivateInversePatch(
              workspaceDir,
              entry.inverseId,
              entry.inverseSha256,
              options.privateStateRoot
            );
            restoredBytes = applyInversePatch(liveBytes, patch);
          } catch (err) {
            conflicts.push({
              relativePath: entry.relativePath,
              reason: err instanceof Error ? err.message : 'missing or corrupt private inverse patch'
            });
            remaining.push(entry);
            continue;
          }
          entry.status = 'removing';
          entry.updatedAt = new Date().toISOString();
          writeOwnedEntries(workspaceDir, [...remaining, entry, ...entries.slice(entries.indexOf(entry) + 1)], options.privateStateRoot);

          const tmp = `${check.absPath}.hsm-rm-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          fs.writeFileSync(tmp, restoredBytes, entry.mode !== undefined ? { mode: entry.mode } : undefined);
          const recheck = readCurrentFileSnapshot(check.absPath);
          if ('error' in recheck || recheck.sha256 !== entry.postimageSha256) {
            fs.rmSync(tmp, { force: true });
            entry.status = 'committed';
            conflicts.push({
              relativePath: entry.relativePath,
              reason: 'file changed concurrently during uninstall; user edits preserved'
            });
            remaining.push(entry);
            continue;
          }
          fs.renameSync(tmp, check.absPath);
          if (options.interruptAt === 'before_inverse_dispose') {
            throw new Error('Simulated remove interruption (before_inverse_dispose)');
          }
          removePrivateInversePatch(workspaceDir, entry.inverseId, options.privateStateRoot);
          restored.push(entry.relativePath);
        } else {
          conflicts.push({ relativePath: entry.relativePath, reason: 'missing private inverse patch reference' });
          remaining.push(entry);
        }
        continue;
      }

      conflicts.push({
        relativePath: entry.relativePath,
        reason: 'file modified after install; user edits preserved (manual review required)'
      });
      if (entry.status === 'pending') pending.push(entry.relativePath);
      remaining.push(entry);
    }

    writeOwnedEntries(workspaceDir, remaining, options.privateStateRoot);
    return { restored, removed, pending, conflicts, errors };
  });
}

// --- Core Warm Lifecycle Engine ---

export class RelayLifecycleEngine {
  private readonly bindings = new Map<string, SessionBinding>();
  private readonly rejections = new Map<string, StoredRejectionReceipt>();
  private readonly seenEvents = new Set<string>();
  private readonly failureCounts = new Map<string, number>();
  private readonly deliveredCompactionKeys = new Set<string>();
  private readonly snapshots = new Map<string, CompactionSnapshot>();
  private readonly ledgerProvider?: (workspaceDir: string) => TaskLedger;
  private readonly reservationCheck?: (binding: SessionBinding, ev: RelayEventInput) => ReserveWriteCheck;
  private readonly trustedTokens = new Map<string, string>();
  private readonly overrideTokens = new Map<string, string>();
  private readonly privateStateRoot?: string;
  private readonly persistRejectionsEnabled: boolean;
  private readonly traceWriter?: (root: string, ev: PersistedTaskTraceEvent) => void;
  private readonly claimsStores = new Map<string, RelayClaimsStore>();

  constructor(options: {
    ledgerProvider?: (workspaceDir: string) => TaskLedger;
    reservationCheck?: (binding: SessionBinding, ev: RelayEventInput) => ReserveWriteCheck;
    privateStateRoot?: string;
    persistRejections?: boolean;
    traceWriter?: (root: string, ev: PersistedTaskTraceEvent) => void;
  } = {}) {
    this.ledgerProvider = options.ledgerProvider;
    this.reservationCheck = options.reservationCheck;
    this.privateStateRoot = options.privateStateRoot;
    this.persistRejectionsEnabled = options.persistRejections === true;
    this.traceWriter = options.traceWriter;
  }

  private rejectionStorePath(workspaceDir: string): string {
    const wsHash = createHash('sha256').update(normRootKey(workspaceDir)).digest('hex').slice(0, 24);
    return path.join(resolvePrivateStateRoot(this.privateStateRoot, workspaceDir), 'rejections', `${wsHash}.json`);
  }

  private persistRejections(workspaceDir: string): void {
    if (!this.persistRejectionsEnabled) return;
    const rootKey = normRootKey(workspaceDir);
    const filePath = this.rejectionStorePath(workspaceDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const scoped: Record<string, StoredRejectionReceipt> = {};
    for (const [k, v] of this.rejections) {
      if (v.canonicalRoot === rootKey) scoped[k] = v;
    }
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ schemaVersion: 1, rejections: scoped }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(filePath, 0o600); } catch {}
    }
  }

  public hydrateState(workspaceDir: string): { rejectionsLoaded: number; snapshotsLoaded: number } {
    const rootKey = normRootKey(workspaceDir);
    let rejectionsLoaded = 0;
    let snapshotsLoaded = 0;
    try {
      const rejPath = this.rejectionStorePath(workspaceDir);
      const stat = fs.lstatSync(rejPath, { throwIfNoEntry: false });
      if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) {
        const parsed = JSON.parse(decodeStrictUtf8(fs.readFileSync(rejPath))) as { rejections?: Record<string, StoredRejectionReceipt> };
        if (parsed?.rejections && typeof parsed.rejections === 'object') {
          for (const [k, v] of Object.entries(parsed.rejections)) {
            if (v && v.canonicalRoot === rootKey && typeof v.executionDigest === 'string' && typeof v.expiresAtMs === 'number') {
              this.rejections.set(k, v);
              rejectionsLoaded += 1;
            }
          }
        }
      }
    } catch {
      // Fail closed on corrupt rejection cache; leave map unchanged
    }
    try {
      const snapPath = this.snapshotStorePath(workspaceDir);
      const stat = fs.lstatSync(snapPath, { throwIfNoEntry: false });
      if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) {
        const parsed = JSON.parse(decodeStrictUtf8(fs.readFileSync(snapPath))) as Record<string, CompactionSnapshot>;
        for (const [k, snap] of Object.entries(parsed ?? {})) {
          if (snap && snap.canonicalRoot === rootKey) {
            const { stateDigest, flushedAt: _f, reconcileRequired: _r, ...canonical } = snap;
            if (computeSnapshotDigest(canonical) === stateDigest) {
              this.snapshots.set(k, snap);
              snapshotsLoaded += 1;
            }
          }
        }
      }
    } catch {
      // Corrupt snapshot handled lazily in loadVerifiedSnapshot
    }
    return { rejectionsLoaded, snapshotsLoaded };
  }

  private emitTrace(
    workspaceDir: string,
    input: {
      taskId: string;
      revision: number;
      actor: string;
      parentActor?: string;
      action: string;
      outcome: PersistedTaskTraceEvent['outcome'];
      eventId?: string;
      host?: string;
      surface?: string;
      provenance?: 'observed' | 'reported' | 'inferred' | 'replayed';
      sourceDigests?: Record<string, string>;
      coverage?: 'complete' | 'partial' | 'advisory_only' | 'unavailable';
    }
  ): void {
    if (!this.traceWriter || !input.taskId) return;
    try {
      const receipt = buildProofReceipt({
        taskId: input.taskId,
        revision: input.revision,
        actor: input.actor,
        ...(input.parentActor ? { parentActor: input.parentActor } : {}),
        host: input.host ?? 'codex',
        surface: input.surface ?? 'codex-local',
        provenance: input.provenance ?? 'observed',
        eventIds: input.eventId ? [input.eventId] : [],
        sourceDigests: input.sourceDigests ?? {},
        terminalStatus: input.outcome === 'pass' || input.outcome === 'fail' || input.outcome === 'blocked' || input.outcome === 'deferred'
          ? input.outcome
          : 'unknown',
        coverage: input.coverage ?? 'complete',
        estimated: { capsuleTokens: 0, coldReadTokensAvoided: 0 }
      });
      this.traceWriter(workspaceDir, {
        schemaVersion: 1,
        taskId: input.taskId,
        revision: input.revision,
        actor: input.actor,
        parentActor: input.parentActor ?? null,
        action: input.action,
        outcome: input.outcome,
        at: new Date().toISOString(),
        ...(input.eventId ? { eventId: input.eventId } : {}),
        proofReceipt: receipt
      });
    } catch {
      // Trace persistence is best-effort and must never break safety checks
    }
  }

  /**
   * Library-only helper (not automatically invoked by MCP or CLI lifecycle hooks).
   * Performs a real TaskLedger checkpoint with genuine TASK_COMMIT_UNCERTAIN reconciliation
   * by rereading tasks.json rather than toggling a synthetic flag.
   */
  public recordObservedCheckpoint(
    workspaceDir: string,
    binding: SessionBinding,
    update: {
      taskId: string;
      summary?: string;
      nextAction?: string;
      openIssues?: string[];
      checks?: string[];
    }
  ): { status: 'committed' | 'reconciled_uncertain' | 'unavailable'; revision?: number; owner?: string; reason?: string } {
    if (!this.ledgerProvider) {
      return { status: 'unavailable', reason: 'no ledgerProvider configured' };
    }
    const ledger = this.ledgerProvider(workspaceDir);
    const storedCred = binding.sessionId
      ? readSessionCredential(workspaceDir, update.taskId, binding.sessionId)
      : null;
    const leaseBinding = ledger.inspectLeaseBinding(update.taskId);
    let current: TaskRecord;
    try {
      current = ledger.get(update.taskId);
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }
    if (leaseBinding.bindingMode === 'session' && leaseBinding.mismatchesLedger) {
      return {
        status: 'unavailable',
        reason: 'OWNERSHIP_CONFLICT: task lease coordinator state does not match tasks.json'
      };
    }
    const expectedRevision = binding.expectedRevision ?? storedCred?.revision;
    const leaseGeneration = binding.leaseGeneration ?? storedCred?.leaseGeneration;
    const leaseToken = binding.leaseToken ?? storedCred?.leaseToken;
    if (leaseBinding.bindingMode === 'session') {
      if (expectedRevision === undefined || leaseGeneration === undefined || !leaseToken) {
        return {
          status: 'unavailable',
          reason: 'SESSION_OWNERSHIP_REQUIRED: binding lacks matching session revision/generation/leaseToken; refusing to adopt newer ownership.'
        };
      }
    } else if (binding.leaseToken !== undefined || (binding.sessionId && storedCred)) {
      if (expectedRevision === undefined || leaseGeneration === undefined) {
        return {
          status: 'unavailable',
          reason: 'SESSION_OWNERSHIP_REQUIRED: incomplete session ownership parameters.'
        };
      }
    }
    try {
      const updated = ledger.checkpoint({
        taskId: current.id,
        agentId: binding.actor,
        expectedRevision: expectedRevision ?? current.revision,
        leaseGeneration: leaseGeneration ?? current.leaseGeneration,
        ...(leaseBinding.bindingMode === 'session' && binding.sessionId ? { sessionId: binding.sessionId } : {}),
        ...(leaseToken ? { leaseToken } : {}),
        ...(update.summary !== undefined ? { summary: update.summary } : {}),
        ...(update.nextAction !== undefined ? { nextAction: update.nextAction } : {}),
        ...(update.openIssues !== undefined ? { openIssues: update.openIssues } : {}),
        ...(update.checks !== undefined ? { checks: update.checks } : {})
      });
      if (storedCred) {
        if (updated.state === 'reported_complete') {
          deleteSessionCredential(workspaceDir, updated.id, binding.sessionId);
        } else {
          saveSessionCredential(workspaceDir, {
            ...storedCred,
            revision: updated.revision,
            leaseGeneration: updated.leaseGeneration,
            updatedAt: updated.updatedAt
          });
        }
      }
      this.emitTrace(workspaceDir, {
        taskId: updated.id,
        revision: updated.revision,
        actor: binding.actor,
        parentActor: binding.parentActor,
        action: 'checkpoint:observed',
        outcome: 'observed',
        sourceDigests: Object.fromEntries(updated.sourceRefs.map((s) => [s.path, s.sha256]))
      });
      return { status: 'committed', revision: updated.revision, owner: updated.owner };
    } catch (err) {
      if (err instanceof TaskError && err.code === 'TASK_COMMIT_UNCERTAIN') {
        try {
          const fresh = ledger.get(update.taskId);
          this.emitTrace(workspaceDir, {
            taskId: fresh.id,
            revision: fresh.revision,
            actor: binding.actor,
            parentActor: binding.parentActor,
            action: 'checkpoint:reconcile_uncertain',
            outcome: 'deferred',
            coverage: 'partial'
          });
          return {
            status: 'reconciled_uncertain',
            revision: fresh.revision,
            owner: fresh.owner,
            reason: `Reconciled TASK_COMMIT_UNCERTAIN from tasks.json (r${fresh.revision} gen:${fresh.leaseGeneration} owner:${fresh.owner ?? 'none'})`
          };
        } catch (readErr) {
          return { status: 'unavailable', reason: readErr instanceof Error ? readErr.message : String(readErr) };
        }
      }
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private checkOptInClaimsFence(binding: SessionBinding, ev: RelayEventInput): ReserveWriteCheck {
    if (!isExperimentalWriteFencingEnabled() || !binding.missionId || !ev.paths || ev.paths.length === 0) {
      return { allowed: true };
    }
    try {
      const storeKey = `${normRootKey(binding.workspaceDir)}\0${binding.missionId}`;
      let store = this.claimsStores.get(storeKey);
      if (!store) {
        const enrolled = enrollVerifiedMission(binding.workspaceDir, binding.missionId, [binding.actor], this.privateStateRoot);
        if (!enrolled) return { allowed: true };
        store = new RelayClaimsStore(enrolled.membership);
        this.claimsStores.set(storeKey, store);
      }
      const acq = store.acquire({
        paths: ev.paths,
        owner: binding.actor,
        worktreeRoot: binding.workspaceDir,
        ...(ev.preimageSha256ByPath ? { baseSha256ByPath: ev.preimageSha256ByPath } : {})
      });
      if (acq.status === 'acquired' || acq.status === 'acquired_over_budget') {
        return { allowed: true };
      }
      return {
        allowed: false,
        reason: acq.reason,
        receiptId: acq.holderGeneration !== undefined ? `rcpt_fence_g${acq.holderGeneration}` : 'rcpt_fence'
      };
    } catch (err) {
      return { allowed: false, reason: `Write fence unavailable: ${err instanceof Error ? err.message : String(err)}`, receiptId: 'rcpt_fence_err' };
    }
  }

  private snapshotStorePath(workspaceDir: string): string {
    const wsHash = createHash('sha256').update(normRootKey(workspaceDir)).digest('hex').slice(0, 24);
    return path.join(resolvePrivateStateRoot(this.privateStateRoot, workspaceDir), 'compaction', `${wsHash}.json`);
  }

  private persistSnapshot(workspaceDir: string, snap: CompactionSnapshot): void {
    const filePath = this.snapshotStorePath(workspaceDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    let store: Record<string, CompactionSnapshot> = {};
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(decodeStrictUtf8(fs.readFileSync(filePath))) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          store = parsed as Record<string, CompactionSnapshot>;
        }
      } catch {
        store = {};
      }
    }
    store[`${snap.canonicalRoot}\0${snap.taskId}`] = snap;
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(filePath, 0o600); } catch {}
    }
  }

  private loadVerifiedSnapshot(workspaceDir: string, taskId: string): { status: 'missing' } | { status: 'corrupt'; reason: string } | { status: 'ok'; snapshot: CompactionSnapshot } {
    const rootKey = normRootKey(workspaceDir);
    const mapKey = `${rootKey}\0${taskId}`;
    let snap = this.snapshots.get(mapKey);
    if (!snap) {
      const filePath = this.snapshotStorePath(workspaceDir);
      const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (!stat) return { status: 'missing' };
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        return { status: 'corrupt', reason: 'compaction snapshot store is not a regular single-link file' };
      }
      try {
        const parsed = JSON.parse(decodeStrictUtf8(fs.readFileSync(filePath))) as Record<string, CompactionSnapshot>;
        const candidate = parsed?.[mapKey];
        if (!candidate) return { status: 'missing' };
        snap = candidate;
      } catch (err) {
        return { status: 'corrupt', reason: `compaction snapshot JSON corrupt: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    const { stateDigest, flushedAt: _flushedAt, reconcileRequired: _reconcileRequired, ...canonical } = snap;
    const expected = computeSnapshotDigest(canonical);
    if (expected !== stateDigest) {
      return { status: 'corrupt', reason: 'compaction snapshot stateDigest mismatch' };
    }
    this.snapshots.set(mapKey, snap);
    return { status: 'ok', snapshot: snap };
  }

  public bindSession(binding: SessionBinding): void {
    const normalized: SessionBinding = {
      ...binding,
      canonicalRoot: normRootKey(binding.workspaceDir)
    };
    this.bindings.set(binding.sessionId, normalized);
    if (binding.trust !== 'untrusted' && binding.channelToken) {
      this.trustedTokens.set(binding.sessionId, binding.channelToken);
    }
    if (binding.overrideToken) {
      this.overrideTokens.set(binding.sessionId, binding.overrideToken);
    }
  }

  public unbindSession(sessionId: string): void {
    this.bindings.delete(sessionId);
    this.trustedTokens.delete(sessionId);
    this.overrideTokens.delete(sessionId);
  }

  public getSnapshot(taskId: string, workspaceDir?: string): CompactionSnapshot | undefined {
    if (workspaceDir) {
      const loaded = this.loadVerifiedSnapshot(workspaceDir, taskId);
      return loaded.status === 'ok' ? loaded.snapshot : undefined;
    }
    for (const [k, v] of this.snapshots) {
      if (k.endsWith(`\0${taskId}`)) return v;
    }
    return undefined;
  }

  public getRejectionCount(): number {
    return this.rejections.size;
  }

  private isAuthenticatedTrusted(binding: SessionBinding, providedChannelToken?: string): boolean {
    if (binding.trust === 'untrusted') return false;
    const expected = this.trustedTokens.get(binding.sessionId);
    return constantTimeTokenMatch(expected, providedChannelToken);
  }

  private isAuthorizedOverride(binding: SessionBinding, providedChannelToken?: string, providedOverrideToken?: string): boolean {
    const expectedOverride = this.overrideTokens.get(binding.sessionId);
    if (expectedOverride) {
      return constantTimeTokenMatch(expectedOverride, providedOverrideToken);
    }
    return this.isAuthenticatedTrusted(binding, providedChannelToken);
  }

  private rejectionScopeKey(canonicalRoot: string, taskId: string, taskRevision: number, digest: string): string {
    return `${canonicalRoot}\0${taskId}\0${taskRevision}\0${digest}`;
  }

  private resolveCurrentTaskRevision(binding: SessionBinding): { taskId: string; taskRevision: number } {
    const taskId = binding.taskId ?? '';
    if (!taskId) return { taskId: '', taskRevision: 0 };
    if (this.ledgerProvider) {
      try {
        const live = this.ledgerProvider(binding.workspaceDir).get(taskId);
        return { taskId, taskRevision: live.revision };
      } catch {
        // Fallback to binding revision if ledger unavailable
      }
    }
    return { taskId, taskRevision: binding.taskRevision ?? 1 };
  }

  private hasCompleteRejectionEvidence(ev: RelayEventInput, paths: Array<{ path: string; sha256: string }>): boolean {
    if (paths.length === 0) return false;
    if (paths.some((p) => !SHA256_HEX_RE.test(p.sha256))) return false;
    const post = ev.candidatePostimageByPath ?? {};
    const postEntries = Object.entries(post);
    if (postEntries.length === 0) return false;
    if (postEntries.some(([, sha]) => !SHA256_HEX_RE.test(sha))) return false;
    const hasRunner = Array.isArray(ev.runnerArgv) && ev.runnerArgv.length > 0;
    const hasCheck = Boolean(ev.checkId && ev.checkId.trim());
    return hasRunner || hasCheck;
  }

  private pruneExpiredRejections(nowMs: number): void {
    for (const [k, r] of this.rejections) {
      if (r.expiresAtMs <= nowMs) {
        this.rejections.delete(k);
        this.failureCounts.delete(k);
      }
    }
  }

  /**
   * Warm in-process event handler.
   * Idle fast-path returns `{ kind: 'silent' }` immediately with zero I/O or tokens.
   */
  public handleEvent(ev: RelayEventInput, options: HandleEventOptions = {}): Outcome {
    // 1. ZERO-TAX IDLE GATE
    const binding = this.bindings.get(ev.sessionId);
    if (!binding) return { kind: 'silent' };
    if (ev.kind === 'prompt' && !binding.taskId) return { kind: 'silent' };
    if ((ev.kind === 'before' || ev.kind === 'after') && !['shell', 'edit', 'write'].includes(ev.toolClass ?? 'other')) {
      return { kind: 'silent' };
    }

    // Per-event authentication against non-model-visible channel secret!
    // Untrusted callers MUST NOT poison seenEvents, hydrate/persist rejections,
    // trigger stale-preimage/reservation denials, overwrite compaction snapshots,
    // or emit provenance:"observed" traces.
    const trusted = this.isAuthenticatedTrusted(binding, options.channelToken);
    if (!trusted) {
      return { kind: 'silent' };
    }

    const nowMs = options.nowMs ?? Date.now();
    this.pruneExpiredRejections(nowMs);

    const dedupeKey = `${ev.sessionId}\0${ev.eventId}`;
    if (this.seenEvents.has(dedupeKey)) return { kind: 'silent' };
    this.seenEvents.add(dedupeKey);
    if (this.seenEvents.size > 4096) {
      const oldest = this.seenEvents.values().next().value;
      if (oldest) this.seenEvents.delete(oldest);
    }

    const { taskId, taskRevision } = this.resolveCurrentTaskRevision(binding);
    if (this.persistRejectionsEnabled) {
      this.hydrateState(binding.workspaceDir);
    }

    // Derive missing preimage/postimage hashes locally for contained workspace paths when absent.
    const derivePaths = (rawPaths: string[] | undefined, suppliedPre: Record<string, string> | undefined) =>
      (rawPaths ?? []).map((p) => {
        const norm = p.replace(/\\/g, '/');
        const supplied = suppliedPre?.[p] ?? suppliedPre?.[norm];
        const sha256 = supplied && SHA256_HEX_RE.test(supplied)
          ? supplied
          : (readLocalFileSha256(binding.workspaceDir, norm) ?? 'unknown');
        return { path: norm, sha256 };
      });

    // 2. Capture completed check outcomes (`after`) — including immediate pass invalidation!
    if (ev.kind === 'after') {
      if (ev.resultKind === 'pass' && trusted) {
        const paths = derivePaths(ev.paths, ev.preimageSha256ByPath);
        const exactDigest = computeExecutionQuarantineDigest({
          paths,
          postimageHashes: ev.candidatePostimageByPath,
          runnerArgv: ev.runnerArgv,
          cwd: ev.cwd ?? binding.canonicalRoot,
          runtimeInputs: ev.runtimeInputs,
          checkId: ev.checkId
        });
        const exactKey = this.rejectionScopeKey(binding.canonicalRoot, taskId, taskRevision, exactDigest);
        this.rejections.delete(exactKey);
        this.failureCounts.delete(exactKey);
        // Also invalidate any prior rejection for the same (workspace, task, revision, checkId, paths).
        const sortedPassPaths = paths.map((p) => p.path).sort().join('\0');
        for (const [k, r] of this.rejections) {
          if (r.canonicalRoot !== binding.canonicalRoot || r.taskId !== taskId || r.taskRevision !== taskRevision) continue;
          const sameCheck = ev.checkId && r.checkId === ev.checkId;
          const samePaths = sortedPassPaths.length > 0 && [...r.paths].sort().join('\0') === sortedPassPaths;
          if (sameCheck || samePaths) {
            this.rejections.delete(k);
            this.failureCounts.delete(k);
          }
        }
        this.persistRejections(binding.workspaceDir);
        this.emitTrace(binding.workspaceDir, {
          taskId,
          revision: taskRevision,
          actor: binding.actor,
          parentActor: binding.parentActor,
          action: 'after:check',
          outcome: 'pass',
          eventId: ev.eventId,
          sourceDigests: Object.fromEntries(paths.map((p) => [p.path, p.sha256]))
        });
        if (fs.existsSync(path.join(binding.workspaceDir, '.hypersabmemory'))) {
          recordSessionSnapshot(binding.workspaceDir, {
            source: 'lifecycle',
            cleanExit: false,
            agentId: binding.actor,
            taskId,
            taskRevision,
            modifiedFiles: paths.map((p) => p.path),
            verificationResults: [ev.checkId ? `${ev.checkId}: pass` : 'lifecycle check: pass'],
            lastEvent: { kind: ev.kind, actor: binding.actor, outcome: 'pass', at: new Date(nowMs).toISOString() }
          });
        }
        return { kind: 'silent' };
      }

      if (ev.resultKind !== 'fail') return { kind: 'silent' };
      const paths = derivePaths(ev.paths, ev.preimageSha256ByPath);
      const completeEvidence = this.hasCompleteRejectionEvidence(ev, paths);
      const preimageMap: Record<string, string> = {};
      for (const p of paths) preimageMap[p.path] = p.sha256;

      const digest = computeExecutionQuarantineDigest({
        paths,
        postimageHashes: ev.candidatePostimageByPath,
        runnerArgv: ev.runnerArgv,
        cwd: ev.cwd ?? binding.canonicalRoot,
        runtimeInputs: ev.runtimeInputs,
        checkId: ev.checkId
      });
      const scopeKey = this.rejectionScopeKey(binding.canonicalRoot, taskId, taskRevision, digest);
      const count = (this.failureCounts.get(scopeKey) ?? 0) + 1;
      this.failureCounts.set(scopeKey, count);

      // Incomplete single failures remain advisory; enforcement requires trusted channel AND complete evidence!
      const basis: StoredRejectionReceipt['basis'] = (!trusted || !completeEvidence || !taskId)
        ? 'advisory'
        : count >= 2
          ? 'repeated_deterministic'
          : 'verified_runtime';

      const receipt: StoredRejectionReceipt = {
        receiptId: `rcpt_${digest.slice(0, 16)}`,
        executionDigest: digest,
        canonicalRoot: binding.canonicalRoot,
        taskId,
        taskRevision,
        diagnosticCode: redactDiagnosticCode(ev.diagnosticCode),
        ...(ev.failingTestId ? { failingTestId: redactDiagnosticCode(ev.failingTestId) } : {}),
        paths: paths.map((p) => p.path),
        preimageHashes: preimageMap,
        postimageHashes: { ...(ev.candidatePostimageByPath ?? {}) },
        ...(ev.checkId ? { checkId: ev.checkId } : {}),
        recordedAt: new Date(nowMs).toISOString(),
        expiresAtMs: nowMs + (options.rejectionTtlMs ?? DEFAULT_REJECTION_TTL_MS),
        basis
      };
      this.rejections.set(scopeKey, receipt);
      this.persistRejections(binding.workspaceDir);
      this.emitTrace(binding.workspaceDir, {
        taskId,
        revision: taskRevision,
        actor: binding.actor,
        parentActor: binding.parentActor,
        action: 'after:check',
        outcome: 'fail',
        eventId: ev.eventId,
        provenance: completeEvidence && trusted ? 'observed' : 'reported',
        sourceDigests: preimageMap,
        coverage: completeEvidence && trusted ? 'complete' : 'advisory_only'
      });
      return { kind: 'silent' };
    }

    // 3. Preflight quarantine & reservation interception (`before`).
    if (ev.kind === 'before') {
      if (ev.overrideApproved === true && this.isAuthorizedOverride(binding, options.channelToken, options.overrideToken)) {
        return { kind: 'silent' };
      }

      if (ev.toolClass === 'edit' || ev.toolClass === 'write') {
        const res = this.reservationCheck
          ? this.reservationCheck(binding, ev)
          : this.checkOptInClaimsFence(binding, ev);
        if (!res.allowed) {
          this.emitTrace(binding.workspaceDir, {
            taskId,
            revision: taskRevision,
            actor: binding.actor,
            parentActor: binding.parentActor,
            action: 'before:reservation_deny',
            outcome: 'blocked',
            eventId: ev.eventId
          });
          return {
            kind: 'deny',
            reason: res.reason ?? 'Target path is reserved by another collaborating agent.',
            receiptId: res.receiptId ?? 'rcpt_reserved'
          };
        }
      }

      if ((ev.toolClass === 'edit' || ev.toolClass === 'write') && ev.preimageSha256ByPath) {
        for (const [relPath, expectedHash] of Object.entries(ev.preimageSha256ByPath)) {
          if (!SHA256_HEX_RE.test(expectedHash)) continue;
          const inspected = inspectTaskSources(binding.workspaceDir, [{ path: relPath, sha256: expectedHash }])[0];
          if (inspected && inspected.status === 'modified') {
            return {
              kind: 'deny',
              reason: `Stale preimage on ${relPath} (expected ${expectedHash.slice(0, 8)}, live ${inspected.currentSha256?.slice(0, 8) ?? 'changed'}); rebind before editing.`,
              receiptId: `rcpt_stale_${expectedHash.slice(0, 12)}`
            };
          }
        }
      }

      // Scoped exact replay denial: MUST match (canonicalRoot, taskId, taskRevision, executionDigest)
      // AND trusted/complete basis AND unexpired TTL! Never leaks across tasks or untrusted bindings!
      if (
        taskId &&
        ev.paths && ev.paths.length > 0 &&
        ev.candidatePostimageByPath && Object.keys(ev.candidatePostimageByPath).length > 0
      ) {
        const paths = derivePaths(ev.paths, ev.preimageSha256ByPath);
        const digest = computeExecutionQuarantineDigest({
          paths,
          postimageHashes: ev.candidatePostimageByPath,
          runnerArgv: ev.runnerArgv,
          cwd: ev.cwd ?? binding.canonicalRoot,
          runtimeInputs: ev.runtimeInputs,
          checkId: ev.checkId
        });
        const scopeKey = this.rejectionScopeKey(binding.canonicalRoot, taskId, taskRevision, digest);
        const hit = this.rejections.get(scopeKey);
        if (hit && hit.basis !== 'advisory' && hit.expiresAtMs > nowMs && hit.taskId === taskId && hit.taskRevision === taskRevision) {
          this.emitTrace(binding.workspaceDir, {
            taskId,
            revision: taskRevision,
            actor: binding.actor,
            parentActor: binding.parentActor,
            action: 'before:quarantine_deny',
            outcome: 'blocked',
            eventId: ev.eventId,
            sourceDigests: hit.preimageHashes
          });
          return {
            kind: 'deny',
            reason: `Exact replay of rejected candidate (${hit.diagnosticCode}) denied; change approach or pass authorized override.`,
            receiptId: hit.receiptId
          };
        }
      }
      return { kind: 'silent' };
    }

    // 4. Compaction snapshot flush (`compact`) — persisted to private local state!
    if (ev.kind === 'compact') {
      if (!binding.taskId) return { kind: 'silent' };
      const recoveryMode = options.recoveryMode ?? 'synchronous';
      let task: TaskRecord | undefined;
      if (this.ledgerProvider) {
        try {
          task = this.ledgerProvider(binding.workspaceDir).get(binding.taskId);
        } catch {
          return { kind: 'silent' };
        }
      }
      const revision = task?.revision ?? options.expectedLedgerRevision ?? binding.taskRevision ?? 1;
      const generation = task?.leaseGeneration ?? 1;
      const priorSnap = this.loadVerifiedSnapshot(binding.workspaceDir, binding.taskId);
      const prevEpoch = priorSnap.status === 'ok' ? priorSnap.snapshot.compactionEpoch : 0;
      const prevSeq = priorSnap.status === 'ok' ? priorSnap.snapshot.lastEventSeq : 0;
      const sourcePins = (task?.sourceRefs ?? []).map((s) => ({ path: s.path, sha256: s.sha256 })).sort((a, b) => a.path.localeCompare(b.path));
      const scopedRejections = [...this.rejections.values()].filter(
        (r) => r.canonicalRoot === binding.canonicalRoot && r.taskId === binding.taskId && r.taskRevision === revision && r.expiresAtMs > nowMs
      );
      const activeRejectionIds = scopedRejections.filter((r) => r.basis !== 'advisory').map((r) => r.receiptId).sort();
      const canonical = {
        schemaVersion: 2 as const,
        canonicalRoot: binding.canonicalRoot,
        taskId: binding.taskId,
        actor: binding.actor,
        revision,
        generation,
        compactionEpoch: ev.compactionEpoch ?? (prevEpoch + 1),
        lastEventSeq: ev.seq ?? (prevSeq + 1),
        sourcePins,
        activeRejectionIds,
        ...(task?.openIssues?.[0] ? { unresolvedIssue: task.openIssues[0] } : {}),
        checkReceiptIds: scopedRejections.map((r) => r.receiptId).sort(),
        ...(task && projectTask(task).active.nextAction ? { nextValidAction: projectTask(task).active.nextAction } : {}),
        recoveryMode
      };
      const stateDigest = computeSnapshotDigest(canonical);
      const snap: CompactionSnapshot = {
        ...canonical,
        stateDigest,
        flushedAt: new Date(nowMs).toISOString(),
        ...(options.reconcileUncertain ? { reconcileRequired: true } : {})
      };
      this.snapshots.set(`${binding.canonicalRoot}\0${binding.taskId}`, snap);
      this.persistSnapshot(binding.workspaceDir, snap);
      this.emitTrace(binding.workspaceDir, {
        taskId: binding.taskId,
        revision,
        actor: binding.actor,
        parentActor: binding.parentActor,
        action: 'compact:snapshot',
        outcome: 'observed',
        eventId: ev.eventId,
        sourceDigests: Object.fromEntries(sourcePins.map((p) => [p.path, p.sha256]))
      });
      if (fs.existsSync(path.join(binding.workspaceDir, '.hypersabmemory'))) {
        recordSessionSnapshot(binding.workspaceDir, {
          source: 'lifecycle',
          cleanExit: false,
          agentId: binding.actor,
          taskId: binding.taskId,
          taskRevision: revision,
          modifiedFiles: sourcePins.map((p) => p.path),
          ...(task?.goal ? { objective: task.goal } : {}),
          ...(task ? { nextAction: projectTask(task).active.nextAction } : {}),
          lastEvent: { kind: ev.kind, actor: binding.actor, outcome: 'observed', at: new Date(nowMs).toISOString() }
        });
      }
      return { kind: 'silent' };
    }

    // 5. Compaction recovery (`resume` / compact `start` / deferred `prompt`).
    if (ev.kind === 'resume' || ev.kind === 'start' || ev.kind === 'prompt') {
      if (!binding.taskId) return { kind: 'silent' };
      const loaded = this.loadVerifiedSnapshot(binding.workspaceDir, binding.taskId);
      if (loaded.status === 'missing') return { kind: 'silent' };
      if (loaded.status === 'corrupt') {
        return {
          kind: 'context',
          text: `Recovery incomplete for ${binding.taskId}: ${loaded.reason}; reconcile before editing.`
        };
      }
      const snap = loaded.snapshot;

      // Always rebuild restored fields from authoritative latest TaskLedger revision + generation!
      let liveRevision = snap.revision;
      let liveGeneration = snap.generation;
      let liveNextAction = snap.nextValidAction;
      let liveUnresolvedIssue = snap.unresolvedIssue;
      let livePins = snap.sourcePins;
      let liveOwner: string | undefined;
      let driftedPaths: string[] = [];
      let livePinStates: Array<{ path: string; status: string; liveSha256: string }> = [];
      let reconcileMessage: string | undefined;

      if (this.ledgerProvider) {
        try {
          const freshTask = this.ledgerProvider(binding.workspaceDir).get(binding.taskId);
          liveRevision = freshTask.revision;
          liveGeneration = freshTask.leaseGeneration;
          liveNextAction = projectTask(freshTask).active.nextAction;
          liveUnresolvedIssue = freshTask.openIssues?.[0];
          liveOwner = freshTask.owner;
          livePins = freshTask.sourceRefs.map((s) => ({ path: s.path, sha256: s.sha256 }));
          const inspected = inspectTaskSources(binding.workspaceDir, livePins);
          driftedPaths = inspected.filter((s) => s.status !== 'current').map((s) => s.path);
          livePinStates = inspected.map((s) => ({
            path: s.path,
            status: s.status,
            liveSha256: s.currentSha256 ?? readLocalFileSha256(binding.workspaceDir, s.path) ?? 'missing'
          })).sort((a, b) => a.path.localeCompare(b.path));

          // Reconcile real TASK_COMMIT_UNCERTAIN against tasks.json!
          if (snap.reconcileRequired) {
            reconcileMessage = `WARN: TASK_COMMIT_UNCERTAIN — reread tasks.json (authoritative r${freshTask.revision} gen:${freshTask.leaseGeneration} owner:${freshTask.owner ?? 'none'}).`;
          }
        } catch {
          return { kind: 'context', text: `Recovery incomplete for ${binding.taskId}: ledger unreadable; reconcile before editing.` };
        }
      } else {
        livePinStates = livePins.map((p) => {
          const liveSha = readLocalFileSha256(binding.workspaceDir, p.path) ?? 'missing';
          const status = liveSha === p.sha256 ? 'current' : 'modified';
          if (status !== 'current') driftedPaths.push(p.path);
          return { path: p.path, status, liveSha256: liveSha };
        }).sort((a, b) => a.path.localeCompare(b.path));
        if (snap.reconcileRequired) {
          reconcileMessage = 'WARN: TASK_COMMIT_UNCERTAIN — reread tasks.json before retrying.';
        }
      }

      // Hash FULL live target file bytes (NOT just changed filenames!) so a 2nd edit to the same file triggers drift!
      const liveEvidenceDigest = createHash('sha256')
        .update(JSON.stringify({ livePins, livePinStates, rev: liveRevision, gen: liveGeneration }), 'utf8')
        .digest('hex');
      const deliveryKey = `${binding.canonicalRoot}\0${snap.taskId}\0${binding.actor}\0${liveRevision}\0${liveEvidenceDigest}\0${snap.compactionEpoch}`;
      if (this.deliveredCompactionKeys.has(deliveryKey)) return { kind: 'silent' };
      this.deliveredCompactionKeys.add(deliveryKey);

      const scopedActiveRejections = [...this.rejections.values()]
        .filter((r) => r.canonicalRoot === binding.canonicalRoot && r.taskId === snap.taskId && r.taskRevision === liveRevision && r.basis !== 'advisory' && r.expiresAtMs > nowMs)
        .map((r) => r.receiptId)
        .sort();

      const deferred = snap.recoveryMode === 'deferred' || ev.kind === 'prompt';
      const lines = [
        `Resumed ${snap.taskId.slice(0, 12)} r${liveRevision} gen:${liveGeneration} epoch:${snap.compactionEpoch}${liveOwner ? ` owner:${liveOwner}` : ''}${deferred ? ' [deferred-recovery]' : ''}`,
        ...(reconcileMessage ? [reconcileMessage] : []),
        ...(driftedPaths.length > 0 ? [`DRIFTED: ${driftedPaths.join(', ')} — recheck before editing.`] : []),
        ...(scopedActiveRejections.length > 0 ? [`Active rejections: ${scopedActiveRejections.join(', ')}`] : []),
        ...(liveUnresolvedIssue ? [`Unresolved: ${liveUnresolvedIssue}`] : []),
        ...(driftedPaths.length === 0 && liveNextAction ? [`Next: ${liveNextAction}`] : [])
      ];
      this.emitTrace(binding.workspaceDir, {
        taskId: snap.taskId,
        revision: liveRevision,
        actor: binding.actor,
        parentActor: binding.parentActor,
        action: 'resume:compaction_reload',
        outcome: deferred ? 'deferred' : 'observed',
        eventId: ev.eventId,
        sourceDigests: Object.fromEntries(livePinStates.map((p) => [p.path, p.liveSha256]))
      });
      return { kind: 'context', text: lines.join('\n'), deferred };
    }

    return { kind: 'silent' };
  }
}
