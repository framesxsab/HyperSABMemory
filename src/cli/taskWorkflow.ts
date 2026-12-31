import { projectTask } from '../harness/taskProjection.js';
/**
 * HyperSABMemory — Engineering Task Workflow Operations
 * Thin, ergonomic workflow helpers built directly over TaskLedger and restoreTaskContext.
 * Never bypasses lease ownership, revision checks, or capsule token budgets.
 */

import * as os from 'node:os';
import { randomBytes } from 'node:crypto';
import {
  TaskError,
  TaskLedger,
  type TaskRecord,
  type TaskState
} from '../memory/taskLedger.js';
import {
  deleteSessionCredential,
  readSessionCredential,
  resolveLeaseToken,
  resolveSessionId,
  saveSessionCredential
} from '../memory/sessionCredentials.js';
import { inspectTaskSources, type TaskSource } from '../harness/taskSources.js';
import {
  buildPromotionEvidenceRefs,
  resolveAndValidateExplicitPromotionPaths,
  resolveScopedPromotionArtifacts,
  validatePromotionItems,
  type CheckpointPromotionItem
} from '../harness/experiencePromotion.js';
import {
  restoreTaskContext,
  type RestoredTaskContext
} from '../harness/taskContext.js';
import type { TaskContextSelection } from '../harness/adaptiveTaskContext.js';
import { executeTaskTool } from '../mcp/taskTools.js';
import { sourceKey } from '../memory/groundedSearch.js';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';
import { recordSessionSnapshot } from '../harness/sessionRecovery.js';

export class TaskWorkflowError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'TaskWorkflowError';
  }
}

export interface TaskListEntry {
  task: TaskRecord;
  shortId: string;
  leaseStatus: RestoredTaskContext['lease']['status'];
  stalePaths: string[];
  estimatedTokens: number;
  warningsCount: number;
}

export interface StartTaskInput {
  goal: string;
  acceptanceCriteria?: string[];
  constraints?: string[];
  sourcePaths?: string[];
  decisions?: string[];
  summary?: string;
  nextAction?: string;
  agent?: string;
  sessionId?: string;
  leaseToken?: string;
  leaseMinutes?: number;
  claim?: boolean;
  /** Create even when an unfinished task with the same goal exists (default: fail closed with DUPLICATE_TASK). */
  allowDuplicate?: boolean;
}

/** Whitespace/case-insensitive goal key used to detect accidental duplicate `task start` calls. */
export function normalizeGoal(goal: string): string {
  return goal.trim().replace(/\s+/g, ' ').toLowerCase();
}

export interface StartTaskResult {
  task: TaskRecord;
  shortId: string;
  context: RestoredTaskContext;
  agentId: string;
  agentIdGenerated: boolean;
  sessionId?: string;
  sessionIdGenerated?: boolean;
  leaseToken?: string;
  claimed: boolean;
  usedDefaultAcceptance: boolean;
}

export interface AdaptiveContextOptions {
  adaptive?: boolean;
  selection?: TaskContextSelection;
  focus?: string;
  includeExperience?: boolean;
  brief?: boolean;
  includePaths?: string[];
  excludePaths?: string[];
}

export interface ShowTaskResult {
  task: TaskRecord;
  shortId: string;
  context: RestoredTaskContext;
  adaptive?: Record<string, unknown>;
  brief?: Record<string, unknown>;
}

export type { CheckpointPromotionItem };

export interface CheckpointTaskWorkflowInput {
  rejectedApproaches?: import('../harness/relay.js').Rejection[];
  supersededPaths?: string[];
  supersededDecisions?: string[];
  agent?: string;
  sessionId?: string;
  leaseToken?: string;
  leaseGeneration?: number;
  revision?: number;
  state?: 'claimed' | 'blocked' | 'reported_complete';
  complete?: boolean;
  summary?: string;
  nextAction?: string;
  decisions?: string[];
  completedWork?: string[];
  openIssues?: string[];
  blockers?: string[];
  checks?: string[];
  sourcePaths?: string[];
  evidencePaths?: string[];
  clearIssues?: boolean;
  clearBlockers?: boolean;
  replace?: boolean;
  rememberDecisions?: boolean;
  rememberItems?: CheckpointPromotionItem[];
  /** Release the lease atomically in the same TaskLedger mutation (via checkpointAndRelease). */
  release?: boolean;
}

export interface CheckpointTaskWorkflowResult {
  task: TaskRecord;
  shortId: string;
  context: RestoredTaskContext;
  agentId: string;
  rememberedDecisions: string[];
  rememberedItems?: Array<{ id: string; category: string; statement: string; artifacts: string[]; evidenceCount: number }>;
}

export interface ResumeTaskInput extends AdaptiveContextOptions {
  agent?: string;
  sessionId?: string;
  leaseToken?: string;
  leaseGeneration?: number;
  leaseMinutes?: number;
}

export interface ResumeTaskResult {
  task: TaskRecord;
  shortId: string;
  context: RestoredTaskContext;
  adaptive?: Record<string, unknown>;
  brief?: Record<string, unknown>;
  agentId: string;
  agentIdGenerated: boolean;
  sessionId?: string;
  sessionIdGenerated?: boolean;
  leaseToken?: string;
  action: 'acquired' | 'renewed';
  previousOwner?: string;
  leaseWasExpired: boolean;
}

export interface ReleaseTaskInput {
  agent?: string;
  sessionId?: string;
  leaseToken?: string;
  leaseGeneration?: number;
  revision?: number;
  summary?: string;
  nextAction?: string;
}

export interface ReleaseTaskResult {
  task: TaskRecord;
  shortId: string;
  context: RestoredTaskContext;
  agentId: string;
}

export function shortTaskId(taskId: string): string {
  return taskId.length > 13 ? taskId.slice(0, 13) : taskId;
}

function readOsUsername(): string {
  try {
    return os.userInfo().username?.trim() || 'dev';
  } catch {
    return process.env.USERNAME?.trim() || process.env.USER?.trim() || 'dev';
  }
}

export function resolveAgentIdentity(explicit?: string): { agentId: string; generated: boolean } {
  const fromArg = explicit?.trim();
  if (fromArg) return { agentId: fromArg.slice(0, 128), generated: false };
  const fromEnv = process.env.HYPERSABMEMORY_AGENT?.trim();
  if (fromEnv) return { agentId: fromEnv.slice(0, 128), generated: false };
  const user = readOsUsername();
  const sessionSuffix = randomBytes(4).toString('hex');
  return {
    agentId: `cli:${user}:${sessionSuffix}`.slice(0, 128),
    generated: true
  };
}

export function resolveAgentId(explicit?: string): string {
  return resolveAgentIdentity(explicit).agentId;
}

