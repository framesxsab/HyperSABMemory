#!/usr/bin/env node

/**
 * HyperSABMemory — CLI Entry Point
 * Command Line Interface for initialization, real-time watcher, auto-commits, and MCP server.
 */

import { Command, Option } from 'commander';
import picocolors from 'picocolors';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { RecoverFormat } from './recoverCommand.js';
import { getPackageVersion, formatCliInvocation } from '../version.js';
import { registerMemoryCommands } from './memoryCommands.js';
import { registerTaskCommands } from './taskCommands.js';
import { setupNextStepsFlow } from './setupOutput.js';

function parseIntervalMinutesLocal(raw: string): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) return null;
  return Math.floor(value);
}

async function formatIntegrityCode(err: unknown): Promise<string> {
  const { MemoryStoreIntegrityError } = await import('../memory/sqliteStore.js');
  return err instanceof MemoryStoreIntegrityError ? ` [${err.code}]` : '';
}

const execFileAsync = promisify(execFile);

// Official semver grammar (semver.org appendix), anchored both ends.
const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function newestMtimeMs(dir: string): number {
  let newest = 0;
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        const mtimeMs = fs.statSync(full).mtimeMs;
        if (mtimeMs > newest) newest = mtimeMs;
      }
    }
  };
  visit(dir);
  return newest;
}

const program = new Command();

program
  .name('hypersabmemory')
  .description('Open-source IDE context harness & persistent memory engine')
  .version(getPackageVersion())
  .addHelpText(
    'after',
    '\nPreview flags:\n' +
      '  setup --zero-tax            Skip static rule files (AGENTS.md) and report schema/rule token overhead\n' +
      '  setup --native-hooks        Opt-in experimental warm Codex mcp_tool lifecycle hooks\n' +
      '  recover [--task <id>] [--agent <id> --claim] [--format text|handoff|json] [--write <path> [--force]]\n' +
      '                              Task-scoped session recovery & cross-agent handoff (never overwrites without --force)\n' +
      '  handoff --task <id> --surgical [--slice-mode full|framing-only]\n' +
      '                              Opt-in <=600-token verified AST edit slice (default: full)\n' +
      '  remove --purge-data         Explicitly delete .hypersabmemory/ task and memory data (preserved by default)\n' +
      '  storage status|migrate      Inspect or explicitly migrate between json (default) and fts5 (experimental)\n' +
      '\nRemember signature difference:\n' +
      '  CLI:    hypersabmemory remember <content> -c <category>\n' +
      '  JS API: TemporalMemoryEngine.remember(category, content)\n'
  );

// Command: dashboard
program
  .command('dashboard')
  .description('Launch live web visualizer dashboard at http://localhost:4321')
  .option('-p, --port <port>', 'Dashboard port', '4321')
  .action(async (options) => {
    const { DashboardServer } = await import('../server/dashboardServer.js');
    const port = parseInt(options.port, 10);
    const server = new DashboardServer(port, process.cwd());
    await server.start();
  });

// Command: setup (One-shot installer)
program
  .command('setup')
  .description('One-shot setup: Installs IDE adapters, local memory, MCP access, and project context')
  .option('--checkpoint', 'Create an initial local Git checkpoint during setup')
  .option('--inject-tracked', 'Allow injecting HyperSABMemory sections into Git-tracked instruction files', false)
  .option('--mcp-only', 'Wire MCP configs and local store without creating IDE instruction/rule files', false)
  .option('--zero-tax', 'Zero-tax setup: skip static rule files (AGENTS.md) and report static/schema token overhead transparently', false)
  .option('--mcp-profile <profile>', 'MCP tool profile to configure: relay (4 tools, <750 est. tokens) or full (18 tools)')
  .option('--native-hooks', 'Opt in to wiring warm nested Codex mcp_tool lifecycle hooks + private channel secret', false)
  .option('--targets <csv>', 'Comma-separated targets to configure (mcp,agents,cursor,vscode,claude,windsurf,copilot,codex,antigravity,cline)')
  .option('--all', 'Configure all supported IDE adapters and MCP hosts', false)
  .action(async (options) => {
    const [{ OneShotSetupEngine, printSetupOutcome }, { parseMcpProfile }] = await Promise.all([
      import('./oneShotSetup.js'),
      import('../mcp/toolSchemas.js')
    ]);
    console.log(picocolors.cyan('\n[HyperSABMemory :: One-Shot Setup] Deploying complete ecosystem...'));
    const setupEngine = new OneShotSetupEngine(process.cwd());
    const result = await setupEngine.executeSetup({
      checkpoint: options.checkpoint === true,
      injectTracked: options.injectTracked === true,
      mcpOnly: options.mcpOnly === true,
      zeroTax: options.zeroTax === true,
      ...(options.mcpProfile !== undefined ? { mcpProfile: parseMcpProfile(options.mcpProfile) } : {}),
      nativeHooks: options.nativeHooks === true,
      ...(options.targets !== undefined ? { targets: String(options.targets) } : {}),
      all: options.all === true
    });
    printSetupOutcome(result);
    if (!result.success) process.exitCode = 1;
    if (result.success) {
      console.log(picocolors.cyan(`\n${setupNextStepsFlow(process.cwd(), result.wiredHosts)}`));
    }
  });

