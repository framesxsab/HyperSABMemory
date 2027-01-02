/**
 * HyperSABMemory — CLI `task` Subcommands
 * Minimal daily developer workflow commands over TaskLedger and restoreTaskContext.
 */

import { Command, Option } from 'commander';
import picocolors from 'picocolors';
import type { TaskContextSelection } from '../harness/adaptiveTaskContext.js';
import type { TaskState } from '../memory/taskLedger.js';
import type { CheckpointTaskWorkflowInput, CheckpointTaskWorkflowResult } from './taskWorkflow.js';

function collect(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

function identityHint(agentId: string): string {
  return `  Session agent: ${agentId}. Reuse it for checkpoint/release with --agent ${agentId}, ` +
    `or set it once: PowerShell \`$env:HYPERSABMEMORY_AGENT='${agentId}'\` | bash \`export HYPERSABMEMORY_AGENT='${agentId}'\``;
}

function sessionHint(sessionId: string): string {
  return `  Session ID: ${sessionId} (credential stored privately). Reuse it with --session ${sessionId}, ` +
    `or set it once: PowerShell \`$env:HYPERSABMEMORY_SESSION_ID='${sessionId}'\` | bash \`export HYPERSABMEMORY_SESSION_ID='${sessionId}'\``;
}

async function parseLeaseGeneration(raw: string | undefined): Promise<number | undefined> {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    const { TaskWorkflowError } = await import('./taskWorkflow.js');
    throw new TaskWorkflowError('INVALID_INPUT', `--lease-gen must be a positive integer (received "${raw}").`, { raw });
  }
  return Number(trimmed);
}

async function parseLeaseMinutes(raw: string): Promise<number> {
  const trimmed = raw.trim();
  if (!trimmed || !/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const { TaskWorkflowError } = await import('./taskWorkflow.js');
    throw new TaskWorkflowError('INVALID_INPUT', `--lease must be a positive number of minutes (received "${raw}").`, { raw });
  }
  return Number(trimmed);
}

async function parseRevision(raw: string | undefined): Promise<number | undefined> {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    const { TaskWorkflowError } = await import('./taskWorkflow.js');
    throw new TaskWorkflowError('INVALID_INPUT', `--revision must be a positive integer (received "${raw}").`, { raw });
  }
  return Number(trimmed);
}

/** Only these error detail keys are echoed in --json failures (never full task snapshots). */
const SAFE_DETAIL_KEYS = [
  'taskId', 'shortId', 'owner', 'state', 'revision', 'expectedRevision', 'currentRevision', 'persistedRevision',
  'checkpointPersisted', 'stalePaths', 'refKind', 'recovery', 'field', 'unknownFields', 'leaseExpiresAt'
];

async function handleFailure(err: unknown, selector?: string, asJson?: boolean): Promise<void> {
  const [{ formatTaskError, TaskWorkflowError }, { TaskError }] = await Promise.all([
    import('./taskWorkflow.js'),
    import('../memory/taskLedger.js')
  ]);
  const code = err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : 'ERROR';
  const message = formatTaskError(err, selector);
  if (asJson) {
    const rawDetails = err instanceof TaskWorkflowError || err instanceof TaskError ? err.details : {};
    const details = Object.fromEntries(Object.entries(rawDetails).filter(([key]) => SAFE_DETAIL_KEYS.includes(key)));
    console.log(JSON.stringify({ ok: false, code, error: message, ...(Object.keys(details).length ? { details } : {}) }, null, 2));
  } else {
    console.log(picocolors.red(`✖ [${code}] ${message}`));
  }
  process.exitCode = 1;
}

