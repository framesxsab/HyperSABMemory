/**
 * HyperSABMemory — Opt-In Verified Surgical Edit Slice (Phase 1 / Pillar 1)
 * Builds one shared, bounded (<=600 estimated tokens) model-visible continuation
 * projection used identically by CLI (`handoff --task <id> --surgical`) and MCP
 * (`hypersabmemory_task_context` with `surgical: true`).
 *
 * Zero cost on idle: only invoked when explicitly requested on an active task.
 * Does not modify the ledger, create a persistent repo index, or execute workspace code.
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
import type { TaskRecord } from '../memory/taskLedger.js';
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
  sliceMode?: SurgicalSliceMode;
  /** Account for host-visible wrapper bytes when enforcing the <=600 token ceiling. */
  extraWrapperChars?: number;
  /** Override deadline ms for tests (cannot exceed hard 150 ms default unless explicitly reduced). */
  deadlineMs?: number;
}

const JS_TS_RE = /\.[cm]?[jt]sx?$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const ALLOWED_TEST_SCRIPT_RE = /^(?:node\s+--test\b|npm\s+(?:run\s+)?test\b|npx\s+vitest\b|vitest\b|jest\b|mocha\b|pnpm\s+test\b|yarn\s+test\b|pytest\b)/i;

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
  relPath: string
): { path: string; sha256: string; rawBytes: Buffer; safeText: string } | null {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) return null;
  const posix = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (defaultIgnoredPath(posix) || defaultIgnoredPath(posix.toLowerCase())) return null;
  const contained = checkContainedWorkspacePath(workspaceDir, posix, 'file');
  if (!contained.ok || !contained.exists) return null;
  const stat = fs.lstatSync(contained.absPath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return null;
  if (stat.size > SURGICAL_SLICE_LIMITS.maxFileBytes) return null;
  const read = readSafeWorkspaceSource(workspaceDir, posix, {
    maxBytes: SURGICAL_SLICE_LIMITS.maxFileBytes,
    noFollow: true
  });
  if (read.status !== 'ok' || read.isProtectedMemoryFile) return null;
  const inspection: TaskSourceContentInspection = {
    path: posix,
    sha256: sha256Hex(read.rawBytes),
    currentSha256: sha256Hex(read.rawBytes),
    status: 'current',
    content: read.rawBytes,
    safeText: read.safeText,
    isProtectedMemoryFile: false
  };
  if (!isRelaySafeSource(workspaceDir, inspection)) return null;
  return { path: posix, sha256: inspection.sha256, rawBytes: read.rawBytes, safeText: read.safeText };
}