function requireMutationAgentId(
  explicit: string | undefined,
  task: TaskRecord,
  action: 'checkpoint' | 'release'
): string {
  const identity = resolveAgentIdentity(explicit);
  if (!identity.generated) {
    return identity.agentId;
  }
  const ownerNote = task.owner ? ` (current owner: ${task.owner})` : ' (task is unclaimed)';
  throw new TaskWorkflowError(
    'AGENT_ID_REQUIRED',
    `Explicit --agent <id> or HYPERSABMEMORY_AGENT is required for \`task ${action}\`${ownerNote}.`,
    {
      taskId: task.id,
      shortId: shortTaskId(task.id),
      owner: task.owner ?? null,
      action
    }
  );
}

function validateLeaseMinutes(leaseMinutes?: number): void {
  if (leaseMinutes === undefined) return;
  if (typeof leaseMinutes !== 'number' || !Number.isFinite(leaseMinutes) || leaseMinutes <= 0 || leaseMinutes > 1440) {
    throw new TaskWorkflowError(
      'INVALID_LEASE',
      'Lease duration must be a finite number > 0 and <= 1440 minutes.',
      { leaseMinutes }
    );
  }
}

function normalizeRelPath(p: string): string {
  return sourceKey(p.trim());
}

function findUnacknowledgedStaleRefs(
  workspaceDir: string,
  existingRefs: TaskSource[],
  incomingPaths: string[]
): string[] {
  if (existingRefs.length === 0) return [];
  const acknowledged = new Set(incomingPaths.map(normalizeRelPath).filter(Boolean));
  return inspectTaskSources(workspaceDir, existingRefs)
    .filter((item) => item.status !== 'current' && !acknowledged.has(normalizeRelPath(item.path)))
    .map((item) => item.path);
}

function summarizeTaskChoice(task: TaskRecord): string {
  const owner = task.owner ? ` owner:${task.owner}` : '';
  return `${shortTaskId(task.id)} [${task.state}${owner}] "${task.goal.slice(0, 60)}"`;
}

export function resolveTask(ledger: TaskLedger, selector?: string): TaskRecord {
  const tasks = ledger.list();
  const needle = selector?.trim();

  if (needle) {
    const exact = tasks.find((task) => task.id === needle);
    if (exact) return exact;

    const matches = tasks.filter(
      (task) => task.id.startsWith(needle) || (task.id.startsWith('task_') && task.id.slice(5).startsWith(needle))
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new TaskWorkflowError(
        'AMBIGUOUS_TASK_ID',
        `Task prefix "${needle}" matches ${matches.length} tasks: ${matches.map(summarizeTaskChoice).join('; ')}.`,
        { selector: needle, matches: matches.map((t) => ({ id: t.id, shortId: shortTaskId(t.id), state: t.state, goal: t.goal })) }
      );
    }
    throw new TaskWorkflowError('TASK_NOT_FOUND', `Task ${needle} was not found.`, { selector: needle });
  }

  const active = tasks.filter((task) => task.state !== 'reported_complete');
  if (active.length === 1) return active[0];
  if (active.length === 0) {
    throw new TaskWorkflowError(
      'NO_ACTIVE_TASK',
      'No active task found. Start one with `hypersabmemory task start "<goal>"` or inspect completed tasks with `--all`.',
      {}
    );
  }
  throw new TaskWorkflowError(
    'AMBIGUOUS_ACTIVE_TASK',
    `${active.length} active tasks exist; pass a task ID: ${active.map(summarizeTaskChoice).join('; ')}.`,
    { activeTasks: active.map((t) => ({ id: t.id, shortId: shortTaskId(t.id), state: t.state, owner: t.owner ?? null, goal: t.goal })) }
  );
}

export function mergeUniqueStrings(existing: string[], incoming: string[] | undefined, replace: boolean): string[] | undefined {
  if (incoming === undefined) return undefined;
  const cleaned = incoming.map((item) => item.trim()).filter(Boolean);
  if (replace) return cleaned;
  const seen = new Set(existing.map((item) => item.trim()).filter(Boolean));
  const merged = existing.map((item) => item.trim()).filter(Boolean);
  for (const item of cleaned) {
    if (!seen.has(item)) {
      seen.add(item);
      merged.push(item);
    }
  }
  return merged;
}

function mergePathRefs(existingRefs: Array<{ path: string }>, incomingPaths: string[] | undefined, replace: boolean): string[] | undefined {
  if (incomingPaths === undefined) return undefined;
  const cleaned = incomingPaths.map((p) => p.trim()).filter(Boolean);
  if (replace) return cleaned;
  const existingPaths = existingRefs.map((ref) => ref.path);
  const seen = new Set(existingPaths);
  const merged = [...existingPaths];
  for (const p of cleaned) {
    if (!seen.has(p)) {
      seen.add(p);
      merged.push(p);
    }
  }
  return merged;
}