function printFreshnessAndWarnings(
  sources: Array<{ path: string; status: string; sha256: string; detail?: string }>,
  evidence: Array<{ path: string; status: string; sha256: string; detail?: string }>,
  warnings: string[]
): void {
  if (sources.length > 0) {
    console.log(picocolors.cyan('  Sources:'));
    for (const s of sources) {
      const badge = s.status === 'current' ? picocolors.green('current') : picocolors.red(s.status);
      const digest = s.sha256 ? s.sha256.slice(0, 8) : 'unverified';
      console.log(`    - ${s.path} [${badge} #${digest}]${s.detail ? ` (${s.detail})` : ''}`);
    }
  }
  if (evidence.length > 0) {
    console.log(picocolors.cyan('  Evidence:'));
    for (const e of evidence) {
      const badge = e.status === 'current' ? picocolors.green('current') : picocolors.red(e.status);
      const digest = e.sha256 ? e.sha256.slice(0, 8) : 'unverified';
      console.log(`    - ${e.path} [${badge} #${digest}]${e.detail ? ` (${e.detail})` : ''}`);
    }
  }
  if (warnings.length > 0) {
    console.log(picocolors.yellow('  Warnings:'));
    for (const warning of warnings) {
      console.log(picocolors.yellow(`    ! ${warning}`));
    }
  }
}

function printBriefView(brief: Record<string, unknown> | undefined): void {
  if (!brief) return;
  console.log(picocolors.cyan('\n  --- Brief Continuation View (read-only, unverified) ---'));
  const coverage = brief.coverage as {
    scopeMode?: string;
    evaluation?: string;
    historicalEvidenceStatus?: string;
    additionalRetrievalRecommended?: boolean;
    suggestedTools?: string[];
    reasons?: string[];
  } | undefined;
  if (coverage) {
    console.log(
      `  Coverage: scope=${coverage.scopeMode ?? 'unknown'} eval=${coverage.evaluation ?? 'unknown'} ` +
      `history=${coverage.historicalEvidenceStatus ?? 'none'} followUp=${coverage.additionalRetrievalRecommended ? (coverage.suggestedTools?.join(',') || 'yes') : 'none'}`
    );
    if (coverage.reasons?.length) {
      console.log(picocolors.gray(`  Reasons: ${coverage.reasons.join(', ')}`));
    }
  }
  const memories = Array.isArray(brief.memories)
    ? brief.memories as Array<{
        category?: string;
        statement?: string;
        evidenceOrigin?: string;
        evidenceState?: string;
        rationale?: string;
        guidance?: string;
        supersedesIds?: string[];
      }>
    : [];
  if (memories.length > 0) {
    console.log(picocolors.cyan('  Scoped Memories:'));
    for (const mem of memories) {
      const sup = mem.supersedesIds?.length ? ` supersedes=[${mem.supersedesIds.join(',')}]` : '';
      console.log(`    - [${mem.category ?? 'general'} | ${mem.evidenceState ?? 'unknown'}]${sup} ${mem.statement ?? ''}`);
      if (mem.rationale) console.log(picocolors.gray(`      rationale: ${mem.rationale}`));
      if (mem.guidance) console.log(picocolors.yellow(`      guidance: ${mem.guidance}`));
    }
  }
}

