/**
 * HyperSABMemory — One-Shot Setup Engine
 * Configures the HyperSABMemory ecosystem using transactional reversible config edits,
 * zero-tax defaults (no cold Node -> npx SessionStart hooks, no unsolicited memory snapshot headers),
 * and honest target reporting (never claiming inert targets as configured).
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import picocolors from 'picocolors';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';
import { StructuralGraphEngine } from '../memory/structuralGraph.js';
import { seedWorkspace, writeGenesisRecord } from '../memory/seeding.js';
import { AutoCommitEngine } from '../hooks/autoCommit.js';
import {
  applyTransactionalInstall,
  createCodexAdapter,
  provisionHostChannelSecret,
  type ConfigEdit
} from '../hooks/relayLifecycle.js';
import { UniversalAdaptersEngine } from '../harness/universalAdapters.js';
import { McpAccessEngine, type McpHost } from '../harness/mcpAccess.js';
import { getProfileSchemaStats, parseMcpProfile, type McpProfile } from '../mcp/toolSchemas.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';
import { canonicalPath, isPathContained, resolveVerifiedGitWorktree } from '../harness/gitWorktree.js';
import { computeBytesSha256, recordManagedFiles } from '../harness/managedFiles.js';
import { mcpHostsForTargets, resolveSetupTargets, type SetupTarget } from '../harness/setupTargets.js';
import { formatCliInvocation } from '../version.js';
import { withFileLock } from '../memory/fileLock.js';

const execFileAsync = promisify(execFile);

const STORE_DIR = '.hypersabmemory';
const EXCLUDE_LINE = `${STORE_DIR}/`;

function assertSafeTarget(baseDir: string, targetPath: string, expectedKind: 'dir' | 'file'): boolean {
  try {
    const lstat = fs.lstatSync(targetPath);
    if (lstat.isSymbolicLink()) return false;
    if (expectedKind === 'dir' ? !lstat.isDirectory() : !lstat.isFile()) return false;
    return isPathContained(baseDir, canonicalPath(targetPath));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Keeps the memory store out of the user's commits: appends the store dir to
 * the repository's common info/exclude (works across both normal repos and
 * linked git worktrees, idempotent) and untracks an older committed store.
 */
async function containStoreInGit(targetDir: string): Promise<boolean> {
  const resolved = await resolveVerifiedGitWorktree(targetDir);
  if (resolved.status !== 'valid') return false;

  const commonDir = resolved.worktree.commonDir;
  const infoDir = path.join(commonDir, 'info');
  if (!assertSafeTarget(commonDir, infoDir, 'dir')) return false;
  fs.mkdirSync(infoDir, { recursive: true });

  const excludePath = path.join(infoDir, 'exclude');
  if (!assertSafeTarget(commonDir, excludePath, 'file')) return false;

  const excludeLock = path.join(infoDir, 'hypersabmemory-exclude.lock');
  withFileLock(excludeLock, () => {
    if (!assertSafeTarget(commonDir, excludePath, 'file')) return;
    const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf-8') : '';
    const alreadyListed = current.split(/\r?\n/).some((line) => line.trim() === EXCLUDE_LINE);
    if (!alreadyListed) {
      const separator = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(excludePath, `${current}${separator}${EXCLUDE_LINE}\n`, 'utf-8');
    }
  });

  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '--', STORE_DIR], { cwd: targetDir });
    if (stdout.trim().length > 0) {
      await execFileAsync('git', ['rm', '-r', '--cached', '--quiet', STORE_DIR], { cwd: targetDir });
    }
  } catch {
    // git unavailable or not a work tree — the exclude rule still guards future commits
  }
  return true;
}

export interface SetupOverheadReport {
  staticRuleTokens: number;
  staticRuleFiles: string[];
  mcpProfile: McpProfile;
  mcpToolCount: number;
  estimatedMcpSchemaTokens: number;
  coldHooksInstalled: number;
  zeroTaxMode: boolean;
  notes: string;
}

export interface SetupOutcome {
  success: boolean;
  createdFiles: string[];
  skippedTrackedFiles?: string[];
  mcpOnly?: boolean;
  zeroTax?: boolean;
  overhead?: SetupOverheadReport;
  wiredHosts?: McpHost[];
  selectedTargets?: SetupTarget[];
  unsupportedTargets?: SetupTarget[];
  conflicts?: Array<{ relativePath: string; reason: string }>;
  genesisHash?: string;
  error?: string;
}

