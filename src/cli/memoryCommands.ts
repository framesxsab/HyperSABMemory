import * as path from 'path';
import { Command } from 'commander';
import picocolors from 'picocolors';
import { inspectFileLock, recoverStaleFileLock } from '../memory/fileLock.js';
import { captureTaskSources } from '../harness/taskSources.js';
import { MemoryStoreIntegrityError, type MemoryEvidenceRef } from '../memory/sqliteStore.js';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';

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
    .description('Save a memory fact from the terminal (same store the MCP tools use)')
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
    .description('List active memories (literal substring with --query)')
    .option('-q, --query <query>', 'Match content, category or tags')
    .option('-l, --limit <count>', 'Max results', '10')
    .action((options: { query?: string; limit: string }) => {
      try {
        const engine = new TemporalMemoryEngine(process.cwd());
        const limit = Math.min(Math.max(1, parseInt(options.limit, 10) || 10), 100);
        const records = options.query
          ? engine.query(options.query, limit)
          : engine.getActive().slice(0, limit);
        if (records.length === 0) {
          console.log(picocolors.yellow('ℹ No matching memories.'));
          return;
        }
        for (const record of records) {
          console.log(`  ${picocolors.gray(record.id)}  [${record.category}] ${record.content}`);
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