export function startTask(workspaceDir: string, input: StartTaskInput): StartTaskResult {
  const shouldClaim = input.claim !== false;
  if (shouldClaim) {
    validateLeaseMinutes(input.leaseMinutes);
  }
  const ledger = new TaskLedger(workspaceDir);
  const identity = resolveAgentIdentity(input.agent);
  const agentId = identity.agentId;
  const cleanedAcceptance = (input.acceptanceCriteria ?? []).map((item) => item.trim()).filter(Boolean);
  const usedDefaultAcceptance = cleanedAcceptance.length === 0;
  const acceptanceCriteria = usedDefaultAcceptance
    ? ['Goal verified against current source and checks']
    : cleanedAcceptance;

  const baseCreateInput = {
    goal: input.goal,
    acceptanceCriteria,
    constraints: input.constraints,
    sourceRefs: input.sourcePaths,
    decisions: input.decisions,
    summary: input.summary,
    nextAction: input.nextAction,
    rejectDuplicateGoal: !input.allowDuplicate
  };

  let task: TaskRecord;
  let issuedSessionId: string | undefined;
  let issuedLeaseToken: string | undefined;
  let sessionIdGenerated = false;
  try {
    if (shouldClaim) {
      const resolvedSession = resolveSessionId(input.sessionId);
      const explicitToken = resolveLeaseToken(input.leaseToken);
      sessionIdGenerated = resolvedSession.source === 'none';
      const created = ledger.createAndClaimWithSession({
        ...baseCreateInput,
        agentId,
        leaseMinutes: input.leaseMinutes,
        ...(resolvedSession.sessionId ? { sessionId: resolvedSession.sessionId } : {}),
        ...(explicitToken ? { leaseToken: explicitToken } : {})
      });
      task = created.task;
      issuedSessionId = created.leaseSession.sessionId;
      issuedLeaseToken = created.leaseSession.leaseToken;
      try {
        saveSessionCredential(workspaceDir, {
          sessionId: issuedSessionId,
          agentId,
          taskId: task.id,
          leaseToken: issuedLeaseToken,
          leaseGeneration: created.leaseSession.leaseGeneration,
          revision: created.leaseSession.revision,
          acquiredAt: task.updatedAt,
          updatedAt: task.updatedAt
        });
      } catch (credErr) {
        const shortId = task.id.slice(0, 12);
        throw new TaskWorkflowError(
          'CREDENTIAL_PERSISTENCE_FAILED',
          `Task ${shortId} was ALREADY created and claimed (r${task.revision}, sessionId: ${issuedSessionId}), but local credential persistence failed: ${credErr instanceof Error ? credErr.message : String(credErr)}. Do NOT retry task start (it will fail with DUPLICATE_TASK).`,
          {
            committed: true,
            taskId: task.id,
            shortId,
            revision: task.revision,
            agentId,
            sessionId: issuedSessionId,
            recovery: `hypersabmemory task show ${shortId}`
          }
        );
      }
    } else {
      task = ledger.create(baseCreateInput);
    }
  } catch (error) {
    if (error instanceof TaskError && error.code === 'DUPLICATE_TASK') {
      const existingShort = typeof error.details.shortId === 'string' ? error.details.shortId : '<task-id>';
      const existingState = typeof error.details.state === 'string' ? error.details.state : 'active';
      const existingOwner = typeof error.details.owner === 'string' ? error.details.owner : null;
      const existingRevision = typeof error.details.revision === 'number' ? error.details.revision : 1;
      const recovery = existingOwner
        ? `hypersabmemory task show ${existingShort}`
        : `hypersabmemory task resume ${existingShort} --agent ${identity.generated ? '<your-agent-id>' : agentId}`;
      throw new TaskWorkflowError(
        'DUPLICATE_TASK',
        `An unfinished task with the same goal already exists: ${existingShort} [${existingState}${existingOwner ? ` owner:${existingOwner}` : ''}] r${existingRevision}. No new task was created.`,
        {
          taskId: error.details.taskId,
          shortId: existingShort,
          state: existingState,
          owner: existingOwner,
          revision: existingRevision,
          recovery
        }
      );
    }
    throw error;
  }

  const projectedStart = projectTask(task).active;
  recordSessionSnapshot(workspaceDir, {
    source: 'task',
    cleanExit: false,
    agentId,
    taskId: task.id,
    taskRevision: task.revision,
    objective: task.goal,
    modifiedFiles: projectedStart.sourceRefs.map((ref) => ref.path),
    replaceFiles: true,
    decisions: projectedStart.decisions,
    blockers: task.blockers,
    replaceLists: true,
    nextAction: projectedStart.nextAction,
    lastEvent: { kind: 'task_start', actor: agentId, outcome: task.state, at: task.updatedAt }
  });

  return {
    task: projectTask(task).active,
    shortId: shortTaskId(task.id),
    context: restoreTaskContext(workspaceDir, task),
    agentId,
    agentIdGenerated: shouldClaim && identity.generated,
    ...(issuedSessionId ? { sessionId: issuedSessionId, sessionIdGenerated } : {}),
    ...(issuedLeaseToken ? { leaseToken: issuedLeaseToken } : {}),
    claimed: shouldClaim,
    usedDefaultAcceptance
  };
}

export function listTasks(workspaceDir: string, options: { all?: boolean; state?: TaskState } = {}): TaskListEntry[] {
  const ledger = new TaskLedger(workspaceDir);
  const tasks = ledger.list()
    .filter((task) => {
      if (options.state) return task.state === options.state;
      return options.all ? true : task.state !== 'reported_complete';
    })
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id));

  return tasks.map((task) => {
    const context = restoreTaskContext(workspaceDir, task);
    const stalePaths = [...new Set(
      [...context.sources, ...context.evidence]
        .filter((item) => item.status !== 'current')
        .map((item) => item.path)
    )];
    return {
      task: projectTask(task).active,
      shortId: shortTaskId(task.id),
      leaseStatus: context.lease.status,
      stalePaths,
      estimatedTokens: context.estimatedTokens,
      warningsCount: context.warnings.length
    };
  });
}

function validateAdaptiveOptions(options: AdaptiveContextOptions): void {
  if (options.brief && options.adaptive) {
    throw new TaskWorkflowError('INVALID_INPUT', '--brief and --adaptive cannot be combined.');
  }
  if ((options.includePaths !== undefined || options.excludePaths !== undefined) && !options.brief) {
    throw new TaskWorkflowError('INVALID_INPUT', '--include and --exclude require --brief.');
  }
  if (options.selection !== undefined) {
    if (!options.adaptive) {
      throw new TaskWorkflowError('INVALID_INPUT', '--selection requires --adaptive.');
    }
    if (options.selection !== 'lightweight' && options.selection !== 'git') {
      throw new TaskWorkflowError('INVALID_INPUT', '--selection must be "lightweight" or "git".');
    }
  }
  if (options.focus !== undefined) {
    if (!options.adaptive) {
      throw new TaskWorkflowError('INVALID_INPUT', '--focus requires --adaptive.');
    }
    if (options.focus.length > 512) {
      throw new TaskWorkflowError('INVALID_INPUT', '--focus must be at most 512 characters.');
    }
  }
  if (options.includeExperience && !options.adaptive) {
    throw new TaskWorkflowError('INVALID_INPUT', '--include-experience requires --adaptive.');
  }
}

function loadBriefTaskView(
  workspaceDir: string,
  ledger: TaskLedger,
  task: TaskRecord,
  options: AdaptiveContextOptions
): Record<string, unknown> | undefined {
  if (!options.brief) return undefined;
  const res = executeTaskTool(workspaceDir, ledger, 'hypersabmemory_task_context', {
    taskId: task.id,
    brief: true,
    ...(options.includePaths !== undefined ? { includePaths: options.includePaths } : {}),
    ...(options.excludePaths !== undefined ? { excludePaths: options.excludePaths } : {})
  });
  if (!res || res.isError) {
    const errPayload = res?.structuredContent?.error as { code?: string; message?: string } | undefined;
    throw new TaskWorkflowError(
      errPayload?.code || 'BRIEF_CONTEXT_FAILED',
      errPayload?.message || 'Failed to build brief task context.'
    );
  }
  return res.structuredContent;
}

function loadAdaptiveTaskView(
  workspaceDir: string,
  ledger: TaskLedger,
  task: TaskRecord,
  options: AdaptiveContextOptions
): Record<string, unknown> | undefined {
  if (!options.adaptive) return undefined;
  const focus = options.focus?.trim();
  const res = executeTaskTool(workspaceDir, ledger, 'hypersabmemory_task_context', {
    taskId: task.id,
    adaptive: true,
    ...(options.selection ? { selection: options.selection } : {}),
    ...(focus ? { focus } : {}),
    ...(options.includeExperience ? { includeExperience: true } : {})
  });
  if (!res || res.isError) {
    const errPayload = res?.structuredContent?.error as { code?: string; message?: string } | undefined;
    throw new TaskWorkflowError(
      errPayload?.code || 'ADAPTIVE_CONTEXT_FAILED',
      errPayload?.message || 'Failed to build adaptive task context.'
    );
  }
  return res.structuredContent;
}

