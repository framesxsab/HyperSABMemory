/**
 * HyperSABMemory — Unified Cross-Agent Continuity & Recovery Command (hardened)
 *
 * One low-friction command (`hypersabmemory recover`) that works across Codex,
 * Gemini/Antigravity, Claude Code, and generic terminals:
 *   - Auto-selects the sole active task without requiring a task ID.
 *   - Fails closed (`TASK_NOT_FOUND`, exit 1) on unknown task IDs instead of returning unrelated state.
 *   - Safely lists candidates (exit 2) and blocks blind `--claim` when multiple tasks exist.
 *   - Protects existing handoff files (`flag: 'wx'`) unless `--force` is passed explicitly.
 *   - Guarantees `--format json` always outputs valid JSON or fails explicitly (`BUDGET_TOO_SMALL`).
 *   - Applies centralized secret redaction across text, Markdown, JSON, and written files.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  captureSessionRecovery,
  recordSessionSnapshot,
  redactSessionText,
  type SessionRecoveryReport
} from '../harness/sessionRecovery.js';
import { checkContainedWorkspacePath } from '../harness/gitWorktree.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';
import { writeAtomicText } from '../memory/fileLock.js';
import { buildContextBlock } from '../memory/contextBlock.js';
import type { MemoryRecord } from '../memory/sqliteStore.js';
import { TaskLedger, type TaskRecord } from '../memory/taskLedger.js';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';
import { tokenizeSearchQuery } from '../memory/hybridSearch.js';
import { projectTask } from '../harness/taskProjection.js';
import { resumeTask, TaskWorkflowError } from './taskWorkflow.js';

export type RecoverFormat = 'text' | 'handoff' | 'markdown' | 'json';

export interface RecoverOptions {
  taskId?: string;
  agent?: string;
  sessionId?: string;
  leaseToken?: string;
  claim?: boolean;
  format?: RecoverFormat;
  budget?: number;
  writePath?: string;
  /** Explicitly allow overwriting an existing `--write` target file (default: false / fail-closed). */
  force?: boolean;
  explain?: boolean;
}

export interface RecoverResult {
  report: SessionRecoveryReport;
  output: string;
  estimatedTokens: number;
  budget: number;
  format: RecoverFormat;
  claimedTask?: {
    taskId: string;
    shortId: string;
    agentId: string;
    sessionId?: string;
    sessionIdGenerated?: boolean;
    leaseToken?: string;
    action: 'acquired' | 'renewed';
    leaseWasExpired: boolean;
  };
  writtenFile?: string;
  ambiguousSelection: boolean;
}

export interface HostCapability {
  host: 'codex' | 'claude-code' | 'gemini-antigravity' | 'generic-terminal';
  label: string;
  mcpConfig: string;
  lifecycleHooks: string;
  fallback: string;
  limitations: string;
}

export const HOST_CAPABILITIES: HostCapability[] = [
  {
    host: 'codex',
    label: 'OpenAI Codex',
    mcpConfig: '.codex / MCP stdio (relay or full profile)',
    lifecycleHooks: 'Opt-in experimental warm mcp_tool hooks (--native-hooks); requires authenticated channelToken',
    fallback: 'hypersabmemory recover --format handoff --write HANDOFF.md',
    limitations: 'No cold CLI hooks emitted by default; advisory-only without private channel secret.'
  },
  {
    host: 'claude-code',
    label: 'Claude Code',
    mcpConfig: '.mcp.json (JSON/JSONC, auto-wired by setup/connect)',
    lifecycleHooks: 'Advisory-only (no native hook write plan emitted)',
    fallback: 'hypersabmemory recover --format handoff --write HANDOFF.md',
    limitations: 'Context recovery runs via MCP tools or CLI recover; no automatic mid-turn denial hooks.'
  },
  {
    host: 'gemini-antigravity',
    label: 'Gemini / Antigravity',
    mcpConfig: 'MCP stdio + .agents/skills/hypersabmemory/SKILL.md',
    lifecycleHooks: 'Advisory-only (gemini-cli native hooks not yet wired)',
    fallback: 'hypersabmemory recover --format handoff --write HANDOFF.md',
    limitations: 'Antigravity skill provides workflow guidance; Gemini CLI relies on MCP or portable handoff.'
  },
  {
    host: 'generic-terminal',
    label: 'Any editor / terminal',
    mcpConfig: 'Optional (works completely offline without MCP)',
    lifecycleHooks: 'FileWatcherHook incremental snapshots (when watch is running)',
    fallback: 'hypersabmemory recover --format handoff',
    limitations: 'Manual invocation of recover/handoff required when no watcher or MCP host is running.'
  }
];

