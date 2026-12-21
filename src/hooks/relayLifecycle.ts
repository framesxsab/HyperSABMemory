/**
 * HyperSABMemory — Unified Warm Lifecycle Engine & Harness Adapter Contract (Phase 2 / Pillar 2)
 *
 * Implements the single `HarnessAdapter` boundary (detect, plan, decode, encode) for:
 *   - Codex local (`codex`)
 *   - Claude Code (`claude`)
 *   - Gemini CLI (`gemini-cli` — explicitly labels deferred compaction recovery)
 *
 * Strict Zero-Tax Idle Gate:
 *   Unbound or irrelevant events return `{ kind: 'silent' }` immediately from an
 *   in-memory map with ZERO Git calls, ZERO AST parsing, ZERO DB opens, and ZERO
 *   model-visible tokens. Cold Node process spawn hooks are never installed on the
 *   idle/hot path.
 *
 * Trust boundary:
 *   Ordinary MCP submissions default to `trust: 'untrusted'` (advisory only).
 *   Enforcement-grade recording and denials require `trusted_in_process` or
 *   `host_isolated` channel authentication.
 */

import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withFileLock } from '../memory/fileLock.js';
import type { TaskLedger, TaskRecord } from '../memory/taskLedger.js';
import { canonicalPath, checkContainedWorkspacePath } from '../harness/gitWorktree.js';
import {
  computeBytesSha256,
  readOwnedEntries,
  readPrivatePreimage,
  removePrivatePreimage,
  savePrivatePreimage,
  writeOwnedEntries,
  type OwnedEntry
} from '../harness/managedFiles.js';
import { inspectTaskSources } from '../harness/taskSources.js';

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
  transport: 'warm_mcp' | 'in_process';
  configPaths: string[];
  events: string[];
  compactionRecovery: CompactionRecoveryMode;
  supportsDeny: boolean;
  requiresTrustReview: boolean;
  coldSpawnAllowed: false;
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
  trust: HostTrustLevel;
  channelToken?: string;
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
  plan(profile: Profile, installed: OwnedEntry[], options?: { workspaceDir?: string; localBinPath?: string; pluginVersion?: string }): ConfigEdit[];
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
  diagnosticCode: string;
  failingTestId?: string;
  paths: string[];
  preimageHashes: Record<string, string>;
  postimageHashes: Record<string, string>;
  recordedAt: string;
  basis: 'verified_runtime' | 'repeated_deterministic' | 'advisory';
  taskId?: string;
  taskRevision?: number;
}

