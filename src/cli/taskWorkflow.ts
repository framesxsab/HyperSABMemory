/**
 * HyperSABMemory — Engineering Task Workflow Operations
 * Thin, ergonomic workflow helpers built directly over TaskLedger and restoreTaskContext.
 * Never bypasses lease ownership, revision checks, or capsule token budgets.
 */

import * as os from 'node:os';
import {
  TaskError,
  TaskLedger,
  type TaskRecord,
  type TaskState
} from '../memory/taskLedger.js';
import {
  restoreTaskContext,
  type RestoredTaskContext
} from '../harness/taskContext.js';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';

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
  leaseMinutes?: number;
  claim?: boolean;
}

export interface StartTaskResult {
  task: TaskRecord;
  shortId: string;
  context: RestoredTaskContext;
  agentId: string;
  claimed: boolean;
  usedDefaultAcceptance: boolean;
}

export interface ShowTaskResult {
  task: TaskRecord;
  shortId: string;
  context: RestoredTaskContext;
}

export interface CheckpointTaskWorkflowInput {
  agent?: string;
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
}

export interface CheckpointTaskWorkflowResult {
  task: TaskRecord;
  shortId: string;
  context: RestoredTaskContext;
  agentId: string;
  rememberedDecisions: string[];
}

export interface ResumeTaskInput {
  agent?: string;
  leaseMinutes?: number;
}

export interface ResumeTaskResult {
  task: TaskRecord;
  shortId: string;
  context: RestoredTaskContext;
  agentId: string;
  action: 'acquired' | 'renewed';
  previousOwner?: string;
  leaseWasExpired: boolean;
}

export interface ReleaseTaskInput {
  agent?: string;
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

export function resolveAgentId(explicit?: string): string {
  const fromArg = explicit?.trim();
  if (fromArg) return fromArg.slice(0, 128);
  const fromEnv = process.env.HYPERSABMEMORY_AGENT?.trim();
  if (fromEnv) return fromEnv.slice(0, 128);
  let user = 'dev';
  try {
    user = os.userInfo().username?.trim() || 'dev';
  } catch {
    user = process.env.USERNAME?.trim() || process.env.USER?.trim() || 'dev';
  }
  return `cli:${user}`.slice(0, 128);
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
  const ledger = new TaskLedger(workspaceDir);
  const agentId = resolveAgentId(input.agent);
  const cleanedAcceptance = (input.acceptanceCriteria ?? []).map((item) => item.trim()).filter(Boolean);
  const usedDefaultAcceptance = cleanedAcceptance.length === 0;
  const acceptanceCriteria = usedDefaultAcceptance
    ? ['Goal verified against current source and checks']
    : cleanedAcceptance;

  let task = ledger.create({
    goal: input.goal,
    acceptanceCriteria,
    constraints: input.constraints,
    sourceRefs: input.sourcePaths,
    decisions: input.decisions,
    summary: input.summary,
    nextAction: input.nextAction
  });

  const shouldClaim = input.claim !== false;
  if (shouldClaim) {
    task = ledger.claim({
      taskId: task.id,
      agentId,
      action: 'acquire',
      leaseMinutes: input.leaseMinutes
    });
  }

  return {
    task,
    shortId: shortTaskId(task.id),
    context: restoreTaskContext(workspaceDir, task),
    agentId,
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
      task,
      shortId: shortTaskId(task.id),
      leaseStatus: context.lease.status,
      stalePaths,
      estimatedTokens: context.estimatedTokens,
      warningsCount: context.warnings.length
    };
  });
}

export function showTask(workspaceDir: string, selector?: string): ShowTaskResult {
  const ledger = new TaskLedger(workspaceDir);
  const task = resolveTask(ledger, selector);
  return {
    task,
    shortId: shortTaskId(task.id),
    context: restoreTaskContext(workspaceDir, task)
  };
}

