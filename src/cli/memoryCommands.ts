import * as path from 'path';
import { Command } from 'commander';
import picocolors from 'picocolors';
import { inspectFileLock, recoverStaleFileLock } from '../memory/fileLock.js';
import { captureTaskSources } from '../harness/taskSources.js';
import { MemoryStoreIntegrityError, type MemoryEvidenceRef } from '../memory/sqliteStore.js';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';
import { HybridSearchEngine } from '../memory/hybridSearch.js';
import { getStorageStatus } from '../memory/storageBackend.js';
import { migrateFts5ToJson, migrateJsonToFts5 } from '../memory/storageMigration.js';

function formatCliMemoryError(err: unknown): string {
  const code = err instanceof MemoryStoreIntegrityError ? ` [${err.code}]` : '';
  const msg = err instanceof Error ? err.message : String(err);
  return `✖ Operation failed${code}: ${msg}`;
}

function collectArtifacts(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

function captureCliEvidence(workspaceDir: string, artifacts: string[]): MemoryEvidenceRef[] {
  if (!artifacts.length) {
    throw new Error('--pin-evidence requires at least one --artifact <path>.');
  }
  const capturedAt = new Date().toISOString();
  return captureTaskSources(workspaceDir, artifacts).map((src) => ({
    path: src.path,
    sha256: src.sha256,
    capturedAt,
    sourceKind: 'workspace_capture'
  }));
}

export function registerMemoryCommands(program: Command): void {
  program
    .command('remember')
    .description('Save a memory fact from the terminal (CLI: <content> -c <category>; JS API: remember(category, content))')
    .argument('<content>', 'Fact or decision to remember')
    .option('-c, --category <category>', 'architecture | decision | bug | symbol | general', 'general')
    .option('-t, --tag <tags...>', 'Searchable tags (repeatable)')
    .option('--tags <csv>', 'Comma-separated searchable tags (alias for --tag)')
    .option('--intent <text>', 'Why the work/decision happened')
    .option('--artifact <path>', 'File/module involved (repeatable)', collectArtifacts, [])
    .option('--pin-evidence', 'Capture SHA-256 byte hashes for each --artifact (e.g. code and policy docs) onto immutable memory evidence', false)
    .option('--supersede <ids...>', 'Explicit prior active memory ID(s) replaced by this memory')
    .option('--reason <text>', 'Reason recorded in invalidation history for replaced IDs')
    .option('--fixes <text>', 'What broke and how it was fixed')
    .option('--next <text>', 'What remains open')
    .action((content: string, options: {
      category: string;
      tag?: string[];
      tags?: string;
      intent?: string;
      artifact?: string[];
      pinEvidence?: boolean;
      supersede?: string[];
      reason?: string;
      fixes?: string;
      next?: string;
    }) => {
      try {
        const ws = process.cwd();
        const engine = new TemporalMemoryEngine(ws);
        const evidence = options.pinEvidence ? captureCliEvidence(ws, options.artifact ?? []) : undefined;
        const supersedesIds = options.supersede?.flatMap((id) => id.split(',')).map((id) => id.trim()).filter(Boolean);
        const mergedTags = [
          ...(options.tag ?? []),
          ...(options.tags ? options.tags.split(',').map((t) => t.trim()).filter(Boolean) : [])
        ];
        const record = engine.remember(
          options.category as 'architecture' | 'decision' | 'bug' | 'symbol' | 'general',
          content,
          mergedTags,
          {
            intent: options.intent,
            artifacts: options.artifact,
            ...(evidence ? { evidence } : {}),
            ...(supersedesIds?.length ? { supersedesIds } : {}),
            ...(options.reason ? { invalidationReason: options.reason } : {}),
            errorsAndFixes: options.fixes,
            nextSteps: options.next
          }
        );
        const supNote = record.supersedesIds?.length ? ` (supersedes: ${record.supersedesIds.join(', ')})` : '';
        console.log(picocolors.green(`✔ Saved memory [${record.id}]${supNote}: ${record.content}`));
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('supersede')
    .description('Explicitly replace one or more outdated decisions while preserving full invalidation history')
    .argument('<targetIds>', 'Outdated active memory ID (or comma-separated IDs)')
    .argument('<replacement>', 'Acknowledged replacement statement')
    .option('-c, --category <category>', 'architecture | decision | bug | symbol | general', 'decision')
    .option('--reason <text>', 'Why the older decision(s) were replaced')
    .option('--intent <text>', 'Rationale for the replacement')
    .option('--artifact <path>', 'File/module involved (repeatable)', collectArtifacts, [])
    .option('--pin-evidence', 'Capture SHA-256 byte hashes for each --artifact (e.g. code and policy docs) onto immutable memory evidence', false)
    .option('--fixes <text>', 'Rejected approach / remediation details')
    .option('--next <text>', 'What remains open')
    .action((targetIds: string, replacement: string, options: {
      category: string;
      reason?: string;
      intent?: string;
      artifact?: string[];
      pinEvidence?: boolean;
      fixes?: string;
      next?: string;
    }) => {
      try {
        const ws = process.cwd();
        const ids = targetIds.split(',').map((id) => id.trim()).filter(Boolean);
        const evidence = options.pinEvidence ? captureCliEvidence(ws, options.artifact ?? []) : undefined;
        const engine = new TemporalMemoryEngine(ws);
        const saved = engine.supersedeDecision(ids, {
          category: options.category as 'architecture' | 'decision' | 'bug' | 'symbol' | 'general',
          content: replacement,
          reason: options.reason,
          structured: {
            intent: options.intent,
            artifacts: options.artifact,
            ...(evidence ? { evidence } : {}),
            errorsAndFixes: options.fixes,
            nextSteps: options.next
          }
        });
        console.log(picocolors.green(`✔ Superseded [${ids.join(', ')}] -> [${saved.id}]: ${saved.content}`));
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('memory-history')
    .description('Inspect preserved invalidation history (superseded and forgotten records)')
    .argument('[id]', 'Optional memory ID to trace its replacement chain')
    .option('--json', 'Output JSON', false)
    .action((id: string | undefined, options: { json?: boolean }) => {
      try {
        const engine = new TemporalMemoryEngine(process.cwd());
        const entries = engine.getInvalidationHistory(id);
        if (options.json) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }
        if (entries.length === 0) {
          console.log(picocolors.yellow('ℹ No invalidated (superseded/forgotten) memory records found.'));
          return;
        }
        for (const entry of entries) {
          const next = entry.supersededBy ? ` -> replaced by [${entry.supersededBy}]` : '';
          const reason = entry.invalidationReason ? ` (${entry.invalidationReason})` : '';
          console.log(`  ${picocolors.gray(entry.record.id)} [${entry.status}]${next}${reason}: ${entry.record.content}`);
        }
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('list')
    .alias('recall')
    .description('List active memories (literal substring with --query; pass --rank for BM25 ranked search)')
    .option('-q, --query <query>', 'Match content, category or tags')
    .option('--rank', 'Use ranked BM25/FTS5 search instead of literal substring matching', false)
    .option('--bm25', 'Alias for --rank', false)
    .option('--include-archived', 'Include reversibly archived memories', false)
    .option('-l, --limit <count>', 'Max results', '10')
    .action((options: { query?: string; rank?: boolean; bm25?: boolean; includeArchived?: boolean; limit: string }) => {
      try {
        const ws = process.cwd();
        const engine = new TemporalMemoryEngine(ws);
        const limit = Math.min(Math.max(1, parseInt(options.limit, 10) || 10), 100);
        const useRanked = options.rank === true || options.bm25 === true;
        let records;
        if (options.query) {
          if (useRanked) {
            const hybrid = new HybridSearchEngine(ws, engine);
            records = hybrid.searchRecords(options.query, limit);
          } else if (options.includeArchived) {
            const q = options.query.toLowerCase();
            records = engine.getAll()
              .filter((r) => (r.status ?? 'active') === 'active' || r.status === 'archived')
              .filter((r) => r.content.toLowerCase().includes(q) || r.category.toLowerCase().includes(q) || r.tags?.some((t) => t.toLowerCase().includes(q)))
              .slice(0, limit);
          } else {
            records = engine.query(options.query, limit);
          }
        } else if (options.includeArchived) {
          records = engine.getAll()
            .filter((r) => (r.status ?? 'active') === 'active' || r.status === 'archived')
            .slice(0, limit);
        } else {
          records = engine.getActive().slice(0, limit);
        }
        if (records.length === 0) {
          console.log(picocolors.yellow('ℹ No matching memories.'));
          return;
        }
        for (const record of records) {
          const badge = record.status === 'archived' ? ' [archived]' : '';
          console.log(`  ${picocolors.gray(record.id)}  [${record.category}]${badge} ${record.content}`);
        }
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('archive')
    .description('Reversibly archive an active memory (no deletion; no age-based expiry)')
    .argument('<id>', 'Active memory record id')
    .option('--reason <text>', 'Optional archival reason')
    .action((id: string, options: { reason?: string }) => {
      try {
        const engine = new TemporalMemoryEngine(process.cwd());
        const archived = engine.archive(id, options.reason);
        if (archived) {
          console.log(picocolors.green(`✔ Archived memory [${archived.id}] (restore with \`unarchive ${archived.id}\`)`));
        } else {
          console.log(picocolors.red(`✖ No memory found for id ${id}`));
          process.exitCode = 1;
        }
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('unarchive')
    .description('Restore a reversibly archived memory back to active status')
    .argument('<id>', 'Archived memory record id')
    .action((id: string) => {
      try {
        const engine = new TemporalMemoryEngine(process.cwd());
        const restored = engine.unarchive(id);
        if (restored) {
          console.log(picocolors.green(`✔ Restored memory [${restored.id}] to active`));
        } else {
          console.log(picocolors.red(`✖ No memory found for id ${id}`));
          process.exitCode = 1;
        }
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('archive-list')
    .description('List reversibly archived memory records')
    .option('--json', 'Output JSON', false)
    .action((options: { json?: boolean }) => {
      try {
        const engine = new TemporalMemoryEngine(process.cwd());
        const records = engine.getArchived();
        if (options.json) {
          console.log(JSON.stringify(records, null, 2));
          return;
        }
        if (records.length === 0) {
          console.log(picocolors.yellow('ℹ No archived memories.'));
          return;
        }
        for (const r of records) {
          const reason = r.archivedReason ? ` (${r.archivedReason})` : '';
          console.log(`  ${picocolors.gray(r.id)}  [${r.category}]${reason} ${r.content}`);
        }
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('supersession-candidates')
    .description('Read-only advisory list of active memories sharing exact artifact path or category+intent')
    .option('--json', 'Output JSON', false)
    .action((options: { json?: boolean }) => {
      try {
        const engine = new TemporalMemoryEngine(process.cwd());
        const groups = engine.findSupersessionCandidates();
        if (options.json) {
          console.log(JSON.stringify(groups, null, 2));
          return;
        }
        if (groups.length === 0) {
          console.log(picocolors.yellow('ℹ No overlapping active memory groups found.'));
          return;
        }
        for (const g of groups) {
          console.log(picocolors.cyan(`  [${g.reason}] ${g.key} (${g.recordIds.length} active):`));
          for (const rec of g.records) {
            console.log(`    - ${picocolors.gray(rec.id)} (${rec.timestamp.slice(0, 10)}) ${rec.content}`);
          }
        }
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  const storageCmd = program
    .command('storage')
    .description('Inspect or explicitly migrate memory storage between JSON (default) and experimental SQLite FTS5');

  storageCmd
    .command('status')
    .description('Show active storage backend, marker ownership, and disk sizes')
    .option('--json', 'Output JSON', false)
    .action((options: { json?: boolean }) => {
      const memoryDir = path.join(process.cwd(), '.hypersabmemory');
      const status = getStorageStatus(memoryDir);
      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(`Active backend: ${status.activeBackend}${status.activeBackend === 'fts5' ? ' (experimental)' : ' (default)'} | Authority state: ${status.authorityState}`);
      console.log(`Marker: ${status.markerBackend ?? 'none'}${status.generation !== null ? ` (gen ${status.generation})` : ''}${status.markerCorrupt ? ' [CORRUPT]' : ''} | Env HYPERSABMEMORY_STORAGE: ${status.envRequested ?? 'unset'}`);
      console.log(`JSON: ${status.jsonPresent ? `${status.jsonBytes} B` : 'absent'} | SQLite FTS5: ${status.ftsPresent ? `${status.ftsBytes} B` : 'absent'}${status.walOrShmPresent ? ' (+WAL/SHM)' : ''}`);
      if (status.migrationInProgress) {
        console.log(picocolors.yellow(`⚠ Interrupted migration detected (${status.migrationDirection ?? 'unknown'}, phase: ${status.migrationPhase ?? 'corrupt'}) — re-run storage migrate to recover.`));
        process.exitCode = 1;
      } else if (status.mismatch) {
        console.log(picocolors.yellow('⚠ Storage backend mismatch detected — resolve explicitly before writing.'));
        process.exitCode = 1;
      }
    });

  storageCmd
    .command('migrate')
    .description('Explicitly migrate memory storage reversibly with verified backup and integrity check')
    .option('--to-fts5', 'Migrate JSON store to experimental SQLite FTS5 backend', false)
    .option('--to-json', 'Migrate SQLite FTS5 backend back to default JSON store', false)
    .option('--dry-run', 'Verify source and report counts without modifying files', false)
    .option('--json', 'Output JSON', false)
    .action((options: { toFts5?: boolean; toJson?: boolean; dryRun?: boolean; json?: boolean }) => {
      try {
        if (Boolean(options.toFts5) === Boolean(options.toJson)) {
          throw new Error('Specify exactly one of --to-fts5 or --to-json.');
        }
        const report = options.toFts5
          ? migrateJsonToFts5(process.cwd(), { dryRun: options.dryRun === true })
          : migrateFts5ToJson(process.cwd(), { dryRun: options.dryRun === true });
        if (options.json) {
          console.log(JSON.stringify(report, null, 2));
          return;
        }
        const verb = report.dryRun
          ? 'Dry-run verified'
          : report.recoveredInterrupted
            ? 'Recovered interrupted'
            : report.alreadyMigrated
              ? 'Already migrated'
              : 'Migrated';
        console.log(
          picocolors.green(
            `✔ ${verb} ${report.direction}: ${report.totalRecords} total (${report.activeRecords} active, ${report.archivedRecords} archived, ${report.supersededRecords} superseded, ${report.forgottenRecords} forgotten, ${report.tombstonesVerified} tombstones).`
          )
        );
        if (report.backupPath) console.log(picocolors.gray(`  Backup: ${report.backupPath}`));
        if (!report.dryRun && report.direction === 'json-to-fts5') {
          console.log(picocolors.cyan('  Use HYPERSABMEMORY_STORAGE=fts5 when running CLI/MCP against this workspace.'));
        }
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('forget')
    .description('Invalidate a memory by id (it drops out of the Context Block)')
    .argument('<id>', 'Memory record id')
    .action((id: string) => {
      try {
        const engine = new TemporalMemoryEngine(process.cwd());
        const forgotten = engine.forget(id);
        if (forgotten) {
          console.log(picocolors.green(`✔ Forgot memory [${forgotten.id}]`));
        } else {
          console.log(picocolors.red(`✖ No memory found for id ${id}`));
          process.exitCode = 1;
        }
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('recover-lock')
    .description(
      'Safely remove a stale memory store lock sentinel after stopping all writers and readers (preserves memory_store.json, .tombstones.ndjson, and .pending.json)'
    )
    .option('--all-writers-and-readers-stopped', 'Confirm all writers, readers, CLI processes, and MCP servers are stopped', false)
    .option('--expected-pid <pid>', 'Optional safety pin: refuse recovery unless lock sentinel PID matches')
    .option('--expected-token <token>', 'Optional safety pin: refuse recovery unless lock sentinel token matches')
    .option('--allow-corrupt', 'Explicitly allow removing an unreadable/corrupt lock sentinel', false)
    .option('--inspect', 'Inspect current lock sentinel status without modifying anything', false)
    .action((options: {
      allWritersAndReadersStopped?: boolean;
      expectedPid?: string;
      expectedToken?: string;
      allowCorrupt?: boolean;
      inspect?: boolean;
    }) => {
      const lockPath = path.join(process.cwd(), '.hypersabmemory', 'memory_store.json.lock');
      try {
        if (options.inspect) {
          const info = inspectFileLock(lockPath);
          console.log(JSON.stringify({ lockPath, ...info }, null, 2));
          return;
        }
        if (options.allWritersAndReadersStopped !== true) {
          console.error(
            picocolors.red(
              '✖ Refusing stale-lock recovery: stop all HyperSABMemory writers, readers, CLI processes, and MCP servers, then pass --all-writers-and-readers-stopped. Do not delete memory_store.json, .tombstones.ndjson, or .pending.json.'
            )
          );
          process.exitCode = 1;
          return;
        }
        const expectedPid =
          options.expectedPid !== undefined ? Number.parseInt(options.expectedPid, 10) : undefined;
        if (options.expectedPid !== undefined && (!Number.isInteger(expectedPid) || (expectedPid ?? 0) <= 0)) {
          console.error(picocolors.red(`✖ Invalid --expected-pid value: "${options.expectedPid}"`));
          process.exitCode = 1;
          return;
        }
        const res = recoverStaleFileLock(lockPath, {
          allWritersStopped: true,
          ...(expectedPid !== undefined ? { expectedPid } : {}),
          ...(options.expectedToken !== undefined ? { expectedToken: options.expectedToken } : {}),
          ...(options.allowCorrupt === true ? { allowCorrupt: true } : {})
        });
        if (!res.recovered) {
          console.log(picocolors.yellow(`ℹ No stale lock found at ${lockPath} (status: ${res.status}).`));
          return;
        }
        console.log(
          picocolors.green(
            `✔ Recovered stale lock (${res.status}) at ${lockPath}. Preserved memory_store.json, .tombstones.ndjson, and any .pending.json transaction marker.`
          )
        );
      } catch (err) {
        console.error(picocolors.red(`✖ ${(err as Error).message}`));
        process.exitCode = 1;
      }
    });
}
