/**
 * Child-process helper that terminates itself with SIGKILL at exact TaskLedger persistence boundaries.
 * Zero production test hooks or env flags are used; builtin fs and better-sqlite3 prototype are
 * instrumented strictly inside this disposable child process before loading dist/memory/taskLedger.js.
 */
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const [
  distEntry,
  workspaceDir,
  op,
  boundary,
  taskId,
  agentId,
  sessionId,
  leaseToken,
  expectedRevisionStr,
  leaseGenerationStr,
  summary
] = process.argv.slice(2);

const expectedRevision = Number(expectedRevisionStr);
const leaseGeneration = Number(leaseGenerationStr);

function canonical(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    try {
      return path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  }
}

const realWorkspaceDir = canonical(workspaceDir);
const tasksTmp = path.join(realWorkspaceDir, '.hypersabmemory', 'tasks.json.tmp');
const tasksFile = path.join(realWorkspaceDir, '.hypersabmemory', 'tasks.json');

function samePath(a, b) {
  if (typeof a !== 'string') return false;
  return canonical(a).toLowerCase() === canonical(b).toLowerCase();
}

function hardCrash() {
  // Emit a brief marker on stderr before self-SIGKILL so tests can confirm the exact boundary fired.
  fs.writeSync(2, `CRASH_BOUNDARY:${op}:${boundary}\n`);
  process.kill(process.pid, 'SIGKILL');
}

const origWriteFileSync = fs.writeFileSync;
const origRenameSync = fs.renameSync;
let renamed = false;

fs.writeFileSync = function patchedWriteFileSync(target, data, opts) {
  if (samePath(target, tasksTmp) && boundary === 'after_prepare_before_tmp') {
    hardCrash();
  }
  return origWriteFileSync.call(fs, target, data, opts);
};

fs.renameSync = function patchedRenameSync(from, to) {
  if (samePath(to, tasksFile)) {
    if (boundary === 'after_tmp_before_rename') {
      hardCrash();
    }
    const res = origRenameSync.call(fs, from, to);
    renamed = true;
    if (boundary === 'after_save_before_commit') {
      hardCrash();
    }
    return res;
  }
  return origRenameSync.call(fs, from, to);
};

syncBuiltinESMExports();

if (boundary === 'after_commit_before_journal_clear') {
  const probe = new Database(':memory:');
  const proto = Object.getPrototypeOf(probe);
  const origPrepare = proto.prepare;
  probe.close();
  proto.prepare = function patchedPrepare(sql) {
    const stmt = origPrepare.call(this, sql);
    if (renamed && typeof sql === 'string' && sql.includes('DELETE FROM task_journal WHERE tx_id = ?')) {
      const origRun = stmt.run.bind(stmt);
      stmt.run = function patchedRun(...args) {
        hardCrash();
        return origRun(...args);
      };
    }
    return stmt;
  };
}

const { TaskLedger } = await import(pathToFileURL(distEntry).href);
const ledger = new TaskLedger(workspaceDir);

if (op === 'acquire') {
  ledger.claimWithSession({
    taskId,
    agentId,
    action: 'acquire',
    sessionId,
    leaseToken,
    leaseMinutes: 10
  });
} else if (op === 'checkpoint') {
  ledger.checkpoint({
    taskId,
    agentId,
    sessionId,
    leaseToken,
    expectedRevision,
    leaseGeneration,
    summary
  });
} else if (op === 'release') {
  ledger.checkpointAndRelease({
    taskId,
    agentId,
    sessionId,
    leaseToken,
    expectedRevision,
    leaseGeneration,
    summary
  });
} else {
  throw new Error(`Unsupported op: ${op}`);
}

process.stdout.write('COMPLETED_NORMALLY\n');