// Command: init
program
  .command('init')
  .description('Initialize HyperSABMemory environment and core blueprint docs in current directory')
  .action(async () => {
    try {
      const { TemporalMemoryEngine } = await import('../memory/temporalMemory.js');
      console.log(picocolors.cyan('[HyperSABMemory] Initializing IDE context harness & temporal memory store...'));
      const engine = new TemporalMemoryEngine(process.cwd());
      engine.remember('architecture', 'Initialized HyperSABMemory workspace environment.');
      console.log(picocolors.green('✔ Initialized .hypersabmemory/ authoritative store (query hypersabmemory://context-block; automatic Memory.md projection is retired).'));
    } catch (err) {
      const code = await formatIntegrityCode(err);
      console.error(picocolors.red(`✖ Init failed${code}: ${err instanceof Error ? err.message : String(err)}`));
      process.exitCode = 1;
    }
  });

// Command: watch
program
  .command('watch')
  .alias('start')
  .description('Start opt-in file watcher hook and periodic auto-commit engine (default: 3m interval; off until started)')
  .option('-i, --interval <minutes>', 'Auto-commit interval in minutes', '3')
  .option('-d, --dashboard', 'Also launch the live web dashboard at http://localhost:4321')
  .option('-p, --port <port>', 'Dashboard port (with --dashboard)', '4321')
  .action(async (options) => {
    const minutes = parseIntervalMinutesLocal(options.interval);
    if (minutes === null) {
      console.log(picocolors.red('✖ Invalid --interval: use a number of minutes >= 1 (e.g. --interval 3).'));
      process.exitCode = 1;
      return;
    }
    const { FileWatcherHook } = await import('../hooks/fileWatcher.js');
    console.log(picocolors.cyan(`[HyperSABMemory] Starting watcher & hyperfrequent auto-commit engine (${minutes}m interval)...`));
    const hook = new FileWatcherHook({
      workspaceDir: process.cwd(),
      autoCommitIntervalMinutes: minutes
    });
    hook.start();
    if (options.dashboard) {
      const { DashboardServer } = await import('../server/dashboardServer.js');
      const port = parseInt(options.port, 10);
      const server = new DashboardServer(port, process.cwd());
      await server.start();
    }
  });

// Command: checkpoint
program
  .command('checkpoint')
  .description('Create an instant git checkpoint commit')
  .argument('[reason]', 'Optional summary of changes being checkpointed', 'Manual CLI Checkpoint')
  .action(async (reason) => {
    const { AutoCommitEngine } = await import('../hooks/autoCommit.js');
    const autoCommit = new AutoCommitEngine({
      workspaceDir: process.cwd()
    });
    const result = await autoCommit.createCheckpoint(reason);
    if (result.committed) {
      console.log(picocolors.green(`✔ Created checkpoint [${result.hash}]`));
    } else if (result.status === 'not-a-repo') {
      console.log(picocolors.yellow('ℹ Not a git repository — checkpoint skipped.'));
    } else if (result.status === 'failed') {
      console.log(picocolors.red('✖ Checkpoint failed. Check logs for details.'));
      process.exitCode = 1;
    } else {
      console.log(picocolors.yellow('ℹ No uncommitted changes detected.'));
    }
  });

// Command: history
program
  .command('history')
  .description('List recent checkpoints')
  .option('-n, --limit <count>', 'How many checkpoints to show', '10')
  .action(async (options) => {
    const { AutoCommitEngine } = await import('../hooks/autoCommit.js');
    const autoCommit = new AutoCommitEngine({ workspaceDir: process.cwd() });
    const entries = await autoCommit.getHistory(parseInt(options.limit, 10));
    if (entries.length === 0) {
      console.log(picocolors.yellow('ℹ No checkpoints found in this workspace.'));
      return;
    }
    console.log(picocolors.cyan('\nHyperSABMemory checkpoints\n'));
    for (const entry of entries) {
      console.log(`  ${picocolors.green(entry.hash)}  ${entry.date}  ${entry.message}`);
    }
    console.log(picocolors.gray(`\nPreview a rollback with: hypersabmemory diff <hash>`));
  });