export function showTask(
  workspaceDir: string,
  selector?: string,
  options: AdaptiveContextOptions = {}
): ShowTaskResult {
  validateAdaptiveOptions(options);
  const ledger = new TaskLedger(workspaceDir);
  const task = resolveTask(ledger, selector);
  const adaptive = loadAdaptiveTaskView(workspaceDir, ledger, task, options);
  const brief = loadBriefTaskView(workspaceDir, ledger, task, options);
  return {
    task: projectTask(task).active,
    shortId: shortTaskId(task.id),
    context: restoreTaskContext(workspaceDir, task),
    ...(adaptive ? { adaptive } : {}),
    ...(brief ? { brief } : {})
  };
}

export function checkpointTask(
  workspaceDir: string,
  selector: string | undefined,
  input: CheckpointTaskWorkflowInput
): CheckpointTaskWorkflowResult {
  const ledger = new TaskLedger(workspaceDir);
  const current = resolveTask(ledger, selector);
  const shortId = shortTaskId(current.id);
  const agentId = requireMutationAgentId(input.agent, current, 'checkpoint');
  const replace = input.replace === true;

  if (input.complete && input.state && input.state !== 'reported_complete') {
    throw new TaskWorkflowError(
      'INVALID_INPUT',
      `Cannot combine --complete with --state ${input.state}.`,
      { taskId: current.id, shortId, state: input.state }
    );
  }

  const hasChanges =
    input.rejectedApproaches !== undefined || input.supersededPaths !== undefined || input.supersededDecisions !== undefined ||
    input.summary !== undefined ||
    input.nextAction !== undefined ||
    input.decisions !== undefined ||
    input.completedWork !== undefined ||
    input.openIssues !== undefined ||
    input.blockers !== undefined ||
    input.checks !== undefined ||
    input.sourcePaths !== undefined ||
    input.evidencePaths !== undefined ||
    (input.rememberItems !== undefined && input.rememberItems.length > 0) ||
    input.clearIssues === true ||
    input.clearBlockers === true ||
    input.state !== undefined ||
    input.complete === true ||
    input.release === true;

  if (!hasChanges) {
    throw new TaskWorkflowError(
      'NO_CHANGES',
      'No checkpoint updates supplied; provide --done, --decision, --summary, --next, --check, --issue, --blocker, --source, --evidence, --state, or --complete.',
      { taskId: current.id, shortId, revision: current.revision }
    );
  }

  if (current.owner !== agentId) {
    throw new TaskError('NOT_TASK_OWNER', 'Only the current task owner may update this task.', { owner: current.owner ?? null });
  }

  const resolvedSession = resolveSessionId(input.sessionId);
  const explicitToken = resolveLeaseToken(input.leaseToken);
  const storedCred = resolvedSession.sessionId
    ? readSessionCredential(workspaceDir, current.id, resolvedSession.sessionId)
    : null;
  const binding = ledger.inspectLeaseBinding(current.id);

  if (binding.bindingMode === 'uncertain' || (binding.bindingMode === 'session' && binding.mismatchesLedger) || binding.mismatchesLedger) {
    throw new TaskWorkflowError(
      'OWNERSHIP_CONFLICT',
      binding.reason ?? 'Task lease coordinator state does not match tasks.json; inspect the task and reacquire after expiry or clean release.',
      { taskId: current.id, shortId, currentRevision: current.revision }
    );
  }

  let effectiveRevision: number;
  let effectiveLeaseGeneration: number;
  let effectiveSessionId: string | undefined;
  let effectiveLeaseToken: string | undefined;

  if (binding.bindingMode === 'session') {
    // NEVER silently adopt current.revision or current.leaseGeneration for session-bound leases.
    effectiveSessionId = resolvedSession.sessionId;
    effectiveLeaseToken = explicitToken ?? storedCred?.leaseToken;
    const rev = input.revision ?? storedCred?.revision;
    const gen = input.leaseGeneration ?? storedCred?.leaseGeneration;
    if (!effectiveSessionId && !effectiveLeaseToken) {
      throw new TaskWorkflowError(
        'SESSION_OWNERSHIP_REQUIRED',
        `Task ${shortId} is bound to an active session lease; pass --session <id> (or set HYPERSABMEMORY_SESSION_ID) and matching ownership credential.`,
        { taskId: current.id, shortId, owner: current.owner ?? null }
      );
    }
    if (rev === undefined || gen === undefined) {
      throw new TaskWorkflowError(
        'SESSION_OWNERSHIP_REQUIRED',
        `No matching local session credential found for ${shortId} (session=${effectiveSessionId ?? 'unset'}); pass explicit --revision and --lease-gen with --lease-token, or re-run in the owning session.`,
        { taskId: current.id, shortId, owner: current.owner ?? null }
      );
    }
    effectiveRevision = rev;
    effectiveLeaseGeneration = gen;
  } else {
    // Legacy unbound lease (e.g., created by v1.8.0/preview.1 or raw TaskLedger API).
    // NEVER silently adopt current.revision or current.leaseGeneration — require explicit pins or matching creds.
    effectiveSessionId = resolvedSession.sessionId;
    effectiveLeaseToken = explicitToken;
    if (input.revision === undefined || input.leaseGeneration === undefined) {
      throw new TaskWorkflowError(
        'SESSION_OWNERSHIP_REQUIRED',
        `Task ${shortId} has an unbound legacy lease; pass explicit --revision and --lease-gen from the owning process (or wait for release/expiry and reacquire with a session).`,
        { taskId: current.id, shortId, owner: current.owner ?? null }
      );
    }
    effectiveRevision = input.revision;
    effectiveLeaseGeneration = input.leaseGeneration;
  }

  if (effectiveRevision !== current.revision) {
    throw new TaskWorkflowError(
      'REVISION_CONFLICT',
      'Task revision changed before this checkpoint was applied.',
      {
        taskId: current.id,
        shortId,
        expectedRevision: effectiveRevision,
        currentRevision: current.revision
      }
    );
  }

  if (!replace && input.sourcePaths !== undefined) {
    const blockedSources = findUnacknowledgedStaleRefs(workspaceDir, current.sourceRefs, input.sourcePaths);
    if (blockedSources.length > 0) {
      throw new TaskWorkflowError(
        'STALE_REF_REFRESH_BLOCKED',
        `Cannot append --source while existing pinned source(s) are stale (${blockedSources.join(', ')}); re-read and explicitly pass ${blockedSources.map((p) => `--source ${p}`).join(' ')} (or use --replace) to acknowledge changes.`,
        { taskId: current.id, shortId, refKind: 'source', stalePaths: blockedSources }
      );
    }
  }

  if (!replace && input.evidencePaths !== undefined) {
    const blockedEvidence = findUnacknowledgedStaleRefs(workspaceDir, current.evidenceRefs, input.evidencePaths);
    if (blockedEvidence.length > 0) {
      throw new TaskWorkflowError(
        'STALE_REF_REFRESH_BLOCKED',
        `Cannot append --evidence while existing evidence file(s) are stale (${blockedEvidence.join(', ')}); re-read and explicitly pass ${blockedEvidence.map((p) => `--evidence ${p}`).join(' ')} (or use --replace) to acknowledge changes.`,
        { taskId: current.id, shortId, refKind: 'evidence', stalePaths: blockedEvidence }
      );
    }
  }

  let validatedItems: CheckpointPromotionItem[] | undefined;
  if (input.rememberItems !== undefined) {
    try {
      validatedItems = validatePromotionItems(input.rememberItems, 'rememberItems');
    } catch (err) {
      throw new TaskWorkflowError(
        'INVALID_INPUT',
        err instanceof Error ? err.message : String(err),
        { taskId: current.id, shortId }
      );
    }
  }

  const cleanedDecisionsToPromote = (input.decisions ?? []).map((item) => item.trim()).filter(Boolean);
  if (input.rememberDecisions || validatedItems?.length) {
    new TemporalMemoryEngine(workspaceDir).inspectStoreHealth();
    if (input.rememberDecisions && cleanedDecisionsToPromote.length === 0) {
      throw new TaskWorkflowError(
        'INVALID_INPUT',
        '--remember-decisions requires at least one non-empty --decision entry.',
        { taskId: current.id, shortId }
      );
    }
    if (!replace) {
      const staleForPromotion = findUnacknowledgedStaleRefs(
        workspaceDir,
        current.sourceRefs,
        input.sourcePaths ?? []
      );
      if (staleForPromotion.length > 0) {
        throw new TaskWorkflowError(
          'STALE_SOURCES_FOR_PROMOTION',
          `Cannot promote decisions to durable memory while pinned source(s) are stale (${staleForPromotion.join(', ')}); re-read and re-pin them with --source before using --remember-decisions.`,
          { taskId: current.id, shortId, stalePaths: staleForPromotion }
        );
      }
    }
    if (validatedItems?.length) {
      const projectedKeys = new Set<string>([
        ...(replace ? [] : [...current.sourceRefs.map((r) => sourceKey(r.path)), ...current.evidenceRefs.map((r) => sourceKey(r.path))]),
        ...(input.sourcePaths ?? []).map(sourceKey),
        ...(input.evidencePaths ?? []).map(sourceKey)
      ]);
      const targetSupersedeIds = validatedItems.flatMap((item) => item.supersedesIds ?? []);
      const preMemoryMap = targetSupersedeIds.length
        ? new Map(new TemporalMemoryEngine(workspaceDir).getAll().map((rec) => [rec.id, rec]))
        : undefined;
      for (const item of validatedItems) {
        for (const p of item.evidencePaths ?? []) {
          if (!projectedKeys.has(sourceKey(p))) {
            throw new TaskWorkflowError(
              'INVALID_INPUT',
              `rememberItems evidencePath "${p}" must match a captured current task source or evidence reference.`,
              { taskId: current.id, shortId, uncapturedPath: p }
            );
          }
        }
        for (const sid of item.supersedesIds ?? []) {
          const target = preMemoryMap?.get(sid);
          if (!target || (target.status ?? 'active') !== 'active') {
            throw new TaskWorkflowError(
              'INVALID_INPUT',
              `rememberItems supersedesIds target "${sid}" must reference an active existing memory ID.`,
              { taskId: current.id, shortId, targetId: sid }
            );
          }
        }
      }
      const existingByKey = new Map<string, TaskSource>();
      for (const ref of [...current.evidenceRefs, ...current.sourceRefs]) {
        existingByKey.set(sourceKey(ref.path), ref);
      }
      const unrefreshedExplicit = validatedItems
        .flatMap((item) => item.evidencePaths ?? [])
        .map((p) => existingByKey.get(sourceKey(p)))
        .filter((ref): ref is TaskSource => Boolean(ref));
      if (unrefreshedExplicit.length > 0) {
        const inspected = inspectTaskSources(workspaceDir, unrefreshedExplicit);
        const rePinned = new Set([...(input.sourcePaths ?? []), ...(input.evidencePaths ?? [])].map(sourceKey));
        const staleExplicit = inspected.filter((s) => s.status !== 'current' && !rePinned.has(sourceKey(s.path))).map((s) => s.path);
        if (staleExplicit.length > 0) {
          throw new TaskWorkflowError(
            'STALE_SOURCES_FOR_PROMOTION',
            `Cannot promote scoped item while supporting file(s) are stale (${staleExplicit.join(', ')}); re-read and re-pin them first.`,
            { taskId: current.id, shortId, stalePaths: staleExplicit }
          );
        }
      }
    }
  }

  const baseIssues = input.clearIssues ? [] : current.openIssues;
  const baseBlockers = input.clearBlockers ? [] : current.blockers;
  const openIssues = input.openIssues !== undefined
    ? mergeUniqueStrings(baseIssues, input.openIssues, replace)
    : (input.clearIssues ? [] : undefined);
  const blockers = input.blockers !== undefined
    ? mergeUniqueStrings(baseBlockers, input.blockers, replace)
    : (input.clearBlockers ? [] : undefined);

  const mergedDecisions = mergeUniqueStrings(current.decisions, input.decisions, replace);
  const mergedWork = mergeUniqueStrings(current.completedWork, input.completedWork, replace);
  const mergedChecks = mergeUniqueStrings(current.checks, input.checks, replace);
  const mergedSources = mergePathRefs(current.sourceRefs, input.sourcePaths, replace);
  const mergedEvidence = mergePathRefs(current.evidenceRefs, input.evidencePaths, replace);
  const nextState = input.complete ? 'reported_complete' : input.state;

  const checkpointPayload = {
    rejectedApproaches: input.rejectedApproaches,
    supersededPaths: input.supersededPaths,
    supersededDecisions: input.supersededDecisions,
    taskId: current.id,
    agentId,
    expectedRevision: effectiveRevision,
    leaseGeneration: effectiveLeaseGeneration,
    ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
    ...(effectiveLeaseToken ? { leaseToken: effectiveLeaseToken } : {}),
    ...(nextState !== undefined ? { state: nextState } : {}),
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.nextAction !== undefined ? { nextAction: input.nextAction } : {}),
    ...(mergedDecisions !== undefined ? { decisions: mergedDecisions } : {}),
    ...(mergedWork !== undefined ? { completedWork: mergedWork } : {}),
    ...(openIssues !== undefined ? { openIssues } : {}),
    ...(blockers !== undefined ? { blockers } : {}),
    ...(mergedChecks !== undefined ? { checks: mergedChecks } : {}),
    ...(mergedSources !== undefined ? { sourcePaths: mergedSources } : {}),
    ...(mergedEvidence !== undefined ? { evidencePaths: mergedEvidence } : {})
  };
  const updated = input.release
    ? ledger.checkpointAndRelease(checkpointPayload)
    : ledger.checkpoint(checkpointPayload);

  if (effectiveSessionId && storedCred) {
    if (input.release || updated.state === 'reported_complete') {
      deleteSessionCredential(workspaceDir, updated.id, effectiveSessionId);
    } else {
      saveSessionCredential(workspaceDir, {
        ...storedCred,
        revision: updated.revision,
        leaseGeneration: updated.leaseGeneration,
        updatedAt: updated.updatedAt
      });
    }
  }

  const projectedUpdated = projectTask(updated).active;
  recordSessionSnapshot(workspaceDir, {
    source: 'task',
    cleanExit: input.release === true || updated.state === 'reported_complete',
    agentId,
    taskId: updated.id,
    taskRevision: updated.revision,
    objective: updated.goal,
    modifiedFiles: [...projectedUpdated.sourceRefs, ...projectedUpdated.evidenceRefs].map((ref) => ref.path),
    replaceFiles: true,
    decisions: projectedUpdated.decisions,
    completedWork: updated.completedWork,
    blockers: updated.blockers,
    verificationResults: updated.checks,
    // Quarantines are authoritatively read from taskCtx.quarantines (avoid duplicating or hiding older ones).
    replaceLists: true,
    nextAction: projectedUpdated.nextAction,
    lastEvent: { kind: 'task_checkpoint', actor: agentId, outcome: updated.state, at: updated.updatedAt }
  });

  const postContext = restoreTaskContext(workspaceDir, updated);
  const rememberedDecisions: string[] = [];
  const rememberedItems: Array<{ id: string; category: string; statement: string; artifacts: string[]; evidenceCount: number }> = [];
  if ((input.rememberDecisions && cleanedDecisionsToPromote.length > 0) || validatedItems?.length) {
    const memory = new TemporalMemoryEngine(workspaceDir);
    const totalExpected =
      (input.rememberDecisions ? cleanedDecisionsToPromote.length : 0) + (validatedItems?.length ?? 0);
    const capturedAt = new Date().toISOString();
    try {
      if (input.rememberDecisions) {
        for (const cleaned of cleanedDecisionsToPromote) {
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
              ...(projectedUpdated.nextAction ? { nextSteps: projectedUpdated.nextAction } : {})
            }
          );
          rememberedDecisions.push(cleaned);
        }
      }
      for (const item of validatedItems ?? []) {
        let scopedArtifacts: string[];
        if (item.evidencePaths?.length) {
          const check = resolveAndValidateExplicitPromotionPaths(item.evidencePaths, postContext);
          if (check.uncapturedPaths.length > 0 || check.stalePaths.length > 0) {
            throw new TaskWorkflowError(
              check.stalePaths.length > 0 ? 'STALE_SOURCES_FOR_PROMOTION' : 'INVALID_INPUT',
              `Scoped promotion item "${item.statement}" failed validation (${[...check.uncapturedPaths, ...check.stalePaths].join(', ')}).`,
              { taskId: updated.id, shortId, uncapturedPaths: check.uncapturedPaths, stalePaths: check.stalePaths }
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
          ...(projectedUpdated.nextAction ? { nextSteps: projectedUpdated.nextAction } : {})
        });
        rememberedItems.push({
          id: saved.id,
          category: saved.category,
          statement: saved.content,
          artifacts: saved.artifacts ?? [],
          evidenceCount: saved.evidence?.length ?? 0
        });
      }
    } catch (error) {
      const ownershipState = updated.owner ? 'claimed' : 'released';
      throw new TaskWorkflowError(
        'PARTIAL_DECISION_PROMOTION',
        `Task ${shortId} persisted at r${updated.revision} (ownershipState=${ownershipState}), but durable memory promotion failed after ${rememberedDecisions.length + rememberedItems.length}/${totalExpected} item(s): ${error instanceof Error ? error.message : String(error)}`,
        {
          taskId: updated.id,
          shortId,
          persistedRevision: updated.revision,
          ownershipState,
          leaseGeneration: updated.leaseGeneration,
          promotedCount: rememberedDecisions.length,
          totalDecisions: cleanedDecisionsToPromote.length,
          rememberedDecisions,
          completedPromotions: [...rememberedItems, ...rememberedDecisions.map((statement) => ({ statement }))],
          ...(rememberedItems.length ? { rememberedItems } : {}),
          recovery: `Task ${shortId} is saved at r${updated.revision} (${ownershipState}); inspect active memories via \`hypersabmemory list\` or \`hypersabmemory://context-block\` and run \`hypersabmemory remember\` only for unpromoted decisions.`
        }
      );
    }
  }

  return {
    task: projectTask(updated).active,
    shortId,
    context: postContext,
    agentId,
    rememberedDecisions,
    ...(rememberedItems.length ? { rememberedItems } : {})
  };
}

