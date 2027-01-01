import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { inspectMcpConfigFile, MCP_HOST_TARGETS, type McpLaunch } from '../harness/mcpAccess.js';
import { resolveVerifiedGitWorktree } from '../harness/gitWorktree.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';
import { estimateNaiveCorpusTokens } from '../eval/tokenEfficiency.js';
import { buildContextBlock } from '../memory/contextBlock.js';
import { LockAcquireError } from '../memory/fileLock.js';
import { MemoryStoreIntegrityError, type MemoryRecord } from '../memory/sqliteStore.js';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';
import { readActiveTasks } from './cliUtils.js';
import { formatCliInvocation } from '../version.js';

const execFileAsync = promisify(execFile);

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  ok: boolean;
  counters?: DoctorCounters;
}

export interface DoctorCounters {
  activeRecords: number;
  forgottenRecords: number;
  activeTasks?: number;
  checkpointCommits: number | null;
  lastRollbackHash?: string;
  estTokensSavedPct?: number;
}

export interface DoctorOptions {
  verifyTimeoutMs?: number;
}

async function checkGitOnPath(): Promise<DoctorCheck> {
  try {
    const { stdout } = await execFileAsync('git', ['--version']);
    return { name: 'git', ok: true, detail: stdout.trim() };
  } catch {
    return { name: 'git', ok: false, detail: 'git not found on PATH' };
  }
}

async function checkInsideWorkTree(cwd: string): Promise<DoctorCheck> {
  let hasDotGit = false;
  try {
    fs.lstatSync(path.join(cwd, '.git'));
    hasDotGit = true;
  } catch {
    hasDotGit = false;
  }
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd });
    const inside = stdout.trim() === 'true';
    if (!inside) {
      return { name: 'worktree', ok: false, detail: 'not a git work tree' };
    }
    if (hasDotGit) {
      const verified = await resolveVerifiedGitWorktree(cwd);
      if (verified.status === 'invalid') {
        return { name: 'worktree', ok: false, detail: `untrusted git pointer: ${verified.reason}` };
      }
    }
    return { name: 'worktree', ok: true, detail: cwd };
  } catch {
    return { name: 'worktree', ok: false, detail: 'not a git repository' };
  }
}

async function checkStoreContainment(cwd: string): Promise<DoctorCheck> {
  const storeDir = path.join(cwd, '.hypersabmemory');
  if (!fs.existsSync(storeDir)) {
    return { name: 'store-containment', ok: true, detail: 'no .hypersabmemory/ directory yet' };
  }
  const verified = await resolveVerifiedGitWorktree(cwd);
  if (verified.status !== 'valid') {
    return { name: 'store-containment', ok: true, detail: 'skipped outside valid git worktree' };
  }
  const excludePath = path.join(verified.worktree.commonDir, 'info', 'exclude');
  const excludeText = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf-8') : '';
  const excluded = excludeText.split(/\r?\n/).some((line) => line.trim() === '.hypersabmemory/' || line.trim() === '.hypersabmemory');
  if (!excluded) {
    return {
      name: 'store-containment',
      ok: false,
      detail: '.hypersabmemory/ is missing from .git/info/exclude — run setup to prevent accidental commits'
    };
  }
  return { name: 'store-containment', ok: true, detail: '.hypersabmemory/ excluded in git info/exclude' };
}

function inspectStoreHealth(cwd: string): { check: DoctorCheck; records: MemoryRecord[] | null } {
  if (!TemporalMemoryEngine.hasStoreArtifacts(cwd)) {
    return {
      check: { name: 'store', ok: true, detail: 'no store yet (created on first remember)' },
      records: []
    };
  }
  try {
    const engine = new TemporalMemoryEngine(cwd);
    const backend = engine.getStorageBackend();
    const health = engine.inspectStoreHealth();
    if (!health.primaryValid) {
      const via = health.recoveredFrom ? ` (fallback readable from ${health.recoveredFrom})` : '';
      return {
        check: { name: 'store', ok: false, detail: `corrupt store: primary memory_store.json is unreadable or not a valid JSON array${via}` },
        records: null
      };
    }
    const label = backend === 'fts5' ? 'valid SQLite FTS5 (experimental)' : 'valid JSON';
    return {
      check: { name: 'store', ok: true, detail: `${health.records.length} record(s), ${label}` },
      records: health.records
    };
  } catch (err) {
    if (err instanceof MemoryStoreIntegrityError) {
      return {
        check: { name: 'store', ok: false, detail: `[${err.code}] ${err.message}` },
        records: null
      };
    }
    if (err instanceof LockAcquireError) {
      return {
        check: { name: 'store', ok: false, detail: `[RECOVERY_LOCK_UNAVAILABLE] ${err.message}` },
        records: null
      };
    }
    return {
      check: { name: 'store', ok: false, detail: `corrupt store: ${err instanceof Error ? err.message : String(err)}` },
      records: null
    };
  }
}

