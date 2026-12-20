import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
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

function readable(s: TaskSourceContentInspection) {
  return !s.isProtectedMemoryFile && s.content && s.content.length <= limit &&
    !s.content.includes(0) && s.safeText === s.content.toString('utf8') &&
    !/(?:^|[\\/])(?:\.env(?:\.|$)|\.git[\\/]|\.hypersabmemory[\\/])|\.(pem|key|p12)$/i.test(s.path);
}

// Immutable, content-addressed snapshots never replace the ledger's authoritative SHA-256.
export function snapshot(root: string, s: TaskSourceContentInspection): TaskSource {
  const ref = { path: s.path, sha256: s.sha256 };
  if (!readable(s)) return ref;
  try {
    writeFileSync(snapshotPath(root, s.sha256), gzipSync(s.content!), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return { ...ref, snapshot: s.sha256 };
}

export function baseline(root: string, s: TaskSource): Buffer | undefined {
  if (!s.snapshot || s.snapshot !== s.sha256) return;
  try {
    const file = snapshotPath(root, s.snapshot);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > limit + 1024) return;
    const raw = gunzipSync(readFileSync(file), { maxOutputLength: limit });
    if (createHash('sha256').update(raw).digest('hex') !== s.sha256) return;
    return raw;
  } catch { return; } // Missing or damaged snapshots cannot substantiate a diff.
}

export function driftHunk(raw: Buffer, s: TaskSourceContentInspection): string | undefined {
  if (!readable(s)) return;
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