export function checkpointTask(
  workspaceDir: string,
  selector: string | undefined,
  input: CheckpointTaskWorkflowInput
): CheckpointTaskWorkflowResult {
  const ledger = new TaskLedger(workspaceDir);
  const current = resolveTask(ledger, selector);
  const agentId = resolveAgentId(input.agent);
  const replace = input.replace === true;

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

  const updated = ledger.checkpoint({
    taskId: current.id,
    agentId,
    expectedRevision: input.revision ?? current.revision,
    leaseGeneration: current.leaseGeneration,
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
  });

  const rememberedDecisions: string[] = [];
  if (input.rememberDecisions && input.decisions?.length) {
    const memory = new TemporalMemoryEngine(workspaceDir);
    const artifactPaths = [
      ...new Set([
        ...updated.evidenceRefs.map((ref) => ref.path),
        ...updated.sourceRefs.map((ref) => ref.path)
      ])
    ];
    for (const rawDecision of input.decisions) {
      const cleaned = rawDecision.trim();
      if (!cleaned) continue;
      memory.remember('decision', cleaned, ['task-decision', shortTaskId(updated.id)], {
        intent: `Task ${shortTaskId(updated.id)}: ${updated.goal}`,
        ...(artifactPaths.length > 0 ? { artifacts: artifactPaths.slice(0, 8) } : {}),
        ...(updated.nextAction ? { nextSteps: updated.nextAction } : {})
      });
      rememberedDecisions.push(cleaned);
    }
  }

  return {
    task: updated,
    shortId: shortTaskId(updated.id),
    context: restoreTaskContext(workspaceDir, updated),
    agentId,
    rememberedDecisions
  };
}

export function resumeTask(workspaceDir: string, selector?: string, input: ResumeTaskInput = {}): ResumeTaskResult {
  const ledger = new TaskLedger(workspaceDir);
  const current = resolveTask(ledger, selector);
  const agentId = resolveAgentId(input.agent);
  const preContext = restoreTaskContext(workspaceDir, current);
  const isSameOwnerActive = current.owner === agentId && preContext.lease.status === 'active';

  const updated = isSameOwnerActive
    ? ledger.claim({
        taskId: current.id,
        agentId,
        action: 'renew',
        leaseMinutes: input.leaseMinutes,
        leaseGeneration: current.leaseGeneration
      })
    : ledger.claim({
        taskId: current.id,
        agentId,
        action: 'acquire',
        leaseMinutes: input.leaseMinutes
      });

  return {
    task: updated,
    shortId: shortTaskId(updated.id),
    context: restoreTaskContext(workspaceDir, updated),
    agentId,
    action: isSameOwnerActive ? 'renewed' : 'acquired',
    previousOwner: current.owner,
    leaseWasExpired: preContext.lease.status === 'expired'
  };
}

export function releaseTask(workspaceDir: string, selector?: string, input: ReleaseTaskInput = {}): ReleaseTaskResult {
  const ledger = new TaskLedger(workspaceDir);
  let current = resolveTask(ledger, selector);
  const agentId = resolveAgentId(input.agent);

  if (input.summary !== undefined || input.nextAction !== undefined) {
    current = ledger.checkpoint({
      taskId: current.id,
      agentId,
      expectedRevision: current.revision,
      leaseGeneration: current.leaseGeneration,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.nextAction !== undefined ? { nextAction: input.nextAction } : {})
    });
  }

  const released = ledger.claim({
    taskId: current.id,
    agentId,
    action: 'release',
    leaseGeneration: current.leaseGeneration
  });

  return {
    task: released,
    shortId: shortTaskId(released.id),
    context: restoreTaskContext(workspaceDir, released),
    agentId
  };
}

export function formatTaskError(error: unknown, selectorHint?: string): string {
  if (!(error instanceof TaskError || error instanceof TaskWorkflowError)) {
    return error instanceof Error ? error.message : String(error);
  }
  const target = selectorHint || '<task-id>';
  switch (error.code) {
    case 'CLAIM_CONFLICT': {
      const owner = typeof error.details.owner === 'string' ? error.details.owner : 'another agent';
      const exp = typeof error.details.leaseExpiresAt === 'string' ? error.details.leaseExpiresAt : 'unknown';
      return `${error.message} Held by ${owner} until ${exp}. Wait for expiry or ask ${owner} to run: hypersabmemory task release ${target} --agent ${owner}`;
    }
    case 'NOT_TASK_OWNER': {
      const owner = typeof error.details.owner === 'string' ? error.details.owner : 'nobody';
      return `${error.message} Current owner: ${owner}. Inspect with \`hypersabmemory task show ${target}\` or claim with \`hypersabmemory task resume ${target}\` if released/expired.`;
    }
    case 'LEASE_EXPIRED':
      return `${error.message} Run: hypersabmemory task resume ${target}`;
    case 'REVISION_CONFLICT': {
      const expected = error.details.expectedRevision;
      const current = error.details.currentRevision;
      return `${error.message} (expected r${expected}, current r${current}). Inspect latest state via \`hypersabmemory task show ${target}\` before retrying.`;
    }
    case 'EVIDENCE_REQUIRED':
      return `${error.message} Pass --evidence <path> and --check "<result>" before using --complete.`;
    case 'CAPSULE_BUDGET_EXCEEDED':
      return `${error.message} Shorten strings or use --replace / move detail into referenced files.`;
    default:
      return error.message;
  }
}