export interface ExecuteSetupOptions {
  checkpoint?: boolean;
  injectTracked?: boolean;
  mcpOnly?: boolean;
  /** True zero-tax mode: skips generating static rule files (e.g. 540-token AGENTS.md) and reports schema overhead transparently. */
  zeroTax?: boolean;
  /** Opt in to wiring warm nested Codex mcp_tool lifecycle hooks + private non-model-visible channel secret. */
  nativeHooks?: boolean;
  /** Optional channel ID for --native-hooks (default: 'default'). */
  hookChannelId?: string;
  /** Opt in to injecting a non-authoritative context block snapshot into rule files (off in zero-tax default). */
  injectContextSnapshot?: boolean;
  targets?: string | SetupTarget[];
  all?: boolean;
  /** Override private local inverse state root (for isolated tests). */
  privateStateRoot?: string;
  /** MCP tool profile: `relay` (4 tools, <750 est. tokens) or `full` (18 tools). Defaults to `relay` with --zero-tax, else `full`. */
  mcpProfile?: McpProfile;
}

// Dynamically computed from the exact tool schemas (zero hardcoded drift).
export const ESTIMATED_MCP_SCHEMA_TOKENS = getProfileSchemaStats('full').estimatedSchemaTokens;

export class OneShotSetupEngine {
  private targetDir: string;

  constructor(targetDir: string = process.cwd()) {
    this.targetDir = targetDir;
  }