export function resumeTask(workspaceDir: string, selector?: string, input: ResumeTaskInput = {}): ResumeTaskResult {
  validateLeaseMinutes(input.leaseMinutes);
  validateAdaptiveOptions(input);
  const ledger = new TaskLedger(workspaceDir);
  const current = resolveTask(ledger, selector);
  const identity = resolveAgentIdentity(input.agent);
  const agentId = identity.agentId;
  const resolvedSession = resolveSessionId(input.sessionId);
  const explicitToken = resolveLeaseToken(input.leaseToken);
  const storedCred = resolvedSession.sessionId
    ? readSessionCredential(workspaceDir, current.id, resolvedSession.sessionId)
    : null;
  const binding = ledger.inspectLeaseBinding(current.id);
  const preContext = restoreTaskContext(workspaceDir, current);
  const sameOwnerActive = current.owner === agentId && preContext.lease.status === 'active';

  if (binding.bindingMode === 'uncertain' || binding.mismatchesLedger) {
    throw new TaskWorkflowError(
      'OWNERSHIP_CONFLICT',
      binding.reason ?? 'Task lease coordinator state does not match tasks.json; inspect the task before resuming.',
      { taskId: current.id, shortId: shortTaskId(current.id), currentRevision: current.revision }
    );
  }

  // Renew ONLY when the caller actually holds the active session credential (never adopt by agentId alone).
  let shouldRenew = false;
  if (sameOwnerActive) {
    if (binding.bindingMode === 'session') {
      const effectiveToken = explicitToken ?? storedCred?.leaseToken;
      if (resolvedSession.sessionId && effectiveToken) {
        shouldRenew = true;
      } else {
        throw new TaskWorkflowError(
          'CLAIM_CONFLICT',
          `Task is already actively claimed by ${agentId} under a different session; pass matching --session / HYPERSABMEMORY_SESSION_ID (and lease credential) to renew, or wait for release/expiry.`,
          {
            taskId: current.id,
            shortId: shortTaskId(current.id),
            owner: current.owner ?? null,
            leaseExpiresAt: current.leaseExpiresAt ?? null,
            sameAgent: true
          }
        );
      }
    } else if (resolvedSession.sessionId === undefined && explicitToken === undefined && input.leaseGeneration !== undefined) {
      shouldRenew = true;
    } else if (resolvedSession.sessionId === undefined && explicitToken === undefined) {
      // Same-name acquire on an active legacy lease must NOT silently replace ownership.
      throw new TaskWorkflowError(
        'CLAIM_CONFLICT',
        `Task is already actively claimed by ${agentId}. Supply --lease-gen ${current.leaseGeneration} only to renew a legacy unbound lease from its owning process, or wait for release/expiry.`,
        {
          taskId: current.id,
          shortId: shortTaskId(current.id),
          owner: current.owner ?? null,
          leaseExpiresAt: current.leaseExpiresAt ?? null,
          sameAgent: true
        }
      );
    }
  }

  let updated: TaskRecord;
  let issuedSessionId: string | undefined;
  let issuedLeaseToken: string | undefined;
  let sessionIdGenerated = false;

  if (shouldRenew) {
    const renewGen = input.leaseGeneration ?? storedCred?.leaseGeneration;
    const renewToken = explicitToken ?? storedCred?.leaseToken;
    if (binding.bindingMode === 'session' && renewGen === undefined) {
      throw new TaskWorkflowError(
        'SESSION_OWNERSHIP_REQUIRED',
        'No matching lease generation found for this session credential.',
        { taskId: current.id, shortId: shortTaskId(current.id), owner: current.owner ?? null }
      );
    }
    updated = ledger.claim({
      taskId: current.id,
      agentId,
      action: 'renew',
      leaseMinutes: input.leaseMinutes,
      leaseGeneration: renewGen ?? current.leaseGeneration,
      ...(resolvedSession.sessionId ? { sessionId: resolvedSession.sessionId } : {}),
      ...(renewToken ? { leaseToken: renewToken } : {})
    });
    issuedSessionId = resolvedSession.sessionId;
    if (issuedSessionId && storedCred) {
      saveSessionCredential(workspaceDir, {
        ...storedCred,
        revision: updated.revision,
        leaseGeneration: updated.leaseGeneration,
        updatedAt: updated.updatedAt
      });
    }
  } else {
    sessionIdGenerated = resolvedSession.source === 'none';
    const acquired = ledger.claimWithSession({
      taskId: current.id,
      agentId,
      action: 'acquire',
      leaseMinutes: input.leaseMinutes,
      ...(resolvedSession.sessionId ? { sessionId: resolvedSession.sessionId } : {}),
      ...(explicitToken ? { leaseToken: explicitToken } : {})
    });
    updated = acquired.task;
    if (acquired.leaseSession) {
      issuedSessionId = acquired.leaseSession.sessionId;
      issuedLeaseToken = acquired.leaseSession.leaseToken;
      saveSessionCredential(workspaceDir, {
        sessionId: issuedSessionId,
        agentId,
        taskId: updated.id,
        leaseToken: issuedLeaseToken,
        leaseGeneration: acquired.leaseSession.leaseGeneration,
        revision: acquired.leaseSession.revision,
        acquiredAt: updated.updatedAt,
        updatedAt: updated.updatedAt
      });
    }
  }

  const adaptive = loadAdaptiveTaskView(workspaceDir, ledger, updated, input);
  const brief = loadBriefTaskView(workspaceDir, ledger, updated, input);

  return {
    task: projectTask(updated).active,
    shortId: shortTaskId(updated.id),
    context: restoreTaskContext(workspaceDir, updated),
    ...(adaptive ? { adaptive } : {}),
    ...(brief ? { brief } : {}),
    agentId,
    agentIdGenerated: identity.generated,
    ...(issuedSessionId ? { sessionId: issuedSessionId, sessionIdGenerated } : {}),
    ...(issuedLeaseToken ? { leaseToken: issuedLeaseToken } : {}),
    action: shouldRenew ? 'renewed' : 'acquired',
    previousOwner: current.owner,
    leaseWasExpired: preContext.lease.status === 'expired'
  };
}