// Command: recover (Unified cross-agent session recovery)
program
  .command('recover')
  .description('One-command session recovery & cross-agent continuity (auto-selects sole active task; flags unclean exits & stale evidence)')
  .option('--task <id>', 'Select a specific task ID or unique prefix when multiple active tasks exist')
  .option('--agent <id>', 'Agent identity when switching/claiming (e.g. codex, claude-code, antigravity, gemini-cli)')
  .option('--session <id>', 'Session ID binding/renewing ownership on --claim (or set HYPERSABMEMORY_SESSION_ID)')
  .option('--lease-token <token>', 'Lease ownership credential when renewing on --claim (or set HYPERSABMEMORY_LEASE_TOKEN)')
  .option('--claim', 'Acquire or renew the active task lease during recovery (safe conflict check)', false)
  .addOption(new Option('--format <format>', 'Output format').choices(['text', 'handoff', 'markdown', 'json']).default('text'))
  .option('--json', 'Alias for --format json', false)
  .option('--cwd <path>', 'Run recovery against a different workspace directory')
  .option('--budget <tokens>', 'Strict estimated-token budget (default: 600 for text/handoff; unbounded valid JSON unless set)')
  .option('--write <path>', 'Also write a portable human-readable handoff Markdown file inside the workspace (refuses overwrite unless --force)')
  .option('--force', 'Allow overwriting an existing --write target file atomically', false)
  .option('--explain', 'Include retained vs excluded data transparency policy (not a complete retrieval trace)', false)
  .action(async (options: {
    task?: string;
    agent?: string;
    session?: string;
    leaseToken?: string;
    claim?: boolean;
    format: RecoverFormat;
    json?: boolean;
    cwd?: string;
    budget?: string;
    write?: string;
    force?: boolean;
    explain?: boolean;
  }) => {
    const effectiveFormat: RecoverFormat = options.json ? 'json' : options.format;
    try {
      const targetDir = options.cwd ? path.resolve(options.cwd) : process.cwd();
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        if (effectiveFormat === 'json') {
          console.error(JSON.stringify({ ok: false, code: 'INVALID_CWD', error: `Invalid --cwd directory: ${options.cwd}` }));
        } else {
          console.error(picocolors.red(`✖ Invalid --cwd directory: ${options.cwd}`));
        }
        process.exitCode = 1;
        return;
      }
      let budget: number | undefined;
      if (options.budget !== undefined) {
        const parsedBudget = Number(options.budget);
        if (!Number.isFinite(parsedBudget) || parsedBudget < 0) {
          if (effectiveFormat === 'json') {
            console.error(JSON.stringify({ ok: false, code: 'INVALID_BUDGET', error: 'Invalid --budget: expected a non-negative integer token count.' }));
          } else {
            console.error(picocolors.red('✖ Invalid --budget: expected a non-negative integer token count.'));
          }
          process.exitCode = 1;
          return;
        }
        budget = Math.floor(parsedBudget);
      }
      const { runRecover } = await import('./recoverCommand.js');
      const result = runRecover(targetDir, {
        taskId: options.task,
        agent: options.agent,
        sessionId: options.session,
        leaseToken: options.leaseToken,
        claim: options.claim === true,
        format: effectiveFormat,
        ...(budget !== undefined ? { budget } : {}),
        writePath: options.write,
        force: options.force === true,
        explain: options.explain === true
      });
      console.log(result.output);
      if (result.claimedTask?.sessionId && result.claimedTask.sessionIdGenerated && effectiveFormat !== 'json') {
        console.log(picocolors.yellow(
          `  Session ID: ${result.claimedTask.sessionId} (credential stored privately). Reuse it with --session ${result.claimedTask.sessionId} or set HYPERSABMEMORY_SESSION_ID=${result.claimedTask.sessionId}`
        ));
      }
      if (result.writtenFile) {
        const msg = `\n✔ Wrote portable handoff to ${result.writtenFile}`;
        if (effectiveFormat === 'json') {
          console.error(msg.trimStart());
        } else {
          console.log(picocolors.green(msg));
        }
      }
      if (result.ambiguousSelection && effectiveFormat !== 'json') {
        process.exitCode = 2;
      }
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : 'ERROR';
      const message = err instanceof Error ? err.message : String(err);
      if (effectiveFormat === 'json') {
        console.error(JSON.stringify({ ok: false, code, error: message }));
      } else {
        console.error(picocolors.red(`✖ Recover failed [${code}]: ${message}`));
      }
      process.exitCode = 1;
    }
  });

