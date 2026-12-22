/**
 * HyperSABMemory — Bounded Verified Edit Slice (Phase 1 / Pillar 1, hardened)
 *
 * Default `--surgical` / `surgical: true` output is the bounded verified AST edit slice (`full`):
 *   - Current verified target excerpt (safe, data-quoted, never spliced mid-line)
 *   - ALL active hazards/quarantines, constraints, and drift hunks (never silently dropped)
 *   - Bounded verified AST call/import/reexport/assertion edges (SHA-256 pinned, `execution: "unverified"`)
 *   - Allowlisted `package.json` check plan (subject to full ignore/secret/boundary checks)
 *   - Scoped dirty status
 *
 * Pass `sliceMode: 'framing-only'` (`--slice-mode framing-only`) to omit AST graph discovery
 * for ablation and comparison. `experimentalAst` is kept only as a deprecated compatibility flag.
 * All synchronous reads, discovery, and wall time are charged against caps/deadlines.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  parseModuleForSurgicalSlice,
  resolveRelativeModulePath,
  SURGICAL_RESOLVER_VERSION,
  SURGICAL_SLICE_LIMITS,
  type ParsedModuleSummary,
  type SurgicalEdge,
  type SurgicalUnresolved
} from '../memory/implementationEvidence.js';
import { TaskError, type TaskLedger, type TaskRecord } from '../memory/taskLedger.js';
import { StructuralGraphEngine } from '../memory/structuralGraph.js';
import { checkContainedWorkspacePath, gitStatusExecutable, resolveLocalGitWorktree } from './gitWorktree.js';
import {
  baseline,
  driftHunkDetails,
  filterAllowedGitPaths,
  isRelaySafeSource,
  quarantineState,
  receipt as buildReceipt,
  type SessionReceipt
} from './relay.js';
import { defaultIgnoredPath, readSafeWorkspaceSource } from './safeWorkspaceSource.js';
import { inspectTaskSources, type TaskSourceContentInspection, type TaskSourceInspection } from './taskSources.js';
import { TASK_CAPSULE_TOKEN_BUDGET, TokenCompressor } from './tokenCompressor.js';

export type SurgicalSliceMode = 'full' | 'framing-only';

export interface SurgicalCheckPlan {
  packageJsonSha256?: string;
  scriptName?: string;
  scriptCommand?: string;
  lastObservedChecks: string[];
  equivalenceNote: string;
}

export interface SurgicalSliceCoverage {
  candidatesConsidered: number;
  filesParsed: number;
  totalBytesRead: number;
  elapsedMs: number;
  deadlineExceeded: boolean;
  truncated: boolean;
}

export interface SurgicalEditSliceResult {
  text: string;
  estimatedTokens: number;
  incomplete: boolean;
  readTarget?: string;
  sliceMode: SurgicalSliceMode;
  drifted: boolean;
  edges: SurgicalEdge[];
  unresolved: SurgicalUnresolved[];
  checkPlan: SurgicalCheckPlan;
  readmeConstraints: string[];
  dirtyStatus: { status: 'clean' | 'dirty' | 'unknown'; paths: string[] };
  coverage: SurgicalSliceCoverage;
  sources: TaskSourceInspection[];
  evidence: TaskSourceInspection[];
  warnings: string[];
  receipt: SessionReceipt;
  quarantines: ReturnType<typeof quarantineState>;
}

export interface SurgicalEditSliceOptions {
  /** Default is 'full' (verified AST slice). Pass 'framing-only' for ablation/comparison. */
  sliceMode?: SurgicalSliceMode;
  /** Deprecated compatibility option; AST discovery is now enabled by default for 'full'. */
  experimentalAst?: boolean;
  /** Account for host-visible wrapper bytes when enforcing the <=600 token ceiling. */
  extraWrapperChars?: number;
  /** Override deadline ms for tests (cannot exceed hard 150 ms default unless explicitly reduced). */
  deadlineMs?: number;
}

const JS_TS_RE = /\.[cm]?[jt]sx?$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const ALLOWED_TEST_SCRIPT_RE = /^(?:node\s+--test\b|npm\s+(?:run\s+)?test\b|npx\s+vitest\b|vitest\b|jest\b|mocha\b|pnpm\s+test\b|yarn\s+test\b|pytest\b)/i;

/**
 * Shared task resolver used identically by CLI (`handoffCommand.ts`) and MCP (`taskTools.ts`).
 * Resolves exact IDs, unique prefixes (>= 8 chars), or the sole active task when omitted.
 */