export function releaseTask(workspaceDir: string, selector?: string, input: ReleaseTaskInput = {}): ReleaseTaskResult {
  const ledger = new TaskLedger(workspaceDir);
  const current = resolveTask(ledger, selector);
  const shortId = shortTaskId(current.id);
  const agentId = requireMutationAgentId(input.agent, current, 'release');
  if (current.owner !== agentId) {
    throw new TaskError('NOT_TASK_OWNER', 'Only the current task owner may update this task.', { owner: current.owner ?? null });
  }
  const resolvedSession = resolveSessionId(input.sessionId);
  const explicitToken = resolveLeaseToken(input.leaseToken);
  const storedCred = resolvedSession.sessionId
    ? readSessionCredential(workspaceDir, current.id, resolvedSession.sessionId)
    : null;
  const binding = ledger.inspectLeaseBinding(current.id);

  let effectiveRevision: number;
  let effectiveLeaseGeneration: number;
  let effectiveSessionId: string | undefined;
  let effectiveLeaseToken: string | undefined;

  if (binding.bindingMode === 'uncertain' || binding.mismatchesLedger) {
    throw new TaskWorkflowError(
      'OWNERSHIP_CONFLICT',
      binding.reason ?? 'Task lease coordinator state does not match tasks.json; inspect the task before releasing.',
      { taskId: current.id, shortId, currentRevision: current.revision }
    );
  }

  if (binding.bindingMode === 'session') {
    if (binding.mismatchesLedger) {
      throw new TaskWorkflowError(
        'OWNERSHIP_CONFLICT',
        'Task lease coordinator state does not match tasks.json; inspect the task before releasing.',
        { taskId: current.id, shortId, currentRevision: current.revision }
      );
    }
    effectiveSessionId = resolvedSession.sessionId;
    effectiveLeaseToken = explicitToken ?? storedCred?.leaseToken;
    const rev = input.revision ?? storedCred?.revision;
    const gen = input.leaseGeneration ?? storedCred?.leaseGeneration;
    if (!effectiveSessionId && !effectiveLeaseToken) {
      throw new TaskWorkflowError(
        'SESSION_OWNERSHIP_REQUIRED',
        `Task ${shortId} is bound to an active session lease; pass --session <id> (or set HYPERSABMEMORY_SESSION_ID) and matching ownership credential to release.`,
        { taskId: current.id, shortId, owner: current.owner ?? null }
      );
    }
    if (rev === undefined || gen === undefined) {
      throw new TaskWorkflowError(
        'SESSION_OWNERSHIP_REQUIRED',
        `No matching local session credential found for ${shortId} (session=${effectiveSessionId ?? 'unset'}); pass explicit --revision and --lease-gen with --lease-token.`,
        { taskId: current.id, shortId, owner: current.owner ?? null }
      );
    }
    effectiveRevision = rev;
    effectiveLeaseGeneration = gen;
  } else {
    // Legacy unbound lease — NEVER silently adopt current.revision or current.leaseGeneration.
    effectiveSessionId = resolvedSession.sessionId;
    effectiveLeaseToken = explicitToken;
    if (input.revision === undefined || input.leaseGeneration === undefined) {
      throw new TaskWorkflowError(
        'SESSION_OWNERSHIP_REQUIRED',
        `Task ${shortId} has an unbound legacy lease; pass explicit --revision and --lease-gen from the owning process to release (or wait for expiry and reacquire with a session).`,
        { taskId: current.id, shortId, owner: current.owner ?? null }
      );
    }
    effectiveRevision = input.revision;
    effectiveLeaseGeneration = input.leaseGeneration;
  }

  if (effectiveRevision !== current.revision) {
    throw new TaskWorkflowError(
      'REVISION_CONFLICT',
      'Task revision changed before this release was applied.',
      {
        taskId: current.id,
        shortId,
        expectedRevision: effectiveRevision,
        currentRevision: current.revision
      }
    );
  }

  const released = ledger.checkpointAndRelease({
    taskId: current.id,
    agentId,
    expectedRevision: effectiveRevision,
    leaseGeneration: effectiveLeaseGeneration,
    ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
    ...(effectiveLeaseToken ? { leaseToken: effectiveLeaseToken } : {}),
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.nextAction !== undefined ? { nextAction: input.nextAction } : {})
  });

  if (effectiveSessionId) {
    deleteSessionCredential(workspaceDir, released.id, effectiveSessionId);
  }

  const projectedReleased = projectTask(released).active;
  recordSessionSnapshot(workspaceDir, {
    source: 'task',
    cleanExit: true,
    agentId,
    taskId: released.id,
    taskRevision: released.revision,
    objective: released.goal,
    modifiedFiles: [...projectedReleased.sourceRefs, ...projectedReleased.evidenceRefs].map((ref) => ref.path),
    replaceFiles: true,
    decisions: projectedReleased.decisions,
    completedWork: released.completedWork,
    blockers: released.blockers,
    verificationResults: released.checks,
    replaceLists: true,
    nextAction: projectedReleased.nextAction,
    lastEvent: { kind: 'task_release', actor: agentId, outcome: released.state, at: released.updatedAt }
  });

  return {
    task: projectedReleased,
    shortId,
    context: restoreTaskContext(workspaceDir, released),
    agentId
  };
}