// Command: handoff
program
  .command('handoff')
  .description('Print a paste-ready forward handoff brief (--story for a ledger-only retrospective, --task <id> --surgical for a verified edit slice)')
  .option('--story', 'Deterministic captain\'s-log retrospective built purely from local ledgers', false)
  .option('--task <id>', 'Task ID (or unique prefix >= 8 chars) for --surgical mode')
  .option('--surgical', 'Opt-in bounded verified AST edit slice (<=600 tokens, default mode: full) shared identically with MCP', false)
  .option('--slice-mode <mode>', 'Slice mode for --surgical: full (default, verified AST) or framing-only (ablation)')
  .option('--experimental-ast', 'Deprecated compatibility flag (verified AST discovery is now enabled by default in --surgical)', false)
  .action(async (options) => {
    try {
      const { buildHandoffBrief } = await import('./handoffCommand.js');
      const brief = await buildHandoffBrief(process.cwd(), {
        story: options.story === true,
        surgical: options.surgical === true,
        experimentalAst: options.experimentalAst === true,
        ...(options.task ? { taskId: String(options.task) } : {}),
        ...(options.sliceMode ? { sliceMode: options.sliceMode } : {})
      });
      console.log(brief);
    } catch (err) {
      const code = await formatIntegrityCode(err);
      console.error(picocolors.red(`✖ Handoff failed${code}: ${err instanceof Error ? err.message : String(err)}`));
      process.exitCode = 1;
    }
  });

// Command: diff
program
  .command('diff')
  .description('Preview what a rollback between two checkpoints would change (read-only)')
  .argument('<hashA>', 'Base commit hash')
  .argument('[hashB]', 'Target commit hash (defaults to HEAD)')
  .action(async (hashA, hashB) => {
    const { AutoCommitEngine } = await import('../hooks/autoCommit.js');
    const autoCommit = new AutoCommitEngine({ workspaceDir: process.cwd() });
    const result = await autoCommit.getDiffBetween(hashA, hashB);
    if (!result) {
      console.log(picocolors.red(`✖ Could not diff ${hashA}${hashB ? `..${hashB}` : ''} (unknown hash or not a git repo).`));
      process.exitCode = 1;
      return;
    }
    console.log(picocolors.cyan(`\nChanges ${hashA} -> ${hashB ?? 'HEAD'}\n`));
    console.log(picocolors.gray(result.nameStatus || '(no textual differences)'));
    if (result.stat && result.stat !== result.nameStatus) {
      console.log('');
      console.log(picocolors.gray(result.stat));
    }
  });

// Command: rollback
program
  .command('rollback')
  .description('Reset to a commit after safety checks. Dirty work requires a verified checkpoint. Stop other editors first.')
  .argument('<hash>', 'Commit hash to revert to')
  .option('--yes', 'Skip interactive confirmation', false)
  .action(async (hash, options) => {
    const { AutoCommitEngine } = await import('../hooks/autoCommit.js');
    const autoCommit = new AutoCommitEngine({ workspaceDir: process.cwd() });

    const preview = await autoCommit.getDiffBetween(hash);
    const snapshot = await autoCommit.getSnapshot();
    console.log(picocolors.cyan(`\nRollback to ${hash} would move the workspace to that checkpoint.`));
    if (preview && preview.nameStatus) {
      console.log(picocolors.cyan('\nFiles changed since then:'));
      console.log(picocolors.gray(preview.nameStatus));
    } else {
      console.log(picocolors.yellow('ℹ No textual differences between HEAD and the target.'));
    }
    console.log(picocolors.cyan(`\n${snapshot.modifiedFiles.length} uncommitted file(s) will be captured in a safety checkpoint first.\n`));

    if (!process.stdin.isTTY && !options.yes) {
      console.log(picocolors.red('✖ Non-interactive shell detected. Re-run with --yes to proceed without a prompt.'));
      process.exitCode = 1;
      return;
    }

    if (!options.yes) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question('Proceed with rollback? [y/N] ')).trim().toLowerCase();
      rl.close();
      if (answer !== 'y' && answer !== 'yes') {
        console.log(picocolors.yellow('ℹ Rollback aborted.'));
        return;
      }
    }

    const success = await autoCommit.rollback(hash);
    if (success) {
      console.log(picocolors.green(`✔ Rolled back to checkpoint ${hash}`));
    } else {
      console.log(picocolors.red(`✖ Rollback failed. Check Git status, ignored path collisions and safety refs before retrying target ${hash}`));
      process.exitCode = 1;
    }
  });