const DEFAULT_RECOVER_BUDGET = 600;

function readRelevantMemories(
  workspaceDir: string,
  report: SessionRecoveryReport,
  maxTokens: number,
  selectedTask?: TaskRecord
): string[] {
  // Do not inject unrelated memories when task selection is ambiguous or not found.
  if (report.activeTaskSelection === 'ambiguous' || report.activeTaskSelection === 'not_found') return [];
  // Fail closed when a task is selected but its authoritative TaskRecord could not be loaded.
  if (report.activeTaskId && !selectedTask) return [];
  if (!TemporalMemoryEngine.hasStoreArtifacts(workspaceDir) || maxTokens < 40) return [];
  try {
    const active = new TemporalMemoryEngine(workspaceDir).getActive();
    if (active.length === 0) return [];
    const nonSeeded = active.filter((r) => r.source !== 'seed' && !(r.tags ?? []).includes('seeded'));
    const basePool = nonSeeded.length > 0 ? nonSeeded : active;
    const projection = selectedTask ? projectTask(selectedTask) : undefined;
    // Project retired statements (content, intent, nextSteps, errorsAndFixes) and superseded
    // artifact/evidence paths BEFORE ranking and token-budget selection, without mutating storage.
    const pool = projection
      ? basePool
          .map((r) => projection.projectMemoryRecord(r))
          .filter((r): r is MemoryRecord => r !== null)
      : basePool;
    if (pool.length === 0) return [];
    const taskTerms = tokenizeSearchQuery([
      report.observed.objective ?? '',
      ...report.observed.nextActions,
      ...report.observed.blockers
    ].join(' '));
    const activePaths = projection
      ? report.observed.relevantFiles.filter((f) => projection.eligible(f))
      : report.observed.relevantFiles;
    const verifiedPaths = activePaths.filter((f) => !report.staleSources.includes(f));
    const block = buildContextBlock(pool, undefined, {
      activePaths,
      verifiedPaths,
      taskTerms,
      maxTokens: Math.min(240, maxTokens),
      maxFacts: 5
    });
    return block
      .split('\n')
      .filter((line) => line.startsWith('- ') && line !== '- (none)')
      .map((line) => redactSessionText(line, 240));
  } catch {
    return [];
  }
}

function isFreshCleanActiveClaim(report: SessionRecoveryReport): boolean {
  const ev = report.observed.lastSessionActivity?.lastEvent;
  return Boolean(
    report.uncleanTerminationDetected &&
    report.observed.leaseStatus === 'active' &&
    ev?.kind === 'recover_claim' &&
    !String(ev.outcome ?? '').includes('after_unclean')
  );
}