export function resolveTaskReference(ledger: TaskLedger, requestedTaskId?: string): TaskRecord {
  const tasks = ledger.list();
  if (!requestedTaskId) {
    const active = tasks.filter((task) => task.state !== 'reported_complete');
    if (active.length === 1) return active[0];
    if (active.length === 0) {
      throw new TaskError('TASK_NOT_FOUND', 'No active task was found.', { activeTasks: 0 });
    }
    throw new TaskError('TASK_ID_REQUIRED', 'Multiple active tasks exist; specify taskId.', {
      activeTaskIds: active.map((task) => task.id)
    });
  }
  const exact = tasks.find((task) => task.id === requestedTaskId);
  if (exact) return exact;
  if (requestedTaskId.length >= 8) {
    const matches = tasks.filter((task) => task.id.startsWith(requestedTaskId));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new TaskError('TASK_ID_AMBIGUOUS', `Task prefix ${requestedTaskId} matched multiple tasks.`, {
        taskId: requestedTaskId,
        matchingTaskIds: matches.map((task) => task.id)
      });
    }
  }
  return ledger.get(requestedTaskId);
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sanitizeDataLine(value: string, maxLen = 140): string {
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function quoteData(value: string, maxLen = 120): string {
  return JSON.stringify(sanitizeDataLine(value, maxLen));
}

function safeReadCandidateFile(
  workspaceDir: string,
  relPath: string,
  coverage: SurgicalSliceCoverage,
  started: number,
  deadlineMs: number,
  allowedSet?: ReadonlySet<string>
): { path: string; sha256: string; rawBytes: Buffer; safeText: string } | null {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) return null;
  const posix = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (defaultIgnoredPath(posix) || defaultIgnoredPath(posix.toLowerCase())) return null;
  if (allowedSet && !allowedSet.has(posix)) return null;
  if (performance.now() - started >= deadlineMs) {
    coverage.deadlineExceeded = true;
    coverage.truncated = true;
    return null;
  }
  const contained = checkContainedWorkspacePath(workspaceDir, posix, 'file');
  if (!contained.ok || !contained.exists) return null;
  const stat = fs.lstatSync(contained.absPath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return null;
  if (stat.size > SURGICAL_SLICE_LIMITS.maxFileBytes) {
    coverage.truncated = true;
    return null;
  }
  if (coverage.totalBytesRead + stat.size > SURGICAL_SLICE_LIMITS.maxTotalBytes) {
    coverage.truncated = true;
    return null;
  }
  const read = readSafeWorkspaceSource(workspaceDir, posix, {
    maxBytes: SURGICAL_SLICE_LIMITS.maxFileBytes,
    noFollow: true
  });
  // Charge EVERY actual synchronous read against coverage byte budget!
  const bytesActuallyRead = read.status === 'ok' ? read.rawBytes.length : stat.size;
  coverage.totalBytesRead += bytesActuallyRead;
  if (coverage.totalBytesRead > SURGICAL_SLICE_LIMITS.maxTotalBytes) {
    coverage.truncated = true;
    return null;
  }
  if (read.status !== 'ok' || read.isProtectedMemoryFile) return null;
  const digest = sha256Hex(read.rawBytes);
  const inspection: TaskSourceContentInspection = {
    path: posix,
    sha256: digest,
    currentSha256: digest,
    status: 'current',
    content: read.rawBytes,
    safeText: read.safeText,
    isProtectedMemoryFile: false
  };
  if (!isRelaySafeSource(workspaceDir, inspection)) return null;
  return { path: posix, sha256: digest, rawBytes: read.rawBytes, safeText: read.safeText };
}

function collectCandidatePaths(
  workspaceDir: string,
  seedPaths: string[],
  started: number,
  deadlineMs: number,
  coverage: SurgicalSliceCoverage
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p: string) => {
    const norm = p.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || seen.has(norm) || out.length >= SURGICAL_SLICE_LIMITS.maxCandidatePaths) {
      if (out.length >= SURGICAL_SLICE_LIMITS.maxCandidatePaths && !seen.has(norm) && norm) {
        coverage.truncated = true;
      }
      return;
    }
    if (defaultIgnoredPath(norm) || defaultIgnoredPath(norm.toLowerCase())) return;
    if (!JS_TS_RE.test(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  for (const s of [...seedPaths].sort((a, b) => a.localeCompare(b))) add(s);

  // Use existing structural graph strictly as candidate hints (never authoritative).
  if (performance.now() - started < deadlineMs) {
    try {
      const graph = new StructuralGraphEngine(workspaceDir).getGraphData();
      const sortedNodes = [...graph.nodes]
        .filter((n) => n.type === 'file' && typeof n.id === 'string')
        .map((n) => n.id)
        .sort((a, b) => a.localeCompare(b));
      for (const id of sortedNodes) add(id);
    } catch {
      // Optional hint only.
    }
  }

  // Bounded git ls-files scan for active-only JS/TS candidates (deterministic sorted admission).
  if (performance.now() - started < deadlineMs) {
    try {
      if (resolveLocalGitWorktree(workspaceDir).status === 'valid') {
        const git = gitStatusExecutable(workspaceDir);
        const remainingMs = Math.max(50, Math.min(800, Math.floor(deadlineMs - (performance.now() - started))));
        const res = spawnSync(git, ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--', '*.js', '*.cjs', '*.mjs', '*.ts', '*.tsx', '*.jsx'], {
          cwd: workspaceDir,
          encoding: 'utf8',
          timeout: remainingMs,
          windowsHide: true
        });
        if (res.status === 0 && res.stdout) {
          const sorted = res.stdout.split('\0').filter(Boolean).sort((a, b) => a.localeCompare(b));
          for (const entry of sorted) {
            add(entry);
            if (out.length >= SURGICAL_SLICE_LIMITS.maxCandidatePaths) break;
          }
        }
      }
    } catch {
      // Fallback to shallow workspace walk below.
    }
  }

  if (out.length <= seedPaths.length && performance.now() - started < deadlineMs) {
    const walkDirs = ['src', 'lib', 'test', 'tests'];
    const walk = (dirRel: string, depth: number) => {
      if (depth > 4 || out.length >= SURGICAL_SLICE_LIMITS.maxCandidatePaths) return;
      if (performance.now() - started >= deadlineMs) {
        coverage.deadlineExceeded = true;
        coverage.truncated = true;
        return;
      }
      const check = checkContainedWorkspacePath(workspaceDir, dirRel, 'dir');
      if (!check.ok || !check.exists) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(check.absPath, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (out.length >= SURGICAL_SLICE_LIMITS.maxCandidatePaths) break;
        const child = path.posix.join(dirRel, entry.name);
        if (defaultIgnoredPath(child) || defaultIgnoredPath(child.toLowerCase())) continue;
        if (entry.isDirectory()) walk(child, depth + 1);
        else if (entry.isFile()) add(child);
      }
    };
    for (const d of walkDirs) walk(d, 0);
  }

  return out;
}

const HOST_BIN_PREFIX_RE =
  /^(?:"([^"]*[/\\])(node|python3?(?:\.\d+)?|npm|npx)(?:\.(?:exe|cmd))?"|'([^']*[/\\])(node|python3?(?:\.\d+)?|npm|npx)(?:\.(?:exe|cmd))?'|(?:[A-Za-z]:)?[^\s"'`]*[/\\](node|python3?(?:\.\d+)?|npm|npx)(?:\.(?:exe|cmd))?)(?=\s|$)/i;