// Command: inject
program
  .command('inject')
  .description('Ingest native IDE rules (MDC, AGENTS.md, CLAUDE.md) and inject a non-authoritative point-in-time HyperSABMemory snapshot')
  .option('--inject-tracked', 'Allow injecting HyperSABMemory sections into Git-tracked instruction files', false)
  .option('--targets <csv>', 'Comma-separated targets to inject (agents,cursor,claude,windsurf,copilot,codex,antigravity,cline)')
  .option('--all', 'Inject into all supported IDE adapter targets', false)
  .action(async (options) => {
    try {
      const [{ TemporalMemoryEngine }, { UniversalAdaptersEngine }] = await Promise.all([
        import('../memory/temporalMemory.js'),
        import('../harness/universalAdapters.js')
      ]);
      const engine = new TemporalMemoryEngine(process.cwd());
      const adapters = new UniversalAdaptersEngine(process.cwd());
      const result = adapters.syncAllAdapters({
        contextBlock: engine.getContextBlock(),
        preserveTrackedFiles: options.injectTracked !== true,
        ...(options.targets !== undefined ? { targets: String(options.targets) } : {}),
        all: options.all === true
      });
      console.log(picocolors.green(`✔ Injected ${result.createdFiles.length} adapter files (ingested ${result.ingested.length} native rules).`));
      for (const file of result.createdFiles) {
        console.log(picocolors.gray(`  ${file}`));
      }
      if (result.skippedTrackedFiles.length > 0) {
        console.log(picocolors.yellow(`ℹ Preserved tracked files: ${result.skippedTrackedFiles.join(', ')} (pass --inject-tracked to opt in).`));
      }
    } catch (err) {
      const code = await formatIntegrityCode(err);
      console.error(picocolors.red(`✖ Inject failed${code}: ${err instanceof Error ? err.message : String(err)}`));
      process.exitCode = 1;
    }
  });

// Command: connect
program
  .command('connect')
  .description('Write Cursor / Claude Code / VS Code MCP config so agents get HyperSABMemory tools directly')
  .action(async () => {
    const { McpAccessEngine } = await import('../harness/mcpAccess.js');
    const access = new McpAccessEngine(process.cwd());
    const result = access.connect();
    console.log(picocolors.green('✔ HyperSABMemory MCP access installed.'));
    for (const file of result.written) {
      console.log(picocolors.gray(`  ${file}`));
    }
    console.log(picocolors.cyan(`\n${access.describeFlow(result)}`));
  });

// Command: status
program
  .command('status')
  .description('Show whether MCP access files exist and which tools agents can call')
  .action(async () => {
    const [{ readActiveTasks, readStoreRecords }, { inspectMcpConfigFile, MCP_HOST_TARGETS, MCP_TOOL_FLOW }, { captureSessionRecovery }] = await Promise.all([
      import('./cliUtils.js'),
      import('../harness/mcpAccess.js'),
      import('../harness/sessionRecovery.js')
    ]);
    const root = process.cwd();
    let activeRecords: number;
    try {
      activeRecords = readStoreRecords(root).filter((r) => (r.status ?? 'active') === 'active').length;
    } catch (err) {
      const code = await formatIntegrityCode(err);
      console.error(picocolors.red(`✖ Status failed${code}: ${err instanceof Error ? err.message : String(err)}`));
      process.exitCode = 1;
      return;
    }
    let anyUnwired = false;
    console.log(picocolors.cyan('\nHyperSABMemory access status\n'));
    for (const target of MCP_HOST_TARGETS) {
      const inspection = inspectMcpConfigFile(root, target.file, target.key);
      if (!inspection.exists) {
        anyUnwired = true;
        console.log(`  ${picocolors.yellow('○')} ${target.file} (missing)`);
      } else if (!inspection.valid) {
        anyUnwired = true;
        console.log(`  ${picocolors.red('✘')} ${target.file} (${inspection.error ?? 'invalid'})`);
      } else if (inspection.hasHypersabmemory) {
        const tag = inspection.isJsonc ? ' (wired, JSONC)' : ' (wired)';
        console.log(`  ${picocolors.green('✔')} ${target.file}${tag}`);
      } else {
        anyUnwired = true;
        console.log(`  ${picocolors.yellow('○')} ${target.file} (exists, hypersabmemory not configured)`);
      }
    }
    const activeTasks = readActiveTasks(root).length;
    const recovery = captureSessionRecovery(root);
    console.log(picocolors.cyan(`\nLocal store: ${activeRecords} active memory record(s), ${activeTasks} active task(s)`));
    console.log(
      picocolors.cyan(
        `Session continuity: ${recovery.recoveryStatus}` +
        (recovery.uncleanTerminationDetected ? ' (unclean exit detected)' : '') +
        (recovery.staleSources.length > 0 ? ` | ${recovery.staleSources.length} stale source(s)` : '')
      )
    );
    if (recovery.observed.objective) {
      console.log(picocolors.gray(`  Objective: ${recovery.observed.objective}`));
    }
    if (recovery.observed.nextActions.length > 0) {
      console.log(picocolors.gray(`  Next action: ${recovery.observed.nextActions[0]}`));
    }
    if ((recovery.recoveryStatus === 'git_only' || recovery.recoveryStatus === 'empty') && activeTasks === 0) {
      console.log(picocolors.gray(`  Start tracking: ${formatCliInvocation()} task start "<goal>" --next "<action>"`));
    }
    console.log(picocolors.gray('  Retained locally: tasks, bounded file paths, SHA-256 pins, redacted status (never secrets or raw transcripts).'));
    console.log(picocolors.cyan('\nAgent tools (17 interactive; full profile also registers opt-in hypersabmemory_lifecycle_event = 18):'));
    for (const tool of MCP_TOOL_FLOW) {
      console.log(picocolors.gray(`  ${tool}`));
    }
    if (anyUnwired) {
      const cli = formatCliInvocation();
      console.log(picocolors.cyan(`\nIf a host is unwired, run \`${cli} connect\` (or \`setup --all\` / \`setup --targets cursor,vscode,claude\`) then run \`${cli} doctor\` and reload the IDE.\n`));
    } else {
      console.log(picocolors.cyan(`\nRun \`${formatCliInvocation()} doctor\` to test the live MCP handshake.\n`));
    }
  });

