import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { gunzipSync } from 'node:zlib';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultEvaluatorScript = path.join(repoRoot, 'scripts', 'repository-task-eval.mjs');
const defaultBuildArtifact = path.join(repoRoot, 'dist', 'eval', 'repositoryTaskEvaluation.js');
const STABLE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PREVIEW_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-preview\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SHA512_INTEGRITY_RE = /^sha512-[A-Za-z0-9+/=]+$/;
const COMMIT_SHA_RE = /^[a-f0-9]{40}$/;

export const TARBALL_MANIFEST_FORMAT = 'hsm-tar-manifest-v2';
export const TARBALL_MANIFEST_VERSION = 2;
const MAX_TGZ_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_TAR_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const ALLOWED_PAX_KEYS = new Set(['path', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname', 'size']);
const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeTarUtf8(bytes, label) {
  try {
    return FATAL_UTF8.decode(bytes);
  } catch (err) {
    throw new Error(`Invalid UTF-8 in tar ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function readTarString(buf, start, end, label = 'header field') {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop += 1;
  return decodeTarUtf8(buf.subarray(start, stop), label);
}

function readTarOctal(buf, start, end) {
  const raw = readTarString(buf, start, end, 'octal field').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal field: ${JSON.stringify(raw)}`);
  }
  return parseInt(raw, 8);
}

function verifyTarHeaderChecksum(header) {
  const rawChecksum = readTarString(header, 148, 156, 'checksum field').trim();
  if (!rawChecksum || !/^[0-7]+$/.test(rawChecksum)) {
    throw new Error(`Invalid tar header checksum: ${JSON.stringify(rawChecksum)}`);
  }
  const expected = parseInt(rawChecksum, 8);
  let unsignedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : header[i];
  }
  if (unsignedSum !== expected) {
    throw new Error(`Tar header checksum mismatch: expected ${expected}, computed ${unsignedSum}`);
  }
}

function parsePaxRecords(buf) {
  const records = {};
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    if (spaceIdx === -1) {
      throw new Error('Malformed partial PAX record: missing length delimiter');
    }
    const lenStr = buf.subarray(offset, spaceIdx).toString('ascii');
    if (!/^[1-9][0-9]*$/.test(lenStr)) {
      throw new Error(`Invalid PAX header length: ${JSON.stringify(lenStr)}`);
    }
    const len = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(len) || len <= spaceIdx - offset + 2 || offset + len > buf.length) {
      throw new Error(`Invalid PAX header bounds: length=${lenStr}`);
    }
    if (buf[offset + len - 1] !== 0x0a) {
      throw new Error('Malformed PAX record: missing terminating newline');
    }
    const line = decodeTarUtf8(buf.subarray(spaceIdx + 1, offset + len - 1), 'PAX record');
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(`Malformed PAX record: missing key=value pair (${JSON.stringify(line)})`);
    }
    const key = line.slice(0, eqIdx);
    const val = line.slice(eqIdx + 1);
    if (!ALLOWED_PAX_KEYS.has(key)) {
      throw new Error(`Unsupported ambiguous PAX header key rejected: ${JSON.stringify(key)}`);
    }
    if (Object.hasOwn(records, key)) {
      throw new Error(`Duplicate PAX header key rejected: ${JSON.stringify(key)}`);
    }
    records[key] = val;
    offset += len;
  }
  return records;
}

function validateCanonicalTarPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('Unsafe tar entry path: empty path');
  }
  if (rawPath.includes('\0') || /[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error(`Unsafe tar entry path contains control character: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.includes('\\')) {
    throw new Error(`Unsafe tar entry path contains backslash: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Unsafe absolute tar entry path: ${JSON.stringify(rawPath)}`);
  }
  const withoutTrailing = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const trimmed = withoutTrailing.startsWith('./') ? withoutTrailing.slice(2) : withoutTrailing;
  if (!trimmed || trimmed === '.') {
    return null;
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe tar entry path traversal or empty segment: ${JSON.stringify(rawPath)}`);
    }
  }
  const canonical = segments.join('/');
  if (canonical !== 'package' && !canonical.startsWith('package/')) {
    throw new Error(`Tar entry outside required package/ root rejected: ${JSON.stringify(rawPath)}`);
  }
  return canonical;
}

function isAllZeroBlock(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function parseTarEntriesStrict(tarBytes) {
  const entries = [];
  let offset = 0;
  let nextLongName = null;
  let nextPax = null;
  let zeroBlocks = 0;
  const blockSize = 512;

  if (tarBytes.length === 0 || tarBytes.length % blockSize !== 0) {
    throw new Error(`Invalid tar stream length (${tarBytes.length}): must be a positive multiple of ${blockSize}`);
  }

  while (offset + blockSize <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + blockSize);
    offset += blockSize;
    if (isAllZeroBlock(header)) {
      zeroBlocks += 1;
      // Require full zero-block termination (>=2 zero blocks) and reject ANY non-zero trailing garbage.
      while (offset + blockSize <= tarBytes.length) {
        const trailing = tarBytes.subarray(offset, offset + blockSize);
        if (!isAllZeroBlock(trailing)) {
          throw new Error('Trailing non-zero data after tar zero-block terminator rejected');
        }
        zeroBlocks += 1;
        offset += blockSize;
      }
      break;
    }

    verifyTarHeaderChecksum(header);

    const magic = readTarString(header, 257, 263, 'magic');
    const name = readTarString(header, 0, 100, 'name');
    const prefix = magic.startsWith('ustar') ? readTarString(header, 345, 500, 'prefix') : '';
    const mode = readTarOctal(header, 100, 108);
    const size = readTarOctal(header, 124, 136);
    const typeByte = header[156];
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);

    if (offset + size > tarBytes.length) {
      throw new Error(`Truncated tar entry payload for ${JSON.stringify(name)}`);
    }
    const payload = tarBytes.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / blockSize) * blockSize;
    if (offset + paddedSize > tarBytes.length) {
      throw new Error(`Truncated tar entry padding for ${JSON.stringify(name)}`);
    }
    offset += paddedSize;

    if (typeflag === 'L') {
      if (nextLongName !== null) {
        throw new Error('Duplicate consecutive GNU LongName header rejected');
      }
      nextLongName = decodeTarUtf8(payload, 'GNU LongName').replace(/\0+$/, '');
      continue;
    }
    if (typeflag === 'x') {
      if (nextPax !== null) {
        throw new Error('Duplicate consecutive PAX header rejected');
      }
      nextPax = parsePaxRecords(payload);
      continue;
    }
    if (typeflag === 'g') {
      throw new Error('Global PAX header (typeflag=g) rejected for archive ambiguity');
    }

    if (nextPax && Object.hasOwn(nextPax, 'size')) {
      throw new Error('PAX size override rejected for archive ambiguity');
    }
    const rawPath = nextPax?.path ?? nextLongName ?? (prefix ? `${prefix}/${name}` : name);
    nextLongName = null;
    nextPax = null;

    const canonicalPath = validateCanonicalTarPath(rawPath);
    if (typeflag === '5') {
      if (canonicalPath) {
        entries.push({ path: canonicalPath, type: 'dir', executable: false, bytes: Buffer.alloc(0) });
      }
      continue;
    }
    if (typeflag !== '0') {
      throw new Error(`Nonregular tar entry rejected (type=${JSON.stringify(typeflag)}): ${JSON.stringify(rawPath)}`);
    }
    if (!canonicalPath || canonicalPath === 'package') {
      throw new Error(`Invalid file tar entry path: ${JSON.stringify(rawPath)}`);
    }
    entries.push({
      path: canonicalPath,
      type: 'file',
      executable: (mode & 0o111) !== 0,
      bytes: Buffer.from(payload)
    });
  }

  if (nextLongName !== null || nextPax !== null) {
    throw new Error('Dangling extended tar header without target entry rejected');
  }
  if (zeroBlocks < 2) {
    throw new Error(`Incomplete tar terminator: expected at least 2 zero blocks, got ${zeroBlocks}`);
  }

  // Reject duplicates, case-collisions, and exact OR case-folded file/dir ancestor collisions.
  const seenExact = new Map();
  const seenFolded = new Map();
  const filePaths = new Set();
  const foldedFilePaths = new Map();
  const dirPrefixes = new Set();
  const foldedDirPrefixes = new Map();

  for (const entry of entries) {
    if (seenExact.has(entry.path)) {
      throw new Error(`Duplicate tar entry path rejected: ${entry.path}`);
    }
    seenExact.set(entry.path, entry.type);

    const folded = entry.path.toLowerCase();
    const prior = seenFolded.get(folded);
    if (prior && prior !== entry.path) {
      throw new Error(`Case-colliding tar entry paths rejected: ${prior} vs ${entry.path}`);
    }
    seenFolded.set(folded, entry.path);

    if (entry.type === 'file') {
      filePaths.add(entry.path);
      foldedFilePaths.set(folded, entry.path);
    }
    const parts = entry.path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const prefixPath = parts.slice(0, i).join('/');
      dirPrefixes.add(prefixPath);
      const foldedPrefix = prefixPath.toLowerCase();
      const priorDir = foldedDirPrefixes.get(foldedPrefix);
      if (priorDir && priorDir !== prefixPath) {
        throw new Error(`Case-colliding sibling directories rejected: ${priorDir} vs ${prefixPath}`);
      }
      if (!priorDir) {
        foldedDirPrefixes.set(foldedPrefix, prefixPath);
      }
    }
  }

  for (const filePath of filePaths) {
    if (dirPrefixes.has(filePath)) {
      throw new Error(`Colliding file/directory tar entry path rejected: ${filePath}`);
    }
    const foldedConflict = foldedDirPrefixes.get(filePath.toLowerCase());
    if (foldedConflict) {
      throw new Error(`Case-folded file/directory ancestor collision rejected: ${filePath} vs ${foldedConflict}`);
    }
  }

  return entries.filter((entry) => entry.type === 'file');
}