export function formatTaskError(error: unknown, selectorHint?: string): string {
  if (!(error instanceof TaskError || error instanceof TaskWorkflowError)) {
    return error instanceof Error ? error.message : String(error);
  }
  const target = selectorHint || (typeof error.details.shortId === 'string' ? error.details.shortId : '<task-id>');
  switch (error.code) {
    case 'CLAIM_CONFLICT': {
      const owner = typeof error.details.owner === 'string' ? error.details.owner : 'another agent';
      const exp = typeof error.details.leaseExpiresAt === 'string' ? error.details.leaseExpiresAt : 'unknown';
      return `${error.message} Held by ${owner} until ${exp}. Wait for expiry or ask ${owner} to run: hypersabmemory task release ${target} --agent ${owner}`;
    }
    case 'SESSION_OWNERSHIP_REQUIRED':
      return `${error.message} Set HYPERSABMEMORY_SESSION_ID=<sessionId> once per shell/session, or pass --session <id> (plus --lease-token/--revision/--lease-gen for stateless callers).`;
    case 'SESSION_OWNERSHIP_CONFLICT':
      return `${error.message} Another session holds or replaced ownership of ${target}. Inspect with \`hypersabmemory task show ${target}\` before retrying; never force-overwrite newer work.`;
    case 'OWNERSHIP_CONFLICT':
      return `${error.message} Inspect authoritative state with \`hypersabmemory task show ${target}\` before retrying.`;
    case 'NOT_TASK_OWNER': {
      const owner = typeof error.details.owner === 'string' ? error.details.owner : 'nobody';
      return `${error.message} Current owner: ${owner}. Inspect with \`hypersabmemory task show ${target}\` or claim with \`hypersabmemory task resume ${target}\` if released/expired.`;
    }
    case 'AGENT_ID_REQUIRED': {
      const owner = typeof error.details.owner === 'string' ? error.details.owner : undefined;
      return owner
        ? `${error.message} If this session holds the lease, pass \`--agent ${owner}\` (or set HYPERSABMEMORY_AGENT). Otherwise inspect with \`hypersabmemory task show ${target}\`; leases are never taken over implicitly.`
        : `${error.message} Pass \`--agent <id>\` or set HYPERSABMEMORY_AGENT.`;
    }
    case 'DUPLICATE_TASK':
    case 'PARTIAL_START_FAILURE':
    case 'PARTIAL_RELEASE_FAILURE':
    case 'PARTIAL_DECISION_PROMOTION': {
      const recovery = typeof error.details.recovery === 'string' ? error.details.recovery : undefined;
      const appendRecovery = recovery && !error.message.includes(recovery) ? ` Recover with: ${recovery}` : '';
      const override = error.code === 'DUPLICATE_TASK' ? ' Pass --allow-duplicate only if a second task is intended.' : '';
      return `${error.message}${appendRecovery}${override}`;
    }
    case 'TASK_COMMIT_UNCERTAIN': {
      const taskId = typeof error.details.taskId === 'string' ? shortTaskId(error.details.taskId) : target;
      const rev = typeof error.details.revision === 'number' ? ` at r${error.details.revision}` : '';
      return `${error.message} Inspect authoritative tasks.json with \`hypersabmemory task show ${taskId}\`${rev} before retrying.`;
    }
    case 'LEASE_EXPIRED':
      return `${error.message} Run: hypersabmemory task resume ${target} --agent <your-agent-id>`;
    case 'REVISION_CONFLICT': {
      const expected = error.details.expectedRevision;
      const current = error.details.currentRevision;
      return `${error.message} (expected r${expected}, current r${current}). Inspect latest state via \`hypersabmemory task show ${target}\` before retrying.`;
    }
    case 'EVIDENCE_REQUIRED':
      return `${error.message} Pass --evidence <path> and --check "<result>" before using --complete.`;
    case 'CAPSULE_BUDGET_EXCEEDED': {
      const est = typeof error.details.estimatedTokens === 'number' ? error.details.estimatedTokens : undefined;
      const limit = typeof error.details.limit === 'number' ? error.details.limit : 600;
      const detail = est !== undefined && !error.message.includes(`${est}/${limit}`) ? ` (${est}/${limit})` : '';
      return `${error.message}${detail} Shorten strings or use --replace / move detail into referenced files. Do not run task release until the failed checkpoint is re-run.`;
    }
    default:
      return error.message;
  }
}