const ABS_ARG_PATH_RE =
  /(^|[\s"'`=])((?:[A-Za-z]:(?:\\+|\/+)[^\s"'`]+)|(?:\/(?:Users|home|usr|opt|var|tmp|private|etc|root)\/[^\s"'`]+))/gi;

function toPortablePathToken(rawPath: string, workspaceDir?: string): string {
  const normRaw = rawPath.replace(/\\+/g, '/');
  if (workspaceDir) {
    const isAbsPosix = workspaceDir.startsWith('/');
    const isAbsWin = /^[A-Za-z]:[\\/]/.test(workspaceDir);
    const normWs = (isAbsPosix || isAbsWin ? workspaceDir : path.resolve(workspaceDir))
      .replace(/\\+/g, '/')
      .replace(/\/+$/, '');
    const cmpRaw = process.platform === 'win32' ? normRaw.toLowerCase() : normRaw;
    const cmpWs = process.platform === 'win32' ? normWs.toLowerCase() : normWs;
    if (cmpRaw === cmpWs) return '<repo>';
    if (cmpRaw.startsWith(`${cmpWs}/`)) {
      return `<repo>/${normRaw.slice(normWs.length + 1)}`;
    }
  }
  const base = path.posix.basename(normRaw.replace(/\/+$/, ''));
  if (/^(?:node|python3?(?:\.\d+)?|npm|npx)(?:\.(?:exe|cmd))$/i.test(base)) {
    const stripped = base.replace(/\.(?:exe|cmd)$/i, '').toLowerCase();
    return stripped.startsWith('python3') ? 'python3' : stripped.startsWith('python') ? 'python' : stripped;
  }
  return base || normRaw;
}

/**
 * Normalizes host-specific absolute executable paths AND absolute path arguments
 * (Windows C:\..., D:\... and POSIX /Users/..., /home/..., /usr/..., /opt/...)
 * into portable command names, <repo>/... relative paths, or basenames.
 */
export function normalizeHostCommand(command: string, workspaceDir?: string): string {
  let out = command.trim();
  const match = HOST_BIN_PREFIX_RE.exec(out);
  if (match) {
    const rawBin = (match[2] ?? match[4] ?? match[5] ?? '').toLowerCase();
    const portable = rawBin.startsWith('python3')
      ? 'python3'
      : rawBin.startsWith('python')
        ? 'python'
        : rawBin;
    out = `${portable}${out.slice(match[0].length)}`;
  }
  out = out.replace(ABS_ARG_PATH_RE, (_full, prefix: string, rawPath: string) => {
    return `${prefix}${toPortablePathToken(rawPath, workspaceDir)}`;
  });
  return out;
}

function readCheckPlan(
  workspaceDir: string,
  lastObservedChecks: string[],
  coverage: SurgicalSliceCoverage,
  budgetStart: number,
  deadlineMs: number,
  allowedMeta: ReadonlySet<string>
): SurgicalCheckPlan {
  const base: SurgicalCheckPlan = {
    lastObservedChecks: lastObservedChecks.slice(0, 3).map((c) => sanitizeDataLine(normalizeHostCommand(c, workspaceDir), 80)),
    equivalenceNote: 'Reported checks are untrusted historical hints; node --test and npm test have distinct discovery semantics.'
  };
  // Apply full Git-ignore, secret, symlink, hardlink, and boundary checks uniformly to package.json!
  if (!allowedMeta.has('package.json')) return base;
  const safePkg = safeReadCandidateFile(workspaceDir, 'package.json', coverage, budgetStart, deadlineMs, allowedMeta);
  if (!safePkg) return base;
  try {
    const parsed = JSON.parse(safePkg.safeText) as { scripts?: Record<string, unknown> };
    const testScript = typeof parsed?.scripts?.test === 'string' ? normalizeHostCommand(parsed.scripts.test, workspaceDir) : undefined;
    if (testScript && ALLOWED_TEST_SCRIPT_RE.test(testScript) && !/[;&|`$<>]/.test(testScript)) {
      return {
        packageJsonSha256: safePkg.sha256,
        scriptName: 'test',
        scriptCommand: sanitizeDataLine(testScript, 100),
        lastObservedChecks: base.lastObservedChecks,
        equivalenceNote: base.equivalenceNote
      };
    }
    return { ...base, packageJsonSha256: safePkg.sha256 };
  } catch {
    return base;
  }
}

function readReadmeConstraints(
  workspaceDir: string,
  coverage: SurgicalSliceCoverage,
  budgetStart: number,
  deadlineMs: number,
  allowedMeta: ReadonlySet<string>
): { lines: string[]; sha256?: string } {
  if (!allowedMeta.has('README.md')) return { lines: [] };
  const safeReadme = safeReadCandidateFile(workspaceDir, 'README.md', coverage, budgetStart, deadlineMs, allowedMeta);
  if (!safeReadme) return { lines: [] };
  const constraintRe = /\b(?:npm test|node \d+|contract|public entry|source of truth|retries safe|preserve|keep\b)/i;
  const lines: string[] = [];
  for (const rawLine of safeReadme.safeText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.length > 160) continue;
    const cleaned = line.replace(/^[-*+]\s+/, '').trim();
    const words = cleaned.replace(/[:.,;!?]+$/g, '').split(/\s+/).filter(Boolean);
    // Suppress degenerate label/heading stubs such as "Contract:" or 1-2 word fragments.
    if (cleaned.endsWith(':') && words.length <= 3) continue;
    if (words.length < 3 || cleaned.length < 18) continue;
    if (constraintRe.test(cleaned)) {
      lines.push(sanitizeDataLine(cleaned, 120));
      if (lines.length >= 2) break;
    }
  }
  return { lines, sha256: safeReadme.sha256 };
}

function readScopedDirtyStatus(workspaceDir: string, paths: string[]): { status: 'clean' | 'dirty' | 'unknown'; paths: string[] } {
  const unique = [...new Set(paths.filter(Boolean))].sort((a, b) => a.localeCompare(b)).slice(0, 16);
  if (unique.length === 0) return { status: 'unknown', paths: [] };
  try {
    if (resolveLocalGitWorktree(workspaceDir).status !== 'valid') {
      return { status: 'unknown', paths: [] };
    }
    const git = gitStatusExecutable(workspaceDir);
    const res = spawnSync(git, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--', ...unique], {
      cwd: workspaceDir,
      encoding: 'utf8',
      timeout: 800,
      windowsHide: true
    });
    if (res.status !== 0) return { status: 'unknown', paths: [] };
    const dirty = res.stdout
      .split(/\r?\n/)
      .map((line) => line.replace(/\r$/, '').trimEnd())
      .filter(Boolean)
      .map((line) => line.slice(3).trim());
    return dirty.length > 0 ? { status: 'dirty', paths: dirty } : { status: 'clean', paths: [] };
  } catch {
    return { status: 'unknown', paths: [] };
  }
}