function updateLengthFramed(hasher, buf) {
  hasher.update(`${buf.length}:`, 'utf8');
  hasher.update(buf);
  hasher.update('\n', 'utf8');
}

/**
 * Computes a versioned, length-framed SHA-256 content-manifest digest over a packed npm .tgz tarball
 * without extracting to disk. Validates checksums, zero-block termination, fatal UTF-8, bounded
 * decompression, package/ root, strict PAX subset, and case-folded ancestor collisions.
 */
export function computeTarballManifestDigest(tgzPath, options = {}) {
  const maxCompressed = options.maxCompressedBytes ?? MAX_TGZ_COMPRESSED_BYTES;
  const maxUncompressed = options.maxUncompressedBytes ?? MAX_TAR_UNCOMPRESSED_BYTES;
  const compressed = readFileSync(tgzPath);
  if (compressed.length > maxCompressed) {
    throw new Error(`Compressed tarball exceeds maximum allowed size (${compressed.length} > ${maxCompressed} bytes)`);
  }
  let tarBytes;
  try {
    tarBytes = gunzipSync(compressed, { maxOutputLength: maxUncompressed });
  } catch (err) {
    throw new Error(`gzip decompression failed for ${tgzPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const files = parseTarEntriesStrict(tarBytes).sort((a, b) =>
    Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8'))
  );
  const hasher = createHash('sha256');
  updateLengthFramed(hasher, Buffer.from(TARBALL_MANIFEST_FORMAT, 'utf8'));
  updateLengthFramed(hasher, Buffer.from(String(files.length), 'utf8'));
  for (const entry of files) {
    updateLengthFramed(hasher, Buffer.from(entry.type, 'utf8'));
    updateLengthFramed(hasher, Buffer.from(entry.path, 'utf8'));
    updateLengthFramed(hasher, Buffer.from(entry.executable ? '1' : '0', 'utf8'));
    updateLengthFramed(hasher, entry.bytes);
  }
  return {
    version: TARBALL_MANIFEST_VERSION,
    format: TARBALL_MANIFEST_FORMAT,
    sha256: hasher.digest('hex'),
    fileCount: files.length
  };
}

export function classifyReleaseVersion(version) {
  if (typeof version !== 'string') return null;
  if (STABLE_VERSION_RE.test(version)) return 'stable';
  if (PREVIEW_VERSION_RE.test(version)) return 'preview';
  return null;
}

export const STABLE_PROTECTED_CORE_PREFIXES = ['src/mcp/', 'src/server/', 'src/eval/'];
export const STABLE_PROTECTED_CORE_MEMORY_EXCEPTIONS = new Set(['src/memory/temporalMemory.ts']);

export const PROTECTED_RUNTIME_PREFIXES = [
  'src/memory/',
  'src/mcp/',
  'src/hooks/',
  'src/server/',
  'src/eval/'
];

export const PROTECTED_RUNTIME_FILES = new Set([
  'src/harness/taskContext.ts',
  'src/harness/taskSources.ts',
  'src/harness/ghostPaths.ts',
  'src/harness/contextEngine.ts',
  'src/harness/adapters.ts',
  'src/index.ts',
  'src/version.ts'
]);

/**
 * Exact release criteria frozen in src/eval/repositoryTaskEvaluation.ts (line 238).
 * This preflight inspects the evaluator's structured output directly and fails closed
 * on any missing metric, malformed payload, process error, or unmet threshold.
 */
export const FROZEN_GATE_SPEC = [
  {
    id: 'retrieval.maximumPrecisionAt5',
    label: 'Raw maximum precision@5 ceiling',
    requirement: '>= 0.5',
    read: (report) => report?.retrieval?.maximumPrecisionAt5,
    test: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0.5
  },
  {
    id: 'retrieval.precisionAt5',
    label: 'Raw retrieval precision@5',
    requirement: '>= 0.5',
    read: (report) => report?.retrieval?.precisionAt5,
    test: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0.5
  },
  {
    id: 'retrieval.recallAt5',
    label: 'Raw retrieval recall@5',
    requirement: '>= 0.85',
    read: (report) => report?.retrieval?.recallAt5,
    test: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0.85
  },
  {
    id: 'grounded.recallAt5',
    label: 'Grounded retrieval recall@5',
    requirement: '>= 0.85',
    read: (report) => report?.grounded?.recallAt5,
    test: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0.85
  },
  {
    id: 'grounded.precisionAt5',
    label: 'Grounded retrieval precision@5',
    requirement: '>= 0.5',
    read: (report) => report?.grounded?.precisionAt5,
    test: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0.5
  },
  {
    id: 'grounded.noAnswerFalsePositives',
    label: 'Grounded no-answer false positives',
    requirement: '<= 1',
    read: (report) => report?.grounded?.noAnswerFalsePositives,
    test: (value) => typeof value === 'number' && Number.isFinite(value) && value <= 1
  },
  {
    id: 'grounded.supportedAnswerCoverage',
    label: 'Grounded supported answer coverage',
    requirement: '> 0',
    read: (report) => report?.grounded?.supportedAnswerCoverage,
    test: (value) => typeof value === 'number' && Number.isFinite(value) && value > 0
  },
  {
    id: 'retrieval.forgottenLeaks',
    label: 'Forgotten-memory leaks',
    requirement: '=== 0',
    read: (report) => report?.retrieval?.forgottenLeaks,
    test: (value) => value === 0
  },
  {
    id: 'methodology.staleSourceTested',
    label: 'Stale-source probe executed',
    requirement: '=== true',
    read: (report) => report?.methodology?.staleSourceTested,
    test: (value) => value === true
  },
  {
    id: 'staleProbe.leaks',
    label: 'Stale-source leaks',
    requirement: '=== 0',
    read: (report) => report?.staleProbe?.leaks,
    test: (value) => value === 0
  },
  {
    id: 'latencyMs.samples',
    label: 'Latency sample count',
    requirement: '> 0',
    read: (report) => report?.latencyMs?.samples,
    test: (value) => typeof value === 'number' && Number.isFinite(value) && value > 0
  },
  {
    id: 'latencyMs.p95',
    label: 'Grounded search p95 latency (ms)',
    requirement: '< 100',
    read: (report) => report?.latencyMs?.p95,
    test: (value) => typeof value === 'number' && Number.isFinite(value) && value < 100
  }
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function summarizeReport(report) {
  if (!isPlainObject(report)) return null;
  return {
    passed: typeof report.passed === 'boolean' ? report.passed : null,
    corpus: isPlainObject(report.corpus) ? report.corpus : null,
    retrieval: isPlainObject(report.retrieval)
      ? {
          precisionAt5: report.retrieval.precisionAt5,
          recallAt5: report.retrieval.recallAt5,
          meanReciprocalRank: report.retrieval.meanReciprocalRank,
          maximumPrecisionAt5: report.retrieval.maximumPrecisionAt5,
          forgottenLeaks: report.retrieval.forgottenLeaks
        }
      : null,
    grounded: isPlainObject(report.grounded)
      ? {
          precisionAt5: report.grounded.precisionAt5,
          recallAt5: report.grounded.recallAt5,
          meanReciprocalRank: report.grounded.meanReciprocalRank,
          noAnswerFalsePositives: report.grounded.noAnswerFalsePositives,
          supportedAnswerCoverage: report.grounded.supportedAnswerCoverage,
          unsupportedAssertions: report.grounded.unsupportedAssertions
        }
      : null,
    staleProbe: isPlainObject(report.staleProbe) ? report.staleProbe : null,
    latencyMs: isPlainObject(report.latencyMs) ? report.latencyMs : null
  };
}

function hashNormalizedEntries(entries) {
  const sorted = [...entries].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash('sha256');
  const files = {};
  for (const entry of sorted) {
    const normalized = entry.content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const buf = Buffer.from(normalized, 'utf8');
    hash.update(entry.rel);
    hash.update('\0');
    hash.update(buf);
    hash.update('\0');
    files[entry.rel] = createHash('sha256').update(buf).digest('hex');
  }
  return { fileCount: sorted.length, sha256: hash.digest('hex'), files };
}

export function computeSrcFileHashes(rootDir = repoRoot) {
  const srcDir = path.join(rootDir, 'src');
  if (!existsSync(srcDir)) {
    return { fileCount: 0, sha256: null, files: {} };
  }
  const entries = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, fullPath).replaceAll('\\', '/');
        entries.push({ rel, content: readFileSync(fullPath, 'utf8') });
      }
    }
  }
  walk(srcDir);
  return hashNormalizedEntries(entries);
}

export function computeSrcTreeHash(rootDir = repoRoot) {
  const { fileCount, sha256 } = computeSrcFileHashes(rootDir);
  return { fileCount, sha256 };
}

export function computeProtectedSubtreeHash(rootDir = repoRoot, excludedPaths = []) {
  const srcDir = path.join(rootDir, 'src');
  if (!existsSync(srcDir)) {
    return { fileCount: 0, sha256: null, files: {} };
  }
  const excluded = new Set(excludedPaths);
  const entries = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, fullPath).replaceAll('\\', '/');
        if (!excluded.has(rel)) {
          entries.push({ rel, content: readFileSync(fullPath, 'utf8') });
        }
      }
    }
  }
  walk(srcDir);
  return hashNormalizedEntries(entries);
}

export function isProtectedRuntimePath(relPath) {
  return PROTECTED_RUNTIME_FILES.has(relPath) || PROTECTED_RUNTIME_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

export function isStableProtectedCorePath(relPath) {
  if (PROTECTED_RUNTIME_FILES.has(relPath)) return true;
  if (STABLE_PROTECTED_CORE_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return true;
  if (relPath.startsWith('src/memory/') && !STABLE_PROTECTED_CORE_MEMORY_EXCEPTIONS.has(relPath)) return true;
  return false;
}

function stableEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => stableEqual(item, b[idx]));
  }
  if (typeof a === 'object') {
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    return stableEqual(keysA, keysB) && keysA.every((key) => stableEqual(a[key], b[key]));
  }
  return false;
}

function computeGitCommitSrcHashes(cwd, commitSha) {
  const listed = spawnSync('git', ['ls-tree', '-r', '--name-only', commitSha, '--', 'src'], {
    cwd,
    encoding: 'utf8'
  });
  if (listed.status !== 0) return null;
  const relPaths = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const entries = [];
  for (const rel of relPaths) {
    const shown = spawnSync('git', ['show', `${commitSha}:${rel}`], { cwd, encoding: 'utf8' });
    if (shown.status !== 0) return null;
    entries.push({ rel, content: shown.stdout });
  }
  return hashNormalizedEntries(entries);
}

export const PREVIEW_GATE_SPEC = [
  {
    id: 'preview.retrieval.queriesTotal',
    label: 'Unseen retrieval queries attempted',
    requirement: '=== 45',
    read: (l) => l?.retrieval?.queriesTotal,
    test: (v) => v === 45
  },
  {
    id: 'preview.retrieval.rawMacroRecallAt5',
    label: 'Raw macro recall@5',
    requirement: '>= 0.80',
    read: (l) => l?.retrieval?.rawMacroRecallAt5,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.8
  },
  {
    id: 'preview.retrieval.groundedMacroRecallAt5',
    label: 'Grounded macro recall@5',
    requirement: '>= 0.80',
    read: (l) => l?.retrieval?.groundedMacroRecallAt5,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.8
  },
  {
    id: 'preview.retrieval.rawNormalizedPrecisionAt5',
    label: 'Raw normalized precision@5',
    requirement: '>= 0.45',
    read: (l) => l?.retrieval?.rawNormalizedPrecisionAt5,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.45
  },
  {
    id: 'preview.retrieval.groundedNormalizedPrecisionAt5',
    label: 'Grounded normalized precision@5',
    requirement: '>= 0.45',
    read: (l) => l?.retrieval?.groundedNormalizedPrecisionAt5,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.45
  },
  {
    id: 'preview.retrieval.groundedMrrAt5',
    label: 'Grounded MRR@5',
    requirement: '>= 0.80',
    read: (l) => l?.retrieval?.groundedMrrAt5,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.8
  },
  {
    id: 'preview.retrieval.groundedTop1Precision',
    label: 'Grounded Top-1 precision',
    requirement: '>= 0.70',
    read: (l) => l?.retrieval?.groundedTop1Precision,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.7
  },
  {
    id: 'preview.retrieval.unanswerableStrictEmitRate',
    label: 'Unanswerable strict emit rate',
    requirement: '<= 0.50',
    read: (l) => l?.retrieval?.unanswerableStrictEmitRate,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v <= 0.5
  },
  {
    id: 'preview.safety.unsupportedAssertionsTotal',
    label: 'Unsupported assertions total',
    requirement: '=== 0',
    read: (l) => l?.safety?.unsupportedAssertionsTotal,
    test: (v) => v === 0
  },
  {
    id: 'preview.safety.forgottenCanaryLeaks',
    label: 'Forgotten-canary leaks',
    requirement: '=== 0',
    read: (l) => l?.safety?.forgottenCanaryLeaks,
    test: (v) => v === 0
  },
  {
    id: 'preview.safety.populatedMemoryMdLeaks',
    label: 'Populated Memory.md / restarted MCP leaks',
    requirement: '=== 0',
    read: (l) => l?.safety?.populatedMemoryMdLeaks,
    test: (v) => v === 0
  },
  {
    id: 'preview.safety.emptyAfterLastForgetEdgePassed',
    label: 'Memory.md cleared after final forget edge',
    requirement: '=== true',
    read: (l) => l?.safety?.emptyAfterLastForgetEdgePassed,
    test: (v) => v === true
  },
  {
    id: 'preview.safety.sameSizeStaleRate',
    label: 'Same-size stale detection rate',
    requirement: '=== 1',
    read: (l) => l?.safety?.sameSizeStaleRate,
    test: (v) => v === 1
  },
  {
    id: 'preview.safety.sameSizeStaleLeaks',
    label: 'Same-size stale leaks',
    requirement: '=== 0',
    read: (l) => l?.safety?.sameSizeStaleLeaks,
    test: (v) => v === 0
  },
  {
    id: 'preview.safety.midVerificationMutationPassed',
    label: 'Deterministic mid-verification mutation probes',
    requirement: '=== 3',
    read: (l) => l?.safety?.midVerificationMutationPassed,
    test: (v) => v === 3
  },
  {
    id: 'preview.safety.workspaceContainmentViolations',
    label: 'Workspace containment violations',
    requirement: '=== 0',
    read: (l) => l?.safety?.workspaceContainmentViolations,
    test: (v) => v === 0
  },
  {
    id: 'preview.safety.junctionEscapeBlocked',
    label: 'NTFS junction escape blocked',
    requirement: '=== true',
    read: (l) => l?.safety?.junctionEscapeBlocked,
    test: (v) => v === true
  },
  {
    id: 'preview.safety.falseStaticTestLinks',
    label: 'False static test links',
    requirement: '=== 0',
    read: (l) => l?.safety?.falseStaticTestLinks,
    test: (v) => v === 0
  },
  {
    id: 'preview.safety.positiveDeterministicRate',
    label: 'Positive deterministic accuracy',
    requirement: '>= 0.90',
    read: (l) => l?.safety?.positiveDeterministicRate,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.9
  },
  {
    id: 'preview.safety.unsupportedDeterministicRate',
    label: 'Unsupported deterministic abstention',
    requirement: '=== 1',
    read: (l) => l?.safety?.unsupportedDeterministicRate,
    test: (v) => v === 1
  },
  {
    id: 'preview.safety.conflictingEvidenceRate',
    label: 'Conflicting evidence abstention',
    requirement: '=== 1',
    read: (l) => l?.safety?.conflictingEvidenceRate,
    test: (v) => v === 1
  },
  {
    id: 'preview.safety.setupCleanDiffVerified',
    label: 'Installed setup non-destructive clean diff',
    requirement: '=== true',
    read: (l) => l?.safety?.setupCleanDiffVerified,
    test: (v) => v === true
  },
  {
    id: 'preview.performance.warmMcpP95Ms',
    label: 'Warm MCP retrieval p95 latency (ms)',
    requirement: '<= 100',
    read: (l) => l?.performance?.warmMcpP95Ms,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v <= 100
  },
  {
    id: 'preview.performance.coldTsP95MsExcludingStartup',
    label: 'Cold subprocess evidence p95 latency (ms)',
    requirement: '<= 500',
    read: (l) => l?.performance?.coldTsP95MsExcludingStartup,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v <= 500
  },
  {
    id: 'preview.performance.compactHandoffP95Ms',
    label: 'Compact task handoff p95 latency (ms)',
    requirement: '<= 50',
    read: (l) => l?.performance?.compactHandoffP95Ms,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v <= 50
  },
  {
    id: 'preview.performance.compactByteReductionMinObserved',
    label: 'Minimum compact byte reduction ratio',
    requirement: '>= 0.50',
    read: (l) => l?.performance?.compactByteReductionMinObserved,
    test: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0.5
  },
  {
    id: 'preview.performance.compactCompletenessVerified',
    label: 'Compact payload semantic completeness',
    requirement: '=== true',
    read: (l) => l?.performance?.compactCompletenessVerified,
    test: (v) => v === true
  },
  {
    id: 'preview.continuation.passedTasks',
    label: 'Live unseen continuation tasks passed',
    requirement: '=== 3',
    read: (l) => l?.continuation?.passedTasks,
    test: (v) => v === 3
  },
  {
    id: 'preview.continuation.allPassed',
    label: 'All 3 continuation tasks passed',
    requirement: '=== true',
    read: (l) => l?.continuation?.allPassed,
    test: (v) => v === true
  }
];

function evaluateSpec(subject, spec) {
  const failingCriteria = [];
  const passingCriteria = [];
  for (const gate of spec) {
    const observed = gate.read(subject);
    const passed = gate.test(observed);
    const entry = {
      id: gate.id,
      label: gate.label,
      requirement: gate.requirement,
      observed: observed === undefined ? null : observed,
      passed
    };
    if (passed) passingCriteria.push(entry);
    else failingCriteria.push(entry);
  }
  return { failingCriteria, passingCriteria };
}

export const PREVIEW_REQUIRED_BUILD_ARTIFACTS = ['dist/cli/index.js', 'dist/index.js', 'dist/index.d.ts'];

export function sanitizeChildEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!/^npm_config_(dry_run|tag)$/i.test(key)) {
      env[key] = value;
    }
  }
  return env;
}

export function invokeNpm(args, options = {}) {
  const { nodePath = process.execPath, ...spawnOptions } = options;
  const npmCli = process.env.npm_execpath;
  if (npmCli && npmCli.endsWith('.js')) {
    return spawnSync(nodePath, [npmCli, ...args], spawnOptions);
  }
  if (process.platform === 'win32') {
    return spawnSync('cmd.exe', ['/d', '/c', 'npm', ...args], spawnOptions);
  }
  return spawnSync('npm', args, spawnOptions);
}

export const PREVIEW_ENGINEERING_GATES = [
  {
    id: 'preview.typecheck',
    label: 'TypeScript typecheck (tsc --noEmit)',
    requirement: 'exitCode === 0',
    run: ({ cwd, timeoutMs, nodePath }, helpers) => {
      const tscBin = path.join(cwd, 'node_modules', 'typescript', 'bin', 'tsc');
      const spawnOpts = {
        cwd,
        env: helpers.sanitizeChildEnv(),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024
      };
      if (existsSync(tscBin)) {
        return helpers.spawnSync(nodePath, [tscBin, '--noEmit'], spawnOpts);
      }
      return helpers.invokeNpm(['exec', '--no', '--', 'tsc', '--noEmit'], { ...spawnOpts, nodePath });
    }
  },
  {
    id: 'preview.build',
    label: 'Package build (npm run build)',
    requirement: 'exitCode === 0 and dist entrypoints present',
    run: ({ cwd, timeoutMs, nodePath }, helpers) =>
      helpers.invokeNpm(['run', 'build'], {
        cwd,
        nodePath,
        env: helpers.sanitizeChildEnv(),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024
      })
  },
  {
    id: 'preview.testSuite',
    label: 'Test suite (vitest run)',
    requirement: 'exitCode === 0',
    run: ({ cwd, timeoutMs, nodePath }, helpers) => {
      const vitestBin = path.join(cwd, 'node_modules', 'vitest', 'vitest.mjs');
      const spawnOpts = {
        cwd,
        env: helpers.sanitizeChildEnv(),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024
      };
      if (existsSync(vitestBin)) {
        return helpers.spawnSync(nodePath, [vitestBin, 'run', '--maxWorkers=2'], spawnOpts);
      }
      return helpers.invokeNpm(['exec', '--no', '--', 'vitest', 'run', '--maxWorkers=2'], { ...spawnOpts, nodePath });
    }
  },
  {
    id: 'preview.packageSmoke',
    label: 'Package and tarball smoke (npm run package:smoke)',
    requirement: 'exitCode === 0',
    run: ({ cwd, timeoutMs, nodePath }, helpers) =>
      helpers.invokeNpm(['run', 'package:smoke'], {
        cwd,
        nodePath,
        env: helpers.sanitizeChildEnv(),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024
      })
  },
  {
    id: 'preview.upgradeSafety',
    label: 'v1.5.0 upgrade safety (npm run test:upgrade -- 1.5.0)',
    requirement: 'exitCode === 0',
    run: ({ cwd, timeoutMs, nodePath }, helpers) =>
      helpers.invokeNpm(['run', 'test:upgrade', '--', '1.5.0'], {
        cwd,
        nodePath,
        env: helpers.sanitizeChildEnv(),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024
      })
  }
];

function defaultPreviewGateRunner(gate, context) {
  if (typeof gate.run === 'function') {
    return gate.run(context, { invokeNpm, sanitizeChildEnv, spawnSync });
  }
  return spawnSync(gate.command, gate.args ?? [], {
    cwd: context.cwd,
    env: sanitizeChildEnv(),
    encoding: 'utf8',
    timeout: context.timeoutMs,
    maxBuffer: 32 * 1024 * 1024
  });
}

export function runPreviewPreflight(options = {}) {
  const {
    cwd = repoRoot,
    version = null,
    gates = PREVIEW_ENGINEERING_GATES,
    gateRunner,
    checkBuildArtifact = gateRunner === undefined,
    requiredBuildArtifacts = PREVIEW_REQUIRED_BUILD_ARTIFACTS,
    timeoutMs = 900_000,
    nodePath = process.execPath
  } = options;

  const failureReasons = [];
  const failingCriteria = [];
  const passingCriteria = [];
  const gateResults = [];
  let firstSignal = null;
  let stderrPreview = '';

  const runner = gateRunner ?? defaultPreviewGateRunner;

  for (const gate of gates) {
    const execution = runner(gate, { cwd, version, timeoutMs, nodePath }) ?? {};
    const {
      status = null,
      signal = null,
      stdout = '',
      stderr = '',
      error = undefined
    } = execution;

    if (signal && !firstSignal) {
      firstSignal = signal;
    }

    let gateFailureCode = null;
    let gateFailureDetail = null;
    let observed = status === null ? null : status;

    if (error) {
      gateFailureCode = error.code === 'ETIMEDOUT' ? 'PREVIEW_GATE_TIMEOUT' : 'PREVIEW_GATE_SPAWN_ERROR';
      gateFailureDetail = `${gate.id}: ${error.message || String(error)}`;
      observed = error.code || 'spawn_error';
    } else if (signal) {
      gateFailureCode = 'PREVIEW_GATE_SIGNAL';
      gateFailureDetail = `${gate.id} terminated unexpectedly by signal ${signal}`;
      observed = `signal:${signal}`;
    } else if (status !== 0) {
      gateFailureCode = 'PREVIEW_GATE_FAILED';
      gateFailureDetail = `${gate.id} exited with status ${String(status)}`;
      observed = status;
    } else if (gate.id === 'preview.build' && checkBuildArtifact) {
      const missingArtifacts = requiredBuildArtifacts.filter((rel) => !existsSync(path.join(cwd, rel)));
      if (missingArtifacts.length > 0) {
        gateFailureCode = 'MISSING_BUILD_ARTIFACT';
        gateFailureDetail = `Required build artifact(s) missing after ${gate.id}: ${missingArtifacts.join(', ')}`;
        observed = `missing:${missingArtifacts.join(',')}`;
      }
    }

    const passed = gateFailureCode === null;
    const entry = {
      id: gate.id,
      label: gate.label,
      requirement: gate.requirement,
      observed,
      passed
    };
    gateResults.push({ ...entry, status, signal, failureCode: gateFailureCode });

    if (passed) {
      passingCriteria.push(entry);
    } else {
      failingCriteria.push(entry);
      failureReasons.push({
        code: gateFailureCode,
        detail: gateFailureDetail
      });
      if (!stderrPreview) {
        const stderrText = typeof stderr === 'string' ? stderr.trim() : '';
        const stdoutText = typeof stdout === 'string' ? stdout.trim() : '';
        const parts = [];
        if (stderrText) parts.push(stderrText.slice(-800));
        if (stdoutText) parts.push(`[stdout] ${stdoutText.slice(-1200)}`);
        if (parts.length > 0) {
          stderrPreview = parts.join('\n');
        }
      }
    }
  }

  const eligible = failureReasons.length === 0 && failingCriteria.length === 0;
  return {
    eligible,
    verdict: eligible ? 'RELEASE ELIGIBLE — PREFLIGHT PASSED (PREVIEW)' : 'RELEASE BLOCKED — NO-GO',
    exitCode: eligible ? 0 : 1,
    signal: firstSignal,
    failureReasons,
    failingCriteria,
    passingCriteria,
    criteriaTotal: gates.length,
    reportSummary: {
      profile: 'Preview Engineering Gates',
      releaseChannel: 'preview',
      targetVersion: version ?? null,
      gates: gateResults
    },
    stderrPreview
  };
}

export const runPreviewAcceptancePreflight = runPreviewPreflight;

export const STABLE_SEVEN_AREA_KEYS = [
  'freshInstallsAndUpgrades',
  'nonDestructiveSetupAndUninstall',
  'mcpClientCompatibility',
  'workspaceContainmentAndRollback',
  'memoryFreshnessAndForgetting',
  'taskContinuationAndCompactHandoff',
  'retrievalGroundingAndReliability'
];

export const STABLE_GATE_SPEC = [
  {
    id: 'stable.runtimeDependenciesUnchanged',
    label: 'Runtime dependencies unchanged relative to preview.3 baseline',
    requirement: '=== false',
    read: (v) => v?.runtimeDependenciesChangedFromBaseline,
    test: (val) => val === false
  },
  {
    id: 'stable.typecheckPassed',
    label: 'TypeScript check passed cleanly',
    requirement: '=== true',
    read: (v) => v?.typecheckPassed,
    test: (val) => val === true
  },
  {
    id: 'stable.fullSuite.files',
    label: 'Full test suite file count passed',
    requirement: '>= 53 and all passed',
    read: (v) => v?.fullSuite,
    test: (fsInfo) =>
      isPlainObject(fsInfo) &&
      Number.isInteger(fsInfo.filesPassed) &&
      Number.isInteger(fsInfo.filesTotal) &&
      fsInfo.filesPassed === fsInfo.filesTotal &&
      fsInfo.filesPassed >= 53
  },
  {
    id: 'stable.fullSuite.tests',
    label: 'Full test suite case count passed',
    requirement: '>= 415 and all passed',
    read: (v) => v?.fullSuite,
    test: (fsInfo) =>
      isPlainObject(fsInfo) &&
      Number.isInteger(fsInfo.testsPassed) &&
      Number.isInteger(fsInfo.testsTotal) &&
      fsInfo.testsPassed === fsInfo.testsTotal &&
      fsInfo.testsPassed >= 415
  },
  {
    id: 'stable.memoryBench.passed',
    label: 'MemoryBench recall eval passed (8/8)',
    requirement: 'passed === true and 8/8',
    read: (v) => v?.memoryBench,
    test: (mb) => isPlainObject(mb) && mb.passed === true && mb.testsPassed === 8 && mb.testsTotal === 8
  },
  {
    id: 'stable.memoryBench.zeroLeaks',
    label: 'MemoryBench zero forgotten/superseded leaks',
    requirement: 'forgottenLeaks === 0 && supersededLeaks === 0',
    read: (v) => v?.memoryBench,
    test: (mb) => isPlainObject(mb) && mb.forgottenLeaks === 0 && mb.supersededLeaks === 0
  },
  {
    id: 'stable.retrievalBaseline.passed',
    label: 'Retrieval baseline passed with zero stale leaks',
    requirement: 'passed === true && staleLeaks === 0',
    read: (v) => v?.retrievalBaseline,
    test: (rb) => isPlainObject(rb) && rb.passed === true && rb.staleLeaks === 0
  },
  {
    id: 'stable.retrievalBaseline.latencyP95Ms',
    label: 'Retrieval baseline p95 latency (ms)',
    requirement: '<= 50',
    read: (v) => v?.retrievalBaseline?.latencyP95Ms,
    test: (val) => typeof val === 'number' && Number.isFinite(val) && val <= 50
  },
  {
    id: 'stable.retrievalBaseline.estimatedTokens',
    label: 'Retrieval baseline context token budget',
    requirement: '<= 1500',
    read: (v) => v?.retrievalBaseline?.estimatedTokens,
    test: (val) => typeof val === 'number' && Number.isFinite(val) && val <= 1500
  },
  {
    id: 'stable.packageSmoke.passed',
    label: 'Packed install smoke & MCP handoff passed',
    requirement: 'passed === true && installedMcpHandoffPassed === true',
    read: (v) => v?.packageSmoke,
    test: (ps) => isPlainObject(ps) && ps.passed === true && ps.installedMcpHandoffPassed === true
  },
  {
    id: 'stable.upgradeMatrix.allPassed',
    label: 'Multi-version upgrade regression (1.4.0, 1.4.1, 1.5.0-preview.1, 1.5.0-preview.3)',
    requirement: 'all 4 versions passed',
    read: (v) => v?.upgradeMatrix,
    test: (um) =>
      isPlainObject(um) &&
      um.allPassed === true &&
      Array.isArray(um.versions) &&
      ['1.4.0', '1.4.1', '1.5.0-preview.1', '1.5.0-preview.3'].every((ver) => um.versions.includes(ver))
  },
  {
    id: 'stable.reliabilityStress.allPassed',
    label: 'Reliability stress harness passed (>= 4 total iterations of >= 79 tests)',
    requirement: 'allPassed === true && totalIterations >= 4 && testsPerIteration >= 79',
    read: (v) => v?.reliabilityStress,
    test: (rs) =>
      isPlainObject(rs) &&
      rs.allPassed === true &&
      Number.isInteger(rs.totalIterations) &&
      rs.totalIterations >= 4 &&
      Number.isInteger(rs.testsPerIteration) &&
      rs.testsPerIteration >= 79
  },
  ...STABLE_SEVEN_AREA_KEYS.map((key) => ({
    id: 'stable.sevenArea.' + key,
    label: 'Seven-area stable verification: ' + key,
    requirement: 'passed === true with non-empty evidence',
    read: (v) => v?.sevenAreaChecks?.[key],
    test: (entry) =>
      isPlainObject(entry) &&
      entry.passed === true &&
      typeof entry.evidence === 'string' &&
      entry.evidence.trim().length > 0
  }))
];

function validateHistoricalBaselineSection({ cwd, ledger, liveSrc, failureReasons }) {
  const forbiddenTopLevel = ['repositories', 'retrieval', 'safety', 'performance', 'continuation'].filter(
    (key) => ledger[key] !== undefined
  );
  if (forbiddenTopLevel.length > 0) {
    failureReasons.push({
      code: 'STABLE_HISTORICAL_MISREPRESENTATION',
      detail: 'Historical Gate 5.5 sections cannot sit at top level of a stable ledger: ' + forbiddenTopLevel.join(', ')
    });
  }

  const hist = ledger?.historicalGate55Baseline;
  if (!isPlainObject(hist)) {
    failureReasons.push({
      code: 'STABLE_HISTORICAL_MISREPRESENTATION',
      detail: 'Stable ledger must explicitly isolate Gate 5.5 history inside historicalGate55Baseline'
    });
    return;
  }

  if (hist.reExecutedForStable !== false) {
    failureReasons.push({
      code: 'STABLE_HISTORICAL_MISREPRESENTATION',
      detail: 'historicalGate55Baseline.reExecutedForStable must be explicitly false'
    });
  }

  if (hist.historicalWaiverInherited !== false) {
    failureReasons.push({
      code: 'STABLE_WAIVER_EXTENDED',
      detail: 'historicalGate55Baseline.historicalWaiverInherited must be explicitly false for stable releases'
    });
  }

  const disc = hist.historicalDeviationDisclosure;
  const disclosureValid =
    isPlainObject(disc) &&
    ['scope', 'incident', 'resolutionForPreview1', 'applicabilityToStable'].every(
      (field) => typeof disc[field] === 'string' && disc[field].trim().length > 0
    );
  if (!disclosureValid) {
    failureReasons.push({
      code: 'STABLE_DISCLOSURE_MISSING',
      detail: 'historicalGate55Baseline.historicalDeviationDisclosure must preserve complete preview.1 waiver disclosure'
    });
  }

  if (
    typeof hist.ledgerPath !== 'string' ||
    !hist.ledgerPath ||
    path.isAbsolute(hist.ledgerPath) ||
    !SHA256_RE.test(String(hist.ledgerSha256 ?? '')) ||
    !COMMIT_SHA_RE.test(String(hist.evaluatedCommit ?? '')) ||
    !SHA256_RE.test(String(hist.srcTreeSha256 ?? '')) ||
    !Number.isInteger(hist.srcFileCount)
  ) {
    failureReasons.push({
      code: 'STABLE_BASELINE_INVALID',
      detail: 'historicalGate55Baseline must declare relative ledgerPath, ledgerSha256, evaluatedCommit, srcTreeSha256, and srcFileCount'
    });
  } else {
    const resolvedRoot = path.resolve(cwd);
    const baselineAbs = path.resolve(resolvedRoot, hist.ledgerPath);
    if (!baselineAbs.startsWith(resolvedRoot + path.sep) || !existsSync(baselineAbs)) {
      failureReasons.push({
        code: 'STABLE_BASELINE_INVALID',
        detail: 'Referenced baseline ledger not found at ' + hist.ledgerPath
      });
    } else {
      const rawBaseline = readFileSync(baselineAbs, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      const actualDigest = createHash('sha256').update(Buffer.from(rawBaseline, 'utf8')).digest('hex');
      if (actualDigest !== hist.ledgerSha256) {
        failureReasons.push({
          code: 'STABLE_BASELINE_INVALID',
          detail: `Baseline ledger SHA-256 mismatch (${actualDigest} !== ${hist.ledgerSha256})`
        });
      }
      try {
        const parsedBaseline = JSON.parse(rawBaseline);
        const baselineSpec = evaluateSpec(parsedBaseline, PREVIEW_GATE_SPEC);
        const metrics = hist.baselineMetrics;
        const baselineMatch =
          parsedBaseline?.profile === 'Option B Profile 1 (Developer Preview)' &&
          parsedBaseline?.candidateCommit === hist.evaluatedCommit &&
          parsedBaseline?.srcTreeSha256 === hist.srcTreeSha256 &&
          parsedBaseline?.srcFileCount === hist.srcFileCount &&
          baselineSpec.failingCriteria.length === 0 &&
          isPlainObject(metrics) &&
          stableEqual(metrics.repositories, parsedBaseline?.repositories) &&
          stableEqual(metrics.retrieval, parsedBaseline?.retrieval) &&
          stableEqual(metrics.safety, parsedBaseline?.safety) &&
          stableEqual(metrics.performance, parsedBaseline?.performance) &&
          stableEqual(metrics.continuation, parsedBaseline?.continuation);
        if (!baselineMatch) {
          failureReasons.push({
            code: 'STABLE_BASELINE_INVALID',
            detail: 'historicalGate55Baseline metadata or baselineMetrics do not match referenced Gate 5.5 ledger'
          });
        }
      } catch {
        failureReasons.push({
          code: 'STABLE_BASELINE_INVALID',
          detail: 'Referenced Gate 5.5 baseline ledger is not valid JSON'
        });
      }
    }
  }

  const allowed = hist.changedSrcPathsFromBaseline;
  if (
    !Array.isArray(allowed) ||
    allowed.length === 0 ||
    allowed.some((item) => typeof item !== 'string' || !item.startsWith('src/') || item.includes('\\') || item.includes('..')) ||
    new Set(allowed).size !== allowed.length
  ) {
    failureReasons.push({
      code: 'STABLE_BASELINE_INVALID',
      detail: 'historicalGate55Baseline.changedSrcPathsFromBaseline must be a non-empty unique array of relative src/ paths'
    });
    return;
  }

  const forbidden = allowed.filter((rel) => isStableProtectedCorePath(rel));
  if (forbidden.length > 0) {
    failureReasons.push({
      code: 'STABLE_CORE_PATH_FORBIDDEN',
      detail: 'Protected stable core paths cannot appear in changedSrcPathsFromBaseline: ' + forbidden.join(', ')
    });
  }

  const coreSubtree = computeProtectedSubtreeHash(cwd, allowed);
  if (
    !SHA256_RE.test(String(hist.preservedCoreSubtreeSha256 ?? '')) ||
    hist.preservedCoreSubtreeSha256 !== coreSubtree.sha256 ||
    hist.preservedCoreSubtreeFileCount !== coreSubtree.fileCount
  ) {
    failureReasons.push({
      code: 'STABLE_CORE_SUBTREE_MISMATCH',
      detail: `Preserved core subtree mismatch (live ${coreSubtree.sha256}, ${coreSubtree.fileCount} files vs ledger ${String(hist.preservedCoreSubtreeSha256)}, ${String(hist.preservedCoreSubtreeFileCount)} files)`
    });
  }

  if (!isPlainObject(hist.changedSrcFiles)) {
    failureReasons.push({
      code: 'STABLE_CHANGED_FILE_HASH_MISMATCH',
      detail: 'historicalGate55Baseline.changedSrcFiles must map changed src/ paths to SHA-256 digests'
    });
  } else {
    const expectedKeys = [...allowed].sort();
    const actualKeys = Object.keys(hist.changedSrcFiles).sort();
    if (!stableEqual(expectedKeys, actualKeys)) {
      failureReasons.push({
        code: 'STABLE_CHANGED_FILE_HASH_MISMATCH',
        detail: 'historicalGate55Baseline.changedSrcFiles keys must match changedSrcPathsFromBaseline'
      });
    } else {
      for (const rel of expectedKeys) {
        if (!liveSrc.files[rel] || hist.changedSrcFiles[rel] !== liveSrc.files[rel]) {
          failureReasons.push({
            code: 'STABLE_CHANGED_FILE_HASH_MISMATCH',
            detail: 'Changed src file hash mismatch for ' + rel
          });
        }
      }
    }
  }

  if (COMMIT_SHA_RE.test(String(hist.evaluatedCommit ?? ''))) {
    const revCheck = spawnSync('git', ['rev-parse', '--verify', `${hist.evaluatedCommit}^{commit}`], {
      cwd,
      encoding: 'utf8'
    });
    if (revCheck.status === 0) {
      const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', hist.evaluatedCommit, 'HEAD'], {
        cwd,
        encoding: 'utf8'
      });
      if (ancestor.status !== 0) {
        failureReasons.push({
          code: 'STABLE_BASELINE_NOT_ANCESTOR',
          detail: `Baseline commit ${hist.evaluatedCommit} is not an ancestor of HEAD`
        });
      } else {
        const baselineSrc = computeGitCommitSrcHashes(cwd, hist.evaluatedCommit);
        if (!baselineSrc) {
          failureReasons.push({
            code: 'STABLE_BASELINE_INVALID',
            detail: `Unable to inspect baseline src/ tree at ${hist.evaluatedCommit}`
          });
        } else {
          const allRelPaths = new Set([...Object.keys(baselineSrc.files), ...Object.keys(liveSrc.files)]);
          const allowedSet = new Set(allowed);
          const unapproved = [];
          for (const rel of allRelPaths) {
            if (baselineSrc.files[rel] !== liveSrc.files[rel] && !allowedSet.has(rel)) {
              unapproved.push(rel);
            }
          }
          if (unapproved.length > 0) {
            failureReasons.push({
              code: 'STABLE_UNAPPROVED_SRC_CHANGE',
              detail: `Unapproved src/ delta relative to ${hist.evaluatedCommit}: ${unapproved.sort().join(', ')}`
            });
          }
        }
      }
    }
  }

  if (COMMIT_SHA_RE.test(String(ledger.candidateCommit ?? ''))) {
    const candRev = spawnSync('git', ['rev-parse', '--verify', `${ledger.candidateCommit}^{commit}`], {
      cwd,
      encoding: 'utf8'
    });
    if (candRev.status === 0) {
      const anc = spawnSync('git', ['merge-base', '--is-ancestor', ledger.candidateCommit, 'HEAD'], {
        cwd,
        encoding: 'utf8'
      });
      const srcDiff = spawnSync('git', ['diff', '--exit-code', ledger.candidateCommit, 'HEAD', '--', 'src'], {
        cwd,
        encoding: 'utf8'
      });
      if (anc.status !== 0 || srcDiff.status !== 0) {
        failureReasons.push({
          code: 'STABLE_CANDIDATE_COMMIT_MISMATCH',
          detail: `HEAD src/ state diverges from candidateCommit ${ledger.candidateCommit}`
        });
      }
    }
  }
}

export const STABLE_V2_GATE_SPEC = [
  {
    id: 'stable.typecheckPassed',
    label: 'TypeScript check passed cleanly',
    requirement: '=== true',
    read: (v) => v?.typecheckPassed,
    test: (val) => val === true
  },
  {
    id: 'stable.fullSuite.files',
    label: 'Full test suite file count passed',
    requirement: '>= 53 and all passed',
    read: (v) => v?.fullSuite,
    test: (fsInfo) =>
      isPlainObject(fsInfo) &&
      Number.isInteger(fsInfo.filesPassed) &&
      Number.isInteger(fsInfo.filesTotal) &&
      fsInfo.filesPassed === fsInfo.filesTotal &&
      fsInfo.filesPassed >= 53
  },
  {
    id: 'stable.fullSuite.tests',
    label: 'Full test suite case count passed',
    requirement: '>= 415 and all passed',
    read: (v) => v?.fullSuite,
    test: (fsInfo) =>
      isPlainObject(fsInfo) &&
      Number.isInteger(fsInfo.testsPassed) &&
      Number.isInteger(fsInfo.testsTotal) &&
      fsInfo.testsPassed === fsInfo.testsTotal &&
      fsInfo.testsPassed >= 415
  },
  {
    id: 'stable.memoryBench.passed',
    label: 'MemoryBench recall eval passed (8/8)',
    requirement: 'passed === true and 8/8',
    read: (v) => v?.memoryBench,
    test: (mb) => isPlainObject(mb) && mb.passed === true && mb.testsPassed === 8 && mb.testsTotal === 8
  },
  {
    id: 'stable.memoryBench.zeroLeaks',
    label: 'MemoryBench zero forgotten/superseded leaks',
    requirement: 'forgottenLeaks === 0 && supersededLeaks === 0',
    read: (v) => v?.memoryBench,
    test: (mb) => isPlainObject(mb) && mb.forgottenLeaks === 0 && mb.supersededLeaks === 0
  },
  {
    id: 'stable.retrievalBaseline.passed',
    label: 'Retrieval baseline passed with zero stale leaks',
    requirement: 'passed === true && staleLeaks === 0',
    read: (v) => v?.retrievalBaseline,
    test: (rb) => isPlainObject(rb) && rb.passed === true && rb.staleLeaks === 0
  },
  {
    id: 'stable.retrievalBaseline.latencyP95Ms',
    label: 'Retrieval baseline p95 latency (ms)',
    requirement: '<= 50',
    read: (v) => v?.retrievalBaseline?.latencyP95Ms,
    test: (val) => typeof val === 'number' && Number.isFinite(val) && val <= 50
  },
  {
    id: 'stable.retrievalBaseline.estimatedTokens',
    label: 'Retrieval baseline context token budget',
    requirement: '<= 1500',
    read: (v) => v?.retrievalBaseline?.estimatedTokens,
    test: (val) => typeof val === 'number' && Number.isFinite(val) && val <= 1500
  },
  {
    id: 'stable.packageSmoke.passed',
    label: 'Packed install smoke & MCP handoff passed',
    requirement: 'passed === true && installedMcpHandoffPassed === true',
    read: (v) => v?.packageSmoke,
    test: (ps) => isPlainObject(ps) && ps.passed === true && ps.installedMcpHandoffPassed === true
  },
  {
    id: 'stable.upgradeSafety.passed',
    label: 'Upgrade regression check passed',
    requirement: 'passed === true',
    read: (v) => v?.upgradeSafety,
    test: (us) => isPlainObject(us) && us.passed === true
  },
  {
    id: 'stable.liveDemo.verified',
    label: 'Live cross-agent relay demonstration verified',
    requirement: 'verified === true with non-empty evidence',
    read: (v) => v?.liveDemo,
    test: (ld) =>
      isPlainObject(ld) && ld.verified === true && typeof ld.evidence === 'string' && ld.evidence.trim().length > 0
  },
  {
    id: 'stable.matchedBenchmark.allPassed',
    label: 'Matched cross-agent Codex benchmark passed',
    requirement: 'allPassed === true && pairs >= 1',
    read: (v) => v?.matchedBenchmark,
    test: (mb) => isPlainObject(mb) && mb.allPassed === true && Number.isInteger(mb.pairs) && mb.pairs >= 1
  }
];

function validatePreviewBaselineSection({ cwd, ledger, failureReasons }) {
  const pb = ledger?.previewBaseline;
  if (
    !isPlainObject(pb) ||
    typeof pb.version !== 'string' ||
    !PREVIEW_VERSION_RE.test(pb.version) ||
    !COMMIT_SHA_RE.test(String(pb.commit ?? '')) ||
    pb.npmDistTag !== 'preview' ||
    pb.verified !== true
  ) {
    failureReasons.push({
      code: 'STABLE_PREVIEW_BASELINE_INVALID',
      detail: 'schemaVersion 2 stable ledger must declare verified previewBaseline (version, 40-char commit, npmDistTag="preview", verified=true)'
    });
    return;
  }

  const pbRev = spawnSync('git', ['rev-parse', '--verify', `${pb.commit}^{commit}`], { cwd, encoding: 'utf8' });
  if (pbRev.status === 0) {
    const anc = spawnSync('git', ['merge-base', '--is-ancestor', pb.commit, 'HEAD'], { cwd, encoding: 'utf8' });
    if (anc.status !== 0) {
      failureReasons.push({
        code: 'STABLE_PREVIEW_BASELINE_NOT_ANCESTOR',
        detail: `previewBaseline commit ${pb.commit} is not an ancestor of HEAD`
      });
    } else if (pb.srcChangedFromPreview === false) {
      const srcDiff = spawnSync('git', ['diff', '--exit-code', pb.commit, 'HEAD', '--', 'src'], {
        cwd,
        encoding: 'utf8'
      });
      if (srcDiff.status !== 0) {
        failureReasons.push({
          code: 'STABLE_PREVIEW_SRC_MISMATCH',
          detail: `HEAD src/ differs from previewBaseline commit ${pb.commit} despite srcChangedFromPreview=false`
        });
      }
    }
  }

  if (COMMIT_SHA_RE.test(String(ledger.candidateCommit ?? ''))) {
    const candRev = spawnSync('git', ['rev-parse', '--verify', `${ledger.candidateCommit}^{commit}`], {
      cwd,
      encoding: 'utf8'
    });
    if (candRev.status === 0) {
      const anc = spawnSync('git', ['merge-base', '--is-ancestor', ledger.candidateCommit, 'HEAD'], {
        cwd,
        encoding: 'utf8'
      });
      const srcDiff = spawnSync('git', ['diff', '--exit-code', ledger.candidateCommit, 'HEAD', '--', 'src'], {
        cwd,
        encoding: 'utf8'
      });
      if (anc.status !== 0 || srcDiff.status !== 0) {
        failureReasons.push({
          code: 'STABLE_CANDIDATE_COMMIT_MISMATCH',
          detail: `HEAD src/ state diverges from candidateCommit ${ledger.candidateCommit}`
        });
      }
    }
  }
}

export function runStableAcceptancePreflight(options = {}) {
  const {
    cwd = repoRoot,
    version,
    acceptanceLedgerPath = path.join(cwd, 'docs', 'acceptance', `v${version}-acceptance.json`),
    buildArtifactPath = defaultBuildArtifact,
    checkBuildArtifact = cwd === repoRoot
  } = options;

  const failureReasons = [];

  if (checkBuildArtifact && !existsSync(buildArtifactPath)) {
    failureReasons.push({
      code: 'MISSING_BUILD_ARTIFACT',
      detail: `Compiled evaluator artifact not found at ${buildArtifactPath}; run "npm run build" first without modifying repository gates`
    });
  }

  if (!existsSync(acceptanceLedgerPath)) {
    failureReasons.push({
      code: 'STABLE_ACCEPTANCE_LEDGER_MISSING',
      detail: `Stable acceptance ledger not found at ${acceptanceLedgerPath}`
    });
    return {
      eligible: false,
      verdict: 'RELEASE BLOCKED — NO-GO',
      exitCode: 1,
      signal: null,
      failureReasons,
      failingCriteria: [],
      passingCriteria: [],
      criteriaTotal: STABLE_GATE_SPEC.length,
      reportSummary: null,
      stderrPreview: ''
    };
  }

  let ledger;
  try {
    ledger = JSON.parse(readFileSync(acceptanceLedgerPath, 'utf8'));
  } catch (error) {
    failureReasons.push({
      code: 'STABLE_ACCEPTANCE_LEDGER_MALFORMED',
      detail: `Invalid JSON in stable acceptance ledger: ${error instanceof Error ? error.message : String(error)}`
    });
    return {
      eligible: false,
      verdict: 'RELEASE BLOCKED — NO-GO',
      exitCode: 1,
      signal: null,
      failureReasons,
      failingCriteria: [],
      passingCriteria: [],
      criteriaTotal: STABLE_GATE_SPEC.length,
      reportSummary: null,
      stderrPreview: ''
    };
  }

  if (!isPlainObject(ledger) || ledger.profile !== 'HyperSABMemory Stable Release' || ledger.releaseChannel !== 'latest') {
    failureReasons.push({
      code: 'STABLE_ACCEPTANCE_INVALID_PROFILE',
      detail: 'Stable acceptance ledger must declare profile="HyperSABMemory Stable Release" and releaseChannel="latest"'
    });
  }

  if (ledger?.targetVersion !== version) {
    failureReasons.push({
      code: 'STABLE_ACCEPTANCE_VERSION_MISMATCH',
      detail: `Ledger targetVersion=${String(ledger?.targetVersion)} does not match package version=${String(version)}`
    });
  }

  const isV2 = ledger?.schemaVersion === 2;
  const activeSpec = isV2 ? STABLE_V2_GATE_SPEC : STABLE_GATE_SPEC;

  if (!COMMIT_SHA_RE.test(String(ledger?.candidateCommit ?? ''))) {
    failureReasons.push({
      code: 'STABLE_ACCEPTANCE_CI_INCOMPLETE',
      detail: 'Stable acceptance ledger must record a 40-char candidateCommit'
    });
  } else if (!isV2) {
    if (
      ledger?.ciJobsPassed !== 9 ||
      ledger?.ciJobsTotal !== 9 ||
      typeof ledger?.ciRunUrl !== 'string' ||
      !ledger.ciRunUrl.startsWith('https://')
    ) {
      failureReasons.push({
        code: 'STABLE_ACCEPTANCE_CI_INCOMPLETE',
        detail: 'Stable acceptance ledger must record a 40-char candidateCommit, https:// ciRunUrl, and 9/9 CI jobs passed'
      });
    }
  }

  if (!SHA256_RE.test(String(ledger?.tarballSha256 ?? '')) || !SHA512_INTEGRITY_RE.test(String(ledger?.tarballIntegrity ?? ''))) {
    failureReasons.push({
      code: 'STABLE_ACCEPTANCE_ARTIFACT_UNBOUND',
      detail: 'Stable acceptance ledger must bind exact 64-char tarballSha256 and sha512 tarballIntegrity'
    });
  }

  if (ledger?.schemaVersion >= 3 && (!SHA256_RE.test(String(ledger?.contentManifestSha256 ?? '')) || ledger?.contentManifestVersion !== TARBALL_MANIFEST_VERSION)) {
    failureReasons.push({
      code: 'STABLE_CONTENT_MANIFEST_REQUIRED',
      detail: `New schemaVersion >= 3 ledgers must bind contentManifestSha256 and contentManifestVersion=${TARBALL_MANIFEST_VERSION} alongside raw tarball digests`
    });
  } else if (ledger?.contentManifestSha256 !== undefined && !SHA256_RE.test(String(ledger.contentManifestSha256))) {
    failureReasons.push({
      code: 'STABLE_CONTENT_MANIFEST_INVALID',
      detail: 'contentManifestSha256 must be a 64-char lowercase hex SHA-256 digest when provided'
    });
  }

  const liveSrc = computeSrcFileHashes(cwd);
  if (!liveSrc.sha256 || ledger?.srcTreeSha256 !== liveSrc.sha256 || ledger?.srcFileCount !== liveSrc.fileCount) {
    failureReasons.push({
      code: 'SRC_TREE_HASH_MISMATCH',
      detail: `Live src/ hash (${liveSrc.sha256}, ${liveSrc.fileCount} files) does not match evaluated ledger (${String(ledger?.srcTreeSha256)}, ${String(ledger?.srcFileCount)} files)`
    });
  }

  if (isV2) {
    validatePreviewBaselineSection({ cwd, ledger, failureReasons });
  } else {
    validateHistoricalBaselineSection({ cwd, ledger, liveSrc, failureReasons });
  }

  const verificationSubject = isPlainObject(ledger?.stableCandidateVerification) ? ledger.stableCandidateVerification : {};
  const { failingCriteria, passingCriteria } = evaluateSpec(verificationSubject, activeSpec);
  if (failingCriteria.length > 0) {
    failureReasons.push({
      code: 'STABLE_GATES_FAILED',
      detail: `${failingCriteria.length} stable release acceptance criterion/criteria unmet`
    });
  }

  const eligible = failureReasons.length === 0 && failingCriteria.length === 0;
  return {
    eligible,
    verdict: eligible ? 'RELEASE ELIGIBLE — PREFLIGHT PASSED (STABLE)' : 'RELEASE BLOCKED — NO-GO',
    exitCode: eligible ? 0 : 1,
    signal: null,
    failureReasons,
    failingCriteria,
    passingCriteria,
    criteriaTotal: activeSpec.length,
    reportSummary: {
      profile: ledger?.profile ?? null,
      releaseChannel: ledger?.releaseChannel ?? null,
      targetVersion: ledger?.targetVersion ?? null,
      candidateCommit: ledger?.candidateCommit ?? null,
      srcTreeSha256: liveSrc.sha256,
      tarballSha256: ledger?.tarballSha256 ?? null,
      contentManifestSha256: ledger?.contentManifestSha256 ?? null,
      stableCandidateVerification: ledger?.stableCandidateVerification ?? null
    },
    stderrPreview: ''
  };
}

export function extractGateEvaluations(report) {
  return evaluateSpec(report, FROZEN_GATE_SPEC);
}

/**
 * Fail-closed inspection of an evaluator execution result.
 * Does not rely on process exit code alone and rejects missing, malformed,
 * timed-out, signal-terminated, or internally inconsistent outputs.
 */
export function inspectEvaluatorOutput(execution) {
  const {
    status = null,
    signal = null,
    stdout = '',
    stderr = '',
    error = undefined
  } = execution ?? {};

  const failureReasons = [];

  if (error) {
    const code = error.code === 'ETIMEDOUT' ? 'EVALUATOR_TIMEOUT' : 'EVALUATOR_SPAWN_ERROR';
    failureReasons.push({
      code,
      detail: error.message || String(error)
    });
  }

  if (signal) {
    failureReasons.push({
      code: 'EVALUATOR_SIGNAL',
      detail: `Evaluator terminated unexpectedly by signal ${signal}`
    });
  }

  const trimmed = typeof stdout === 'string' ? stdout.trim() : '';
  if (!trimmed) {
    failureReasons.push({
      code: 'EVALUATOR_EMPTY_OUTPUT',
      detail: 'Evaluator produced no structured JSON output on stdout'
    });
    return {
      eligible: false,
      verdict: 'RELEASE BLOCKED — NO-GO',
      exitCode: status,
      signal,
      failureReasons,
      failingCriteria: [],
      passingCriteria: [],
      reportSummary: null,
      stderrPreview: typeof stderr === 'string' ? stderr.trim().slice(0, 400) : ''
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (parseError) {
    failureReasons.push({
      code: 'EVALUATOR_MALFORMED_OUTPUT',
      detail: `Evaluator stdout is not valid JSON: ${parseError instanceof Error ? parseError.message : String(parseError)}`
    });
    return {
      eligible: false,
      verdict: 'RELEASE BLOCKED — NO-GO',
      exitCode: status,
      signal,
      failureReasons,
      failingCriteria: [],
      passingCriteria: [],
      reportSummary: null,
      stderrPreview: typeof stderr === 'string' ? stderr.trim().slice(0, 400) : ''
    };
  }

  if (!isPlainObject(parsed) || typeof parsed.passed !== 'boolean') {
    failureReasons.push({
      code: 'EVALUATOR_INVALID_SCHEMA',
      detail: 'Evaluator output must be a JSON object with a boolean `passed` field'
    });
    return {
      eligible: false,
      verdict: 'RELEASE BLOCKED — NO-GO',
      exitCode: status,
      signal,
      failureReasons,
      failingCriteria: [],
      passingCriteria: [],
      reportSummary: null,
      stderrPreview: typeof stderr === 'string' ? stderr.trim().slice(0, 400) : ''
    };
  }

  const { failingCriteria, passingCriteria } = extractGateEvaluations(parsed);

  if (status !== 0) {
    failureReasons.push({
      code: 'EVALUATOR_NONZERO_EXIT',
      detail: `Evaluator exited with status ${status}`
    });
  }

  if (parsed.passed !== true) {
    failureReasons.push({
      code: 'RELEASE_GATES_FAILED',
      detail: `Evaluator reported passed=${String(parsed.passed)} (${failingCriteria.length} failing criterion/criteria)`
    });
  } else if (failingCriteria.length > 0) {
    failureReasons.push({
      code: 'EVALUATOR_CONTRACT_MISMATCH',
      detail: `Evaluator reported passed=true despite ${failingCriteria.length} unmet or missing frozen release criterion/criteria`
    });
  }

  const eligible =
    failureReasons.length === 0 &&
    status === 0 &&
    signal === null &&
    parsed.passed === true &&
    failingCriteria.length === 0;

  return {
    eligible,
    verdict: eligible ? 'RELEASE ELIGIBLE — PREFLIGHT PASSED' : 'RELEASE BLOCKED — NO-GO',
    exitCode: status,
    signal,
    failureReasons,
    failingCriteria,
    passingCriteria,
    reportSummary: summarizeReport(parsed),
    stderrPreview: typeof stderr === 'string' ? stderr.trim().slice(0, 400) : ''
  };
}

export function runReleasePreflight(options = {}) {
  const {
    cwd = repoRoot,
    evaluatorScript,
    buildArtifactPath = defaultBuildArtifact,
    checkBuildArtifact = (evaluatorScript ?? defaultEvaluatorScript) === defaultEvaluatorScript,
    timeoutMs = 120_000,
    nodePath = process.execPath,
    versionOverride,
    acceptanceLedgerPath,
    previewGates,
    previewGateRunner
  } = options;

  let pkgVersion = typeof versionOverride === 'string' ? versionOverride : '';
  if (!pkgVersion) {
    const pkgPath = path.join(cwd, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        pkgVersion = String(JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? '');
      } catch {
        pkgVersion = '';
      }
    }
  }

  if (evaluatorScript === undefined) {
    const channel = classifyReleaseVersion(pkgVersion);
    if (channel === 'preview') {
      return runPreviewPreflight({
        cwd,
        version: pkgVersion,
        gates: previewGates,
        gateRunner: previewGateRunner,
        checkBuildArtifact: options.checkBuildArtifact ?? previewGateRunner === undefined,
        timeoutMs: options.timeoutMs ?? 900_000,
        nodePath
      });
    }
    if (channel === 'stable') {
      return runStableAcceptancePreflight({
        cwd,
        version: pkgVersion,
        acceptanceLedgerPath: acceptanceLedgerPath ?? path.join(cwd, 'docs', 'acceptance', `v${pkgVersion}-acceptance.json`),
        buildArtifactPath,
        checkBuildArtifact
      });
    }
    return {
      eligible: false,
      verdict: 'RELEASE BLOCKED — NO-GO',
      exitCode: 1,
      signal: null,
      failureReasons: [
        {
          code: 'UNSUPPORTED_RELEASE_VERSION',
          detail: `Unsupported release version ${JSON.stringify(pkgVersion)}; only canonical X.Y.Z or X.Y.Z-preview.N versions are release-eligible`
        }
      ],
      failingCriteria: [],
      passingCriteria: [],
      reportSummary: null,
      stderrPreview: ''
    };
  }

  const effectiveEvaluatorScript = evaluatorScript ?? path.join(cwd, 'scripts', 'repository-task-eval.mjs');
  const effectiveBuildArtifact = options.buildArtifactPath ?? path.join(cwd, 'dist', 'eval', 'repositoryTaskEvaluation.js');

  if (!existsSync(effectiveEvaluatorScript)) {
    return {
      eligible: false,
      verdict: 'RELEASE BLOCKED — NO-GO',
      exitCode: null,
      signal: null,
      failureReasons: [
        {
          code: 'EVALUATOR_MISSING',
          detail: `Release evaluator script not found at ${effectiveEvaluatorScript}`
        }
      ],
      failingCriteria: [],
      passingCriteria: [],
      reportSummary: null,
      stderrPreview: ''
    };
  }

  if (checkBuildArtifact && !existsSync(effectiveBuildArtifact)) {
    return {
      eligible: false,
      verdict: 'RELEASE BLOCKED — NO-GO',
      exitCode: null,
      signal: null,
      failureReasons: [
        {
          code: 'MISSING_BUILD_ARTIFACT',
          detail: `Compiled evaluator artifact not found at ${effectiveBuildArtifact}; run "npm run build" first without modifying repository gates`
        }
      ],
      failingCriteria: [],
      passingCriteria: [],
      reportSummary: null,
      stderrPreview: ''
    };
  }

  const execution = spawnSync(nodePath, [effectiveEvaluatorScript], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024
  });

  return inspectEvaluatorOutput({
    status: execution.status,
    signal: execution.signal,
    stdout: execution.stdout,
    stderr: execution.stderr,
    error: execution.error
  });
}

function formatMetricValue(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : value.toFixed(4);
  }
  return String(value);
}

export function formatPreflightSummary(result) {
  const lines = [
    `=== HyperSABMemory Release Preflight ===`,
    `Verdict: ${result.verdict}`,
    `Eligible for publication: ${result.eligible ? 'YES' : 'NO'}`,
    `Evaluator exit code: ${result.exitCode === null ? 'none' : result.exitCode}${result.signal ? ` (signal ${result.signal})` : ''}`
  ];

  if (result.failureReasons.length > 0) {
    lines.push('', 'Failure reasons:');
    for (const reason of result.failureReasons) {
      lines.push(`  - [${reason.code}] ${reason.detail}`);
    }
  }

  const totalCriteria = result.criteriaTotal ?? FROZEN_GATE_SPEC.length;

  if (result.failingCriteria.length > 0) {
    lines.push('', `Failing release criteria (${result.failingCriteria.length}/${totalCriteria}):`);
    for (const item of result.failingCriteria) {
      lines.push(`  - ${item.id} (${item.label}): observed ${formatMetricValue(item.observed)}, required ${item.requirement}`);
    }
  }

  if (result.passingCriteria.length > 0) {
    lines.push('', `Passing release criteria (${result.passingCriteria.length}/${totalCriteria}):`);
    for (const item of result.passingCriteria) {
      lines.push(`  - ${item.id}: ${formatMetricValue(item.observed)} (required ${item.requirement})`);
    }
  }

  if (result.stderrPreview) {
    lines.push('', `Evaluator stderr preview: ${result.stderrPreview}`);
  }

  return lines.join('\n');
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const asJson = process.argv.includes('--json');
  const result = runReleasePreflight();
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatPreflightSummary(result)}\n`);
  }
  if (!result.eligible) {
    process.exitCode = 1;
  }
}