function printAdaptiveView(adaptive: Record<string, unknown> | undefined): void {
  if (!adaptive) return;
  console.log(picocolors.cyan('\n  --- Adaptive Context (opt-in) ---'));
  if (typeof adaptive.status === 'string') {
    console.log(picocolors.yellow(`  Status: ${adaptive.status}`));
    if (typeof adaptive.selection === 'string') {
      console.log(`  Selection: ${adaptive.selection}`);
    }
    if (typeof adaptive.warningCount === 'number' || typeof adaptive.uncheckedSources === 'number') {
      const warningCount = typeof adaptive.warningCount === 'number' ? adaptive.warningCount : 0;
      const unchecked = typeof adaptive.uncheckedSources === 'number' ? adaptive.uncheckedSources : 0;
      console.log(picocolors.yellow(`  Uncertainty: warnings=${warningCount}, uncheckedSources=${unchecked}`));
    }
    if (typeof adaptive.followUp === 'string') {
      console.log(picocolors.gray(`  Recommended follow-up (advisory): ${adaptive.followUp}`));
    }
    return;
  }
  if (typeof adaptive.selection === 'string') {
    console.log(`  Selection: ${adaptive.selection}`);
  }
  const git = adaptive.git as { branch?: string | null; status?: string } | undefined;
  if (git) {
    console.log(`  Git: ${git.status ?? 'unknown'}${git.branch ? ` (branch: ${git.branch})` : ''}`);
  }
  const sourceRoot = typeof adaptive.sourceRoot === 'string' ? adaptive.sourceRoot : undefined;
  if (sourceRoot) {
    console.log(picocolors.gray(`  Source root: ${sourceRoot}`));
  }
  const sources = Array.isArray(adaptive.sources)
    ? adaptive.sources as Array<{ path?: string; role?: string; freshness?: string; reasons?: string[] }>
    : [];
  if (sources.length > 0) {
    console.log(picocolors.cyan('  Ranked sources:'));
    for (const s of sources) {
      const rawPath = typeof s.path === 'string' ? s.path : '';
      const resolvedPath = sourceRoot && rawPath.startsWith('./')
        ? `${sourceRoot}${rawPath.slice(2)}`
        : rawPath;
      const aliasNote = resolvedPath !== rawPath ? ` (alias: ${rawPath})` : '';
      const reasons = Array.isArray(s.reasons) ? s.reasons.join(', ') : '';
      console.log(`    - ${resolvedPath}${aliasNote} [${s.role ?? 'other'} | ${s.freshness ?? 'unknown'}]${reasons ? ` (${reasons})` : ''}`);
    }
  }
  if (typeof adaptive.omittedSources === 'number' && adaptive.omittedSources > 0) {
    console.log(picocolors.gray(`  (+${adaptive.omittedSources} lower-ranked/omitted source(s))`));
  }
  const warnings = Array.isArray(adaptive.warnings)
    ? adaptive.warnings as Array<{ path?: string; freshness?: string }>
    : [];
  if (warnings.length > 0) {
    console.log(picocolors.yellow('  Adaptive freshness warnings:'));
    for (const w of warnings) {
      console.log(picocolors.yellow(`    ! ${w.path ?? 'unknown'} [${w.freshness ?? 'unknown'}]`));
    }
  }
  if (typeof adaptive.uncheckedSources === 'number' && adaptive.uncheckedSources > 0) {
    console.log(picocolors.yellow(`  Unchecked sources: ${adaptive.uncheckedSources} (beyond check limit)`));
  }
  if (typeof adaptive.followUp === 'string') {
    console.log(picocolors.gray(`  Recommended follow-up (advisory): ${adaptive.followUp}`));
  }
  const exp = adaptive.experience as Record<string, unknown> | undefined;
  if (exp) {
    console.log(picocolors.cyan(`  Experience (${exp.status ?? 'unknown'}):`));
    if (exp.status === 'current') {
      console.log(`    ${exp.intent} / ${exp.approach} -> ${exp.outcome} (next: ${exp.nextAction}; ${exp.attribution})`);
    } else {
      console.log(`    ${exp.path ?? '(experience sidecar)'}`);
    }
  }
  const mem = adaptive.relatedMemory as { category?: string; statement?: string; freshness?: string } | undefined;
  if (mem?.statement) {
    console.log(picocolors.cyan(`  Related memory [${mem.category ?? 'note'}, ${mem.freshness ?? 'statement_unverified'}]:`));
    console.log(`    ${mem.statement}`);
  }
}