function formatHandoffMarkdown(
  workspaceDir: string,
  report: SessionRecoveryReport,
  budget: number,
  options: { explain?: boolean; claimedLine?: string; selectedTask?: TaskRecord }
): string {
  const obs = report.observed;
  const memoryFacts = readRelevantMemories(workspaceDir, report, budget, options.selectedTask);
  const freshActiveClaim = isFreshCleanActiveClaim(report);

  const statusSuffix = freshActiveClaim
    ? ' (active lease — not yet released)'
    : report.uncleanTerminationDetected
      ? ' (unclean exit detected)'
      : '';

  const statusItems = [
    `Status: ${report.recoveryStatus}${statusSuffix}${report.snapshotStatus === 'corrupt' ? ' (snapshot corrupt — recovered from ledger/git)' : ''}`,
    ...(report.activeTaskShortId
      ? [`Task: ${report.activeTaskShortId} [${obs.taskState ?? 'unknown'} r${obs.revision ?? 0}]${obs.owner ? ` owner:${obs.owner}` : ' unclaimed'}${obs.leaseStatus ? ` lease:${obs.leaseStatus}` : ''}`]
      : []),
    ...(options.claimedLine ? [redactSessionText(options.claimedLine)] : []),
    ...(obs.git.available
      ? [`Git: ${obs.git.branch ?? 'detached'}${obs.git.head ? ` @ ${obs.git.head}` : ''}${obs.git.dirtyFiles.length ? ` | ${obs.git.dirtyFiles.length} dirty file(s)` : ' | clean'}`]
      : ['Git: unavailable'])
  ];

  const warningItems = freshActiveClaim
    ? [
        ...report.warnings.filter((w) => !/clean exit/i.test(w)).map((w) => `- ${w}`),
        `- Lease is actively held by ${obs.owner ?? 'current agent'} (acquired via recover --claim; run \`hypersabmemory task release\` when finished).`
      ]
    : [
        ...report.warnings.map((w) => `- ${w}`),
        ...(report.uncleanTerminationDetected && obs.leaseStatus === 'active'
          ? ['- Note: lease is still active (not yet released). Run `hypersabmemory task release` for a clean handoff, or review changed files if the prior agent crashed.']
          : [])
      ];

  const candidateItems = report.candidateTasks.map(
    (c, idx) =>
      `${idx + 1}. ${c.shortId} [${c.state}${c.owner ? ` owner:${c.owner}` : ''}] r${c.revision}: ${c.goal}` +
      (c.staleSources.length ? ` (stale: ${c.staleSources.join(', ')})` : '') +
      (c.nextAction ? ` — Next: ${c.nextAction}` : '')
  );

  const sections = [
    {
      id: 'title',
      protect: true,
      priority: 100,
      items: ['# HyperSABMemory Session Recovery & Handoff']
    },
    {
      id: 'status',
      protect: true,
      priority: 98,
      heading: '## Recovery status',
      items: statusItems
    },
    ...(obs.objective
      ? [{
          id: 'objective',
          protect: true,
          priority: 96,
          heading: '## Objective (observed)',
          items: [obs.objective]
        }]
      : []),
    ...(warningItems.length > 0
      ? [{
          id: 'warnings',
          protect: true,
          priority: 94,
          heading: '## Warnings & invalidated evidence',
          items: warningItems
        }]
      : []),
    ...(candidateItems.length > 0
      ? [{
          id: 'candidates',
          protect: true,
          priority: 93,
          heading: '## Multiple active tasks — select one',
          items: [
            ...candidateItems,
            'Run: `hypersabmemory recover --task <shortId> [--agent <id> --claim]`'
          ]
        }]
      : []),
    {
      id: 'next',
      protect: true,
      priority: 92,
      heading: '## Next action',
      items: obs.nextActions.length > 0
        ? obs.nextActions.map((n) => `- ${n}`)
        : report.candidateTasks.length > 0
          ? ['- (multiple active tasks — pass --task <shortId> to view task-specific next action)']
          : ['- (unknown — inspect git diff / files before editing)']
    },
    ...(obs.blockers.length > 0 || obs.openIssues.length > 0
      ? [{
          id: 'blockers',
          protect: true,
          priority: 88,
          heading: '## Blockers & open issues',
          items: [
            ...obs.blockers.map((b) => `- Blocker: ${b}`),
            ...obs.openIssues.map((i) => `- Issue: ${i}`)
          ]
        }]
      : []),
    ...(obs.decisions.length > 0
      ? [{
          id: 'decisions',
          priority: 75,
          heading: '## Task decisions (observed/unverified)',
          items: obs.decisions.map((d) => `- ${d}`)
        }]
      : []),
    ...(obs.attemptedSolutions.length > 0
      ? [{
          id: 'attempts',
          priority: 72,
          heading: '## Attempted / rejected approaches',
          items: obs.attemptedSolutions.map((a) => `- ${a}`)
        }]
      : []),
    ...(obs.verificationResults.length > 0
      ? [{
          id: 'checks',
          priority: 70,
          heading: '## Verification results (reported/observed)',
          items: obs.verificationResults.map((v) => `- ${v}`)
        }]
      : []),
    ...(obs.relevantFiles.length > 0
      ? [{
          id: 'files',
          priority: 65,
          heading: '## Relevant files',
          items: obs.relevantFiles.slice(0, 12).map((f) =>
            report.staleSources.includes(f) ? `- ${f} [STALE — changed since pin]` : `- ${f}`
          )
        }]
      : []),
    ...(memoryFacts.length > 0
      ? [{
          id: 'memories',
          priority: 55,
          heading: report.activeTaskShortId
            ? `## Relevant workspace memories (unverified history; filtered for ${report.activeTaskShortId})`
            : '## Relevant workspace memories (workspace-wide; unverified history)',
          items: memoryFacts
        }]
      : []),
    ...(obs.completedWork.length > 0
      ? [{
          id: 'completed',
          priority: 50,
          heading: '## Completed work (reported)',
          items: obs.completedWork.map((w) => `- ${w}`)
        }]
      : []),
    ...((freshActiveClaim ? report.inferred.filter((line) => !/clean exit/i.test(line)) : report.inferred).length > 0
      ? [{
          id: 'inferred',
          priority: 40,
          heading: '## Inferred (unverified leads)',
          items: (freshActiveClaim ? report.inferred.filter((line) => !/clean exit/i.test(line)) : report.inferred).map((line) => `- ${line}`)
        }]
      : []),
    ...((report.recoveryStatus === 'git_only' || report.recoveryStatus === 'empty') && report.candidateTasks.length === 0
      ? [{
          id: 'hint',
          priority: 35,
          items: ['Tip: No active task or session snapshot yet. Start one with: hypersabmemory task start "<goal>" --next "<action>"']
        }]
      : []),
    ...(report.unknown.length > 0
      ? [{
          id: 'unknown',
          priority: 35,
          heading: '## Unknown (not recorded)',
          items: [`- ${report.unknown.join(', ')}`]
        }]
      : []),
    ...(options.explain
      ? [{
          id: 'policy',
          priority: 30,
          heading: '## Retained vs excluded data',
          items: [
            `- Note: Describes retention policy only, not a complete retrieval or ranking trace.`,
            `- Retained locally: ${report.retainedPolicy.retained.join('; ')}`,
            `- Excluded: ${report.retainedPolicy.excluded.join('; ')}`
          ]
        }]
      : []),
    {
      id: 'switch-hint',
      priority: 20,
      heading: '## Continue in another agent',
      items: [
        '- Codex / Claude Code / Gemini-Antigravity: call `hypersabmemory_task_context({ compact: true })` or run `hypersabmemory recover --agent <id> --claim`',
        '- Without MCP: paste this brief or run `hypersabmemory recover --format handoff --write HANDOFF.md`'
      ]
    }
  ];

  return TokenCompressor.compressStructuredSections(sections, budget, { separator: '\n\n' });
}