// Command: eval
program
  .command('eval')
  .description('Run local MemoryBench recall eval (no AWS). Exit 1 if recall < 0.8 or forgotten facts leak.')
  .option('--json', 'Print machine-readable benchmark report + token-efficiency JSON', false)
  .action(async (options: { json?: boolean }) => {
    const { runEvalCommand } = await import('./evalCommand.js');
    runEvalCommand({ json: options.json });
  });

// Command: mcp
program
  .command('mcp')
  .description('Launch MCP stdio. In full mode, supply the original sessionId and generation to renew a swarm file lock.')
  .option('--mcp-profile <profile>', 'Tool profile: full (18 tools, default) or relay (4 surgical tools, <750 est. tokens)', 'full')
  .action(async (options) => {
    const [{ parseMcpProfile }, { HyperSABMemoryMcpServer }] = await Promise.all([
      import('../mcp/toolSchemas.js'),
      import('../mcp/server.js')
    ]);
    const profile = parseMcpProfile(options.mcpProfile, 'full');
    const server = new HyperSABMemoryMcpServer(process.cwd(), { profile });
    await server.start();
  });

// Command: publish
program
  .command('publish')
  .description('Check open source publication readiness for https://github.com/framesxsab/HyperSABMemory')
  .action(async () => {
    console.log(picocolors.cyan('\nHyperSABMemory — Publication Readiness Checklist'));
    console.log(picocolors.gray('Target Repo: https://github.com/framesxsab/HyperSABMemory\n'));

    let hardFailures = 0;
    const reportCheck = (ok: boolean, label: string, detail: string): void => {
      const mark = ok ? picocolors.green('✔') : picocolors.red('✘');
      console.log(`  ${mark} ${label}: ${detail}`);
      if (!ok) hardFailures += 1;
    };

    // Check 1: git working tree clean
    let treeClean = false;
    let treeDetail: string;
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: process.cwd() });
      treeClean = stdout.trim().length === 0;
      treeDetail = treeClean ? 'clean' : `${stdout.trim().split('\n').length} uncommitted file(s)`;
    } catch {
      treeDetail = 'not a git repository or git unavailable';
    }
    reportCheck(treeClean, 'Git working tree', treeDetail);

    // Check 2: dist/ exists and is at least as new as src/
    const distDir = path.join(process.cwd(), 'dist');
    const srcDir = path.join(process.cwd(), 'src');
    let distFresh = false;
    let distDetail: string;
    if (!fs.existsSync(distDir)) {
      distDetail = 'dist/ missing — run `npm run build`';
    } else {
      const distNewest = newestMtimeMs(distDir);
      const srcNewest = fs.existsSync(srcDir) ? newestMtimeMs(srcDir) : 0;
      distFresh = distNewest >= srcNewest;
      distDetail = distFresh ? 'dist/ is up to date with src/' : 'dist/ is stale — run `npm run build`';
    }
    reportCheck(distFresh, 'Build output', distDetail);

    // Check 3: package.json version parses as strict semver
    let versionOk = false;
    let versionDetail: string;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8')) as { version?: unknown };
      const version = typeof pkg.version === 'string' ? pkg.version : '';
      versionOk = STRICT_SEMVER.test(version);
      versionDetail = versionOk ? version : `"${version || 'missing'}" is not strict semver (MAJOR.MINOR.PATCH)`;
    } catch {
      versionDetail = 'package.json unreadable or invalid JSON';
    }
    reportCheck(versionOk, 'package.json version', versionDetail);

    // Check 4: npm registry identity (best-effort, non-fatal)
    try {
      const { stdout } = await execFileAsync('npm', ['whoami'], { cwd: process.cwd() });
      console.log(`  ${picocolors.green('✔')} npm identity: logged in as ${stdout.trim()}`);
    } catch {
      console.log(`  ${picocolors.yellow('○')} npm identity: not authenticated (or offline) — run \`npm login\` before publishing`);
    }

    if (hardFailures > 0) {
      console.log(picocolors.red(`\n✖ ${hardFailures} hard check(s) failed. Fix the items above before publishing.`));
      process.exitCode = 1;
      return;
    }
    console.log(picocolors.green('\n✔ All hard checks passed. Ready to publish.'));
  });