function checkMcpConfigs(cwd: string): DoctorCheck {
  const wired: string[] = [];
  const presentWithoutEntry: string[] = [];
  const corrupt: string[] = [];
  for (const target of MCP_HOST_TARGETS) {
    const inspection = inspectMcpConfigFile(cwd, target.file, target.key);
    if (!inspection.exists) continue;
    if (!inspection.valid) {
      corrupt.push(target.file);
    } else if (inspection.hasHypersabmemory) {
      wired.push(inspection.isJsonc ? `${target.file} (JSONC)` : target.file);
    } else {
      presentWithoutEntry.push(target.file);
    }
  }
  if (corrupt.length > 0) {
    return { name: 'mcp-configs', ok: false, detail: `unparseable: ${corrupt.join(', ')}` };
  }
  if (wired.length > 0) {
    const extra = presentWithoutEntry.length > 0 ? ` (missing entry in: ${presentWithoutEntry.join(', ')})` : '';
    return { name: 'mcp-configs', ok: true, detail: `${wired.join(', ')}${extra}` };
  }
  if (presentWithoutEntry.length > 0) {
    return {
      name: 'mcp-configs',
      ok: true,
      detail: `${presentWithoutEntry.join(', ')} present without hypersabmemory — run connect or setup --mcp-only`
    };
  }
  const cli = formatCliInvocation();
  return {
    name: 'mcp-configs',
    ok: true,
    detail: `none yet -- run \`${cli} connect\` or \`${cli} setup --mcp-only\``
  };
}

function readConfiguredLaunch(cwd: string): McpLaunch | null {
  for (const target of MCP_HOST_TARGETS) {
    const inspection = inspectMcpConfigFile(cwd, target.file, target.key);
    if (inspection.valid && inspection.launch) {
      return inspection.launch;
    }
  }
  return null;
}

/**
 * Spawns the configured MCP launch command over stdio, performs the
 * initialize + tools/list JSON-RPC handshake, and kills the child under a
 * timeout guard. Catches broken launch configs (the B4 bug class).
 */
export function verifyMcpLaunch(cwd: string, timeoutMs: number = 5000): Promise<DoctorCheck> {
  const launch = readConfiguredLaunch(cwd);
  if (!launch) {
    return Promise.resolve({
      name: 'mcp-launch',
      ok: true,
      detail: 'no hypersabmemory MCP entry configured yet — live handshake skipped'
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    // shell:false keeps the exact configured command/args; the win32 `cmd /c`
    // wrapper written by connect() spawns correctly as spawn('cmd', ['/c', ...]).
    const child = spawn(launch.command, launch.args, { cwd, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });

    const finish = (check: DoctorCheck): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.once('close', () => resolve(check));
      try {
        child.kill();
      } catch {
        resolve(check);
      }
    };

    const timer = setTimeout(() => {
      finish({
        name: 'mcp-launch',
        ok: false,
        detail: `no tools/list response within ${timeoutMs}ms — killed ${launch.command} ${launch.args.join(' ')}`
      });
    }, timeoutMs);

    child.on('error', (err) => finish({ name: 'mcp-launch', ok: false, detail: `spawn failed: ${err.message}` }));
    child.on('exit', () => finish({
      name: 'mcp-launch',
      ok: false,
      detail: `server exited before replying to tools/list (${launch.command} ${launch.args.join(' ')})`
    }));

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      for (const line of buffer.split('\n')) {
        try {
          const message = JSON.parse(line) as {
            id?: unknown;
            error?: { code?: unknown; message?: string };
            result?: { tools?: unknown[] };
          };
          if (message.id !== 2) continue;
          if (message.error) {
            finish({
              name: 'mcp-launch',
              ok: false,
              detail: `${launch.command} ${launch.args.join(' ')} returned MCP error on tools/list: ${message.error.message ?? JSON.stringify(message.error)}`
            });
            return;
          }
          if (!Array.isArray(message.result?.tools) || message.result.tools.length === 0) {
            finish({
              name: 'mcp-launch',
              ok: false,
              detail: `${launch.command} ${launch.args.join(' ')} returned no tools on tools/list`
            });
            return;
          }
          const toolCount = message.result.tools.length;
          finish({
            name: 'mcp-launch',
            ok: true,
            detail: `${launch.command} ${launch.args.join(' ')} replied with ${toolCount} tool(s)`
          });
          return;
        } catch {
          // partial or non-JSON line
        }
      }
    });

    const send = (payload: object): void => {
      child.stdin?.write(`${JSON.stringify(payload)}\n`);
    };
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'hypersabmemory-doctor', version: '0' }
      }
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  });
}