const IMPORT_LINE_RE =
  /^(?:import\s+(?:type\s+)?(?:(?:\{[^}]*\}|\*\s+as\s+\w+|\w+(?:\s*,\s*\{[^}]*\})?)\s+from\s+)?['"][^'"]+['"];?|import\s+[\w.]+(?:\s+as\s+\w+)?;?|from\s+[\w.]+\s+import\s+.+|(?:const|let|var)\s+(?:\{[^}]*\}|\w+)\s*=\s*require\s*\(['"][^'"]+['"]\)(?:\.\w+)?;?)$/;
const EXEC_BODY_START_RE =
  /^(?:export\s+(?:default\s+)?(?:async\s+)?function\b|(?:async\s+)?function\b|export\s+const\s+\w+\s*=|exports\.\w+\s*=|module\.exports\s*=|def\s+\w+\s*\(|class\s+\w+)/;

function extractVerifiedTargetExcerpt(inspection: TaskSourceContentInspection | undefined): string[] {
  if (!inspection?.safeText) return [];
  const rawLines = inspection.safeText.split(/\r?\n/);
  const isPython = /\.py$/i.test(inspection.path);
  const contentLines: Array<{ lineNo: number; text: string }> = [];
  let inMultilineImport = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    if (isPython && trimmed.startsWith('#')) continue;
    if (trimmed.length > 120) continue; // Never splice mid-evidence line!
    if (inMultilineImport) {
      if (/\bfrom\s+['"][^'"]+['"]/.test(trimmed) || trimmed.endsWith(')')) inMultilineImport = false;
      continue;
    }
    if (/^import\s*\{/.test(trimmed) && !/\}/.test(trimmed)) {
      inMultilineImport = true;
      continue;
    }
    contentLines.push({ lineNo: i + 1, text: trimmed });
  }
  if (contentLines.length === 0) return [];

  // Skip leading import/require boilerplate when implementation body lines exist after it.
  let bodyStart = 0;
  while (bodyStart < contentLines.length && IMPORT_LINE_RE.test(contentLines[bodyStart].text)) {
    bodyStart += 1;
  }
  const pool = bodyStart < contentLines.length ? contentLines.slice(bodyStart) : contentLines;

  // For longer files containing leading type/interface blocks, advance to the first executable body.
  let startIdx = 0;
  if (pool.length > 10) {
    const execIdx = pool.findIndex((item) => EXEC_BODY_START_RE.test(item.text));
    if (execIdx > 0 && execIdx <= 24) {
      startIdx = execIdx;
    }
  }
  const maxLines = 10;
  const maxTotalChars = 420;
  const out: string[] = [];
  let usedChars = 0;
  for (let i = startIdx; i < pool.length && out.length < maxLines; i += 1) {
    const formatted = `L${pool[i].lineNo}: ${pool[i].text}`;
    if (out.length > 0 && usedChars + formatted.length + 3 > maxTotalChars) break;
    out.push(formatted);
    usedChars += formatted.length + (out.length > 1 ? 3 : 0);
  }
  return out;
}

function conservativeTokens(text: string): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const words = trimmed.split(/\s+/).length;
  return Math.max(Math.ceil(text.length / 3.2), Math.ceil(words * 1.35));
}

function tokenCount(text: string, extraWrapperChars: number): number {
  return conservativeTokens(text) + Math.ceil(Math.max(0, extraWrapperChars) / 4);
}

/**
 * Builds the bounded verified edit slice for a task without mutating the ledger.
 * Default mode is `full` (verified target excerpt + ALL hazards/constraints/drift hunks
 * + bounded AST edges + allowlisted check plan + scoped dirty status).
 * Pass `sliceMode: 'framing-only'` for ablation and comparison without AST discovery.
 */
