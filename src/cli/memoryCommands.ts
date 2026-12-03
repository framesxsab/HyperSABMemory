import * as path from 'path';
import { Command } from 'commander';
import picocolors from 'picocolors';
import { inspectFileLock, recoverStaleFileLock } from '../memory/fileLock.js';
import { MemoryStoreIntegrityError } from '../memory/sqliteStore.js';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';

function formatCliMemoryError(err: unknown): string {
  const code = err instanceof MemoryStoreIntegrityError ? ` [${err.code}]` : '';
  const msg = err instanceof Error ? err.message : String(err);
  return `✖ Operation failed${code}: ${msg}`;
}

function collectArtifacts(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

export function registerMemoryCommands(program: Command): void {
  program
    .command('remember')
    .description('Save a memory fact from the terminal (same store the MCP tools use)')
    .argument('<content>', 'Fact or decision to remember')
    .option('-c, --category <category>', 'architecture | decision | bug | symbol | general', 'general')
    .option('-t, --tag <tags...>', 'Searchable tags')
    .option('--intent <text>', 'Why the work/decision happened')
    .option('--artifact <path>', 'File/module involved (repeatable)', collectArtifacts, [])
    .option('--fixes <text>', 'What broke and how it was fixed')
    .option('--next <text>', 'What remains open')
    .action((content: string, options: {
      category: string;
      tag?: string[];
      intent?: string;
      artifact?: string[];
      fixes?: string;
      next?: string;
    }) => {
      try {
        const engine = new TemporalMemoryEngine(process.cwd());
        const record = engine.remember(
          options.category as 'architecture' | 'decision' | 'bug' | 'symbol' | 'general',
          content,
          options.tag ?? [],
          {
            intent: options.intent,
            artifacts: options.artifact,
            errorsAndFixes: options.fixes,
            nextSteps: options.next
          }
        );
        console.log(picocolors.green(`✔ Saved memory [${record.id}]: ${record.content}`));
      } catch (err) {
        console.error(picocolors.red(formatCliMemoryError(err)));
        process.exitCode = 1;
      }
    });

  program
    .command('list')
    .alias('recall')
    .description('List active memories (ranked by hybrid BM25 search when --query is given)')
    .option('-q, --query <query>', 'Rank by this search term instead of listing all')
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