// Command: doctor
program
  .command('doctor')
  .description('Read-only health check: git, work tree, memory store, MCP configs, dashboard port')
  .action(async () => {
    const { runDoctor } = await import('./doctor.js');
    const report = await runDoctor(process.cwd());
    console.log(picocolors.cyan('\nHyperSABMemory doctor\n'));
    for (const check of report.checks) {
      const mark = check.ok ? picocolors.green('✔') : picocolors.red('✘');
      console.log(`  ${mark} ${check.name}: ${check.detail}`);
    }
    if (!report.ok) {
      console.log(picocolors.red('\n✖ Issues found above.'));
      process.exitCode = 1;
      return;
    }
    if (report.counters) {
      const counters = report.counters;
      console.log(picocolors.cyan('\nMeasured counters:'));
      console.log(`  memory records: ${counters.activeRecords} active / ${counters.forgottenRecords} forgotten`);
      if (typeof counters.activeTasks === 'number') {
        console.log(`  active tasks: ${counters.activeTasks}`);
      }
      console.log(`  checkpoint commits: ${counters.checkpointCommits ?? 'unknown (not a git repo)'}`);
      if (counters.lastRollbackHash) {
        console.log(`  last rollback: ${counters.lastRollbackHash} (safety checkpoint)`);
      }
      if (typeof counters.estTokensSavedPct === 'number') {
        console.log(`  est. tokens saved ~${counters.estTokensSavedPct}% (measured on this store)`);
      }
    }
    console.log(picocolors.green('\n✔ All checks passed.'));
  });

// Command: remove
program
  .command('remove')
  .description('Clean uninstall: strips injected HyperSABMemory sections and MCP entries (preserves .hypersabmemory/ data unless --purge-data is passed)')
  .option('--purge-data', 'Explicitly delete .hypersabmemory/ task and memory data (destructive)', false)
  .action(async (options) => {
    const { removeInjection } = await import('./removeCommand.js');
    const result = removeInjection(process.cwd(), { purgeData: options.purgeData === true });
    if (result.cleanedFiles.length > 0) {
      console.log(picocolors.green(`✔ Cleaned injected sections from ${result.cleanedFiles.length} file(s):`));
      for (const file of result.cleanedFiles) {
        console.log(picocolors.gray(`  ${path.relative(process.cwd(), file) || file}`));
      }
    }
    for (const file of result.removedFiles) {
      console.log(picocolors.green(`✔ Removed generated file: ${path.relative(process.cwd(), file) || file}`));
    }
    if (result.storeRemoved) {
      console.log(picocolors.green('✔ Removed .hypersabmemory/ store directory (--purge-data).'));
    } else if (result.dataPreserved) {
      if (options.purgeData && result.incomplete) {
        console.log(picocolors.yellow('⚠ Skipped --purge-data because earlier conflicts/errors remain unresolved.'));
      } else {
        console.log(picocolors.cyan('ℹ Preserved .hypersabmemory/ task and memory data (pass --purge-data to delete it).'));
      }
    }
    if (result.conflicts && result.conflicts.length > 0) {
      for (const c of result.conflicts) {
        console.log(picocolors.yellow(`⚠ Preserved user edits in ${c.file}: ${c.reason}`));
      }
    }
    if (result.errors.length > 0) {
      for (const err of result.errors) {
        console.log(picocolors.red(`✖ Failed to clean ${err.file}: ${err.reason}`));
      }
    }
    if (result.incomplete || result.errors.length > 0 || (result.conflicts && result.conflicts.length > 0)) {
      const conflictCount = result.conflicts?.length ?? 0;
      console.log(
        picocolors.red(
          `✖ Uninstall incomplete: ${conflictCount} conflict(s), ${result.errors.length} error(s). User edits and store data were preserved.`
        )
      );
      process.exitCode = 1;
      return;
    }
    if (result.cleanedFiles.length === 0 && result.removedFiles.length === 0 && !result.storeRemoved) {
      console.log(picocolors.yellow('ℹ Nothing to remove — no HyperSABMemory artifacts found.'));
    }
  });