  /**
   * Executes the full one-shot setup sequence using transactional reversible installation.
   */
  public async executeSetup(options: ExecuteSetupOptions = {}): Promise<SetupOutcome> {
    let createdFiles: string[] = [];

    try {
      let targetStat: fs.Stats | undefined;
      try {
        targetStat = fs.statSync(this.targetDir);
      } catch {
        targetStat = undefined;
      }
      if (!targetStat || !targetStat.isDirectory()) {
        return { success: false, createdFiles: [], error: 'Target workspace must be an existing directory.' };
      }

      const resolved = resolveSetupTargets(this.targetDir, {
        targets: options.targets,
        all: options.all
      });
      const mcpHosts = mcpHostsForTargets(resolved.targets);
      const mcpOnly = options.mcpOnly === true;
      const zeroTax = options.zeroTax === true;
      const skipRuleAdapters = mcpOnly || zeroTax;
      const mcpProfile: McpProfile = options.mcpProfile !== undefined
        ? parseMcpProfile(options.mcpProfile)
        : (zeroTax ? 'relay' : 'full');

      // 1. Plan MCP config edits (span-preserving JSON/JSONC, rejecting duplicate keys/invalid UTF-8).
      const access = new McpAccessEngine(this.targetDir);
      const plannedMcp = access.planConfigs({ hosts: mcpHosts, mcpProfile });
      const edits: ConfigEdit[] = plannedMcp.configs.map((cfg) => ({
        relativePath: cfg.rel,
        locator: `hypersabmemory.mcp.${cfg.host}`,
        expectedPreimageSha256: cfg.original ? computeBytesSha256(cfg.original) : null,
        intendedBytes: Buffer.from(cfg.content, 'utf-8'),
        ...(cfg.mode !== undefined ? { mode: cfg.mode } : {})
      }));

      // 2. Plan zero-tax adapter edits (NO cold Node -> npx hooks, NO unsolicited context header snapshot).
      // In --zero-tax mode, also skip generating static rule files (e.g. 540-token AGENTS.md).
      const adapters = new UniversalAdaptersEngine(this.targetDir);
      let adapterPlan = skipRuleAdapters
        ? {
            edits: [] as ConfigEdit[],
            configuredTargets: [] as SetupTarget[],
            unsupportedTargets: Array.from(resolved.targets).filter((t) => t === 'gemini-cli' || t === 'opencode'),
            skippedTrackedFiles: [] as string[]
          }
        : adapters.planAdapterEdits({
            ...(options.injectContextSnapshot === true
              ? { contextBlock: new TemporalMemoryEngine(this.targetDir).getContextBlock() }
              : {}),
            preserveTrackedFiles: options.injectTracked !== true,
            ...(options.targets !== undefined ? { targets: options.targets } : {}),
            ...(options.all === true ? { all: true } : {})
          });

      edits.push(...adapterPlan.edits);

      // 2b. Opt-in warm native lifecycle hooks (--native-hooks): emits nested mcp_tool Codex hooks
      // (zero cold CLI command hooks!) and provisions private 0o600 channel secret outside the repo.
      let nativeHooksWired = false;
      if (options.nativeHooks === true) {
        const codexAdapter = createCodexAdapter();
        const codexProfile = codexAdapter.detect(this.targetDir);
        if (codexProfile) {
          const channelId = options.hookChannelId?.trim() || 'default';
          provisionHostChannelSecret(this.targetDir, channelId, options.privateStateRoot);
          const hookEdits = codexAdapter.plan(codexProfile, [], {
            workspaceDir: this.targetDir,
            channelId
          });
          edits.push(...hookEdits);
          nativeHooksWired = true;
        }
      }

      // 3. Apply all edits transactionally with shared lock, minimal authenticated inverses, and preimage rechecks.
      const tx = applyTransactionalInstall(this.targetDir, edits, {
        privateStateRoot: options.privateStateRoot
      });

      const appliedPaths = tx.applied.map((e) => path.resolve(this.targetDir, e.relativePath));
      createdFiles = createdFiles.concat(appliedPaths);

      if (tx.conflicts.length > 0) {
        return {
          success: false,
          createdFiles,
          skippedTrackedFiles: adapterPlan.skippedTrackedFiles,
          ...(mcpOnly ? { mcpOnly: true } : {}),
          unsupportedTargets: adapterPlan.unsupportedTargets,
          conflicts: tx.conflicts,
          error: `Setup encountered ${tx.conflicts.length} conflict(s): ${tx.conflicts.map((c) => `${c.relativePath} (${c.reason})`).join('; ')}`
        };
      }

      // 4. Cold-start bootstrap: seed first-boot facts after config safety checks succeed.
      const seedResult = await seedWorkspace(this.targetDir);
      const memory = new TemporalMemoryEngine(this.targetDir);

      // Keep legacy managed_files.json accurate for existing diagnostics while clean remove deletes it.
      const appliedCreated = tx.applied.filter((e) => e.createdByInstall).map((e) => e.relativePath);
      const appliedModified = tx.applied.filter((e) => !e.createdByInstall).map((e) => e.relativePath);
      recordManagedFiles(
        this.targetDir,
        { created: appliedCreated, modified: appliedModified },
        { createStoreDir: true }
      );

      const contained = await containStoreInGit(this.targetDir);

      if (!mcpOnly) {
        const graph = new StructuralGraphEngine(this.targetDir);
        await graph.updateGraph();
      }

      let genesisHash: string | undefined;
      if (options.checkpoint) {
        const autoCommit = new AutoCommitEngine({ workspaceDir: this.targetDir });
        if (contained && seedResult.seeded > 0) {
          genesisHash = await this.runGenesisRitual(memory, autoCommit);
        } else {
          await autoCommit.createCheckpoint('HyperSABMemory One-Shot Setup Complete');
        }
      }

      // Report ONLY targets that actually have configured files written or wired (never inert gemini-cli / opencode).
      const configuredSet = new Set<SetupTarget>();
      if (plannedMcp.hosts.length > 0) configuredSet.add('mcp');
      for (const h of plannedMcp.hosts) {
        if (h === 'cursor' || h === 'vscode' || h === 'claude') configuredSet.add(h);
      }
      for (const t of adapterPlan.configuredTargets) {
        configuredSet.add(t);
      }

      const staticRuleFiles = adapterPlan.edits
        .filter((e) => e.locator.startsWith('hypersabmemory.rule.'))
        .map((e) => e.relativePath);
      const staticRuleTokens = adapterPlan.edits
        .filter((e) => e.locator.startsWith('hypersabmemory.rule.'))
        .reduce((sum, e) => sum + TokenCompressor.estimateTokens(e.intendedBytes.toString('utf-8')), 0);
      const hasMcp = plannedMcp.hosts.length > 0;
      const schemaStats = hasMcp ? getProfileSchemaStats(mcpProfile) : null;
      const mcpToolCount = schemaStats ? schemaStats.toolCount : 0;
      const estimatedMcpSchemaTokens = schemaStats ? schemaStats.estimatedSchemaTokens : 0;
      const overhead: SetupOverheadReport = {
        staticRuleTokens,
        staticRuleFiles,
        mcpProfile,
        mcpToolCount,
        estimatedMcpSchemaTokens,
        coldHooksInstalled: 0,
        zeroTaxMode: zeroTax,
        notes: hasMcp
          ? `0 cold hooks; ${staticRuleTokens} est. static rule tokens; profile=${mcpProfile} (${mcpToolCount} MCP tools, ~${estimatedMcpSchemaTokens} est. schema tokens on hosts that inject full MCP schemas instead of deferring them).${nativeHooksWired ? ' Warm mcp_tool Codex lifecycle hooks wired (no plaintext channelToken in .codex/hooks.json; private 0o600 secret stored outside the repo — hypersabmemory_lifecycle_event is advisory/no-op when channelToken is absent; no automatic hook ledger mutation).' : ''}`
          : `0 cold hooks; ${staticRuleTokens} est. static rule tokens; 0 MCP tools wired.`
      };

      return {
        success: true,
        createdFiles,
        skippedTrackedFiles: adapterPlan.skippedTrackedFiles,
        ...(mcpOnly ? { mcpOnly: true } : {}),
        ...(zeroTax ? { zeroTax: true } : {}),
        overhead,
        wiredHosts: plannedMcp.hosts,
        selectedTargets: Array.from(configuredSet),
        ...(adapterPlan.unsupportedTargets.length > 0 ? { unsupportedTargets: adapterPlan.unsupportedTargets } : {}),
        ...(genesisHash ? { genesisHash } : {})
      };
    } catch (err) {
      console.error('[HyperSABMemory :: OneShotSetup] Setup failed:', err);
      return { success: false, createdFiles, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Writes the single genesis record via direct set while preserving any pre-existing Memory.md
   * byte-for-byte (automatic Memory.md projection is retired), then prints the final GENESIS line.
   */
  private async runGenesisRitual(
    _memory: TemporalMemoryEngine,
    autoCommit: AutoCommitEngine
  ): Promise<string> {
    writeGenesisRecord(this.targetDir);

    const checkpoint = await autoCommit.createCheckpoint('genesis: workspace memory baseline');
    let hash = checkpoint.hash;
    if (!hash) {
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: this.targetDir });
        hash = stdout.trim();
      } catch {
        hash = 'unknown';
      }
    }
    console.log(`GENESIS ${hash} - this workspace now remembers.`);
    return hash;
  }
}

