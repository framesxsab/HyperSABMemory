/**
 * HyperSABMemory — Handoff Command Engine
 * Builds a paste-ready forward handoff brief (<= 600 tokens) or a deterministic
 * captain's-log retrospective rendered purely from local ledgers (no LLM/network).
 */

import { observe } from '../harness/requestTrace.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { readActiveTasks, readStoreRecords, readTaskLedgerState } from './cliUtils.js';
import { formatRelay, restoreTaskContext, type RestoredTaskContext } from '../harness/taskContext.js';
import { projectTask, splitStatementUnits, type StatementUnit } from '../harness/taskProjection.js';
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
  acceptedBy: string[];
}

interface TaskScopeProjection {
  shortId: string;
  projection: ReturnType<typeof projectTask>;
  activeDecisionKeys: Set<string>;
  activeNextActionKeys: Set<string>;
}

interface ScopedStatementGroup {
  text: string;
  retiredBy: string[];
  acceptedBy: string[];
}

function shortTaskId(id: string): string {
  return id.length > 13 ? id.slice(0, 13) : id;
}

function normalizeStatementKey(value: string): string {
  return value
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[;；.。]+$/u, '')
    .trim();
}

function buildTaskScopeProjections(tasks: TaskRecord[]): TaskScopeProjection[] {
  return tasks.map((task) => {
    const projection = projectTask(task);
    const activeDecisionKeys = new Set<string>();
    for (const decision of projection.active.decisions) {
      const key = normalizeStatementKey(decision);
      if (key) activeDecisionKeys.add(key);
    }
    const activeNextActionKeys = new Set<string>();
    for (const unit of splitStatementUnits(projection.active.nextAction)) {
      const key = normalizeStatementKey(unit.text);
      if (key) activeNextActionKeys.add(key);
      const fullKey = normalizeStatementKey(unit.fullText);
      if (fullKey) activeNextActionKeys.add(fullKey);
    }
    return {
      shortId: shortTaskId(task.id),
      projection,
      activeDecisionKeys,
      activeNextActionKeys
    };
  });
}

function isUnitRetiredBy(
  taskProj: TaskScopeProjection,
  recordRetired: boolean,
  unit: StatementUnit
): boolean {
  if (recordRetired) return true;
  const { allowsDecision, allowsStatement } = taskProj.projection;
  return (
    !allowsDecision(unit.text) ||
    !allowsDecision(unit.fullText) ||
    !allowsStatement(unit.rawSegment) ||
    !allowsStatement(unit.fullText)
  );
}

function isContentUnitAccepted(
  taskProj: TaskScopeProjection,
  recordContentKey: string,
  unit: StatementUnit
): boolean {
  const keys = taskProj.activeDecisionKeys;
  const textKey = normalizeStatementKey(unit.text);
  const fullKey = normalizeStatementKey(unit.fullText);
  return (
    (textKey.length > 0 && keys.has(textKey)) ||
    (fullKey.length > 0 && keys.has(fullKey)) ||
    (recordContentKey.length > 0 && keys.has(recordContentKey))
  );
}

function rejoinStatementUnits(units: StatementUnit[]): string {
  const lines = new Map<number, Map<number, StatementUnit[]>>();
  for (const unit of units) {
    let pipeMap = lines.get(unit.lineIndex);
    if (!pipeMap) {
      pipeMap = new Map<number, StatementUnit[]>();
      lines.set(unit.lineIndex, pipeMap);
    }
    let bucket = pipeMap.get(unit.pipeIndex);
    if (!bucket) {
      bucket = [];
      pipeMap.set(unit.pipeIndex, bucket);
    }
    bucket.push(unit);
  }
  const renderedLines: string[] = [];
  for (const pipeMap of lines.values()) {
    const pipeGroups = Array.from(pipeMap.values());
    const renderedPipes = pipeGroups.map((bucket) => {
      const prefix = bucket[0]?.prefix ?? '';
      const body = bucket
        .map((unit, idx) => (idx < bucket.length - 1 ? unit.text + (unit.joinAfter || '; ') : unit.text))
        .join('')
        .trimEnd();
      return `${prefix}${body}`;
    });
    const lineParts: string[] = [];
    for (let i = 0; i < renderedPipes.length; i += 1) {
      const sep = i < renderedPipes.length - 1
        ? (pipeGroups[i][pipeGroups[i].length - 1]?.pipeAfter || ' | ')
        : '';
      lineParts.push(renderedPipes[i] + sep);
    }
    const line = lineParts.join('').trimEnd();
    if (line.trim()) renderedLines.push(line);
  }
  return renderedLines.join('\n');
}