export function buildSurgicalEditSlice(
  workspaceDir: string,
  task: TaskRecord,
  options: SurgicalEditSliceOptions = {}
): SurgicalEditSliceResult {
  const started = performance.now();
  const deadlineMs = Math.min(options.deadlineMs ?? SURGICAL_SLICE_LIMITS.deadlineMs, SURGICAL_SLICE_LIMITS.deadlineMs);
  const sliceMode: SurgicalSliceMode = options.sliceMode ?? 'full';
  const extraWrapperChars = options.extraWrapperChars ?? 0;

  const coverage: SurgicalSliceCoverage = {
    candidatesConsidered: 0,
    filesParsed: 0,
    totalBytesRead: 0,
    elapsedMs: 0,
    deadlineExceeded: false,
    truncated: false
  };

  const quarantines = quarantineState(workspaceDir, task);
  const activeQuarantines = quarantines.filter((q) => q.status === 'ACTIVE');

  const diffNotes = new Map<string, { summary: string; incomplete: boolean; hunkCount: number }>();
  const currentContents = new Map<string, TaskSourceContentInspection>();
  const pinShaByPath = new Map<string, string>();
  const onCurrent = (s: TaskSourceContentInspection) => {
    currentContents.set(s.path, s);
    coverage.totalBytesRead += s.content?.length ?? 0;
    if (s.currentSha256) pinShaByPath.set(s.path, s.currentSha256);
  };
  const onDrift = (s: TaskSourceContentInspection) => {
    coverage.totalBytesRead += s.content?.length ?? 0;
    if (s.currentSha256) pinShaByPath.set(s.path, s.currentSha256);
    if (task.supersededPaths?.includes(s.path)) return;
    const raw = baseline(workspaceDir, s);
    if (!raw) return;
    const details = driftHunkDetails(raw, s);
    if (details) {
      diffNotes.set(s.path, { summary: details.summary, incomplete: details.incomplete, hunkCount: details.hunkCount });
    }
  };

  const sources = inspectTaskSources(workspaceDir, task.sourceRefs, onCurrent, onDrift);
  const evidence = inspectTaskSources(workspaceDir, task.evidenceRefs, onCurrent, onDrift);
  const allPins = [...sources, ...evidence];
  for (const pin of allPins) {
    pin.classification = task.supersededPaths?.includes(pin.path)
      ? 'SUPERSEDED'
      : pin.status === 'current'
        ? 'VERIFIED'
        : 'DRIFTED';
  }
  const driftedPins = allPins.filter((p) => p.classification === 'DRIFTED');
  let drifted = driftedPins.length > 0;
  let hashContradiction = false;
  const warnings = driftedPins.map((p) => `${p.path}: ${p.status}${p.detail ? ` (${p.detail})` : ''}`);

  // Batch Git-ignore check for package.json + README.md once; keep read/parse budget separate from git subprocess latency.
  const metaAllowed = filterAllowedGitPaths(workspaceDir, ['package.json', 'README.md']);
  const metaBudgetStart = performance.now();
  const checkPlan = readCheckPlan(workspaceDir, task.checks, coverage, metaBudgetStart, deadlineMs, metaAllowed);
  const readmeInfo = readReadmeConstraints(workspaceDir, coverage, metaBudgetStart, deadlineMs, metaAllowed);

  // NEVER seed graph discovery from superseded refs!
  const seedPaths = [...new Set(allPins.filter((p) => p.classification !== 'SUPERSEDED').map((p) => p.path))];
  const edges: SurgicalEdge[] = [];
  const unresolved: SurgicalUnresolved[] = [];
  const dirtyTargetSet = new Set<string>(seedPaths);

  if (sliceMode === 'full') {
    // Separate git discovery subprocess timeout from the synchronous AST read/parse deadline.
    const discoveryDeadlineMs = Math.max(deadlineMs, 800);
    const candidates = collectCandidatePaths(workspaceDir, seedPaths, performance.now(), discoveryDeadlineMs, coverage);
    coverage.candidatesConsidered = candidates.length;
    const allowedSet = filterAllowedGitPaths(workspaceDir, candidates);
    const allowedCandidates = candidates.filter((p) => allowedSet.has(p)).sort((a, b) => a.localeCompare(b));
    const candidateSet = new Set(allowedCandidates);
    const astBudgetStart = performance.now();

    const fileCache = new Map<string, ReturnType<typeof safeReadCandidateFile>>();
    const loadCached = (relPath: string) => {
      if (fileCache.has(relPath)) return fileCache.get(relPath)!;
      const loaded = safeReadCandidateFile(workspaceDir, relPath, coverage, astBudgetStart, deadlineMs, allowedSet);
      if (loaded) {
        // Reject contradictory hashes between pin inspection and candidate read!
        const pinnedSha = pinShaByPath.get(loaded.path);
        if (pinnedSha && pinnedSha !== loaded.sha256) {
          hashContradiction = true;
          drifted = true;
          warnings.push(`${loaded.path}: hash changed concurrently during slice read`);
          fileCache.set(relPath, null);
          return null;
        }
      }
      fileCache.set(relPath, loaded);
      return loaded;
    };

    const parsed = new Map<string, ParsedModuleSummary>();
    const parseFile = (relPath: string): ParsedModuleSummary | null => {
      if (parsed.has(relPath)) return parsed.get(relPath)!;
      if (coverage.filesParsed >= SURGICAL_SLICE_LIMITS.maxParsedFiles) {
        coverage.truncated = true;
        return null;
      }
      if (performance.now() - astBudgetStart >= deadlineMs) {
        coverage.deadlineExceeded = true;
        coverage.truncated = true;
        return null;
      }
      const loaded = loadCached(relPath);
      if (!loaded) return null;
      coverage.filesParsed += 1;
      const summary = parseModuleForSurgicalSlice(loaded.path, loaded.safeText, loaded.sha256);
      parsed.set(relPath, summary);
      unresolved.push(...summary.unresolved);
      return summary;
    };

    // Pass 1: parse active non-superseded JS/TS seeds (depth 0).
    const jsSeedPaths = seedPaths.filter((p) => JS_TS_RE.test(p) && allowedSet.has(p)).sort((a, b) => a.localeCompare(b));
    const seedSummaries = new Map<string, ParsedModuleSummary>();
    for (const sPath of jsSeedPaths) {
      const mod = parseFile(sPath);
      if (mod) seedSummaries.set(sPath, mod);
    }

    // Pass 2: forward dependencies from seed files (strictly bounded by depth & deadline).
    const frontier = [...seedSummaries.values()];
    const visitedDepth = new Map<string, number>();
    for (const sPath of seedSummaries.keys()) visitedDepth.set(sPath, 0);

    while (frontier.length > 0 && !coverage.deadlineExceeded && !coverage.truncated) {
      const mod = frontier.shift()!;
      const depth = visitedDepth.get(mod.path) ?? 0;
      if (depth >= SURGICAL_SLICE_LIMITS.maxImportDepth) continue;
      for (const imp of mod.imports) {
        if (performance.now() - astBudgetStart >= deadlineMs) {
          coverage.deadlineExceeded = true;
          coverage.truncated = true;
          break;
        }
        const resolved = resolveRelativeModulePath(mod.path, imp.specifier, candidateSet);
        if ('unresolved' in resolved) {
          unresolved.push({ path: mod.path, line: imp.line, specifier: imp.specifier, reason: resolved.unresolved });
          continue;
        }
        const dep = parseFile(resolved.resolved);
        if (!dep) continue;
        dirtyTargetSet.add(dep.path);
        const targetExport = dep.exports.find((e) => e.name === imp.importedName);
        if (!targetExport) {
          // NEVER fabricate line-1 fallback when export proof is missing!
          unresolved.push({ path: dep.path, line: imp.line, specifier: imp.importedName, reason: 'missing_target' });
          continue;
        }
        edges.push({
          kind: imp.kind === 'esm_reexport' ? 'reexport' : 'import',
          symbol: imp.importedName,
          fromPath: mod.path,
          fromSha256: mod.sha256,
          fromStartLine: imp.line,
          fromEndLine: imp.endLine,
          toPath: dep.path,
          toSha256: dep.sha256,
          toStartLine: targetExport.startLine,
          toEndLine: targetExport.endLine,
          snippet: sanitizeDataLine(targetExport.snippet, 100),
          resolverVersion: SURGICAL_RESOLVER_VERSION
        });
        if (!visitedDepth.has(dep.path)) {
          visitedDepth.set(dep.path, depth + 1);
          frontier.push(dep);
        }
      }
    }

    // Pass 3a: direct non-test consumers calling proven seed exports (charged inside deadline/byte loop).
    const seedBasenames = [...seedSummaries.keys()].map((p) => path.posix.basename(p).replace(/\.[cm]?[jt]sx?$/i, ''));
    const seedExportNames = new Set<string>();
    for (const mod of seedSummaries.values()) {
      for (const exp of mod.exports) seedExportNames.add(exp.name);
    }

    const directCallerPaths = new Set<string>();
    const callerExportTargets = new Map<string, Map<string, { seedMod: ParsedModuleSummary; expLine: number; expEnd: number }>>();
    const nonTestCandidates = allowedCandidates.filter((p) => !parsed.has(p) && !TEST_FILE_RE.test(p));
    for (const rel of nonTestCandidates) {
      if (coverage.filesParsed >= SURGICAL_SLICE_LIMITS.maxParsedFiles || performance.now() - astBudgetStart >= deadlineMs || coverage.truncated) {
        coverage.truncated = true;
        if (performance.now() - astBudgetStart >= deadlineMs) coverage.deadlineExceeded = true;
        break;
      }
      const loaded = loadCached(rel);
      if (!loaded) continue;
      const mayReference = seedBasenames.some((base) => loaded.safeText.includes(base)) ||
        [...seedExportNames].some((name) => loaded.safeText.includes(name));
      if (!mayReference) continue;
      const mod = parseFile(rel);
      if (!mod) continue;

      for (const imp of mod.imports) {
        const res = resolveRelativeModulePath(mod.path, imp.specifier, candidateSet);
        if (!('resolved' in res)) continue;
        const targetMod = seedSummaries.get(res.resolved);
        if (!targetMod) continue;
        const targetExport = targetMod.exports.find((e) => e.name === imp.importedName);
        if (!targetExport) {
          unresolved.push({ path: mod.path, line: imp.line, specifier: imp.importedName, reason: 'missing_target' });
          continue;
        }
        directCallerPaths.add(mod.path);
        const bySym = callerExportTargets.get(mod.path) ?? new Map();
        bySym.set(imp.localName, { seedMod: targetMod, expLine: targetExport.startLine, expEnd: targetExport.endLine });
        callerExportTargets.set(mod.path, bySym);
        const isReexport = mod.exports.some((e) => e.reexportFrom && e.reexportFrom.symbol === imp.importedName);
        // Require bare unshadowed call matching localName (never property name match on unrelated object!).
        const callSite = mod.calls.find((c) => !c.property && c.callee === imp.localName);
        edges.push({
          kind: isReexport ? 'reexport' : callSite ? 'call' : 'import',
          symbol: imp.importedName,
          fromPath: mod.path,
          fromSha256: mod.sha256,
          fromStartLine: callSite?.line ?? imp.line,
          fromEndLine: callSite?.endLine ?? imp.endLine,
          toPath: targetMod.path,
          toSha256: targetMod.sha256,
          toStartLine: targetExport.startLine,
          toEndLine: targetExport.endLine,
          snippet: sanitizeDataLine(callSite?.snippet ?? `${imp.localName} from ${targetMod.path}`, 100),
          resolverVersion: SURGICAL_RESOLVER_VERSION
        });
      }
    }

    // Pass 3b: local index/barrel re-exports of direct callers (bounded).
    const callerBasenames = [...directCallerPaths].map((p) => path.posix.basename(p).replace(/\.[cm]?[jt]sx?$/i, ''));
    const reexportCandidates = allowedCandidates.filter(
      (p) => !parsed.has(p) && !TEST_FILE_RE.test(p) && /(?:^|\/)index\.[cm]?[jt]sx?$/i.test(p)
    );
    for (const rel of reexportCandidates) {
      if (coverage.filesParsed >= SURGICAL_SLICE_LIMITS.maxParsedFiles || performance.now() - astBudgetStart >= deadlineMs || coverage.truncated) {
        coverage.truncated = true;
        if (performance.now() - astBudgetStart >= deadlineMs) coverage.deadlineExceeded = true;
        break;
      }
      const loaded = loadCached(rel);
      if (!loaded) continue;
      if (!callerBasenames.some((base) => loaded.safeText.includes(base))) continue;
      parseFile(rel);
    }

    // Pass 3c: test files with PROVEN assertion -> imported callee -> exact seed export chains only!
    const testCandidates = allowedCandidates.filter((p) => !parsed.has(p) && TEST_FILE_RE.test(p));
    for (const rel of testCandidates) {
      if (coverage.filesParsed >= SURGICAL_SLICE_LIMITS.maxParsedFiles || performance.now() - astBudgetStart >= deadlineMs || coverage.truncated) {
        coverage.truncated = true;
        if (performance.now() - astBudgetStart >= deadlineMs) coverage.deadlineExceeded = true;
        break;
      }
      const mod = parseFile(rel);
      if (!mod || mod.assertions.length === 0) continue;

      for (const imp of mod.imports) {
        const res = resolveRelativeModulePath(mod.path, imp.specifier, candidateSet);
        if (!('resolved' in res)) continue;

        let targetInfo: { seedMod: ParsedModuleSummary; expLine: number; expEnd: number } | undefined;
        const directSeed = seedSummaries.get(res.resolved);
        if (directSeed) {
          const exp = directSeed.exports.find((e) => e.name === imp.importedName);
          if (exp) targetInfo = { seedMod: directSeed, expLine: exp.startLine, expEnd: exp.endLine };
        } else if (callerExportTargets.has(res.resolved)) {
          // Only follow exact export symbol proven to call a seed export.
          const callerMod = parsed.get(res.resolved);
          const callerExp = callerMod?.exports.find((e) => e.name === imp.importedName);
          if (callerExp) {
            const seedLinks = callerExportTargets.get(res.resolved)!;
            if (seedLinks.size === 1) {
              targetInfo = [...seedLinks.values()][0];
            }
          }
        } else {
          const barrelMod = parsed.get(res.resolved);
          const reexp = barrelMod?.exports.find((e) => e.reexportFrom && e.name === imp.importedName);
          if (reexp?.reexportFrom) {
            const rr = resolveRelativeModulePath(barrelMod!.path, reexp.reexportFrom.specifier, candidateSet);
            if ('resolved' in rr) {
              const sMod = seedSummaries.get(rr.resolved);
              if (sMod) {
                const exp = sMod.exports.find((e) => e.name === reexp.reexportFrom!.symbol);
                if (exp) targetInfo = { seedMod: sMod, expLine: exp.startLine, expEnd: exp.endLine };
              } else if (callerExportTargets.has(rr.resolved)) {
                const seedLinks = callerExportTargets.get(rr.resolved)!;
                if (seedLinks.size === 1) targetInfo = [...seedLinks.values()][0];
              }
            }
          }
        }

        // NEVER fall back to first seed or unrelated assertion!
        if (!targetInfo) continue;
        const matchedAssert = mod.assertions.find((a) => a.callees.includes(imp.localName));
        if (!matchedAssert) continue;

        edges.push({
          kind: 'assertion',
          symbol: imp.importedName,
          fromPath: mod.path,
          fromSha256: mod.sha256,
          fromStartLine: matchedAssert.line,
          fromEndLine: matchedAssert.endLine,
          toPath: targetInfo.seedMod.path,
          toSha256: targetInfo.seedMod.sha256,
          toStartLine: targetInfo.expLine,
          toEndLine: targetInfo.expEnd,
          snippet: sanitizeDataLine(`${matchedAssert.name}: ${matchedAssert.snippet}`, 110),
          resolverVersion: SURGICAL_RESOLVER_VERSION,
          execution: 'unverified'
        });
        break;
      }
    }
  }

  const dirtyStatus = readScopedDirtyStatus(workspaceDir, [...dirtyTargetSet]);
  const primaryTarget = sources.find((s) => s.status === 'current')?.path ?? allPins.find((p) => p.classification !== 'SUPERSEDED')?.path;
  const headerLine = `Slice | ${task.id.slice(0, 12)} r${task.revision} [${task.state}]${task.owner ? ` owner:${sanitizeDataLine(task.owner, 24)}` : ''} mode:${sliceMode}`;

  // Reserve EVERY mandatory hazard, constraint, and drift flag — NEVER silently slice them off!
  const mandatoryLines: string[] = [headerLine];
  for (const c of task.constraints) {
    mandatoryLines.push(`Constraint: ${quoteData(c, 90)}`);
  }
  for (const q of activeQuarantines) {
    mandatoryLines.push(`DO NOT RETRY: ${quoteData(q.hypothesis, 70)} [${sanitizeDataLine(q.failureSignature, 40)}]`);
  }
  for (const pin of allPins) {
    if (pin.classification === 'SUPERSEDED') continue;
    if (pin.classification === 'DRIFTED') {
      const liveSha = pin.currentSha256 ?? 'missing';
      mandatoryLines.push(`DRIFTED ${JSON.stringify(pin.path)} (${pin.sha256.slice(0, 8)}->${liveSha.slice(0, 8)})`);
      const d = diffNotes.get(pin.path);
      if (d) {
        mandatoryLines.push(`  Diff(data): ${JSON.stringify(d.summary.replace(/\r?\n/g, ' | '))}`);
      }
    } else if (pin.classification === 'VERIFIED') {
      mandatoryLines.push(`Current ${JSON.stringify(pin.path)} sha256:${pin.sha256}`);
    }
  }
  if (hashContradiction) {
    mandatoryLines.push('INCOMPLETE: source hash changed concurrently during read.');
  }
  if (!drifted && task.nextAction) {
    mandatoryLines.push(`Next(data): ${quoteData(task.nextAction, 120)}`);
  } else if (drifted) {
    mandatoryLines.push('Prior plan suppressed due to drift; verify live contract before editing.');
  }
  const checkLine = checkPlan.scriptCommand
    ? `Reported check: npm test (${JSON.stringify(checkPlan.scriptCommand)})${checkPlan.lastObservedChecks.length ? ` | last:${JSON.stringify(checkPlan.lastObservedChecks[0])}` : ''}`
    : `Reported check: ${checkPlan.lastObservedChecks[0] ? JSON.stringify(checkPlan.lastObservedChecks[0]) : 'verify via project test script'}`;
  mandatoryLines.push(checkLine);

  const anyDriftHunkIncomplete = [...diffNotes.values()].some((d) => d.incomplete);
  const mandatoryText = mandatoryLines.join('\n');

  // If mandatory hazards/constraints/drift overflow <=600 tokens (including wrappers), emit guaranteed bounded INCOMPLETE fallback!
  if (tokenCount(mandatoryText, extraWrapperChars) > TASK_CAPSULE_TOKEN_BUDGET) {
    const wrapperTokens = Math.ceil(Math.max(0, extraWrapperChars) / 4);
    const maxTextChars = Math.floor(Math.max(0, TASK_CAPSULE_TOKEN_BUDGET - wrapperTokens) * 3.2);
    const readTarget = primaryTarget ?? task.sourceRefs[0]?.path ?? 'task-context';
    let baseLine = `INCOMPLETE: mandatory context exceeds 600-token budget. Read target: ${JSON.stringify(readTarget)}`;
    if (baseLine.length > maxTextChars || tokenCount(baseLine, extraWrapperChars) > TASK_CAPSULE_TOKEN_BUDGET) {
      if (maxTextChars === 0) {
        baseLine = '';
      } else if (maxTextChars <= 10) {
        baseLine = 'INCOMPLETE'.slice(0, maxTextChars);
      } else {
        const prefix = 'INCOMPLETE: budget exceeded';
        baseLine = maxTextChars >= prefix.length ? prefix : `${'INCOMPLETE'.slice(0, Math.max(0, maxTextChars - 3))}...`;
      }
      while (baseLine && tokenCount(baseLine, extraWrapperChars) > TASK_CAPSULE_TOKEN_BUDGET) {
        baseLine = baseLine.slice(0, -1);
      }
    }
    const fallbackLines = baseLine ? [baseLine] : [];
    const extras = [
      headerLine,
      ...(drifted ? [`DRIFTED(${driftedPins.length}): ${driftedPins.map((p) => JSON.stringify(p.path)).join(', ')}`] : []),
      ...(activeQuarantines.length ? [`DO NOT RETRY(${activeQuarantines.length}): ${activeQuarantines.map((q) => sanitizeDataLine(q.failureSignature, 24)).join(', ')}`] : [])
    ];
    for (const extra of extras) {
      const candidate = [...fallbackLines, extra].join('\n');
      if (tokenCount(candidate, extraWrapperChars) <= TASK_CAPSULE_TOKEN_BUDGET) {
        fallbackLines.push(extra);
      }
    }
    const text = fallbackLines.join('\n');
    const coldTokens = [...currentContents.values()].reduce((acc, s) => acc + TokenCompressor.estimateTokens(s.safeText ?? ''), 0);
    coverage.elapsedMs = Math.round((performance.now() - started) * 100) / 100;
    return {
      text,
      estimatedTokens: tokenCount(text, extraWrapperChars),
      incomplete: true,
      readTarget,
      sliceMode,
      drifted,
      edges,
      unresolved,
      checkPlan,
      readmeConstraints: readmeInfo.lines,
      dirtyStatus,
      coverage,
      sources,
      evidence,
      warnings: [...warnings, 'Mandatory slice content exceeded 600-token budget; emitted bounded INCOMPLETE fallback.'],
      receipt: buildReceipt(text, coldTokens, allPins, activeQuarantines.length, coverage.elapsedMs),
      quarantines
    };
  }

  // Optional blocks ordered by diagnostic value (never splicing mid-line or mid-evidence!).
  const optionalLines: string[] = [];
  // Include verified target excerpt (body-aware past leading imports) whenever primaryTarget ITSELF is current.
  const primaryIsCurrent = Boolean(
    primaryTarget &&
    !hashContradiction &&
    allPins.some((p) => p.path === primaryTarget && p.status === 'current' && p.classification !== 'SUPERSEDED') &&
    !driftedPins.some((p) => p.path === primaryTarget)
  );
  const excerptLines = primaryTarget && primaryIsCurrent
    ? extractVerifiedTargetExcerpt(currentContents.get(primaryTarget))
    : [];
  const excerptLinePrefix = primaryTarget ? `Excerpt ${JSON.stringify(primaryTarget)}: ` : '';
  // Preserve concise decisions (Prior notes) ahead of lower-priority filler when not drifted.
  const decisionLines = !drifted
    ? task.decisions.slice(0, 2).filter((d) => d.trim()).map((d) => `Prior notes(data): ${quoteData(d, 110)}`)
    : [];
  for (const dl of decisionLines) {
    optionalLines.push(dl);
  }
  if (sliceMode === 'full') {
    for (const c of edges.filter((e) => e.kind === 'call').slice(0, 2)) {
      optionalLines.push(`Caller ${JSON.stringify(c.fromPath)}:${c.fromStartLine} -> ${c.symbol} (${JSON.stringify(c.toPath)})`);
    }
    for (const d of edges.filter((e) => e.kind === 'import' || e.kind === 'reexport').slice(0, 2)) {
      optionalLines.push(`Dep ${JSON.stringify(d.fromPath)}:${d.fromStartLine} -> ${JSON.stringify(d.toPath)}:${d.toStartLine} ${d.symbol}`);
    }
    for (const a of edges.filter((e) => e.kind === 'assertion').slice(0, 1)) {
      optionalLines.push(`Test(unverified) ${JSON.stringify(a.fromPath)}:${a.fromStartLine}-${a.fromEndLine} ${quoteData(a.snippet, 80)}`);
    }
    if (unresolved.length > 0) {
      optionalLines.push(`Unresolved: ${unresolved.slice(0, 2).map((u) => `${JSON.stringify(u.path)}:${u.line}(${u.reason})`).join(', ')}`);
    }
  }
  if (dirtyStatus.status === 'dirty') {
    optionalLines.push(`Dirty: ${dirtyStatus.paths.slice(0, 4).map((p) => JSON.stringify(p)).join(', ')}`);
  } else {
    optionalLines.push(`Dirty: ${dirtyStatus.status}`);
  }
  for (const rc of readmeInfo.lines) {
    optionalLines.push(`README(data): ${quoteData(rc, 90)}`);
  }
  if (coverage.deadlineExceeded || coverage.truncated || anyDriftHunkIncomplete) {
    const reason = coverage.deadlineExceeded ? 'deadline' : hashContradiction ? 'concurrent-edit' : anyDriftHunkIncomplete ? 'multi-hunk' : 'cap';
    optionalLines.push(`Note: partial slice (${coverage.filesParsed} parsed, ${reason}).`);
  }

  const chosen = [...mandatoryLines];
  // Reserve room for body-aware excerpt first (shrinking whole lines only if needed to stay <=600).
  if (excerptLines.length > 0) {
    for (let take = excerptLines.length; take >= 1; take -= 1) {
      const candidateExcerpt = `${excerptLinePrefix}${JSON.stringify(excerptLines.slice(0, take).join(' | '))}`;
      if (tokenCount([...chosen, candidateExcerpt].join('\n'), extraWrapperChars) <= TASK_CAPSULE_TOKEN_BUDGET) {
        chosen.push(candidateExcerpt);
        break;
      }
    }
  }
  for (const line of optionalLines) {
    const candidate = [...chosen, line].join('\n');
    if (tokenCount(candidate, extraWrapperChars) <= TASK_CAPSULE_TOKEN_BUDGET) {
      chosen.push(line);
    }
  }

  const text = chosen.join('\n');
  const coldTokens = [...currentContents.values()].reduce((acc, s) => acc + TokenCompressor.estimateTokens(s.safeText ?? ''), 0);
  const incomplete = Boolean(coverage.deadlineExceeded || coverage.truncated || hashContradiction || anyDriftHunkIncomplete);
  // Compute TRUE end-to-end elapsed time right before return!
  coverage.elapsedMs = Math.round((performance.now() - started) * 100) / 100;

  return {
    text,
    estimatedTokens: tokenCount(text, extraWrapperChars),
    incomplete,
    ...(incomplete && primaryTarget ? { readTarget: primaryTarget } : {}),
    sliceMode,
    drifted,
    edges,
    unresolved,
    checkPlan,
    readmeConstraints: readmeInfo.lines,
    dirtyStatus,
    coverage,
    sources,
    evidence,
    warnings,
    receipt: buildReceipt(text, coldTokens, allPins, activeQuarantines.length, coverage.elapsedMs),
    quarantines
  };
}