function collectCandidatePaths(workspaceDir: string, seedPaths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p: string) => {
    const norm = p.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || seen.has(norm) || out.length >= SURGICAL_SLICE_LIMITS.maxCandidatePaths) return;
    if (defaultIgnoredPath(norm) || defaultIgnoredPath(norm.toLowerCase())) return;
    if (!JS_TS_RE.test(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  for (const s of seedPaths) add(s);

  // Use existing structural graph strictly as candidate hints (never authoritative).
  try {
    const graph = new StructuralGraphEngine(workspaceDir).getGraphData();
    for (const node of graph.nodes) {
      if (node.type === 'file' && node.id) add(node.id);
    }
  } catch {
    // Optional hint only.
  }

  // Bounded git ls-files scan for active-only JS/TS candidates (no persistent index).
  try {
    if (resolveLocalGitWorktree(workspaceDir).status === 'valid') {
      const git = gitStatusExecutable(workspaceDir);
      const res = spawnSync(git, ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--', '*.js', '*.cjs', '*.mjs', '*.ts', '*.tsx', '*.jsx'], {
        cwd: workspaceDir,
        encoding: 'utf8',
        timeout: 800,
        windowsHide: true
      });
      if (res.status === 0 && res.stdout) {
        for (const entry of res.stdout.split('\0')) {
          if (entry) add(entry);
          if (out.length >= SURGICAL_SLICE_LIMITS.maxCandidatePaths) break;
        }
      }
    }
  } catch {
    // Fallback to shallow workspace walk of src/ and test(s)/ if git is unavailable.
  }

  if (out.length <= seedPaths.length) {
    const walkDirs = ['src', 'lib', 'test', 'tests'];
    const walk = (dirRel: string, depth: number) => {
      if (depth > 4 || out.length >= SURGICAL_SLICE_LIMITS.maxCandidatePaths) return;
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

function readCheckPlan(workspaceDir: string, lastObservedChecks: string[]): SurgicalCheckPlan {
  const safePkg = safeReadCandidateFile(workspaceDir, 'package.json');
  const base: SurgicalCheckPlan = {
    lastObservedChecks: lastObservedChecks.slice(0, 3).map(c => sanitizeDataLine(c, 80)),
    equivalenceNote: 'node --test and npm test have distinct discovery semantics; run the project script explicitly.'
  };
  if (!safePkg) return base;
  try {
    const parsed = JSON.parse(safePkg.safeText) as { scripts?: Record<string, unknown> };
    const testScript = typeof parsed?.scripts?.test === 'string' ? parsed.scripts.test.trim() : undefined;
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

function readReadmeConstraints(workspaceDir: string): { lines: string[]; sha256?: string } {
  const allowed = filterAllowedGitPaths(workspaceDir, ['README.md']);
  if (!allowed.has('README.md')) return { lines: [] };
  const safeReadme = safeReadCandidateFile(workspaceDir, 'README.md');
  if (!safeReadme) return { lines: [] };
  const constraintRe = /\b(?:npm test|node \d+|contract|public entry|source of truth|retries safe|preserve|keep\b)/i;
  const lines: string[] = [];
  for (const rawLine of safeReadme.safeText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.length > 160) continue;
    if (constraintRe.test(line)) {
      lines.push(sanitizeDataLine(line, 120));
      if (lines.length >= 2) break;
    }
  }
  return { lines, sha256: safeReadme.sha256 };
}

function readScopedDirtyStatus(workspaceDir: string, paths: string[]): { status: 'clean' | 'dirty' | 'unknown'; paths: string[] } {
  const unique = [...new Set(paths.filter(Boolean))].slice(0, 16);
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
      .map(line => line.replace(/\r$/, '').trimEnd())
      .filter(Boolean)
      .map(line => line.slice(3).trim());
    return dirty.length > 0 ? { status: 'dirty', paths: dirty } : { status: 'clean', paths: [] };
  } catch {
    return { status: 'unknown', paths: [] };
  }
}

function tokenCount(text: string, extraWrapperChars: number): number {
  return TokenCompressor.estimateTokens(text) + Math.ceil(Math.max(0, extraWrapperChars) / 4);
}

/**
 * Builds the opt-in verified edit slice for a task without mutating the ledger.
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

  const quarantines = quarantineState(workspaceDir, task);
  const activeQuarantines = quarantines.filter(q => q.status === 'ACTIVE');

  const diffNotes = new Map<string, { summary: string; incomplete: boolean; hunkCount: number }>();
  const currentContents = new Map<string, TaskSourceContentInspection>();
  const onCurrent = (s: TaskSourceContentInspection) => {
    currentContents.set(s.path, s);
  };
  const onDrift = (s: TaskSourceContentInspection) => {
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
  const driftedPins = allPins.filter(p => p.classification === 'DRIFTED');
  const drifted = driftedPins.length > 0;
  const warnings = driftedPins.map(p => `${p.path}: ${p.status}${p.detail ? ` (${p.detail})` : ''}`);

  const checkPlan = readCheckPlan(workspaceDir, task.checks);
  const readmeInfo = readReadmeConstraints(workspaceDir);

  const seedPaths = [...new Set(allPins.map(p => p.path))];
  const edges: SurgicalEdge[] = [];
  const unresolved: SurgicalUnresolved[] = [];
  const coverage: SurgicalSliceCoverage = {
    candidatesConsidered: 0,
    filesParsed: 0,
    totalBytesRead: 0,
    elapsedMs: 0,
    deadlineExceeded: false,
    truncated: false
  };

  const dirtyTargetSet = new Set<string>(seedPaths);

  if (sliceMode === 'full') {
    const candidates = collectCandidatePaths(workspaceDir, seedPaths);
    coverage.candidatesConsidered = candidates.length;
    const allowedSet = filterAllowedGitPaths(workspaceDir, candidates);
    const allowedCandidates = candidates.filter(p => allowedSet.has(p));
    const candidateSet = new Set(allowedCandidates);
    const astStarted = performance.now();

    const fileCache = new Map<string, ReturnType<typeof safeReadCandidateFile>>();
    const loadCached = (relPath: string) => {
      if (fileCache.has(relPath)) return fileCache.get(relPath)!;
      const loaded = safeReadCandidateFile(workspaceDir, relPath);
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
      if (performance.now() - astStarted >= deadlineMs) {
        coverage.deadlineExceeded = true;
        coverage.truncated = true;
        return null;
      }
      const loaded = loadCached(relPath);
      if (!loaded) return null;
      if (coverage.totalBytesRead + loaded.rawBytes.length > SURGICAL_SLICE_LIMITS.maxTotalBytes) {
        coverage.truncated = true;
        return null;
      }
      coverage.totalBytesRead += loaded.rawBytes.length;
      coverage.filesParsed += 1;
      const summary = parseModuleForSurgicalSlice(loaded.path, loaded.safeText, loaded.sha256);
      parsed.set(relPath, summary);
      unresolved.push(...summary.unresolved);
      return summary;
    };

    // Pass 1: parse seed JS/TS files first (depth 0).
    const jsSeedPaths = seedPaths.filter(p => JS_TS_RE.test(p) && allowedSet.has(p));
    const seedSummaries = new Map<string, ParsedModuleSummary>();
    for (const sPath of jsSeedPaths) {
      const mod = parseFile(sPath);
      if (mod) seedSummaries.set(sPath, mod);
    }

    // Pass 2: forward dependencies from seed files (up to depth 2).
    const frontier = [...seedSummaries.values()];
    const visitedDepth = new Map<string, number>();
    for (const sPath of seedSummaries.keys()) visitedDepth.set(sPath, 0);

    while (frontier.length > 0 && !coverage.deadlineExceeded) {
      const mod = frontier.shift()!;
      const depth = visitedDepth.get(mod.path) ?? 0;
      if (depth >= SURGICAL_SLICE_LIMITS.maxImportDepth) continue;
      for (const imp of mod.imports) {
        const resolved = resolveRelativeModulePath(mod.path, imp.specifier, candidateSet);
        if ('unresolved' in resolved) {
          unresolved.push({ path: mod.path, line: imp.line, specifier: imp.specifier, reason: resolved.unresolved });
          continue;
        }
        const dep = parseFile(resolved.resolved);
        if (!dep) continue;
        dirtyTargetSet.add(dep.path);
        const targetExport = dep.exports.find(e => e.name === imp.importedName);
        edges.push({
          kind: imp.kind === 'esm_reexport' ? 'reexport' : 'import',
          symbol: imp.importedName,
          fromPath: mod.path,
          fromSha256: mod.sha256,
          fromStartLine: imp.line,
          fromEndLine: imp.endLine,
          toPath: dep.path,
          toSha256: dep.sha256,
          toStartLine: targetExport?.startLine ?? 1,
          toEndLine: targetExport?.endLine ?? 1,
          snippet: sanitizeDataLine(targetExport?.snippet ?? `${imp.importedName} from ${dep.path}`, 100),
          resolverVersion: SURGICAL_RESOLVER_VERSION
        });
        // Follow local CJS/ESM re-export chains one step inside budget.
        if (targetExport?.reexportFrom && depth + 1 < SURGICAL_SLICE_LIMITS.maxImportDepth) {
          const nextRes = resolveRelativeModulePath(dep.path, targetExport.reexportFrom.specifier, candidateSet);
          if ('resolved' in nextRes && !visitedDepth.has(nextRes.resolved)) {
            visitedDepth.set(nextRes.resolved, depth + 1);
            const nextMod = parseFile(nextRes.resolved);
            if (nextMod) frontier.push(nextMod);
          }
        }
        if (!visitedDepth.has(dep.path)) {
          visitedDepth.set(dep.path, depth + 1);
          frontier.push(dep);
        }
      }
    }

    // Pass 3a: direct non-test consumers calling seed exports.
    const seedBasenames = [...seedSummaries.keys()].map(p => path.posix.basename(p).replace(/\.[cm]?[jt]sx?$/i, ''));
    const seedExportNames = new Set<string>();
    for (const mod of seedSummaries.values()) {
      for (const exp of mod.exports) seedExportNames.add(exp.name);
    }

    const directCandidates = allowedCandidates
      .filter(p => !parsed.has(p) && !TEST_FILE_RE.test(p))
      .filter(p => {
        const loaded = loadCached(p);
        if (!loaded) return false;
        return seedBasenames.some(base => loaded.safeText.includes(base)) ||
          [...seedExportNames].some(name => loaded.safeText.includes(name));
      })
      .sort((a, b) => a.localeCompare(b));

    const directCallerPaths = new Set<string>();
    for (const rel of directCandidates) {
      if (coverage.filesParsed >= SURGICAL_SLICE_LIMITS.maxParsedFiles || performance.now() - astStarted >= deadlineMs) {
        coverage.truncated = true;
        if (performance.now() - astStarted >= deadlineMs) coverage.deadlineExceeded = true;
        break;
      }
      const mod = parseFile(rel);
      if (!mod) continue;

      for (const imp of mod.imports) {
        const res = resolveRelativeModulePath(mod.path, imp.specifier, candidateSet);
        if (!('resolved' in res)) continue;
        const targetMod = seedSummaries.get(res.resolved);
        if (targetMod) {
          directCallerPaths.add(mod.path);
          const isReexport = mod.exports.some(e => e.reexportFrom && e.reexportFrom.symbol === imp.importedName);
          const callSite = mod.calls.find(c => c.callee === imp.localName || c.property === imp.localName);
          edges.push({
            kind: isReexport ? 'reexport' : callSite ? 'call' : 'import',
            symbol: imp.importedName,
            fromPath: mod.path,
            fromSha256: mod.sha256,
            fromStartLine: callSite?.line ?? imp.line,
            fromEndLine: callSite?.endLine ?? imp.endLine,
            toPath: targetMod.path,
            toSha256: targetMod.sha256,
            toStartLine: targetMod.exports.find(e => e.name === imp.importedName)?.startLine ?? 1,
            toEndLine: targetMod.exports.find(e => e.name === imp.importedName)?.endLine ?? 1,
            snippet: sanitizeDataLine(callSite?.snippet ?? `${imp.localName} from ${targetMod.path}`, 100),
            resolverVersion: SURGICAL_RESOLVER_VERSION
          });
        }
      }
    }

    // Pass 3b: local index/barrel re-exports of direct callers, then test files.
    const callerBasenames = [...directCallerPaths].map(p => path.posix.basename(p).replace(/\.[cm]?[jt]sx?$/i, ''));
    const reexportCandidates = allowedCandidates
      .filter(p => !parsed.has(p) && !TEST_FILE_RE.test(p) && /(?:^|\/)index\.[cm]?[jt]sx?$/i.test(p))
      .filter(p => {
        const loaded = loadCached(p);
        if (!loaded) return false;
        return callerBasenames.some(base => loaded.safeText.includes(base));
      })
      .sort((a, b) => a.localeCompare(b));
    for (const rel of reexportCandidates) {
      if (coverage.filesParsed >= SURGICAL_SLICE_LIMITS.maxParsedFiles || performance.now() - astStarted >= deadlineMs) {
        coverage.truncated = true;
        if (performance.now() - astStarted >= deadlineMs) coverage.deadlineExceeded = true;
        break;
      }
      parseFile(rel);
    }

    // Pass 3c: test files referencing seed directly, via a direct caller, or via an entry re-export.
    const testCandidates = allowedCandidates
      .filter(p => !parsed.has(p) && TEST_FILE_RE.test(p))
      .sort((a, b) => a.localeCompare(b));
    for (const rel of testCandidates) {
      if (coverage.filesParsed >= SURGICAL_SLICE_LIMITS.maxParsedFiles || performance.now() - astStarted >= deadlineMs) {
        coverage.truncated = true;
        if (performance.now() - astStarted >= deadlineMs) coverage.deadlineExceeded = true;
        break;
      }
      const mod = parseFile(rel);
      if (!mod || mod.assertions.length === 0) continue;

      for (const imp of mod.imports) {
        const res = resolveRelativeModulePath(mod.path, imp.specifier, candidateSet);
        if (!('resolved' in res)) continue;
        const matchesSeed = seedSummaries.has(res.resolved);
        const matchesCaller = directCallerPaths.has(res.resolved);
        const callerMod = parsed.get(res.resolved);
        const matchesTransitiveReexport = callerMod?.exports.some(e => {
          if (!e.reexportFrom || e.name !== imp.importedName) return false;
          const rr = resolveRelativeModulePath(callerMod.path, e.reexportFrom.specifier, candidateSet);
          return 'resolved' in rr && (seedSummaries.has(rr.resolved) || directCallerPaths.has(rr.resolved));
        });
        if (matchesSeed || matchesCaller || matchesTransitiveReexport) {
          const firstAssert = mod.assertions[0];
          const toTarget = seedSummaries.get(res.resolved) ?? [...seedSummaries.values()][0];
          if (toTarget) {
            edges.push({
              kind: 'assertion',
              symbol: imp.importedName,
              fromPath: mod.path,
              fromSha256: mod.sha256,
              fromStartLine: firstAssert.line,
              fromEndLine: firstAssert.endLine,
              toPath: toTarget.path,
              toSha256: toTarget.sha256,
              toStartLine: 1,
              toEndLine: 1,
              snippet: sanitizeDataLine(`${firstAssert.name}: ${firstAssert.snippet}`, 110),
              resolverVersion: SURGICAL_RESOLVER_VERSION,
              execution: 'unverified'
            });
          }
          break;
        }
      }
    }
  }

  coverage.elapsedMs = Math.round((performance.now() - started) * 100) / 100;
  const dirtyStatus = readScopedDirtyStatus(workspaceDir, [...dirtyTargetSet]);

  // --- Deterministic bounded rendering (<= 600 estimated tokens including wrapper) ---
  const primaryTarget = sources.find(s => s.status === 'current')?.path ?? allPins[0]?.path;
  const headerLine = `Slice | ${task.id.slice(0, 12)} r${task.revision} [${task.state}]${task.owner ? ` owner:${sanitizeDataLine(task.owner, 24)}` : ''} mode:${sliceMode}`;

  const mandatoryLines: string[] = [headerLine];
  if (task.constraints.length > 0) {
    mandatoryLines.push(`Constraints: ${task.constraints.slice(0, 2).map(c => sanitizeDataLine(c, 70)).join('; ')}`);
  }
  for (const q of activeQuarantines.slice(0, 2)) {
    mandatoryLines.push(`DO NOT RETRY: ${quoteData(q.hypothesis, 60)} [${sanitizeDataLine(q.failureSignature, 40)}]`);
  }
  for (const pin of allPins.slice(0, 4)) {
    if (pin.classification === 'DRIFTED') {
      const liveSha = pin.currentSha256 ?? 'missing';
      const oldSha = pin.sha256;
      mandatoryLines.push(`DRIFTED ${pin.path} (${oldSha.slice(0, 8)}->${liveSha.slice(0, 8)})`);
      const d = diffNotes.get(pin.path);
      if (d) {
        mandatoryLines.push(`  ${d.summary.replace(/\r?\n/g, ' | ')}`);
      }
    } else if (pin.classification === 'VERIFIED') {
      mandatoryLines.push(`Current ${pin.path} sha256:${pin.sha256}`);
    }
  }
  // Suppress obsolete drifted action text in the automatic projection!
  if (!drifted && task.nextAction) {
    mandatoryLines.push(`Next: ${sanitizeDataLine(task.nextAction, 120)}`);
  } else if (drifted) {
    mandatoryLines.push('Prior plan suppressed due to drift; verify live contract before editing.');
  }

  const checkLine = checkPlan.scriptCommand
    ? `Check: npm test (${checkPlan.scriptCommand})${checkPlan.lastObservedChecks.length ? ` | last:${checkPlan.lastObservedChecks[0]}` : ''}`
    : `Check: ${checkPlan.lastObservedChecks[0] ?? 'verify via project test script'}`;
  mandatoryLines.push(checkLine);

  // Check mandatory overflow FIRST (never splice inside evidence; no direct-patch instruction!).
  const mandatoryText = mandatoryLines.join('\n');
  if (tokenCount(mandatoryText, extraWrapperChars) > TASK_CAPSULE_TOKEN_BUDGET) {
    const readTarget = primaryTarget ?? task.sourceRefs[0]?.path;
    const noticeLines = [
      headerLine,
      'INCOMPLETE: mandatory warnings/context exceed 600-token budget.',
      ...(drifted ? [`DRIFTED: ${driftedPins.slice(0, 2).map(p => p.path).join(', ')}`] : []),
      ...(activeQuarantines.length ? [`DO NOT RETRY: ${activeQuarantines[0].failureSignature}`] : []),
      ...(readTarget ? [`Read target: ${readTarget}`] : ['Read target: inspect full task context'])
    ];
    let text = noticeLines.join('\n');
    while (tokenCount(text, extraWrapperChars) > TASK_CAPSULE_TOKEN_BUDGET && noticeLines.length > 2) {
      noticeLines.splice(noticeLines.length - 2, 1);
      text = noticeLines.join('\n');
    }
    const coldTokens = [...currentContents.values()].reduce((acc, s) => acc + TokenCompressor.estimateTokens(s.safeText ?? ''), 0);
    return {
      text,
      estimatedTokens: tokenCount(text, extraWrapperChars),
      incomplete: true,
      ...(readTarget ? { readTarget } : {}),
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
      warnings: [...warnings, 'Mandatory slice content exceeded 600-token budget; emitted bounded incomplete notice.'],
      receipt: buildReceipt(text, coldTokens, allPins, activeQuarantines.length, performance.now() - started),
      quarantines
    };
  }

  // Optional blocks ordered by diagnostic value (never split a line).
  const optionalLines: string[] = [];
  if (sliceMode === 'full') {
    const callers = edges.filter(e => e.kind === 'call').slice(0, 2);
    const deps = edges.filter(e => e.kind === 'import' || e.kind === 'reexport').slice(0, 2);
    const asserts = edges.filter(e => e.kind === 'assertion').slice(0, 1);
    for (const c of callers) {
      optionalLines.push(`Caller ${c.fromPath}:${c.fromStartLine} -> ${c.symbol} (${c.toPath})`);
    }
    for (const d of deps) {
      optionalLines.push(`Dep ${d.fromPath}:${d.fromStartLine} -> ${d.toPath}:${d.toStartLine} ${d.symbol}`);
    }
    for (const a of asserts) {
      optionalLines.push(`Test(unverified) ${a.fromPath}:${a.fromStartLine}-${a.fromEndLine} ${quoteData(a.snippet, 80)}`);
    }
    if (unresolved.length > 0) {
      optionalLines.push(`Unresolved: ${unresolved.slice(0, 2).map(u => `${u.path}:${u.line}(${u.reason})`).join(', ')}`);
    }
  }
  if (dirtyStatus.status === 'dirty') {
    optionalLines.push(`Dirty: ${dirtyStatus.paths.slice(0, 4).join(', ')}`);
  } else if (dirtyStatus.status === 'clean') {
    optionalLines.push('Dirty: clean');
  } else {
    optionalLines.push('Dirty: unknown');
  }
  for (const rc of readmeInfo.lines.slice(0, 2)) {
    optionalLines.push(`README: ${quoteData(rc, 90)}`);
  }
  if (coverage.deadlineExceeded || coverage.truncated) {
    optionalLines.push(`Note: partial slice (${coverage.filesParsed} parsed, ${coverage.deadlineExceeded ? 'deadline' : 'cap'}).`);
  }

  const chosen = [...mandatoryLines];
  for (const line of optionalLines) {
    const candidate = [...chosen, line].join('\n');
    if (tokenCount(candidate, extraWrapperChars) <= TASK_CAPSULE_TOKEN_BUDGET) {
      chosen.push(line);
    }
  }

  const text = chosen.join('\n');
  const coldTokens = [...currentContents.values()].reduce((acc, s) => acc + TokenCompressor.estimateTokens(s.safeText ?? ''), 0);

  return {
    text,
    estimatedTokens: tokenCount(text, extraWrapperChars),
    incomplete: Boolean(coverage.deadlineExceeded),
    ...(coverage.deadlineExceeded && primaryTarget ? { readTarget: primaryTarget } : {}),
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
    receipt: buildReceipt(text, coldTokens, allPins, activeQuarantines.length, performance.now() - started),
    quarantines
  };
}