export interface CompactionSnapshot {
  schemaVersion: 1;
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

const SECRET_DIAGNOSTIC_RE =
  /(?:-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:bearer|basic)\s+[a-z0-9+._~/-]{6,}|(?:api[_-]?key|password|passwd|secret|token|authorization)["']?\s*[:=]\s*\S|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16})/i;

export function redactDiagnosticCode(raw: string | undefined): string {
  if (!raw) return 'UNKNOWN';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (!cleaned || SECRET_DIAGNOSTIC_RE.test(cleaned)) return 'REDACTED_DIAGNOSTIC';
  return cleaned.slice(0, 80);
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
      .map(p => ({ path: p.path.replace(/\\/g, '/'), sha256: p.sha256 }))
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

  return {
    eventId,
    kind: (typeof raw.kind === 'string' ? raw.kind : fallbackKind) as EventKind,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : binding.sessionId,
    actor: typeof raw.actor === 'string' ? raw.actor : binding.actor,
    ...(typeof raw.parentActor === 'string' ? { parentActor: raw.parentActor } : binding.parentActor ? { parentActor: binding.parentActor } : {}),
    ...(typeof raw.toolCallId === 'string' ? { toolCallId: raw.toolCallId } : typeof raw.tool_use_id === 'string' ? { toolCallId: raw.tool_use_id } : {}),
    toolClass,
    ...(Array.isArray(raw.paths) ? { paths: raw.paths.filter((p): p is string => typeof p === 'string') } : {}),
    ...(raw.preimageSha256ByPath && typeof raw.preimageSha256ByPath === 'object' ? { preimageSha256ByPath: raw.preimageSha256ByPath as Record<string, string> } : {}),
    ...(raw.candidatePostimageByPath && typeof raw.candidatePostimageByPath === 'object' ? { candidatePostimageByPath: raw.candidatePostimageByPath as Record<string, string> } : {}),
    ...(Array.isArray(raw.runnerArgv) ? { runnerArgv: raw.runnerArgv.filter((a): a is string => typeof a === 'string') } : {}),
    ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
    ...(raw.runtimeInputs && typeof raw.runtimeInputs === 'object' ? { runtimeInputs: raw.runtimeInputs as Record<string, string> } : {}),
    ...(typeof raw.checkId === 'string' ? { checkId: raw.checkId } : {}),
    ...(typeof raw.resultKind === 'string' ? { resultKind: raw.resultKind as RelayEventInput['resultKind'] } : {}),
    ...(typeof raw.diagnosticCode === 'string' ? { diagnosticCode: raw.diagnosticCode } : {}),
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

function buildJsonConfigEdit(
  root: string,
  relPath: string,
  locator: string,
  mutate: (obj: Record<string, unknown>) => Record<string, unknown>
): ConfigEdit {
  const existing = safeReadBytes(root, relPath);
  let hasBom = false;
  let eol = '\n';
  let trailingNewline = true;
  let parsed: Record<string, unknown> = {};
  if (existing.bytes) {
    let text = existing.bytes.toString('utf8');
    if (text.startsWith('\uFEFF')) {
      hasBom = true;
      text = text.slice(1);
    }
    eol = text.includes('\r\n') ? '\r\n' : '\n';
    trailingNewline = text.endsWith('\n');
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`Expected JSON object in ${relPath}`);
    }
    parsed = raw as Record<string, unknown>;
  }
  const next = mutate(parsed);
  let out = JSON.stringify(next, null, 2).replace(/\n/g, eol);
  if (trailingNewline) out += eol;
  if (hasBom) out = '\uFEFF' + out;
  return {
    relativePath: relPath,
    locator,
    expectedPreimageSha256: existing.sha256,
    intendedBytes: Buffer.from(out, 'utf8')
  };
}

/** Codex local adapter (.codex/hooks.json, synchronous compact SessionStart). */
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
        transport: 'warm_mcp',
        configPaths: ['.codex/hooks.json', '.codex/config.toml'],
        events: Object.keys(eventMap),
        compactionRecovery: 'synchronous',
        supportsDeny: true,
        requiresTrustReview: true,
        coldSpawnAllowed: false
      };
    },
    plan(profile, _installed, options): ConfigEdit[] {
      const bin = pinExecutableVersion(options?.localBinPath);
      const version = options?.pluginVersion ?? '1.7.0';
      const edit = buildJsonConfigEdit(options?.workspaceDir ?? process.cwd(), profile.configPaths[0], 'hypersabmemory.warm-lifecycle', (obj) => {
        const hooks = (obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks))
          ? { ...(obj.hooks as Record<string, unknown>) }
          : {};
        for (const ev of ['PreToolUse', 'PostToolUse', 'PreCompact', 'SessionStart']) {
          const prior = Array.isArray(hooks[ev]) ? (hooks[ev] as unknown[]).filter(g => JSON.stringify(g).indexOf('hypersabmemory-lifecycle') === -1) : [];
          prior.push({
            id: 'hypersabmemory-lifecycle',
            type: 'mcp_tool',
            server: 'hypersabmemory',
            tool: 'hypersabmemory_task_context',
            pinnedExecutable: bin,
            pluginVersion: version
          });
          hooks[ev] = prior;
        }
        return { ...obj, hooks };
      });
      return [edit];
    },
    decode(input: unknown, binding: SessionBinding): RelayEventInput | undefined {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
      const raw = input as Record<string, unknown>;
      const hookEvent = typeof raw.hook_event_name === 'string' ? raw.hook_event_name : '';
      const mapped = eventMap[hookEvent] ?? (typeof raw.kind === 'string' ? (raw.kind as EventKind) : undefined);
      if (!mapped) return undefined;
      return normalizeEventInput(raw, mapped, binding);
    },
    encode(outcome: Outcome): HostReply {
      if (outcome.kind === 'silent') return {};
      if (outcome.kind === 'context') return { additionalContext: outcome.text };
      return {
        hookSpecificOutput: {
          permissionDecision: 'deny',
          permissionDecisionReason: outcome.reason,
          receiptId: outcome.receiptId
        }
      };
    }
  };
}