export function registerTaskCommands(program: Command): void {
  const taskCmd = program
    .command('task')
    .description('Daily task workflow commands: list, start, show, resume, checkpoint, release');

  taskCmd
    .command('list')
    .description('List active tasks with lease and source-freshness status')
    .option('--all', 'Include completed (reported_complete) tasks', false)
    .option('--state <state>', 'Filter by state: ready | claimed | blocked | reported_complete')
    .option('--json', 'Output JSON', false)
    .action(async (options: { all?: boolean; state?: TaskState; json?: boolean }) => {
      try {
        const { listTasks } = await import('./taskWorkflow.js');
        const entries = listTasks(process.cwd(), { all: options.all === true, state: options.state });
        if (options.json) {
          console.log(JSON.stringify({ ok: true, count: entries.length, tasks: entries }, null, 2));
          return;
        }
        if (entries.length === 0) {
          console.log(picocolors.yellow('ℹ No matching tasks. Start one with: hypersabmemory task start "<goal>"'));
          return;
        }
        console.log(picocolors.cyan(`\nTasks (${entries.length})\n`));
        for (const entry of entries) {
          const t = entry.task;
          const lease = t.owner
            ? `${t.owner} (${entry.leaseStatus})`
            : 'unclaimed';
          const staleNote = entry.stalePaths.length > 0
            ? picocolors.red(` | stale: ${entry.stalePaths.join(', ')}`)
            : '';
          console.log(
            `  ${picocolors.green(entry.shortId)}  r${t.revision}  [${t.state}]  ${lease}${staleNote}\n` +
            `    Goal: ${t.goal}` +
            (t.nextAction ? `\n    Next: ${t.nextAction}` : '')
          );
        }
        console.log('');
      } catch (err) {
        await handleFailure(err, undefined, options.json);
      }
    });

  taskCmd
    .command('start')
    .description('Create a task and claim its lease in one step (pass --no-claim to leave ready)')
    .argument('<goal>', 'Task objective')
    .option('--accept <criterion>', 'Acceptance criterion (repeatable; --acceptance is accepted as an alias)', collect, [])
    .addOption(new Option('--acceptance <criterion>', 'Alias for --accept').hideHelp().argParser(collect).default([]))
    .option('--constraint <text>', 'Constraint (repeatable)', collect, [])
    .option('--source <path>', 'Source file to hash-pin cleanly inside workspace (repeatable)', collect, [])
    .option('--decision <text>', 'Initial decision (repeatable)', collect, [])
    .option('--summary <text>', 'Initial summary')
    .option('--next <text>', 'Immediate next action')
    .option('--agent <id>', 'Claiming agent ID (defaults to HYPERSABMEMORY_AGENT or a unique session ID)')
    .option('--session <id>', 'Explicit session ID binding ownership (defaults to HYPERSABMEMORY_SESSION_ID or generated)')
    .option('--lease-token <token>', 'Optional explicit lease ownership credential (defaults to generated private token)')
    .option('--lease <minutes>', 'Lease duration in minutes (1-1440)', '10')
    .option('--no-claim', 'Create in ready state without claiming a lease')
    .option('--allow-duplicate', 'Create even if an unfinished task with the same goal exists (default: fail closed)', false)
    .option('--json', 'Output JSON', false)
    .action(async (goal: string, options: {
      accept: string[];
      acceptance: string[];
      constraint: string[];
      source: string[];
      decision: string[];
      summary?: string;
      next?: string;
      agent?: string;
      session?: string;
      leaseToken?: string;
      lease: string;
      claim: boolean;
      allowDuplicate?: boolean;
      json?: boolean;
    }) => {
      try {
        const { startTask } = await import('./taskWorkflow.js');
        const leaseMinutes = options.claim ? await parseLeaseMinutes(options.lease) : undefined;
        const result = startTask(process.cwd(), {
          goal,
          acceptanceCriteria: [...options.accept, ...options.acceptance],
          constraints: options.constraint,
          sourcePaths: options.source,
          decisions: options.decision,
          summary: options.summary,
          nextAction: options.next,
          agent: options.agent,
          sessionId: options.session,
          leaseToken: options.leaseToken,
          leaseMinutes,
          claim: options.claim,
          allowDuplicate: options.allowDuplicate === true
        });
        if (options.json) {
          console.log(JSON.stringify({ ok: true, ...result }, null, 2));
          return;
        }
        console.log(
          picocolors.green(`✔ Started ${result.shortId} (${result.task.id}) [${result.task.state}] r${result.task.revision}`) +
          (result.claimed ? ` owner=${result.agentId} leaseGen=${result.task.leaseGeneration}` : ' (unclaimed)')
        );
        if (result.agentIdGenerated) {
          console.log(picocolors.yellow(identityHint(result.agentId)));
        }
        if (result.claimed && result.sessionId && result.sessionIdGenerated) {
          console.log(picocolors.yellow(sessionHint(result.sessionId)));
        }
        if (result.usedDefaultAcceptance) {
          console.log(picocolors.gray('  Default acceptance applied: "Goal verified against current source and checks"'));
        }
        console.log(picocolors.gray(`  Capsule tokens: ${result.context.estimatedTokens}/600`));
      } catch (err) {
        await handleFailure(err, undefined, options.json);
      }
    });

  taskCmd
    .command('show')
    .description('Inspect task details, lease status, source freshness, and warnings (read-only)')
    .argument('[id]', 'Task ID or unique prefix (optional when only 1 active task exists)')
    .option('--capsule', 'Include full compact task capsule text', false)
    .option('--brief', 'Include lean read-only continuation view with historical freshness and scoped experience', false)
    .option('--include <path>', 'Explicit retrieval include path with --brief (repeatable)', collect, [])
    .option('--exclude <path>', 'Explicit retrieval exclude path with --brief (repeatable)', collect, [])
    .option('--adaptive', 'Include opt-in adaptive ranked context projection (read-only)', false)
    .option('--selection <mode>', 'Context selection mode with --adaptive: lightweight | git')
    .option('--focus <text>', 'Focus hint for --adaptive ranking (<= 512 chars)')
    .option('--include-experience', 'Include bounded experience attempt report with --adaptive', false)
    .option('--json', 'Output JSON', false)
    .action(async (id: string | undefined, options: {
      capsule?: boolean;
      brief?: boolean;
      include: string[];
      exclude: string[];
      adaptive?: boolean;
      selection?: string;
      focus?: string;
      includeExperience?: boolean;
      json?: boolean;
    }) => {
      try {
        const [{ showTask }, { formatRelay }] = await Promise.all([
          import('./taskWorkflow.js'),
          import('../harness/taskContext.js')
        ]);
        const result = showTask(process.cwd(), id, {
          brief: options.brief === true,
          ...(options.include.length ? { includePaths: options.include } : {}),
          ...(options.exclude.length ? { excludePaths: options.exclude } : {}),
          adaptive: options.adaptive === true,
          selection: options.selection as TaskContextSelection | undefined,
          focus: options.focus,
          includeExperience: options.includeExperience === true
        });
        if (options.json) {
          console.log(JSON.stringify({ ok: true, ...result }, null, 2));
          return;
        }
        const t = result.task;
        const c = result.context;
        console.log(picocolors.cyan(`\n${result.shortId} (${t.id})  r${t.revision}  [${t.state}]`));
        console.log(`  Goal: ${t.goal}`);
        console.log(`  Lease: ${c.lease.status}${c.lease.recordedOwner ? ` owner=${c.lease.recordedOwner}` : ''} gen=${c.lease.generation}${c.lease.expiresAt ? ` expires=${c.lease.expiresAt}` : ''}`);
        console.log(`  Capsule tokens: ${c.estimatedTokens}/600 | Decisions status: ${c.decisionsStatus} (task-scoped; separate from workspace memory)`);
        if (t.summary) console.log(`  Summary: ${t.summary}`);
        if (t.decisions.length) console.log(`  Decisions: ${t.decisions.join('; ')}`);
        if (t.completedWork.length) console.log(`  Done: ${t.completedWork.join('; ')}`);
        if (t.checks.length) console.log(`  Checks: ${t.checks.join('; ')}`);
        if (t.openIssues.length) console.log(`  Open issues: ${t.openIssues.join('; ')}`);
        if (t.blockers.length) console.log(`  Blockers: ${t.blockers.join('; ')}`);
        console.log(`  Next action: ${t.nextAction || '(not recorded)'}`);
        console.log(formatRelay(c));
        printFreshnessAndWarnings(c.sources, c.evidence, c.warnings);
        if (options.capsule) {
          console.log(picocolors.cyan('\n  --- Capsule ---'));
          console.log(c.capsule.split('\n').map((line) => `  ${line}`).join('\n'));
        }
        printBriefView(result.brief);
        printAdaptiveView(result.adaptive);
        console.log('');
      } catch (err) {
        await handleFailure(err, id, options.json);
      }
    });

  taskCmd
    .command('checkpoint')
    .description('Record progress, decisions, checks, and source/evidence hashes (appends by default; or use --input <file|-> for one JSON document)')
    .argument('[id]', 'Task ID or unique prefix (optional when only 1 active task exists)')
    .option('--input <file|->', 'Read all checkpoint fields from a workspace-local JSON file, or "-" for stdin (max 64 KiB; unknown fields rejected; see docs/WORKFLOWS.md)')
    .option('--summary <text>', 'Updated progress summary')
    .option('--next <text>', 'Next concrete action for resumption')
    .option('--decision <text>', 'Engineering decision (repeatable)', collect, [])
    .option('--done <text>', 'Completed work item (repeatable)', collect, [])
    .option('--issue <text>', 'Open issue (repeatable)', collect, [])
    .option('--blocker <text>', 'Blocker (repeatable)', collect, [])
    .option('--check <text>', 'Agent-reported check result (repeatable; recorded as reported, not independently verified)', collect, [])
    .option('--source <path>', 'Source file to pin (repeatable). Adds to existing pins; re-passing an existing path re-hashes it to acknowledge its current bytes. Stale existing pins must be re-passed explicitly (STALE_REF_REFRESH_BLOCKED)', collect, [])
    .option('--evidence <path>', 'Evidence file to pin (repeatable; same append/re-hash rules as --source)', collect, [])
    .option('--clear-issues', 'Clear existing openIssues before applying any new --issue flags', false)
    .option('--clear-blockers', 'Clear existing blockers before applying any new --blocker flags', false)
    .option('--state <state>', 'claimed | blocked | reported_complete')
    .option('--complete', 'Mark reported_complete and end the lease (requires readable --evidence and --check)', false)
    .option('--replace', 'Replace array fields (including all source/evidence pins) instead of appending', false)
    .option('--remember-decisions', 'Explicitly promote new --decision entries into durable memory (tagged agent-reported)', false)
    .option('--revision <n>', 'Explicit expected revision number (fail closed if stale)')
    .option('--lease-gen <n>', 'Explicit expected lease generation (fail closed if stale)')
    .option('--agent <id>', 'Agent ID matching the active lease owner')
    .option('--session <id>', 'Session ID holding the active lease (or set HYPERSABMEMORY_SESSION_ID)')
    .option('--lease-token <token>', 'Lease ownership credential (or set HYPERSABMEMORY_LEASE_TOKEN)')
    .option('--json', 'Output JSON', false)
    .action(async (id: string | undefined, options: {
      input?: string;
      summary?: string;
      next?: string;
      decision: string[];
      done: string[];
      issue: string[];
      blocker: string[];
      check: string[];
      source: string[];
      evidence: string[];
      clearIssues?: boolean;
      clearBlockers?: boolean;
      state?: 'claimed' | 'blocked' | 'reported_complete';
      complete?: boolean;
      replace?: boolean;
      rememberDecisions?: boolean;
      revision?: string;
      leaseGen?: string;
      agent?: string;
      session?: string;
      leaseToken?: string;
      json?: boolean;
    }) => {
      try {
        const [{ checkpointTask, TaskWorkflowError }, { applyStructuredCheckpoint, readCheckpointInput }, { formatRelay }] = await Promise.all([
          import('./taskWorkflow.js'),
          import('./checkpointInput.js'),
          import('../harness/taskContext.js')
        ]);
        const parsedRevision = await parseRevision(options.revision);
        const parsedLeaseGen = await parseLeaseGeneration(options.leaseGen);

        let result: CheckpointTaskWorkflowResult & { released?: boolean };
        if (options.input !== undefined) {
          const contentFlagsUsed =
            options.summary !== undefined || options.next !== undefined || options.state !== undefined ||
            options.decision.length > 0 || options.done.length > 0 || options.issue.length > 0 ||
            options.blocker.length > 0 || options.check.length > 0 || options.source.length > 0 ||
            options.evidence.length > 0 || options.clearIssues === true || options.clearBlockers === true ||
            options.complete === true || options.replace === true || options.rememberDecisions === true;
          if (contentFlagsUsed) {
            throw new TaskWorkflowError(
              'INVALID_INPUT',
              '--input cannot be combined with checkpoint content flags; put every field in the JSON document (only [id], --agent, --session, --lease-token, --lease-gen, --revision, and --json may accompany it).'
            );
          }
          const structured = readCheckpointInput(process.cwd(), options.input);
          result = applyStructuredCheckpoint(process.cwd(), structured, {
            selector: id,
            agent: options.agent,
            sessionId: options.session,
            leaseToken: options.leaseToken,
            leaseGeneration: parsedLeaseGen,
            revision: parsedRevision
          });
        } else {
          const payload: CheckpointTaskWorkflowInput = {
            agent: options.agent,
            sessionId: options.session,
            leaseToken: options.leaseToken,
            leaseGeneration: parsedLeaseGen,
            revision: parsedRevision,
            state: options.state,
            complete: options.complete === true,
            summary: options.summary,
            nextAction: options.next,
            decisions: options.decision.length > 0 ? options.decision : undefined,
            completedWork: options.done.length > 0 ? options.done : undefined,
            openIssues: options.issue.length > 0 ? options.issue : undefined,
            blockers: options.blocker.length > 0 ? options.blocker : undefined,
            checks: options.check.length > 0 ? options.check : undefined,
            sourcePaths: options.source.length > 0 ? options.source : undefined,
            evidencePaths: options.evidence.length > 0 ? options.evidence : undefined,
            clearIssues: options.clearIssues === true,
            clearBlockers: options.clearBlockers === true,
            replace: options.replace === true,
            rememberDecisions: options.rememberDecisions === true
          };
          result = checkpointTask(process.cwd(), id, payload);
        }
        if (options.json) {
          console.log(JSON.stringify({ ok: true, ...result }, null, 2));
          return;
        }
        console.log(
          picocolors.green(`✔ Checkpointed ${result.shortId} -> r${result.task.revision} [${result.task.state}]`) +
          ` (tokens ${result.context.estimatedTokens}/600)` +
          (result.released ? ' — lease released' : '')
        );
        if (result.rememberedDecisions.length > 0) {
          console.log(picocolors.gray(`  Remembered ${result.rememberedDecisions.length} decision(s) in authoritative memory store`));
        }
        if (result.rememberedItems?.length) {
          console.log(picocolors.gray(`  Promoted ${result.rememberedItems.length} scoped item(s) with creation-time evidence`));
        }
        console.log(formatRelay(result.context));
        printFreshnessAndWarnings([], [], result.context.warnings);
      } catch (err) {
        await handleFailure(err, id, options.json);
      }
    });

  taskCmd
    .command('resume')
    .description('Acquire an unclaimed/expired task or renew your lease, printing freshness warnings')
    .argument('[id]', 'Task ID or unique prefix (optional when only 1 active task exists)')
    .option('--agent <id>', 'Agent ID claiming/renewing the task (defaults to HYPERSABMEMORY_AGENT or a unique session ID)')
    .option('--session <id>', 'Session ID binding or renewing ownership (defaults to HYPERSABMEMORY_SESSION_ID or generated)')
    .option('--lease-token <token>', 'Lease ownership credential when renewing (or set HYPERSABMEMORY_LEASE_TOKEN)')
    .option('--lease-gen <n>', 'Expected lease generation when renewing')
    .option('--lease <minutes>', 'Lease duration in minutes (1-1440)', '10')
    .option('--capsule', 'Print compact capsule text on resume', false)
    .option('--brief', 'Include lean read-only continuation view with historical freshness and scoped experience', false)
    .option('--include <path>', 'Explicit retrieval include path with --brief (repeatable)', collect, [])
    .option('--exclude <path>', 'Explicit retrieval exclude path with --brief (repeatable)', collect, [])
    .option('--adaptive', 'Include opt-in adaptive ranked context projection', false)
    .option('--selection <mode>', 'Context selection mode with --adaptive: lightweight | git')
    .option('--focus <text>', 'Focus hint for --adaptive ranking (<= 512 chars)')
    .option('--include-experience', 'Include bounded experience attempt report with --adaptive', false)
    .option('--json', 'Output JSON', false)
    .action(async (id: string | undefined, options: {
      agent?: string;
      session?: string;
      leaseToken?: string;
      leaseGen?: string;
      lease: string;
      capsule?: boolean;
      brief?: boolean;
      include: string[];
      exclude: string[];
      adaptive?: boolean;
      selection?: string;
      focus?: string;
      includeExperience?: boolean;
      json?: boolean;
    }) => {
      try {
        const [{ resumeTask }, { formatRelay }] = await Promise.all([
          import('./taskWorkflow.js'),
          import('../harness/taskContext.js')
        ]);
        const leaseMinutes = await parseLeaseMinutes(options.lease);
        const parsedLeaseGen = await parseLeaseGeneration(options.leaseGen);
        const result = resumeTask(process.cwd(), id, {
          agent: options.agent,
          sessionId: options.session,
          leaseToken: options.leaseToken,
          leaseGeneration: parsedLeaseGen,
          leaseMinutes,
          brief: options.brief === true,
          ...(options.include.length ? { includePaths: options.include } : {}),
          ...(options.exclude.length ? { excludePaths: options.exclude } : {}),
          adaptive: options.adaptive === true,
          selection: options.selection as TaskContextSelection | undefined,
          focus: options.focus,
          includeExperience: options.includeExperience === true
        });
        if (options.json) {
          console.log(JSON.stringify({ ok: true, ...result }, null, 2));
          return;
        }
        const expireNote = result.leaseWasExpired ? ' (reclaimed expired lease)' : '';
        console.log(
          picocolors.green(`✔ Resumed ${result.shortId} (${result.action}) as ${result.agentId}${expireNote} -> r${result.task.revision}, leaseGen=${result.task.leaseGeneration}`)
        );
        if (result.agentIdGenerated) {
          console.log(picocolors.yellow(identityHint(result.agentId)));
        }
        if (result.sessionId && result.sessionIdGenerated) {
          console.log(picocolors.yellow(sessionHint(result.sessionId)));
        }
        console.log(`  Next action: ${result.task.nextAction || '(not recorded)'}`);
        console.log(formatRelay(result.context));
        printFreshnessAndWarnings(result.context.sources, result.context.evidence, result.context.warnings);
        if (options.capsule) {
          console.log(picocolors.cyan('\n  --- Capsule ---'));
          console.log(result.context.capsule.split('\n').map((line) => `  ${line}`).join('\n'));
        }
        printBriefView(result.brief);
        printAdaptiveView(result.adaptive);
      } catch (err) {
        await handleFailure(err, id, options.json);
      }
    });

  taskCmd
    .command('release')
    .description('Release your task lease (optionally updating summary/next action before handoff)')
    .argument('[id]', 'Task ID or unique prefix (optional when only 1 active task exists)')
    .option('--agent <id>', 'Current lease owner agent ID (or set HYPERSABMEMORY_AGENT)')
    .option('--session <id>', 'Session ID holding the active lease (or set HYPERSABMEMORY_SESSION_ID)')
    .option('--lease-token <token>', 'Lease ownership credential (or set HYPERSABMEMORY_LEASE_TOKEN)')
    .option('--lease-gen <n>', 'Explicit expected lease generation before handoff checkpoint')
    .option('--revision <n>', 'Explicit expected revision number before handoff checkpoint')
    .option('--summary <text>', 'Handoff summary recorded before release')
    .option('--next <text>', 'Next concrete action for the incoming agent')
    .option('--json', 'Output JSON', false)
    .action(async (id: string | undefined, options: {
      agent?: string;
      session?: string;
      leaseToken?: string;
      leaseGen?: string;
      revision?: string;
      summary?: string;
      next?: string;
      json?: boolean;
    }) => {
      try {
        const { releaseTask } = await import('./taskWorkflow.js');
        const parsedRevision = await parseRevision(options.revision);
        const parsedLeaseGen = await parseLeaseGeneration(options.leaseGen);
        const result = releaseTask(process.cwd(), id, {
          agent: options.agent,
          sessionId: options.session,
          leaseToken: options.leaseToken,
          leaseGeneration: parsedLeaseGen,
          revision: parsedRevision,
          summary: options.summary,
          nextAction: options.next
        });
        if (options.json) {
          console.log(JSON.stringify({ ok: true, ...result }, null, 2));
          return;
        }
        console.log(
          picocolors.green(`✔ Released ${result.shortId} (was owned by ${result.agentId}) -> [${result.task.state}] r${result.task.revision}`)
        );
        if (result.task.nextAction) {
          console.log(picocolors.gray(`  Next for incoming agent: ${result.task.nextAction}`));
        }
      } catch (err) {
        await handleFailure(err, id, options.json);
      }
    });
}