function formatTextReport(
  workspaceDir: string,
  report: SessionRecoveryReport,
  budget: number,
  options: { explain?: boolean; claimedLine?: string; selectedTask?: TaskRecord }
): string {
  const obs = report.observed;
  const freshActiveClaim = isFreshCleanActiveClaim(report);
  const textStatusSuffix = freshActiveClaim
    ? ' · ACTIVE LEASE'
    : report.uncleanTerminationDetected
      ? ' · UNCLEAN EXIT'
      : '';
  const textWarningItems = freshActiveClaim
    ? [
        ...report.warnings.filter((w) => !/clean exit/i.test(w)).map((w) => `  ! ${w}`),
        `  i Lease is actively held by ${obs.owner ?? 'current agent'} (acquired via recover --claim; run \`hypersabmemory task release\` when finished).`
      ]
    : [
        ...report.warnings.map((w) => `  ! ${w}`),
        ...(report.uncleanTerminationDetected && obs.leaseStatus === 'active'
          ? ['  i Note: lease is still active (not yet released). Run `hypersabmemory task release` for a clean handoff, or review changed files if the prior agent crashed.']
          : [])
      ];
  const sections = [
    {
      id: 'head',
      protect: true,
      priority: 100,
      items: [
        `HyperSABMemory Recovery [${report.recoveryStatus}${textStatusSuffix}${report.snapshotStatus === 'corrupt' ? ' · SNAPSHOT CORRUPT' : ''}]`,
        ...(report.activeTaskShortId
          ? [`Task: ${report.activeTaskShortId} [${obs.taskState ?? 'unknown'} r${obs.revision ?? 0}] owner=${obs.owner ?? 'unclaimed'} lease=${obs.leaseStatus ?? 'unknown'}`]
          : []),
        ...(options.claimedLine ? [redactSessionText(options.claimedLine)] : []),
        ...(obs.objective ? [`Objective: ${obs.objective}`] : (report.candidateTasks.length ? [] : ['Objective: (unknown)']))
      ]
    },
    ...(textWarningItems.length > 0
      ? [{
          id: 'warn',
          protect: true,
          priority: 95,
          heading: 'Warnings:',
          items: textWarningItems
        }]
      : []),
    ...(report.candidateTasks.length > 0
      ? [{
          id: 'pick',
          protect: true,
          priority: 94,
          heading: 'Active tasks (pass --task <id> to select):',
          items: report.candidateTasks.map(
            (c, i) => `  ${i + 1}. ${c.shortId} [${c.state}${c.owner ? ` owner:${c.owner}` : ''}] ${c.goal}${c.staleSources.length ? ` (stale: ${c.staleSources.join(', ')})` : ''}`
          )
        }]
      : []),
    ...(report.candidateTasks.length === 0
      ? [{
          id: 'next',
          protect: true,
          priority: 90,
          heading: 'Next action:',
          items: obs.nextActions.length > 0 ? obs.nextActions.map((n) => `  → ${n}`) : ['  (unknown)']
        }]
      : []),
    ...(obs.blockers.length > 0
      ? [{
          id: 'blockers',
          protect: true,
          priority: 85,
          heading: 'Blockers:',
          items: obs.blockers.map((b) => `  - ${b}`)
        }]
      : []),
    ...(obs.relevantFiles.length > 0
      ? [{
          id: 'files',
          priority: 70,
          heading: 'Relevant files:',
          items: obs.relevantFiles.slice(0, 10).map((f) =>
            report.staleSources.includes(f) ? `  - ${f} [STALE]` : `  - ${f}`
          )
        }]
      : []),
    ...(obs.decisions.length > 0
      ? [{
          id: 'decisions',
          priority: 65,
          heading: 'Task decisions (observed/unverified):',
          items: obs.decisions.map((d) => `  - ${d}`)
        }]
      : []),
    ...(obs.verificationResults.length > 0
      ? [{
          id: 'checks',
          priority: 60,
          heading: 'Checks (reported):',
          items: obs.verificationResults.map((c) => `  - ${c}`)
        }]
      : []),
    ...(obs.git.available
      ? [{
          id: 'git',
          priority: 50,
          items: [`Git: ${obs.git.branch ?? 'detached'}${obs.git.head ? ` @ ${obs.git.head}` : ''} | ${obs.git.dirtyFiles.length} dirty`]
        }]
      : []),
    ...((report.recoveryStatus === 'git_only' || report.recoveryStatus === 'empty') && report.candidateTasks.length === 0
      ? [{
          id: 'hint',
          priority: 35,
          items: ['Tip: No active task or session snapshot yet. Start one with: hypersabmemory task start "<goal>" --next "<action>"']
        }]
      : []),
    ...(report.unknown.length > 0
      ? [{
          id: 'unknown',
          priority: 30,
          items: [`Unknown (not fabricated): ${report.unknown.join(', ')}`]
        }]
      : []),
    ...(options.explain
      ? [{
          id: 'privacy',
          priority: 25,
          heading: 'Retained policy:',
          items: [
            `  Note: Describes retention policy only, not a complete retrieval or ranking trace.`,
            `  Kept: ${report.retainedPolicy.retained.join('; ')}`,
            `  Excluded: ${report.retainedPolicy.excluded.join('; ')}`
          ]
        }]
      : [])
  ];

  const facts = readRelevantMemories(workspaceDir, report, budget, options.selectedTask);
  if (facts.length > 0) {
    sections.push({
      id: 'mem',
      priority: 40,
      heading: report.activeTaskShortId
        ? `Workspace memory (unverified history; filtered for ${report.activeTaskShortId}):`
        : 'Workspace memory (workspace-wide; unverified history):',
      items: facts.map((f) => `  ${f}`)
    });
  }

  return TokenCompressor.compressStructuredSections(sections, budget, { separator: '\n' });
}