/** Claude Code adapter (.claude/settings.local.json, warm MCP / in-process). */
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
        supportsDeny: true,
        requiresTrustReview: true,
        coldSpawnAllowed: false
      };
    },
    plan(profile, _installed, options): ConfigEdit[] {
      const bin = pinExecutableVersion(options?.localBinPath);
      const version = options?.pluginVersion ?? '1.7.0';
      const edit = buildJsonConfigEdit(options?.workspaceDir ?? process.cwd(), profile.configPaths[0], 'hypersabmemory.warm-lifecycle', (obj) => {
        const hooks = (obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks))
          ? { ...(obj.hooks as Record<string, unknown>) }
          : {};
        for (const ev of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'UserPromptSubmit']) {
          const prior = Array.isArray(hooks[ev]) ? (hooks[ev] as unknown[]).filter(g => JSON.stringify(g).indexOf('hypersabmemory-lifecycle') === -1) : [];
          prior.push({
            id: 'hypersabmemory-lifecycle',
            type: 'mcp_tool',
            server: 'hypersabmemory',
            pinnedExecutable: bin,
            pluginVersion: version
          });
          hooks[ev] = prior;
        }
        return { ...obj, hooks };
      });
      return [edit];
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
    encode(outcome: Outcome): HostReply {
      if (outcome.kind === 'silent') return {};
      if (outcome.kind === 'context') return { additionalContext: outcome.text };
      return {
        hookSpecificOutput: {
          permissionDecision: 'deny',
          permissionDecisionReason: outcome.reason,
          receiptId: outcome.receiptId
        }
      };
    }
  };
}

