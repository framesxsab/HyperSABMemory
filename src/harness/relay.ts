import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { checkContainedWorkspacePath, gitStatusExecutable, resolveLocalGitWorktree } from './gitWorktree.js';
import { defaultIgnoredPath } from './safeWorkspaceSource.js';
import { HashAnchorEngine } from './hashAnchor.js';
import { inspectTaskSources, type TaskSource, type TaskSourceContentInspection } from './taskSources.js';
import { TokenCompressor } from './tokenCompressor.js';
import type { TaskRecord } from '../memory/taskLedger.js';

export interface Rejection {
  hypothesis: string;
  targetFiles: string[];
  failureSignature: string;
}
export interface Quarantine extends Rejection { pinnedHashes: TaskSource[] }
export interface RelayEvent { revision: number; agent: string; action: string; at: string }
export interface SessionReceipt {
  capsuleTokens: number;
  estimatedColdReadTokensAvoided: number;
  verifiedPins: number;
  driftedPinsCaught: number;
  deadEndsQuarantined: number;
  recoveryMs: number;
}

const limit = 256 * 1024;
function snapshotPath(root: string, hash: string) {
  const dir = join(realpathSync(root), '.hypersabmemory');
  if (!/^[a-f0-9]{64}$/.test(hash) || lstatSync(dir).isSymbolicLink()) throw Error('Unsafe snapshot');
  return join(dir, 'pin-' + hash + '.gz');
}

const secretNames = [
  /(?:^|\/)(?:\.env[^/]*|\.aws|\.ssh|\.gnupg|\.docker|\.kube|\.netrc|\.npmrc|\.pypirc|\.htpasswd|\.hypermemory|id_(?:rsa|ed25519|ecdsa|dsa)[^/]*)(?:\/|$)/i,
  /(?:^|[._/-])(?:(?:api|access|secret|private|signing|auth|client)?(?:keys?|tokens?)|keystore|keychain|secrets?|credentials?|passwords?|passphrases?|service[-_]?account|kubeconfig)(?:[._/-]|$)/i,
  /\.(?:pem|p8|p12|pfx|pkcs12|jks|jwk|jwks|der|crt|cert|cer|env|kdbx)(?:\.|$)/i
];
const secretValues = [
  /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:bearer|basic)\s+[a-z0-9+._~/-]{6,}/i,
  /(?:api[_-]?key|private[_-]?key|access[_-]?key(?:_id)?|password|passwd|passphrase|tokens?|secrets?|credentials?|authorization)["']?\s*[:=]\s*\S/i,
  /(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|:\/\/[^/\s:@]+:[^/\s@]+@/
];

function safeBytes(bytes: Buffer) {
  if (bytes.length > limit || bytes.includes(0) || !isUtf8(bytes)) return false;
  const value = bytes.toString('utf8');
  return !secretValues.some(pattern => pattern.test(value));
}

function readable(root: string, s: TaskSourceContentInspection) {
  const name = s.path.replace(/([a-z])([A-Z])/g, '$1-$2');
  if (s.isProtectedMemoryFile || !s.content || !safeBytes(s.content) || s.safeText !== s.content.toString('utf8') ||
      defaultIgnoredPath(s.path) || defaultIgnoredPath(s.path.toLowerCase()) ||
      secretNames.some(pattern => pattern.test(name) || pattern.test(s.path))) return false;
  const file = checkContainedWorkspacePath(root, s.path, 'file');
  return file.ok && file.exists && lstatSync(file.absPath, { throwIfNoEntry: false })?.nlink === 1;
}

// Let Git interpret nested patterns, exceptions, tracked-but-ignored files and local excludes.
function allowedPaths(root: string, paths: string[]): Set<string> {
  const none = new Set<string>();
  if (!paths.length) return none;
  let scratch: string | undefined;
  try {
    let repo = root;
    while (!lstatSync(join(repo, '.git'), { throwIfNoEntry: false }) && dirname(repo) !== repo) repo = dirname(repo);
    const git = gitStatusExecutable(root);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    const options = { cwd: root, env, windowsHide: true, timeout: 2000, encoding: 'utf8' as const };
    const args: string[] = [];
    if (dirname(repo) === repo && !lstatSync(join(repo, '.git'), { throwIfNoEntry: false })) {
      // Standalone workspaces can have .gitignore files before the first git init.
      const hasRules = paths.some(p => {
        for (let dir = dirname(join(root, p)); ; dir = dirname(dir)) {
          if (lstatSync(join(dir, '.gitignore'), { throwIfNoEntry: false })) return true;
          if (dir === root || dir === dirname(dir)) return false;
        }
      });
      if (!hasRules) return new Set(paths);
      scratch = mkdtempSync(join(tmpdir(), 'hsm-ignore-'));
      if (spawnSync(git, ['init', '--bare', '--quiet', scratch], options).status !== 0) return none;
      args.push('--git-dir=' + scratch, '--work-tree=' + root);
    } else if (resolveLocalGitWorktree(repo).status !== 'valid') return none;
    const result = spawnSync(git, [...args, '-c', 'core.fsmonitor=false', 'check-ignore', '--no-index', '-z', '--stdin'],
      { ...options, input: paths.join('\0') + '\0' });
    if (result.stderr || (result.status !== 0 && result.status !== 1)) return none;
    const ignored = new Set(result.stdout.split('\0'));
    return new Set(paths.filter(path => !ignored.has(path)));
  } catch { return none; }
  finally { if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 2 }); }
}