function prevalidateHandoffPath(workspaceDir: string, writePath: string, force = false): string {
  const check = checkContainedWorkspacePath(workspaceDir, writePath, 'file');
  if (!check.ok) {
    throw new TaskWorkflowError(
      'INVALID_HANDOFF_PATH',
      `Refusing to write handoff outside workspace (${writePath}): ${check.reason}`
    );
  }
  if (check.exists) {
    const stat = fs.lstatSync(check.absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new TaskWorkflowError(
        'INVALID_HANDOFF_PATH',
        `Refusing to overwrite symlink or non-file handoff target: ${writePath}`
      );
    }
    if (!force) {
      throw new TaskWorkflowError(
        'HANDOFF_FILE_EXISTS',
        `Refusing to overwrite existing file "${writePath}". Existing file was preserved; choose another path or pass --force explicitly.`,
        { path: writePath }
      );
    }
  }
  return check.absPath;
}

function writeContainedHandoff(workspaceDir: string, writePath: string, content: string, force = false): string {
  const absPath = prevalidateHandoffPath(workspaceDir, writePath, force);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const payload = content.endsWith('\n') ? content : `${content}\n`;
  if (force) {
    writeAtomicText(absPath, payload);
  } else {
    // Exclusive atomic create prevents silent overwrite even under concurrent invocations.
    try {
      fs.writeFileSync(absPath, payload, { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new TaskWorkflowError(
          'HANDOFF_FILE_EXISTS',
          `Refusing to overwrite existing file "${writePath}". Existing file was preserved; choose another path or pass --force explicitly.`,
          { path: writePath }
        );
      }
      throw err;
    }
  }
  return path.relative(workspaceDir, absPath).replace(/\\/g, '/');
}

function buildValidJsonOutput(
  fullPayload: Record<string, unknown>,
  report: SessionRecoveryReport,
  claimedTask: RecoverResult['claimedTask'],
  ambiguousSelection: boolean,
  explicitBudget: number | undefined
): string {
  const pretty = JSON.stringify(fullPayload, null, 2);
  if (explicitBudget === undefined || TokenCompressor.estimateTokens(pretty) <= explicitBudget) {
    return pretty;
  }

  // Progressive valid-JSON projections — NEVER truncate JSON mid-string.
  // Never expose plaintext leaseToken inside compact fallback projections unless present in fullPayload.
  const safeClaimed = claimedTask
    ? { taskId: claimedTask.taskId, shortId: claimedTask.shortId, agentId: claimedTask.agentId, ...(claimedTask.sessionId ? { sessionId: claimedTask.sessionId } : {}), action: claimedTask.action, leaseWasExpired: claimedTask.leaseWasExpired }
    : undefined;
  const compactCandidates = [
    JSON.stringify(fullPayload),
    JSON.stringify({ ok: true, ...(safeClaimed ? { claimedTask: safeClaimed } : {}), ambiguousSelection, recovery: report }),
    JSON.stringify({
      ok: true,
      status: report.recoveryStatus,
      uncleanExit: report.uncleanTerminationDetected,
      taskId: report.activeTaskShortId ?? null,
      objective: report.observed.objective ?? null,
      nextAction: report.observed.nextActions[0] ?? null,
      warnings: report.warnings,
      staleSources: report.staleSources
    }),
    JSON.stringify({
      ok: true,
      ...(safeClaimed ? { claimedTask: safeClaimed } : {}),
      status: report.recoveryStatus,
      taskId: report.activeTaskShortId ?? null
    }),
    JSON.stringify({ ok: true, status: report.recoveryStatus, taskId: report.activeTaskShortId ?? null }),
    JSON.stringify({ ok: true, status: report.recoveryStatus })
  ];

  const fit = compactCandidates.find((candidate) => TokenCompressor.estimateTokens(candidate) <= explicitBudget);
  if (fit) {
    return fit;
  }

  const minRequiredTokens = TokenCompressor.estimateTokens(compactCandidates[compactCandidates.length - 1]);
  throw new TaskWorkflowError(
    'BUDGET_TOO_SMALL',
    `Budget ${explicitBudget} token(s) is too small to emit valid JSON recovery output (minimum ${minRequiredTokens} tokens required). Increase --budget or omit it.`,
    { budget: explicitBudget, minRequiredTokens }
  );
}

/**
 * Executes the unified cross-agent recovery workflow.
 * Never mutates tasks unless `--claim` is explicitly requested.
 */
export function runRecover(workspaceDir: string, options: RecoverOptions = {}): RecoverResult {
  const format: RecoverFormat = options.format === 'markdown' ? 'handoff' : (options.format ?? 'text');
  const rawBudget = options.budget ?? DEFAULT_RECOVER_BUDGET;
  const budget = Number.isFinite(rawBudget) && rawBudget >= 0 ? Math.floor(rawBudget) : DEFAULT_RECOVER_BUDGET;

  // Fail closed on unknown task IDs BEFORE claiming or rendering anything.
  const initial = captureSessionRecovery(workspaceDir, { taskId: options.taskId });
  if (initial.activeTaskSelection === 'not_found') {
    throw new TaskWorkflowError(
      'TASK_NOT_FOUND',
      `Task "${redactSessionText(options.taskId ?? '', 64)}" was not found.`,
      { selector: options.taskId }
    );
  }

  // Prevalidate predictable output failures BEFORE acquiring/claiming any lease.
  if (options.writePath) {
    prevalidateHandoffPath(workspaceDir, options.writePath, options.force === true);
  }
  if (format === 'json' && options.budget !== undefined) {
    const minCandidate = JSON.stringify({ ok: true, status: initial.recoveryStatus });
    const minRequiredTokens = TokenCompressor.estimateTokens(minCandidate);
    if (budget < minRequiredTokens) {
      throw new TaskWorkflowError(
        'BUDGET_TOO_SMALL',
        `Budget ${budget} token(s) is too small to emit valid JSON recovery output (minimum ${minRequiredTokens} tokens required). Increase --budget or omit it.`,
        { budget, minRequiredTokens }
      );
    }
  }

  let claimedTask: RecoverResult['claimedTask'];
  let claimedLine: string | undefined;

  if (options.claim) {
    if (initial.activeTaskSelection === 'ambiguous') {
      throw new TaskWorkflowError(
        'AMBIGUOUS_ACTIVE_TASK',
        `Cannot --claim with ${initial.candidateTasks.length} matching unfinished tasks. Re-run with --task <shortId>.`,
        { activeTasks: initial.candidateTasks.map((c) => ({ id: c.id, shortId: c.shortId, state: c.state, owner: c.owner, goal: c.goal })) }
      );
    }
    if (initial.observed.taskState === 'reported_complete') {
      throw new TaskWorkflowError(
        'TASK_COMPLETE',
        `Cannot --claim task ${initial.activeTaskShortId ?? ''}: it is already reported_complete.`,
        { taskId: initial.activeTaskId }
      );
    }
    if (initial.activeTaskSelection !== 'none') {
      const resumed = resumeTask(workspaceDir, options.taskId ?? initial.activeTaskId, {
        agent: options.agent,
        sessionId: options.sessionId,
        leaseToken: options.leaseToken
      });
      claimedTask = {
        taskId: resumed.task.id,
        shortId: resumed.shortId,
        agentId: resumed.agentId,
        ...(resumed.sessionId ? { sessionId: resumed.sessionId, sessionIdGenerated: resumed.sessionIdGenerated } : {}),
        ...(resumed.leaseToken ? { leaseToken: resumed.leaseToken } : {}),
        action: resumed.action,
        leaseWasExpired: resumed.leaseWasExpired
      };
      claimedLine = `Lease ${resumed.action} by ${resumed.agentId}${resumed.leaseWasExpired ? ' (reclaimed expired lease)' : ''} -> r${resumed.task.revision}`;
      recordSessionSnapshot(workspaceDir, {
        source: 'cli',
        cleanExit: false,
        agentId: resumed.agentId,
        taskId: resumed.task.id,
        taskRevision: resumed.task.revision,
        objective: resumed.task.goal,
        nextAction: resumed.task.nextAction,
        lastEvent: {
          kind: 'recover_claim',
          actor: resumed.agentId,
          outcome: initial.uncleanTerminationDetected ? `${resumed.action}_after_unclean` : resumed.action,
          at: new Date().toISOString()
        }
      });
    }
  }

  const captured = options.claim ? captureSessionRecovery(workspaceDir, { taskId: options.taskId }) : initial;
  // Distinguish previous session termination from the brand-new lease just acquired by --claim.
  const report: SessionRecoveryReport =
    options.claim && !initial.uncleanTerminationDetected && captured.uncleanTerminationDetected
      ? {
          ...captured,
          uncleanTerminationDetected: false,
          warnings: captured.warnings.filter((w) => !/clean exit/i.test(w)),
          inferred: captured.inferred.filter((line) => !/clean exit/i.test(line))
        }
      : captured;
  const ambiguousSelection = report.activeTaskSelection === 'ambiguous';
  let selectedTask: TaskRecord | undefined;
  if (report.activeTaskId && (report.activeTaskSelection === 'unique' || report.activeTaskSelection === 'explicit')) {
    try {
      selectedTask = new TaskLedger(workspaceDir).get(report.activeTaskId);
    } catch {
      selectedTask = undefined;
    }
  }

  let output: string;
  if (format === 'json') {
    const fullPayload = {
      ok: true,
      ...(claimedTask ? { claimedTask } : {}),
      ambiguousSelection,
      hostCapabilities: HOST_CAPABILITIES,
      recovery: report
    };
    output = buildValidJsonOutput(
      fullPayload,
      report,
      claimedTask,
      ambiguousSelection,
      options.budget !== undefined ? budget : undefined
    );
  } else if (format === 'handoff') {
    output = formatHandoffMarkdown(workspaceDir, report, budget, { explain: options.explain, claimedLine, selectedTask });
  } else {
    output = formatTextReport(workspaceDir, report, budget, { explain: options.explain, claimedLine, selectedTask });
  }

  let writtenFile: string | undefined;
  if (options.writePath) {
    const handoffText = format === 'handoff'
      ? output
      : formatHandoffMarkdown(workspaceDir, report, budget, { explain: options.explain, claimedLine, selectedTask });
    writtenFile = writeContainedHandoff(workspaceDir, options.writePath, handoffText, options.force === true);
  }

  return {
    report,
    output,
    estimatedTokens: TokenCompressor.estimateTokens(output),
    budget,
    format,
    ...(claimedTask ? { claimedTask } : {}),
    ...(writtenFile ? { writtenFile } : {}),
    ambiguousSelection
  };
}