/**
 * Gemini CLI adapter (.gemini/settings.json).
 * Explicitly labels compaction recovery as `deferred` because PreCompress is
 * asynchronous and Gemini CLI has no compact SessionStart hook.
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
        supportsDeny: true,
        requiresTrustReview: true,
        coldSpawnAllowed: false
      };
    },
    plan(profile, _installed, options): ConfigEdit[] {
      const bin = pinExecutableVersion(options?.localBinPath);
      const version = options?.pluginVersion ?? '1.7.0';
      const edit = buildJsonConfigEdit(options?.workspaceDir ?? process.cwd(), profile.configPaths[0], 'hypersabmemory.warm-lifecycle', (obj) => {
        const hooks = (obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks))
          ? { ...(obj.hooks as Record<string, unknown>) }
          : {};
        for (const ev of ['BeforeTool', 'AfterTool', 'PreCompress', 'BeforeAgent']) {
          const prior = Array.isArray(hooks[ev]) ? (hooks[ev] as unknown[]).filter(g => JSON.stringify(g).indexOf('hypersabmemory-lifecycle') === -1) : [];
          prior.push({
            id: 'hypersabmemory-lifecycle',
            type: 'mcp_tool',
            server: 'hypersabmemory',
            pinnedExecutable: bin,
            pluginVersion: version
          });
          hooks[ev] = prior;
        }
        return { ...obj, hooks };
      });
      return [edit];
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

// --- Transactional reversible setup/remove with private local inverse preimages ---

export interface TransactionalInstallResult {
  applied: OwnedEntry[];
  conflicts: Array<{ relativePath: string; reason: string }>;
}

export interface TransactionalRemoveResult {
  restored: string[];
  removed: string[];
  conflicts: Array<{ relativePath: string; reason: string }>;
}

export function applyTransactionalInstall(
  workspaceDir: string,
  edits: ConfigEdit[],
  options: { installId?: string; privateStateRoot?: string; interruptAfterStep?: number } = {}
): TransactionalInstallResult {
  const installId = options.installId ?? `hsm-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const lockPath = path.join(canonicalPath(workspaceDir), '.git', 'hypersabmemory-install.lock');
  const useLock = fs.existsSync(path.join(workspaceDir, '.git')) && fs.lstatSync(path.join(workspaceDir, '.git')).isDirectory();
  const run = (): TransactionalInstallResult => {
    const existing = readOwnedEntries(workspaceDir, options.privateStateRoot);
    const applied: OwnedEntry[] = [];
    const conflicts: Array<{ relativePath: string; reason: string }> = [];
    let step = 0;

    for (const edit of edits) {
      const check = checkContainedWorkspacePath(workspaceDir, edit.relativePath, 'file');
      if (!check.ok) {
        conflicts.push({ relativePath: edit.relativePath, reason: check.reason });
        continue;
      }
      let currentBytes: Buffer | null = null;
      let currentSha: string | null = null;
      let mode: number | undefined;
      if (check.exists) {
        const stat = fs.lstatSync(check.absPath);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
          conflicts.push({ relativePath: edit.relativePath, reason: 'target is not a regular single-link file' });
          continue;
        }
        currentBytes = fs.readFileSync(check.absPath);
        currentSha = computeBytesSha256(currentBytes);
        mode = stat.mode & 0o777;
      }

      if (currentSha !== edit.expectedPreimageSha256) {
        conflicts.push({ relativePath: edit.relativePath, reason: 'preimage hash changed before install replace' });
        continue;
      }

      const postSha = computeBytesSha256(edit.intendedBytes);
      // Idempotent repeat setup produces zero diff.
      if (currentSha === postSha) {
        continue;
      }

      let inverseId: string | undefined;
      if (currentBytes !== null) {
        // Keep the first preimage across upgrades for the same file+locator.
        const priorOwned = existing.find(e => e.relativePath === edit.relativePath && e.locator === edit.locator && e.inverseId);
        inverseId = priorOwned?.inverseId ?? `inv_${createHash('sha256').update(`${edit.relativePath}\0${edit.locator}`).digest('hex').slice(0, 24)}`;
        savePrivatePreimage(workspaceDir, inverseId, currentBytes, options.privateStateRoot);
      }

      const pendingEntry: OwnedEntry = {
        installId,
        relativePath: edit.relativePath,
        locator: edit.locator,
        preimageSha256: currentSha,
        postimageSha256: postSha,
        createdByInstall: currentBytes === null,
        ...(inverseId ? { inverseId } : {}),
        ...(mode !== undefined ? { mode } : {}),
        status: 'pending',
        updatedAt: new Date().toISOString()
      };
      // Record pending inverse BEFORE replacement.
      const withoutDup = existing.filter(e => !(e.relativePath === edit.relativePath && e.locator === edit.locator));
      withoutDup.push(pendingEntry);
      writeOwnedEntries(workspaceDir, withoutDup, options.privateStateRoot);

      step += 1;
      if (options.interruptAfterStep !== undefined && step === options.interruptAfterStep) {
        throw new Error(`Simulated setup interruption at step ${step}`);
      }

      // Stage same-directory write + atomic rename preserving mode.
      fs.mkdirSync(path.dirname(check.absPath), { recursive: true });
      const tmp = `${check.absPath}.hsm-tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, edit.intendedBytes, mode !== undefined ? { mode } : undefined);
      fs.renameSync(tmp, check.absPath);

      pendingEntry.status = 'committed';
      pendingEntry.updatedAt = new Date().toISOString();
      writeOwnedEntries(workspaceDir, withoutDup, options.privateStateRoot);
      existing.length = 0;
      existing.push(...withoutDup);
      applied.push(pendingEntry);
    }

    return { applied, conflicts };
  };

  return useLock ? withFileLock(lockPath, run) : run();
}

export function applyTransactionalRemove(
  workspaceDir: string,
  options: { privateStateRoot?: string } = {}
): TransactionalRemoveResult {
  const entries = readOwnedEntries(workspaceDir, options.privateStateRoot);
  const restored: string[] = [];
  const removed: string[] = [];
  const conflicts: Array<{ relativePath: string; reason: string }> = [];
  const remaining: OwnedEntry[] = [];

  for (const entry of entries) {
    const check = checkContainedWorkspacePath(workspaceDir, entry.relativePath, 'file');
    if (!check.ok) {
      conflicts.push({ relativePath: entry.relativePath, reason: check.reason });
      remaining.push(entry);
      continue;
    }
    if (!check.exists) {
      if (entry.inverseId) removePrivatePreimage(workspaceDir, entry.inverseId, options.privateStateRoot);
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

    // Pending entry whose preimage still matches -> clean up pending record only.
    if (entry.status === 'pending' && liveSha === entry.preimageSha256) {
      if (entry.inverseId) removePrivatePreimage(workspaceDir, entry.inverseId, options.privateStateRoot);
      continue;
    }

    // Exact postimage match -> byte-exact rollback or deletion!
    if (liveSha === entry.postimageSha256) {
      if (entry.createdByInstall) {
        fs.rmSync(check.absPath, { force: true });
        removed.push(entry.relativePath);
      } else if (entry.inverseId) {
        const pre = readPrivatePreimage(workspaceDir, entry.inverseId, options.privateStateRoot);
        if (!pre) {
          conflicts.push({ relativePath: entry.relativePath, reason: 'missing private inverse preimage' });
          remaining.push(entry);
          continue;
        }
        const tmp = `${check.absPath}.hsm-rm-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmp, pre, entry.mode !== undefined ? { mode: entry.mode } : undefined);
        fs.renameSync(tmp, check.absPath);
        removePrivatePreimage(workspaceDir, entry.inverseId, options.privateStateRoot);
        restored.push(entry.relativePath);
      }
      continue;
    }

    // User modified the file since install: NEVER clobber user edits; report conflict!
    conflicts.push({
      relativePath: entry.relativePath,
      reason: 'file modified after install; user edits preserved (manual review required)'
    });
    remaining.push(entry);
  }

  writeOwnedEntries(workspaceDir, remaining, options.privateStateRoot);
  return { restored, removed, conflicts };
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
  private readonly trustedTokens = new Map<string, string>(); // sessionId -> opaque token

  constructor(options: {
    ledgerProvider?: (workspaceDir: string) => TaskLedger;
    reservationCheck?: (binding: SessionBinding, ev: RelayEventInput) => ReserveWriteCheck;
  } = {}) {
    this.ledgerProvider = options.ledgerProvider;
    this.reservationCheck = options.reservationCheck;
  }

  public bindSession(binding: SessionBinding): void {
    const normalized: SessionBinding = {
      ...binding,
      canonicalRoot: canonicalPath(binding.workspaceDir)
    };
    this.bindings.set(binding.sessionId, normalized);
    if (binding.trust !== 'untrusted' && binding.channelToken) {
      this.trustedTokens.set(binding.sessionId, binding.channelToken);
    }
  }

  public unbindSession(sessionId: string): void {
    this.bindings.delete(sessionId);
    this.trustedTokens.delete(sessionId);
  }

  public getSnapshot(taskId: string): CompactionSnapshot | undefined {
    return this.snapshots.get(taskId);
  }

  public getRejectionCount(): number {
    return this.rejections.size;
  }

  private isAuthenticatedTrusted(binding: SessionBinding): boolean {
    if (binding.trust === 'untrusted') return false;
    const expected = this.trustedTokens.get(binding.sessionId);
    if (!expected || !binding.channelToken) return false;
    return expected === binding.channelToken;
  }

  /**
   * Warm in-process event handler.
   * Idle fast-path returns `{ kind: 'silent' }` immediately with zero I/O or tokens.
   */
  public handleEvent(
    ev: RelayEventInput,
    options: { recoveryMode?: CompactionRecoveryMode; expectedLedgerRevision?: number; simulateUncertainCommit?: boolean } = {}
  ): Outcome {
    // 1. ZERO-TAX IDLE GATE: check binding & tool class before touching anything!
    const binding = this.bindings.get(ev.sessionId);
    if (!binding) return { kind: 'silent' };
    if (ev.kind === 'prompt' && !binding.taskId) return { kind: 'silent' };
    if ((ev.kind === 'before' || ev.kind === 'after') && !['shell', 'edit', 'write'].includes(ev.toolClass ?? 'other')) {
      return { kind: 'silent' };
    }

    // Deduplicate duplicate event deliveries cleanly.
    const dedupeKey = `${ev.sessionId}\0${ev.eventId}`;
    if (this.seenEvents.has(dedupeKey)) return { kind: 'silent' };
    this.seenEvents.add(dedupeKey);
    if (this.seenEvents.size > 4096) {
      const oldest = this.seenEvents.values().next().value;
      if (oldest) this.seenEvents.delete(oldest);
    }

    const trusted = this.isAuthenticatedTrusted(binding);

    // 2. Capture completed check outcomes (`after`).
    if (ev.kind === 'after') {
      if (ev.resultKind !== 'fail') return { kind: 'silent' };
      const paths = (ev.paths ?? []).map(p => ({
        path: p.replace(/\\/g, '/'),
        sha256: ev.preimageSha256ByPath?.[p] ?? 'unknown'
      }));
      const digest = computeExecutionQuarantineDigest({
        paths,
        postimageHashes: ev.candidatePostimageByPath,
        runnerArgv: ev.runnerArgv,
        cwd: ev.cwd ?? binding.canonicalRoot,
        runtimeInputs: ev.runtimeInputs,
        checkId: ev.checkId
      });
      const count = (this.failureCounts.get(digest) ?? 0) + 1;
      this.failureCounts.set(digest, count);
      const basis: StoredRejectionReceipt['basis'] = !trusted
        ? 'advisory'
        : count >= 2
          ? 'repeated_deterministic'
          : 'verified_runtime';
      // Require trusted channel AND deterministic/verified failure to enforce; untrusted stays advisory!
      const receipt: StoredRejectionReceipt = {
        receiptId: `rcpt_${digest.slice(0, 16)}`,
        executionDigest: digest,
        diagnosticCode: redactDiagnosticCode(ev.diagnosticCode),
        ...(ev.failingTestId ? { failingTestId: redactDiagnosticCode(ev.failingTestId) } : {}),
        paths: paths.map(p => p.path),
        preimageHashes: { ...(ev.preimageSha256ByPath ?? {}) },
        postimageHashes: { ...(ev.candidatePostimageByPath ?? {}) },
        recordedAt: new Date().toISOString(),
        basis,
        ...(binding.taskId ? { taskId: binding.taskId } : {})
      };
      this.rejections.set(digest, receipt);
      return { kind: 'silent' };
    }

    // 3. Preflight quarantine & reservation interception (`before`).
    if (ev.kind === 'before') {
      if (ev.overrideApproved === true) return { kind: 'silent' };

      // Check optional Phase 3 coordinated write reservation first.
      if ((ev.toolClass === 'edit' || ev.toolClass === 'write') && this.reservationCheck) {
        const res = this.reservationCheck(binding, ev);
        if (!res.allowed) {
          return {
            kind: 'deny',
            reason: res.reason ?? 'Target path is reserved by another collaborating agent.',
            receiptId: res.receiptId ?? 'rcpt_reserved'
          };
        }
      }

      // Check stale preimage on a covered write ONLY when demonstrably stale.
      if ((ev.toolClass === 'edit' || ev.toolClass === 'write') && ev.preimageSha256ByPath) {
        for (const [relPath, expectedHash] of Object.entries(ev.preimageSha256ByPath)) {
          if (!/^[a-f0-9]{64}$/.test(expectedHash)) continue;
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

      // Exact replay denial requires EXACT equality of canonical execution digest + trusted rejection basis.
      if (ev.paths && ev.paths.length > 0 && ev.candidatePostimageByPath && Object.keys(ev.candidatePostimageByPath).length > 0) {
        const paths = ev.paths.map(p => ({
          path: p.replace(/\\/g, '/'),
          sha256: ev.preimageSha256ByPath?.[p] ?? 'unknown'
        }));
        const digest = computeExecutionQuarantineDigest({
          paths,
          postimageHashes: ev.candidatePostimageByPath,
          runnerArgv: ev.runnerArgv,
          cwd: ev.cwd ?? binding.canonicalRoot,
          runtimeInputs: ev.runtimeInputs,
          checkId: ev.checkId
        });
        const hit = this.rejections.get(digest);
        if (hit && hit.basis !== 'advisory') {
          return {
            kind: 'deny',
            reason: `Exact replay of rejected candidate (${hit.diagnosticCode}) denied; change approach or pass authorized override.`,
            receiptId: hit.receiptId
          };
        }
      }
      return { kind: 'silent' };
    }

    // 4. Compaction snapshot flush (`compact`) — retains lease ownership!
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
      const revision = task?.revision ?? options.expectedLedgerRevision ?? 1;
      const generation = task?.leaseGeneration ?? 1;
      const sourcePins = (task?.sourceRefs ?? []).map(s => ({ path: s.path, sha256: s.sha256 })).sort((a, b) => a.path.localeCompare(b.path));
      const activeRejectionIds = [...this.rejections.values()]
        .filter(r => r.basis !== 'advisory')
        .map(r => r.receiptId)
        .sort();
      const canonical = {
        schemaVersion: 1 as const,
        taskId: binding.taskId,
        actor: ev.actor,
        revision,
        generation,
        compactionEpoch: ev.compactionEpoch ?? ((this.snapshots.get(binding.taskId)?.compactionEpoch ?? 0) + 1),
        lastEventSeq: ev.seq ?? ((this.snapshots.get(binding.taskId)?.lastEventSeq ?? 0) + 1),
        sourcePins,
        activeRejectionIds,
        ...(task?.openIssues?.[0] ? { unresolvedIssue: task.openIssues[0] } : {}),
        checkReceiptIds: [...this.rejections.values()].map(r => r.receiptId).sort(),
        ...(task?.nextAction ? { nextValidAction: task.nextAction } : {}),
        recoveryMode
      };
      const stateDigest = createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
      this.snapshots.set(binding.taskId, {
        ...canonical,
        stateDigest,
        flushedAt: new Date().toISOString(),
        ...(options.simulateUncertainCommit ? { reconcileRequired: true } : {})
      });
      return { kind: 'silent' };
    }

    // 5. Compaction recovery (`resume` / compact `start` / deferred `prompt`).
    if (ev.kind === 'resume' || ev.kind === 'start' || ev.kind === 'prompt') {
      if (!binding.taskId) return { kind: 'silent' };
      const snap = this.snapshots.get(binding.taskId);
      if (!snap) return { kind: 'silent' };

      // Prefer newer ledger facts and rehash pinned files on reload.
      let liveRevision = snap.revision;
      let driftedPaths: string[] = [];
      let livePins = snap.sourcePins;
      if (this.ledgerProvider) {
        try {
          const freshTask = this.ledgerProvider(binding.workspaceDir).get(binding.taskId);
          liveRevision = Math.max(snap.revision, freshTask.revision);
          if (freshTask.sourceRefs.length > 0) {
            livePins = freshTask.sourceRefs.map(s => ({ path: s.path, sha256: s.sha256 }));
          }
          const inspected = inspectTaskSources(binding.workspaceDir, livePins);
          driftedPaths = inspected.filter(s => s.status !== 'current').map(s => s.path);
        } catch {
          return { kind: 'context', text: `Recovery incomplete for ${binding.taskId}: ledger unreadable; reconcile before editing.` };
        }
      }
      const liveEvidenceDigest = createHash('sha256')
        .update(JSON.stringify({ livePins, driftedPaths, rev: liveRevision }), 'utf8')
        .digest('hex');
      const deliveryKey = `${ev.actor}\0${liveRevision}\0${liveEvidenceDigest}\0${snap.compactionEpoch}`;
      if (this.deliveredCompactionKeys.has(deliveryKey)) return { kind: 'silent' };
      this.deliveredCompactionKeys.add(deliveryKey);

      const deferred = snap.recoveryMode === 'deferred' || ev.kind === 'prompt';
      const lines = [
        `Resumed ${snap.taskId.slice(0, 12)} r${liveRevision} gen:${snap.generation} epoch:${snap.compactionEpoch}${deferred ? ' [deferred-recovery]' : ''}`,
        ...(snap.reconcileRequired ? ['WARN: TASK_COMMIT_UNCERTAIN — reread tasks.json before retrying.'] : []),
        ...(driftedPaths.length > 0 ? [`DRIFTED: ${driftedPaths.join(', ')} — recheck before editing.`] : []),
        ...(snap.activeRejectionIds.length > 0 ? [`Active rejections: ${snap.activeRejectionIds.join(', ')}`] : []),
        ...(snap.unresolvedIssue ? [`Unresolved: ${snap.unresolvedIssue}`] : []),
        ...(driftedPaths.length === 0 && snap.nextValidAction ? [`Next: ${snap.nextValidAction}`] : [])
      ];
      return { kind: 'context', text: lines.join('\n'), deferred };
    }

    return { kind: 'silent' };
  }
}