program
  .command('hook-event')
  .description('Diagnostic-only authenticated local host lifecycle receiver (never emitted in mcp_tool plan())')
  .requiredOption('--host <host>', 'Host surface (codex)')
  .option('--hsm-hook-channel <channel>', 'Session-bound private channel identifier', 'default')
  .action(async (options) => {
    if (options.host !== 'codex') {
      console.error(picocolors.red(`Unsupported lifecycle host "${String(options.host)}": only "codex" is wired end-to-end; other hosts remain advisory-only.`));
      process.exitCode = 1;
      return;
    }
    const [{ TaskLedger }, { createCodexAdapter, readHostChannelSecret, RelayLifecycleEngine }, { appendPersistedTaskTrace }] = await Promise.all([
      import('../memory/taskLedger.js'),
      import('../hooks/relayLifecycle.js'),
      import('../harness/relay.js')
    ]);
    const workspaceDir = process.cwd();
    const channelId = String(options.hsmHookChannel);
    const channelToken = readHostChannelSecret(workspaceDir, channelId);
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawText = Buffer.concat(chunks).toString('utf8').trim();
    let payload: Record<string, unknown> = {};
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        process.stdout.write('{}\n');
        return;
      }
    }
    const ledgerProvider = (dir: string) => new TaskLedger(dir);
    let taskId: string | undefined = typeof payload.taskId === 'string' && payload.taskId.trim()
      ? payload.taskId.trim()
      : undefined;
    if (!taskId) {
      try {
        const active = ledgerProvider(workspaceDir).list().filter((t) => t.state !== 'reported_complete');
        if (active.length === 1) taskId = active[0].id;
      } catch {
        // No task ledger present
      }
    }
    const adapter = createCodexAdapter();
    const engine = new RelayLifecycleEngine({
      ledgerProvider,
      persistRejections: true,
      traceWriter: appendPersistedTaskTrace
    });
    engine.hydrateState(workspaceDir);
    const binding = {
      workspaceDir,
      canonicalRoot: workspaceDir,
      sessionId: channelId,
      actor: 'codex-host',
      ...(taskId ? { taskId } : {}),
      trust: channelToken ? ('host_isolated' as const) : ('untrusted' as const),
      ...(channelToken ? { channelToken } : {})
    };
    engine.bindSession(binding);
    const decoded = adapter.decode(payload, binding);
    if (!decoded) {
      process.stdout.write('{}\n');
      return;
    }
    const outcome = engine.handleEvent(decoded, channelToken ? { channelToken } : {});
    process.stdout.write(`${JSON.stringify(adapter.encode(outcome, decoded.kind))}\n`);
  });

registerMemoryCommands(program);

program.command('explain <route> [query]')
  .description('Inspect a current query, memory, graph, idle, full, query_evidence, task_grounded_query, list, list_ranked, dashboard or handoff read')
  .option('--expected <id>', 'Check an active memory ID')
  .option('--task-id <id>', 'Only for task_grounded_query (handoff is workspace-wide)')
  .option('--json', 'Print only diagnostic JSON')
  .action(async (route, query, { json, ...options }) => {
    const { inspectRequest } = await import('../harness/inspectRequest.js');
    const report = await inspectRequest(process.cwd(), { route, query: query ?? '', ...options });
    if (json) console.log(JSON.stringify(report));
    else {
      console.log(report.route, report.outcome, report.durationMs.toFixed(2) + ' ms');
      for (const step of report.stages) console.log(step.stage, JSON.stringify(step, null, 2));
      console.log('Result', JSON.stringify(report.delivered, null, 2));
      if (report.truncated) console.log('Details truncated');
    }
    if (['INVALID_REQUEST','READ_FAILED'].includes(report.outcome)) process.exitCode = 1;
  });
registerTaskCommands(program);

program.command('bench')
  .description('Run paired synthetic Codex sessions (uses your Codex account and quota)')
  .addOption(new Option('--pairs <n>', 'Run paired trials per scenario').choices(['1', '2', '3']).default('1'))
  .option('--json', 'Emit the full scorecard and per-response tool traces as JSON')
  .action(async options => {
    const { runRelayBench } = await import('../eval/relayBench.js');
    const report = await runRelayBench(undefined, Number(options.pairs));
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.table(report.rows.map(r => ({
        pair: r.pair, scenario: r.scenario, arm: r.arm,
        'B calls': r.recoveryCalls, 'B sec': (r.recoveryMs / 1000).toFixed(2), 'B tokens': r.recoveryTokens,
        'A+B calls': r.calls, 'A+B sec': (r.wallMs / 1000).toFixed(2), 'A+B tokens': r.tokens, result: r.passed ? 'PASS' : 'FAIL',
        'retry avoided': r.retryAvoided ?? '-', drift: r.driftCaught ?? '-', 'idle ms': r.idleMs ?? '-'
      })));
      for (const warning of report.warnings) console.warn(warning);
      if ('error' in report) console.error(report.error);
    }
    if (!report.passed) process.exitCode = 1;
  });

program.parse(process.argv);