export function snapshotPins(root: string, pins: TaskSourceContentInspection[]): TaskSource[] {
  const allowed = allowedPaths(root, pins.filter(s => readable(root, s)).map(s => s.path));
  return pins.map(s => {
    const ref = { path: s.path, sha256: s.sha256 };
    if (!allowed.has(s.path)) return ref;
    try {
      writeFileSync(snapshotPath(root, s.sha256), gzipSync(s.content!), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return { ...ref, snapshot: s.sha256 };
  });
}

export function baseline(root: string, s: TaskSourceContentInspection): Buffer | undefined {
  if (!s.snapshot || s.snapshot !== s.sha256) return;
  try {
    // Recheck current policy and historical content, including pre-guard snapshots.
    if (!readable(root, s) || !allowedPaths(root, [s.path]).has(s.path)) return;
    const file = snapshotPath(root, s.snapshot);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit + 1024) return;
    const raw = gunzipSync(readFileSync(file), { maxOutputLength: limit });
    if (!safeBytes(raw) || createHash('sha256').update(raw).digest('hex') !== s.sha256) return;
    return raw;
  } catch { return; } // Missing or damaged snapshots cannot substantiate a diff.
}

export function isRelaySafeSource(root: string, s: TaskSourceContentInspection): boolean {
  return readable(root, s);
}

export function filterAllowedGitPaths(root: string, paths: string[]): Set<string> {
  return allowedPaths(root, paths);
}

export interface DriftHunkDetails {
  summary: string;
  hunkCount: number;
  clipped: boolean;
  incomplete: boolean;
}

export function driftHunkDetails(raw: Buffer, s: TaskSourceContentInspection): DriftHunkDetails | undefined {
  if (!s.content || !safeBytes(raw) || !safeBytes(s.content)) return;
  try {
    const dir = mkdtempSync(join(tmpdir(), 'hsm-diff-'));
    try {
      writeFileSync(join(dir, 'before'), raw, { mode: 0o600 });
      const patch = spawnSync('git', ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--minimal',
        '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--', 'before', '-'], {
        cwd: dir, input: s.content, encoding: 'utf8', timeout: 2000, windowsHide: true
      });
      if (patch.status !== 1) return;
      const start = patch.stdout.indexOf('@@ ');
      if (start < 0) return;
      const allHunks = patch.stdout.slice(start).split(/\n(?=@@ )/);
      const hunkCount = allHunks.length;
      const firstHunk = allHunks[0]
        .replace(/^(@@ [^@]+ @@).*\n/, '$1\n').replace(/\n$/, '');
      const clipped = firstHunk.length > 400;
      const body = clipped ? firstHunk.slice(0, 396) + ' ...' : firstHunk;
      const digest = createHash('sha256').update(body).digest('hex');
      const extraNote = hunkCount > 1 ? ` [+${hunkCount - 1} more hunk(s); incomplete]` : clipped ? ' [clipped; incomplete]' : '';
      return {
        summary: `${body}${extraNote}\n#${digest.slice(0, 8)}`,
        hunkCount,
        clipped,
        incomplete: hunkCount > 1 || clipped
      };
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    }
  } catch { return; }
}

