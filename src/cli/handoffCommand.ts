/**
 * HyperSABMemory — Handoff Command Engine
 * Builds a paste-ready forward handoff brief (<= 600 tokens) or a deterministic
 * captain's-log retrospective rendered purely from local ledgers (no LLM/network).
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { readActiveTasks, readStoreRecords } from './cliUtils.js';
import { formatRelay, restoreTaskContext, type RestoredTaskContext } from '../harness/taskContext.js';
import { projectTask } from '../harness/taskProjection.js';
import { buildSurgicalEditSlice, resolveTaskReference, type SurgicalSliceMode } from '../harness/surgicalSlice.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';
import { StructuralGraphEngine } from '../memory/structuralGraph.js';
import type { MemoryRecord } from '../memory/sqliteStore.js';
import { TaskLedger, type TaskRecord } from '../memory/taskLedger.js';

const execFileAsync = promisify(execFile);

const TOKEN_BUDGET = 600;
const FACT_LIMIT = 8;
const TASK_LIMIT = 4;
const NEXT_STEP_LIMIT = 6;
const CHECKPOINT_LIMIT = 5;

export interface HandoffOptions {
  story?: boolean;
  surgical?: boolean;
  taskId?: string;
  sliceMode?: SurgicalSliceMode;
  experimentalAst?: boolean;
}

const CATEGORY_RANK: Record<MemoryRecord['category'], number> = {
  architecture: 0,
  decision: 1,
  bug: 2,
  symbol: 3,
  general: 4
};

function isActive(record: MemoryRecord): boolean {
  return (record.status ?? 'active') === 'active';
}

async function gitLines(
  workspaceDir: string,
  args: string[],
  options: { preserveLeadingWhitespace?: boolean } = {}
): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: workspaceDir });
    return stdout
      .split('\n')
      .map((line) => (options.preserveLeadingWhitespace ? line.replace(/\r$/, '').trimEnd() : line.trim()))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function parsePorcelainPaths(statusLines: string[]): string[] {
  return statusLines.map((line) => line.slice(3).trim()).filter(Boolean);
}

async function focusLines(workspaceDir: string): Promise<string[]> {
  const branchLines = await gitLines(workspaceDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branchLines.length === 0) return [];
  const statusLines = await gitLines(workspaceDir, ['status', '--porcelain'], { preserveLeadingWhitespace: true });
  const files = parsePorcelainPaths(statusLines);
  const detail = files.length
    ? `${files.length} uncommitted file(s): ${files.slice(0, 5).join(', ')}`
    : 'working tree clean';
  return [`- branch ${branchLines[0]} | ${detail}`];
}

async function checkpointLines(workspaceDir: string, limit: number): Promise<string[]> {
  // Same `checkpoint:` subject convention the AutoCommitEngine writes.
  const lines = await gitLines(
    workspaceDir,
    ['log', `-n${limit}`, '--grep=^checkpoint:', '--pretty=format:%h %s']
  );
  return lines.map((line) => `- ${line}`);
}

async function countCheckpoints(workspaceDir: string): Promise<number> {
  const lines = await gitLines(
    workspaceDir,
    ['rev-list', '--count', '--grep=^checkpoint:', 'HEAD']
  );
  const count = Number.parseInt(lines[0] ?? '', 10);
  return Number.isFinite(count) ? count : 0;
}

interface ProjectedFactEntry {
  record: MemoryRecord;
  retiredBy: string[];
  retainedBy: string[];
}

function shortTaskId(id: string): string {
  return id.length > 13 ? id.slice(0, 13) : id;
}

function projectFactsForTasks(
  records: MemoryRecord[],
  taskEntries: ActiveTaskWithFreshness[]
): ProjectedFactEntry[] {
  const active = records.filter(isActive);
  if (taskEntries.length === 0) {
    return active.map((record) => ({ record, retiredBy: [], retainedBy: [] }));
  }
  const projections = taskEntries.map((entry) => ({
    shortId: shortTaskId(entry.task.id),
    projection: projectTask(entry.task)
  }));
  const entries: ProjectedFactEntry[] = [];
  for (const record of active) {
    if (projections.length === 1) {
      const projected = projections[0].projection.projectMemoryRecord(record);
      if (projected) entries.push({ record: projected, retiredBy: [], retainedBy: [] });
      continue;
    }
    const perTask = projections.map((p) => ({
      shortId: p.shortId,
      projected: p.projection.projectMemoryRecord(record)
    }));
    const retained = perTask.filter((item) => item.projected !== null);
    if (retained.length === 0) continue;
    const retiredBy = perTask
      .filter((item) => item.projected === null || item.projected.content !== record.content)
      .map((item) => item.shortId);
    const retainedBy = perTask
      .filter((item) => item.projected !== null && item.projected.content === record.content)
      .map((item) => item.shortId);
    if (retiredBy.length === 0) {
      entries.push({ record, retiredBy: [], retainedBy: [] });
    } else if (retainedBy.length === 0) {
      const distinct = [...new Set(retained.map((item) => item.projected!.content))];
      const displayContent = distinct.length === 1 ? distinct[0] : record.content;
      entries.push({
        record: { ...record, content: displayContent },
        retiredBy: distinct.length === 1 ? [] : retiredBy,
        retainedBy: distinct.length === 1 ? [] : retained.map((item) => item.shortId)
      });
    } else {
      entries.push({ record, retiredBy, retainedBy });
    }
  }
  return entries;
}

function topFacts(entries: ProjectedFactEntry[]): ProjectedFactEntry[] {
  return [...entries]
    .sort((a, b) => {
      const rank = CATEGORY_RANK[a.record.category] - CATEGORY_RANK[b.record.category];
      if (rank !== 0) return rank;
      return b.record.timestamp.localeCompare(a.record.timestamp);
    })
    .slice(0, FACT_LIMIT);
}

function formatFactEntry({ record, retiredBy, retainedBy }: ProjectedFactEntry): string {
  const scope = retiredBy.length > 0
    ? `; retired by ${retiredBy.join(', ')}; active in ${retainedBy.join(', ')}`
    : '';
  return `- [${record.category}${scope}] ${record.content}`;
}

function topActiveTasks(tasks: TaskRecord[]): TaskRecord[] {
  return [...tasks]
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id))
    .slice(0, TASK_LIMIT);
}

interface TaskFreshness {
  leaseExpired: boolean;
  staleSources: string[];
}

interface ActiveTaskWithFreshness {
  task: TaskRecord;
  freshness: TaskFreshness;
  context: RestoredTaskContext;
}

function inspectTaskFreshness(task: TaskRecord, context: RestoredTaskContext): TaskFreshness {
  const leaseExpired =
    typeof task.leaseExpiresAt === 'string' &&
    Number.isFinite(Date.parse(task.leaseExpiresAt)) &&
    Date.parse(task.leaseExpiresAt) <= Date.now();

  const refs = [...context.sources, ...context.evidence];
  if (refs.length === 0) {
    return { leaseExpired, staleSources: [] };
  }

  const stale = new Set<string>();
  for (const item of refs) {
    if (item.classification !== 'SUPERSEDED' && item.status !== 'current') {
      stale.add(item.path);
    }
  }
  return { leaseExpired, staleSources: Array.from(stale) };
}

function formatTaskLine({ task, freshness }: ActiveTaskWithFreshness): string {
  const shortId = shortTaskId(task.id);
  const owner = task.owner ? (freshness.leaseExpired ? ' (lease expired)' : ` (${task.owner})`) : '';
  const safeSummary = task.summary?.trim()
    ? projectTask(task).filterStatementLines(task.summary.trim())
    : '';
  const summary = freshness.staleSources.length > 0
    ? ` — [stale sources: ${freshness.staleSources.slice(0, 3).join(', ')} — re-read before relying]`
    : (safeSummary ? ` — ${safeSummary}` : '');
  return `- [${task.state}${owner}] ${shortId}: ${task.goal}${summary}`;
}

function openNextSteps(records: MemoryRecord[], taskEntries: ActiveTaskWithFreshness[]): string[] {
  const steps = new Set<string>();
  const projections = taskEntries.map((entry) => ({
    shortId: shortTaskId(entry.task.id),
    projection: projectTask(entry.task)
  }));
  for (const { task, freshness } of taskEntries) {
    const shortId = shortTaskId(task.id);
    const projectedNext = projectTask(task).active.nextAction.trim();
    const step = freshness.staleSources.length > 0
      ? `Re-verify stale sources for task ${shortId} (${freshness.staleSources.slice(0, 2).join(', ')})`
      : projectedNext;
    if (step) steps.add(`[${shortId}] ${step}`);
    if (steps.size >= NEXT_STEP_LIMIT) return Array.from(steps);
  }
  for (const record of records.filter(isActive)) {
    const rawStep = record.nextSteps?.trim();
    if (!rawStep) continue;
    if (projections.length === 0) {
      steps.add(`[memory] ${rawStep}`);
    } else if (projections.length === 1) {
      const projectedRec = projections[0].projection.projectMemoryRecord(record);
      const step = projectedRec?.nextSteps?.trim();
      if (step) steps.add(`[memory] ${step}`);
    } else {
      const perTask = projections.map((p) => {
        const projectedRec = p.projection.projectMemoryRecord(record);
        return {
          shortId: p.shortId,
          step: projectedRec ? (projectedRec.nextSteps?.trim() ?? '') : ''
        };
      });
      const activeForStep = perTask.filter((item) => item.step.length > 0);
      if (activeForStep.length === 0) continue;
      const retiredForStep = perTask.filter((item) => item.step.length === 0).map((item) => item.shortId);
      const distinctSteps = [...new Set(activeForStep.map((item) => item.step))];
      if (retiredForStep.length === 0 && distinctSteps.length === 1) {
        steps.add(`[memory] ${distinctSteps[0]}`);
      } else if (distinctSteps.length === 1) {
        const activeIds = activeForStep.map((item) => item.shortId).join(', ');
        steps.add(`[memory; retired by ${retiredForStep.join(', ')}; active in ${activeIds}] ${distinctSteps[0]}`);
      } else {
        for (const item of activeForStep) {
          steps.add(`[memory; scope ${item.shortId}] ${item.step}`);
          if (steps.size >= NEXT_STEP_LIMIT) break;
        }
      }
    }
    if (steps.size >= NEXT_STEP_LIMIT) break;
  }
  return Array.from(steps);
}

async function buildForwardBrief(workspaceDir: string, budget: number = TOKEN_BUDGET): Promise<string> {
  const records = readStoreRecords(workspaceDir);
  const activeTasks: ActiveTaskWithFreshness[] = topActiveTasks(readActiveTasks(workspaceDir)).map(task => {
    const context = restoreTaskContext(workspaceDir, task);
    return { task, context, freshness: inspectTaskFreshness(task, context) };
  });
  const [focus, checkpoints] = await Promise.all([
    focusLines(workspaceDir),
    checkpointLines(workspaceDir, CHECKPOINT_LIMIT)
  ]);
  const projectedFacts = projectFactsForTasks(records, activeTasks);
  const facts = topFacts(projectedFacts);
  const nextSteps = openNextSteps(records, activeTasks);

  // Priority-based section selection: protect active focus, tasks, warnings, and next steps
  // so unrelated facts or long checkpoint lists cannot displace essential continuation state.
  const taskItems = activeTasks.flatMap((entry) => [
    formatTaskLine(entry),
    formatRelay(entry.context)
  ]);

  return TokenCompressor.compressStructuredSections([
    {
      id: 'title',
      protect: true,
      priority: 100,
      items: ['# HyperSABMemory Handoff']
    },
    {
      id: 'focus',
      protect: true,
      priority: 95,
      heading: '## Active focus',
      items: focus.length > 0 ? focus : ['- no git state captured']
    },
    ...(taskItems.length > 0
      ? [{
          id: 'tasks',
          protect: true,
          priority: 90,
          heading: '## Active tasks',
          items: taskItems
        }]
      : []),
    {
      id: 'next',
      protect: true,
      priority: 85,
      heading: '## Open next steps',
      items: nextSteps.length > 0 ? nextSteps.map((step) => `- ${step}`) : ['- none recorded']
    },
    {
      id: 'facts',
      priority: 60,
      heading: '## Top active facts (workspace memory, unverified)',
      items: facts.length > 0 ? facts.map(formatFactEntry) : [],
      emptyLine: '- none recorded'
    },
    {
      id: 'checkpoints',
      priority: 40,
      heading: '## Recent checkpoints',
      items: checkpoints,
      emptyLine: '- none found'
    }
  ], budget, { separator: '\n\n' });
}

async function buildStoryBrief(workspaceDir: string): Promise<string> {
  const today = new Date().toISOString().slice(0, 10);
  const records = readStoreRecords(workspaceDir);
  const activeTasks = readActiveTasks(workspaceDir);
  const learnedToday = records.filter((r) => r.timestamp?.slice(0, 10) === today).length;
  const forgottenToday = records.filter(
    (r) => r.status === 'forgotten' && r.invalidAt?.slice(0, 10) === today
  ).length;
  const [checkpoints, graphNodes] = await Promise.all([
    countCheckpoints(workspaceDir),
    Promise.resolve(new StructuralGraphEngine(workspaceDir).getGraphData().nodes.length)
  ]);

  const lines: string[] = [
    `# Captain's Log — ${today}`,
    '',
    'Rendered purely from local ledgers (store timestamps, git log, graph.json). No model calls.',
    '',
    `- Facts learned today: ${learnedToday}`,
    `- Facts forgotten today: ${forgottenToday}`,
    `- Checkpoints recorded: ${checkpoints}`,
    `- Graph nodes mapped: ${graphNodes}`,
    ...(activeTasks.length > 0 ? [`- Active tasks open: ${activeTasks.length}`] : [])
  ];

  return TokenCompressor.compressText(lines.join('\n'), TOKEN_BUDGET);
}

/**
 * Builds the handoff brief. Forward mode is a paste-ready markdown brief under
 * the token budget; story mode is a byte-stable retrospective of today's ledgers.
 */
export async function buildHandoffBrief(
  workspaceDir: string,
  options: HandoffOptions = {}
): Promise<string> {
  if (options.story && options.surgical) {
    throw new Error('--story and --surgical cannot be combined.');
  }
  if (options.sliceMode && !options.surgical) {
    throw new Error('--slice-mode requires --surgical.');
  }
  if (options.surgical) {
    if (!options.taskId || !options.taskId.trim()) {
      throw new Error('--surgical requires --task <id>.');
    }
    if (options.sliceMode && options.sliceMode !== 'full' && options.sliceMode !== 'framing-only') {
      throw new Error(`Invalid --slice-mode "${options.sliceMode}". Expected "full" or "framing-only".`);
    }
    const ledger = new TaskLedger(workspaceDir);
    const task = resolveTaskReference(ledger, options.taskId.trim());
    return buildSurgicalEditSlice(workspaceDir, task, {
      sliceMode: options.sliceMode ?? 'full',
      ...(options.experimentalAst === true ? { experimentalAst: true } : {})
    }).text;
  }
  if (options.taskId) {
    throw new Error('--task requires --surgical.');
  }
  return options.story ? buildStoryBrief(workspaceDir) : buildForwardBrief(workspaceDir);
}