async function collectCounters(cwd: string, records: MemoryRecord[]): Promise<DoctorCounters> {
  const active = records.filter((record) => (record.status ?? 'active') === 'active');
  const activeTasks = readActiveTasks(cwd);
  const counters: DoctorCounters = {
    activeRecords: active.length,
    forgottenRecords: records.filter((record) => record.status === 'forgotten').length,
    ...(activeTasks.length > 0 ? { activeTasks: activeTasks.length } : {}),
    checkpointCommits: null
  };

  try {
    const { stdout } = await execFileAsync('git', ['rev-list', '--count', '--grep=^checkpoint:', 'HEAD'], { cwd });
    const count = Number.parseInt(stdout.trim(), 10);
    counters.checkpointCommits = Number.isFinite(count) ? count : 0;
  } catch {
    // not a git work tree
  }

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['log', '-n1', '--grep=safety: pre-rollback', '--pretty=format:%h'],
      { cwd }
    );
    const hash = stdout.trim().split('\n')[0];
    if (hash) counters.lastRollbackHash = hash;
  } catch {
    // best effort only
  }

  if (active.length > 0) {
    const deliveredTokens = TokenCompressor.estimateTokens(
      buildContextBlock(active, `${active.length} item(s) recorded.`)
    );
    const naiveCorpusTokens = estimateNaiveCorpusTokens(active);
    if (naiveCorpusTokens > 0) {
      counters.estTokensSavedPct =
        Math.max(0, Math.round((1 - deliveredTokens / naiveCorpusTokens) * 1000) / 10);
    }
  }

  return counters;
}

function checkDashboardPort(port: number): Promise<DoctorCheck> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve({ name: `port ${port}`, ok: true, detail: 'in use (dashboard may be running)' }));
    probe.once('listening', () => probe.close(() => resolve({ name: `port ${port}`, ok: true, detail: 'free' })));
    probe.listen(port, '127.0.0.1');
  });
}

/**
 * Read-only health self-check. Never mutates workspace state; hard failures
 * are missing git and an unparseable store.
 */
export async function runDoctor(cwd: string = process.cwd(), options: DoctorOptions = {}): Promise<DoctorReport> {
  const storeHealth = inspectStoreHealth(cwd);
  const checks: DoctorCheck[] = [
    await checkGitOnPath(),
    await checkInsideWorkTree(cwd),
    await checkStoreContainment(cwd),
    {
      name: 'checkpoint-scope',
      ok: true,
      detail: 'automatic checkpoints stage all trackable changes at the repository root; subdirectory workspaces are blocked'
    },
    storeHealth.check,
    checkMcpConfigs(cwd),
    await verifyMcpLaunch(cwd, options.verifyTimeoutMs ?? 5000),
    await checkDashboardPort(4321)
  ];
  const counters = storeHealth.records !== null ? await collectCounters(cwd, storeHealth.records) : undefined;
  const ok = checks.every((check) => check.ok);
  return { checks, ok, ...(counters ? { counters } : {}) };
}