export function driftHunk(raw: Buffer, s: TaskSourceContentInspection): string | undefined {
  if (!s.content || !safeBytes(raw) || !safeBytes(s.content)) return;
  try {
    const dir = mkdtempSync(join(tmpdir(), 'hsm-diff-'));
    try {
      writeFileSync(join(dir, 'before'), raw, { mode: 0o600 });
      const patch = spawnSync('git', ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--minimal',
        '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--', 'before', '-'], {
        cwd: dir, input: s.content, encoding: 'utf8', timeout: 2000, windowsHide: true
      });
      if (patch.status !== 1) return;
      const start = patch.stdout.indexOf('@@ ');
      if (start < 0) return;
      const hunk = patch.stdout.slice(start).split(/\n(?=@@ )/, 1)[0]
        .replace(/^(@@ [^@]+ @@).*\n/, '$1\n').replace(/\n$/, '');
      const clipped = hunk.length > 400 ? hunk.slice(0, 396) + ' ...' : hunk;
      return clipped + '\n#' + HashAnchorEngine.computeHash(clipped);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    }
  } catch { return; } // Git can be unavailable on a consumer machine.
}

export function quarantineState(root: string, task: TaskRecord) {
  return (task.quarantines ?? []).map(q => {
    const changed = inspectTaskSources(root, q.pinnedHashes).find(p => p.status === 'modified');
    return { ...q, status: changed ? 'QUARANTINE_LIFTED' as const : 'ACTIVE' as const,
      reason: changed ? changed.path + ' hash changed' : q.failureSignature };
  });
}

export function receipt(capsule: string, coldTokens: number, pins: { classification?: string }[],
  active: number, elapsed: number): SessionReceipt {
  const capsuleTokens = TokenCompressor.estimateTokens(capsule);
  return { capsuleTokens, estimatedColdReadTokensAvoided: Math.max(0, coldTokens - capsuleTokens),
    verifiedPins: pins.filter(p => p.classification === 'VERIFIED').length,
    driftedPinsCaught: pins.filter(p => p.classification === 'DRIFTED').length,
    deadEndsQuarantined: active, recoveryMs: Math.round(elapsed * 100) / 100 };
}

export type ProofProvenance = 'observed' | 'reported' | 'inferred' | 'replayed';

export interface ProofReceiptV1 {
  schemaVersion: 1;
  taskId: string;
  revision: number;
  actor: string;
  parentActor?: string;
  host: string;
  surface: string;
  provenance: ProofProvenance;
  eventIds: string[];
  sourceDigests: Record<string, string>;
  checkType?: string;
  terminalStatus: 'pass' | 'fail' | 'blocked' | 'deferred' | 'unknown';
  candidateHash?: string;
  coverage: 'complete' | 'partial' | 'advisory_only' | 'unavailable';
  measured: {
    wallMs: number | null;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
  };
  estimated: {
    capsuleTokens: number;
    coldReadTokensAvoided: number;
  };
  createdAt: string;
}

export function buildProofReceipt(
  input: Omit<ProofReceiptV1, 'schemaVersion' | 'createdAt' | 'measured'> & {
    measured?: Partial<ProofReceiptV1['measured']>;
  }
): ProofReceiptV1 {
  return {
    schemaVersion: 1,
    ...input,
    // Never fabricate 0 for unmeasured provider metrics — keep null when absent.
    measured: {
      wallMs: input.measured?.wallMs ?? null,
      inputTokens: input.measured?.inputTokens ?? null,
      cachedInputTokens: input.measured?.cachedInputTokens ?? null,
      outputTokens: input.measured?.outputTokens ?? null
    },
    createdAt: new Date().toISOString()
  };
}

