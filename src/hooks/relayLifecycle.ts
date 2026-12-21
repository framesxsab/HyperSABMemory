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
  applyInversePatch,
  computeBytesSha256,
  computeMinimalInversePatch,
  normalizeManagedKey,
  OwnedStateError,
  readOwnedEntries,
  readPrivateInversePatch,
  removePrivateInversePatch,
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

function applyJsoncHooksGroupUpdate(
  originalText: string,
  eventNames: string[],
  groupId: string,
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

  const hooksSpan = rootObj.entries.find((e) => e.key === 'hooks');
  if (!hooksSpan) {
    const newHooks: Record<string, unknown> = {};
    for (const ev of eventNames) newHooks[ev] = [groupEntry];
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

  for (const ev of eventNames) {
    const rOpen = skipWsAndComments(currentBody, 0);
    const rObj = scanObject(currentBody, rOpen);
    const hSpan = rObj.entries.find((e) => e.key === 'hooks')!;
    const hOpen = skipWsAndComments(currentBody, hSpan.valueStart);
    const hObj = scanObject(currentBody, hOpen);
    const priorArr = Array.isArray(existingHooksObj[ev])
      ? (existingHooksObj[ev] as unknown[]).filter((g) => !g || typeof g !== 'object' || (g as Record<string, unknown>).id !== groupId)
      : [];
    const nextArr = [...priorArr, groupEntry];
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

function buildJsonConfigEdit(
  root: string,
  relPath: string,
  locator: string,
  eventNames: string[],
  groupId: string,
  groupEntry: Record<string, unknown>
): ConfigEdit {
  const existing = safeReadBytes(root, relPath);
  const originalText = existing.bytes ? decodeStrictUtf8(existing.bytes) : '{}\n';
  const out = applyJsoncHooksGroupUpdate(originalText, eventNames, groupId, groupEntry);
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
      const edit = buildJsonConfigEdit(
        options?.workspaceDir ?? process.cwd(),
        profile.configPaths[0],
        'hypersabmemory.warm-lifecycle',
        ['PreToolUse', 'PostToolUse', 'PreCompact', 'SessionStart'],
        'hypersabmemory-lifecycle',
        {
          id: 'hypersabmemory-lifecycle',
          type: 'mcp_tool',
          server: 'hypersabmemory',
          tool: 'hypersabmemory_task_context',
          pinnedExecutable: bin,
          pluginVersion: version
        }
      );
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
      const edit = buildJsonConfigEdit(
        options?.workspaceDir ?? process.cwd(),
        profile.configPaths[0],
        'hypersabmemory.warm-lifecycle',
        ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'UserPromptSubmit'],
        'hypersabmemory-lifecycle',
        {
          id: 'hypersabmemory-lifecycle',
          type: 'mcp_tool',
          server: 'hypersabmemory',
          pinnedExecutable: bin,
          pluginVersion: version
        }
      );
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
      const edit = buildJsonConfigEdit(
        options?.workspaceDir ?? process.cwd(),
        profile.configPaths[0],
        'hypersabmemory.warm-lifecycle',
        ['BeforeTool', 'AfterTool', 'PreCompress', 'BeforeAgent'],
        'hypersabmemory-lifecycle',
        {
          id: 'hypersabmemory-lifecycle',
          type: 'mcp_tool',
          server: 'hypersabmemory',
          pinnedExecutable: bin,
          pluginVersion: version
        }
      );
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
          // Upgrading an untouched file we already own.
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
            // Originally absent file stays createdByInstall: true; removing v2 deletes it instead of restoring v1!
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
          // User edited an owned file outside installer; refuse to silently overwrite ownership history.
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

      // Stage same-directory write preserving mode.
      fs.mkdirSync(path.dirname(check.absPath), { recursive: true });
      const tmp = `${check.absPath}.hsm-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const writeMode = mode ?? edit.mode;
      fs.writeFileSync(tmp, edit.intendedBytes, writeMode !== undefined ? { mode: writeMode } : undefined);

      // Recheck preimage hash immediately before rename to prevent TOCTOU clobbering.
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

      // Pending entry interrupted before replace OR removing entry interrupted during inverse disposal.
      if (entry.preimageSha256 !== null && liveSha === entry.preimageSha256) {
        if (entry.status === 'pending' || entry.status === 'removing') {
          if (entry.inverseId) removePrivateInversePatch(workspaceDir, entry.inverseId, options.privateStateRoot);
          continue;
        }
      }

      // Exact postimage match -> byte-exact rollback via minimal inverse patch or deletion!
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
          // Recheck live postimage immediately before restoring.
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

      // User modified the file since install: NEVER clobber user edits; report conflict!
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