/**
 * Prints the setup result. Failures surface the real error message plus the
 * partial createdFiles list instead of a generic "check logs" pointer.
 */
export function printSetupOutcome(outcome: SetupOutcome, workspaceDir: string = process.cwd()): void {
  const cli = formatCliInvocation();
  if (outcome.success) {
    console.log(picocolors.green('[OK] Structural graph support ready (uses local graph inputs when present).'));
    console.log(picocolors.green('[OK] Temporal memory store initialized.'));
    if (outcome.zeroTax) {
      console.log(picocolors.cyan('[i] Zero-tax mode (--zero-tax): skipped static rule files (e.g. AGENTS.md) and cold hooks.'));
    } else if (outcome.mcpOnly) {
      console.log(picocolors.yellow('[i] Skipped IDE instruction/rule adapters (--mcp-only).'));
    } else if (outcome.selectedTargets && outcome.selectedTargets.length > 0) {
      console.log(picocolors.green(`[OK] Configured targets: ${outcome.selectedTargets.join(', ')}.`));
    } else {
      console.log(picocolors.green('[OK] Minimal-change rules installed.'));
    }
    if (outcome.overhead) {
      console.log(
        picocolors.cyan(
          `[i] Context overhead: ${outcome.overhead.staticRuleTokens} est. static rule tokens, profile=${outcome.overhead.mcpProfile} (${outcome.overhead.mcpToolCount} MCP tools, ~${outcome.overhead.estimatedMcpSchemaTokens} est. schema tokens if not host-deferred), ${outcome.overhead.coldHooksInstalled} cold hooks.`
        )
      );
    }
    if (outcome.unsupportedTargets && outcome.unsupportedTargets.length > 0) {
      console.log(
        picocolors.yellow(
          `[i] Detected but not configured (no native writer wired yet): ${outcome.unsupportedTargets.join(', ')}.`
        )
      );
    }
    if (outcome.skippedTrackedFiles && outcome.skippedTrackedFiles.length > 0) {
      console.log(
        picocolors.yellow(
          `[i] Preserved ${outcome.skippedTrackedFiles.length} Git-tracked instruction file(s) without modification: ${outcome.skippedTrackedFiles.join(', ')} (pass --inject-tracked to opt in).`
        )
      );
    }
    console.log(picocolors.cyan(`[i] Periodic auto-checkpoints are off by default; run \`${cli} watch\` to enable them.`));
    console.log(picocolors.yellow('Setup does not create Git commits unless run with --checkpoint.'));
    console.log(picocolors.yellow('Note: checkpoints stage all trackable changes at the repository root; review ignore rules for private/generated files.'));
    const hostSummary = outcome.wiredHosts && outcome.wiredHosts.length > 0 ? outcome.wiredHosts.join(', ') : 'mcp';
    console.log(picocolors.green(`[OK] Direct MCP access written (${hostSummary}).`));
    console.log(picocolors.cyan(`\nFlow: run \`${cli} doctor\` -> reload the IDE -> enable the hypersabmemory MCP server -> call hypersabmemory_get_context.`));
    return;
  }

  console.log(picocolors.red(`[ERR] Setup failed: ${outcome.error ?? 'unknown error'}`));
  if (outcome.createdFiles.length > 0) {
    console.log(picocolors.yellow(`Partially created files before failure (${outcome.createdFiles.length}):`));
    for (const file of outcome.createdFiles) {
      console.log(picocolors.gray(`  ${path.relative(workspaceDir, file) || file}`));
    }
  }
}