export interface PersistedTaskTraceEvent {
  schemaVersion: 1;
  taskId: string;
  revision: number;
  actor: string;
  parentActor: string | null;
  action: string;
  outcome: 'observed' | 'reported' | 'pass' | 'fail' | 'blocked' | 'deferred' | 'unknown';
  at: string;
  eventId?: string;
  proofReceipt?: ProofReceiptV1;
}

const TRACE_FILE_NAME = 'task_traces.jsonl';
const MAX_TRACE_FILE_BYTES = 2 * 1024 * 1024;
const VALID_TRACE_OUTCOMES = new Set(['observed', 'reported', 'pass', 'fail', 'blocked', 'deferred', 'unknown']);

export function appendPersistedTaskTrace(root: string, event: PersistedTaskTraceEvent): void {
  const dirCheck = checkContainedWorkspacePath(root, '.hypersabmemory', 'dir');
  if (!dirCheck.ok) throw new Error(`Unsafe store dir: ${dirCheck.reason}`);
  if (!dirCheck.exists) mkdirSync(dirCheck.absPath, { recursive: true });
  const fileCheck = checkContainedWorkspacePath(root, join('.hypersabmemory', TRACE_FILE_NAME), 'file');
  if (!fileCheck.ok) throw new Error(`Unsafe trace path: ${fileCheck.reason}`);
  appendFileSync(fileCheck.absPath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function readPersistedTaskTraces(root: string):
  | { status: 'ok'; byTaskId: Map<string, PersistedTaskTraceEvent[]> }
  | { status: 'unavailable'; reason: string } {
  const fileCheck = checkContainedWorkspacePath(root, join('.hypersabmemory', TRACE_FILE_NAME), 'file');
  if (!fileCheck.ok) return { status: 'unavailable', reason: fileCheck.reason };
  if (!fileCheck.exists) return { status: 'ok', byTaskId: new Map() };
  try {
    const stat = lstatSync(fileCheck.absPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_TRACE_FILE_BYTES) {
      return { status: 'unavailable', reason: 'trace history file failed safety checks' };
    }
    const raw = readFileSync(fileCheck.absPath, 'utf8');
    const byTaskId = new Map<string, PersistedTaskTraceEvent[]>();
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as Partial<PersistedTaskTraceEvent>;
      if (
        parsed.schemaVersion !== 1 ||
        typeof parsed.taskId !== 'string' || !parsed.taskId ||
        typeof parsed.actor !== 'string' || !parsed.actor ||
        typeof parsed.action !== 'string' ||
        typeof parsed.revision !== 'number' || !Number.isInteger(parsed.revision) ||
        typeof parsed.at !== 'string' ||
        typeof parsed.outcome !== 'string' || !VALID_TRACE_OUTCOMES.has(parsed.outcome)
      ) {
        return { status: 'unavailable', reason: 'malformed persisted trace record' };
      }
      const normalized: PersistedTaskTraceEvent = {
        schemaVersion: 1,
        taskId: parsed.taskId,
        revision: parsed.revision,
        actor: parsed.actor,
        parentActor: typeof parsed.parentActor === 'string' ? parsed.parentActor : null,
        action: parsed.action,
        outcome: parsed.outcome as PersistedTaskTraceEvent['outcome'],
        at: parsed.at,
        ...(typeof parsed.eventId === 'string' ? { eventId: parsed.eventId } : {}),
        ...(parsed.proofReceipt && typeof parsed.proofReceipt === 'object' && parsed.proofReceipt.schemaVersion === 1
          ? { proofReceipt: parsed.proofReceipt }
          : {})
      };
      const list = byTaskId.get(normalized.taskId) ?? [];
      list.push(normalized);
      if (list.length > 64) list.shift();
      byTaskId.set(normalized.taskId, list);
    }
    return { status: 'ok', byTaskId };
  } catch (err) {
    return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
  }
}