function groupScopedStatements(
  rawText: string,
  perTask: Array<{ taskProj: TaskScopeProjection; projected: MemoryRecord | null }>,
  acceptsUnit: (taskProj: TaskScopeProjection, projected: MemoryRecord | null, unit: StatementUnit) => boolean,
  isFieldRetired: (projected: MemoryRecord | null) => boolean = (projected) => projected === null
): ScopedStatementGroup[] {
  const units = splitStatementUnits(rawText);
  if (units.length === 0) return [];
  const groups = new Map<string, { units: StatementUnit[]; retiredBy: string[]; acceptedBy: string[] }>();
  for (const unit of units) {
    const retiredBy: string[] = [];
    const acceptedBy: string[] = [];
    for (const item of perTask) {
      if (isUnitRetiredBy(item.taskProj, isFieldRetired(item.projected), unit)) {
        retiredBy.push(item.taskProj.shortId);
      } else if (acceptsUnit(item.taskProj, item.projected, unit)) {
        acceptedBy.push(item.taskProj.shortId);
      }
    }
    if (retiredBy.length === perTask.length) continue;
    const effectiveAccepted = retiredBy.length > 0 ? acceptedBy : [];
    const key = `${retiredBy.join('\0')}\x01${effectiveAccepted.join('\0')}`;
    let group = groups.get(key);
    if (!group) {
      group = { units: [], retiredBy, acceptedBy: effectiveAccepted };
      groups.set(key, group);
    }
    group.units.push(unit);
  }
  const out: ScopedStatementGroup[] = [];
  for (const group of groups.values()) {
    const text = rejoinStatementUnits(group.units);
    if (!text.trim()) continue;
    out.push({ text, retiredBy: group.retiredBy, acceptedBy: group.acceptedBy });
  }
  return out;
}

function formatScopeSuffix(retiredBy: string[], acceptedBy: string[]): string {
  if (retiredBy.length === 0) return '';
  const acceptance = acceptedBy.length > 0
    ? `active in ${acceptedBy.join(', ')}`
    : 'not explicitly accepted';
  return `; retired by ${retiredBy.join(', ')}; ${acceptance}`;
}

function projectFactsForTasks(
  records: MemoryRecord[],
  projections: TaskScopeProjection[]
): ProjectedFactEntry[] {
  const active = records.filter(isActive);
  if (projections.length === 0) {
    return active.map((record) => ({ record, retiredBy: [], acceptedBy: [] }));
  }
  const entries: ProjectedFactEntry[] = [];
  for (const record of active) {
    const perTask = projections.map((taskProj) => ({
      taskProj,
      projected: taskProj.projection.projectMemoryRecord(record)
    }));
    const retained = perTask.filter((item) => item.projected !== null);
    if (retained.length === 0) continue;
    if (perTask.every((item) => item.projected === record)) {
      entries.push({ record, retiredBy: [], acceptedBy: [] });
      continue;
    }
    const recordContentKey = normalizeStatementKey(record.content);
    const groups = groupScopedStatements(
      record.content,
      perTask,
      (taskProj, _projected, unit) => isContentUnitAccepted(taskProj, recordContentKey, unit)
    );
    for (const group of groups) {
      entries.push({
        record: { ...record, content: group.text },
        retiredBy: group.retiredBy,
        acceptedBy: group.acceptedBy
      });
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

function formatFactEntry({ record, retiredBy, acceptedBy }: ProjectedFactEntry): string {
  return `- [${record.category}${formatScopeSuffix(retiredBy, acceptedBy)}] ${record.content}`;
}

function sortActiveTasks(tasks: TaskRecord[]): TaskRecord[] {
  return [...tasks]
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id));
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

function openNextSteps(
  records: MemoryRecord[],
  taskEntries: ActiveTaskWithFreshness[],
  projections: TaskScopeProjection[]
): string[] {
  const steps = new Set<string>();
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
      if (steps.size >= NEXT_STEP_LIMIT) break;
      continue;
    }
    const perTask = projections.map((taskProj) => ({
      taskProj,
      projected: taskProj.projection.projectMemoryRecord(record)
    }));
    const retained = perTask.filter((item) => item.projected !== null);
    if (retained.length === 0) continue;
    if (perTask.every((item) => item.projected !== null && (item.projected.nextSteps?.trim() ?? '') === rawStep)) {
      steps.add(`[memory] ${rawStep}`);
      if (steps.size >= NEXT_STEP_LIMIT) break;
      continue;
    }
    const recordContentKey = normalizeStatementKey(record.content);
    const contentUnits = splitStatementUnits(record.content);
    const acceptedWholeRecord = new Set<string>();
    for (const item of perTask) {
      if (item.projected === null || contentUnits.length === 0) continue;
      const allAccepted = contentUnits.every((unit) =>
        !isUnitRetiredBy(item.taskProj, false, unit) &&
        isContentUnitAccepted(item.taskProj, recordContentKey, unit)
      );
      if (allAccepted) acceptedWholeRecord.add(item.taskProj.shortId);
    }
    const groups = groupScopedStatements(
      rawStep,
      perTask,
      (taskProj, _projected, unit) => {
        const textKey = normalizeStatementKey(unit.text);
        const fullKey = normalizeStatementKey(unit.fullText);
        return (
          (textKey.length > 0 && (taskProj.activeNextActionKeys.has(textKey) || taskProj.activeDecisionKeys.has(textKey))) ||
          (fullKey.length > 0 && (taskProj.activeNextActionKeys.has(fullKey) || taskProj.activeDecisionKeys.has(fullKey))) ||
          acceptedWholeRecord.has(taskProj.shortId)
        );
      },
      (projected) => projected === null || !projected.nextSteps?.trim()
    );
    for (const group of groups) {
      steps.add(`[memory${formatScopeSuffix(group.retiredBy, group.acceptedBy)}] ${group.text}`);
      if (steps.size >= NEXT_STEP_LIMIT) break;
    }
    if (steps.size >= NEXT_STEP_LIMIT) break;
  }
  return Array.from(steps);
}

