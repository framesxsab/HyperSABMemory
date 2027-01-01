import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const srcRoot = path.join(repoRoot, 'src');

type AllowedClassification =
  | 'authoritative_storage'
  | 'diagnostics_recovery'
  | 'diagnostics_message_only'
  | 'test_fixture';

interface BoundaryViolation {
  file: string;
  rule: string;
  line: number;
  snippet: string;
}

/**
 * Explicit allowlist of production `src/` files permitted to mention memory store
 * persistence filenames, with their narrow permitted role.
 */
const ALLOWED_PERSISTENCE_FILES: Record<string, AllowedClassification> = {
  'src/memory/sqliteStore.ts': 'authoritative_storage',
  'src/memory/fileLock.ts': 'authoritative_storage',
  'src/memory/storageBackend.ts': 'authoritative_storage',
  'src/memory/storageMigration.ts': 'authoritative_storage',
  'src/cli/memoryCommands.ts': 'diagnostics_recovery',
  'src/cli/doctor.ts': 'diagnostics_message_only',
  'src/eval/repositoryBaseline.ts': 'test_fixture',
  'src/eval/repositoryTaskEvaluation.ts': 'test_fixture'
};

const PERSISTENCE_FILENAME_RE =
  /memory_store\.json(?:\.(?:bak|tmp|pending\.json|tombstones\.ndjson|lock))?|\.tombstones\.ndjson|\.pending\.json/;
const SAVE_STORE_CALL_RE = /\.\s*saveStore\s*\(/;
const DIRECT_FS_IO_RE =
  /\bfs\.(?:readFileSync|writeFileSync|appendFileSync|openSync|unlinkSync|rmSync|renameSync|copyFileSync|existsSync|statSync)\s*\(/;

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function scanFileForBoundaryViolations(relPosix: string, content: string): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];
  const classification = ALLOWED_PERSISTENCE_FILES[relPosix];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const isCommentLine =
      trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
    if (isCommentLine) continue;

    // Rule 1: Zero production callers of saveStore() anywhere in src/.
    if (SAVE_STORE_CALL_RE.test(line)) {
      violations.push({
        file: relPosix,
        rule: 'NO_PRODUCTION_SAVESTORE_CALL',
        line: i + 1,
        snippet: trimmed
      });
    }

    // Rule 2: No unauthorized file may reference memory persistence filenames.
    if (PERSISTENCE_FILENAME_RE.test(line)) {
      if (!classification) {
        violations.push({
          file: relPosix,
          rule: 'UNAUTHORIZED_PERSISTENCE_FILE_ACCESS',
          line: i + 1,
          snippet: trimmed
        });
        continue;
      }

      // Rule 3: Even within narrow diagnostic allowlist entries, forbid direct fs I/O on memory store files.
      if (classification === 'diagnostics_message_only' && (DIRECT_FS_IO_RE.test(line) || /\bpath\.join\s*\(/.test(line))) {
        violations.push({
          file: relPosix,
          rule: 'DIAGNOSTICS_MUST_NOT_TOUCH_STORE_FILES',
          line: i + 1,
          snippet: trimmed
        });
      }

      if (classification === 'diagnostics_recovery') {
        const isAllowedLockPath = /memory_store\.json\.lock/.test(line) && !DIRECT_FS_IO_RE.test(line);
        const isPureGuidanceMessage =
          !DIRECT_FS_IO_RE.test(line) &&
          !/\bpath\.join\s*\(/.test(line) &&
          /(?:preserves|Do not delete|Preserved)/.test(line);
        if (!isAllowedLockPath && !isPureGuidanceMessage) {
          violations.push({
            file: relPosix,
            rule: 'RECOVERY_CLI_MUST_ONLY_TARGET_LOCK_SENTINEL',
            line: i + 1,
            snippet: trimmed
          });
        }
      }
    }
  }

  return violations;
}

describe('HyperSABMemory — Authoritative Persistence Boundary Guard (R5)', () => {
  it('enforces that no unauthorized production source file accesses memory store persistence files or calls saveStore()', () => {
    const files = listSourceFiles(srcRoot);
    expect(files.length).toBeGreaterThan(20);

    const violations: BoundaryViolation[] = [];
    for (const absPath of files) {
      const relPosix = path.relative(repoRoot, absPath).split(path.sep).join('/');
      const content = fs.readFileSync(absPath, 'utf-8');
      violations.push(...scanFileForBoundaryViolations(relPosix, content));
    }

    expect(violations).toEqual([]);
  });

  it('verifies cliUtils.readStoreRecords routes through TemporalMemoryEngine rather than raw JSON reads', () => {
    const cliUtilsPath = path.join(srcRoot, 'cli', 'cliUtils.ts');
    const content = fs.readFileSync(cliUtilsPath, 'utf-8');
    expect(content).toContain('TemporalMemoryEngine.hasStoreArtifacts');
    expect(content).toContain('new TemporalMemoryEngine(workspaceDir).getAll()');
    expect(content).not.toMatch(/memory_store\.json/);
  });

  it('verifies allowlisted eval test fixtures are excluded from the published npm package files list', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8')) as {
      files?: string[];
    };
    const pkgFiles = pkg.files ?? [];
    for (const [relPath, classification] of Object.entries(ALLOWED_PERSISTENCE_FILES)) {
      if (classification !== 'test_fixture') continue;
      const base = path.basename(relPath, '.ts');
      expect(pkgFiles).toContain(`!dist/eval/${base}.*`);
    }
  });

  it('detects synthetic unauthorized bypasses (direct primary read, raw journal access, saveStore call, diagnostic fs read)', () => {
    const directRead = scanFileForBoundaryViolations(
      'src/cli/exampleBypass.ts',
      "const raw = fs.readFileSync(path.join(dir, '.hypersabmemory', 'memory_store.json'), 'utf-8');"
    );
    expect(directRead.map((v) => v.rule)).toContain('UNAUTHORIZED_PERSISTENCE_FILE_ACCESS');

    const journalBypass = scanFileForBoundaryViolations(
      'src/mcp/exampleBypass.ts',
      "if (fs.existsSync(path.join(dir, 'memory_store.json.tombstones.ndjson'))) return [];"
    );
    expect(journalBypass.map((v) => v.rule)).toContain('UNAUTHORIZED_PERSISTENCE_FILE_ACCESS');

    const saveStoreCall = scanFileForBoundaryViolations(
      'src/memory/temporalMemory.ts',
      'this.store.saveStore();'
    );
    expect(saveStoreCall.map((v) => v.rule)).toContain('NO_PRODUCTION_SAVESTORE_CALL');

    const doctorDirectRead = scanFileForBoundaryViolations(
      'src/cli/doctor.ts',
      "const p = path.join(cwd, '.hypersabmemory', 'memory_store.json');"
    );
    expect(doctorDirectRead.map((v) => v.rule)).toContain('DIAGNOSTICS_MUST_NOT_TOUCH_STORE_FILES');

    const recoveryStoreDelete = scanFileForBoundaryViolations(
      'src/cli/memoryCommands.ts',
      "fs.rmSync(path.join(dir, 'memory_store.json'));"
    );
    expect(recoveryStoreDelete.map((v) => v.rule)).toContain('RECOVERY_CLI_MUST_ONLY_TARGET_LOCK_SENTINEL');
  });
});