async function buildForwardBrief(workspaceDir: string, budget: number = TOKEN_BUDGET): Promise<string> {
  const records = readStoreRecords(workspaceDir);
  const ledgerState = readTaskLedgerState(workspaceDir);
  const ledgerUntrusted = ledgerState.state === 'CORRUPT' || ledgerState.state === 'UNCERTAIN' || ledgerState.state === 'RECOVERABLE';
  const allActiveTasks = sortActiveTasks(ledgerState.tasks);
  const projections = buildTaskScopeProjections(allActiveTasks);
  const activeTasks: ActiveTaskWithFreshness[] = allActiveTasks.slice(0, TASK_LIMIT).map(task => {
    const context = restoreTaskContext(workspaceDir, task);
    return { task, context, freshness: inspectTaskFreshness(task, context) };
  });
  const [focus, checkpoints] = await Promise.all([
    focusLines(workspaceDir),
    checkpointLines(workspaceDir, CHECKPOINT_LIMIT)
  ]);
  // Never surface un-scoped workspace facts as active when the task ledger cannot be trusted,
  // because retired task decisions may otherwise reappear without their supersession scope.
  const projectedFacts = ledgerUntrusted ? [] : projectFactsForTasks(records, projections);
  const facts = topFacts(projectedFacts);
  observe('projected facts', t => {
    t.handoffFacts = facts.map(f => t.member(f.record.id));
    return { candidates: projectedFacts.length, selected: t.handoffFacts };
  });
  const nextSteps = ledgerUntrusted ? [] : openNextSteps(records, activeTasks, projections);

  // Priority-based section selection: protect active focus, tasks, warnings, and next steps
  // so unrelated facts or long checkpoint lists cannot displace essential continuation state.
  const taskItems = activeTasks.flatMap((entry) => [
    formatTaskLine(entry),
    formatRelay(entry.context)
  ]);
  if (ledgerState.warning) {
    taskItems.unshift(`Warning [${ledgerState.state}]: ${ledgerState.warning} Workspace facts withheld until task state is inspected or recovered.`);
  }
  const omittedTaskCount = allActiveTasks.length - activeTasks.length;
  if (omittedTaskCount > 0) {
    taskItems.push(`(+${omittedTaskCount} more active task${omittedTaskCount === 1 ? '' : 's'} omitted; run \`hypersabmemory task list\` to view all.)`);
  }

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
          heading: '## Active tasks (task-scoped)',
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
