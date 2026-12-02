/**
 * Real child-process fault-injection worker for persistence crash & race regressions.
 * Hooks built-in fs APIs via syncBuiltinESMExports() before importing compiled dist/ modules,
 * enabling deterministic SIGKILL termination at exact persistence boundaries.
 */

import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';

const [, , mode, dir, distStorePath, extraArg] = process.argv;

if (!mode || !dir || !distStorePath) {
  process.stderr.write('Usage: persistenceCrashWorker.mjs <mode> <dir> <distSqliteStorePath> [extraArg]\n');
  process.exit(2);
}

const mainPath = path.join(dir, 'memory_store.json');
const bakPath = `${mainPath}.bak`;
const journalPath = `${mainPath}.tombstones.ndjson`;
const pendingPath = `${mainPath}.pending.json`;
const raceLockPath = path.join(dir, 'race.lock');
const reachedMarker = path.join(dir, 'reached');
const ackMarker = path.join(dir, 'operation-acknowledged');
const resultFile = path.join(dir, 'result.json');

const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

function pauseForever(markerPath) {
  fs.writeFileSync(markerPath, 'reached', 'utf-8');
  Atomics.wait(waitBuffer, 0, 0);
}

function waitUntilFile(filePath) {
  while (!fs.existsSync(filePath)) {
    Atomics.wait(waitBuffer, 0, 0, 10);
  }
}

const realRename = fs.renameSync;
const realOpen = fs.openSync;
const realClose = fs.closeSync;
const realWrite = fs.writeSync;
const realFsync = fs.fsyncSync;
const realCopy = fs.copyFileSync;
const realRm = fs.rmSync;
const realUnlink = fs.unlinkSync;

let appendFd;
let journalFsynced = false;
let writeCalls = 0;
let totalBytesWritten = 0;
let unlinkAttempted = false;
let delayedPausedOnce = false;
let injectedShortOnce = false;
let injectedEintrOnce = false;

const epermError = (op) => Object.assign(new Error(`scope-local injected ${op} failure`), { code: 'EPERM' });
const eioError = (op) => Object.assign(new Error(`scope-local injected ${op} failure`), { code: 'EIO' });
const enospcError = () => Object.assign(new Error('scope-local injected ENOSPC write failure'), { code: 'ENOSPC' });
const eintrError = () => Object.assign(new Error('scope-local injected EINTR write interruption'), { code: 'EINTR' });

fs.openSync = (...args) => {
  if (mode === 'lock-racer-delayed' && args[0] === raceLockPath && args[1] === 'wx') {
    try {
      return realOpen(...args);
    } catch (err) {
      if (!delayedPausedOnce && err && err.code === 'EEXIST') {
        delayedPausedOnce = true;
        fs.writeFileSync(path.join(dir, 'a-seen-dead'), 'ready', 'utf-8');
        waitUntilFile(path.join(dir, 'release-a'));
      }
      throw err;
    }
  }
  const result = realOpen(...args);
  if (args[0] === journalPath && args[1] === 'a') {
    appendFd = result;
  }
  return result;
};

fs.closeSync = (...args) => {
  if (args[0] === appendFd) {
    appendFd = undefined;
  }
  return realClose(...args);
};

fs.renameSync = (...args) => {
  const [, target] = args;
  if ((mode === 'crash-replace-before-primary' || mode === 'crash-supersede-before-primary') && target === mainPath) {
    pauseForever(reachedMarker);
  }
  const result = realRename(...args);
  if ((mode === 'crash-replace-pending' || mode === 'crash-supersede-pending') && target === pendingPath) {
    pauseForever(reachedMarker);
  }
  if ((mode === 'crash-replace-after-primary' || mode === 'crash-supersede-after-primary') && target === mainPath) {
    pauseForever(reachedMarker);
  }
  return result;
};

fs.writeSync = (...args) => {
  const [fd, bufOrStr, offsetOrPos, length] = args;
  if (fd === appendFd && Buffer.isBuffer(bufOrStr)) {
    const offset = typeof offsetOrPos === 'number' ? offsetOrPos : 0;
    const remaining = typeof length === 'number' ? length : bufOrStr.length - offset;

    if (
      mode === 'forget-partial-kill' ||
      mode === 'crash-replace-partial-journal' ||
      mode === 'crash-supersede-partial-journal'
    ) {
      const sliceLen = Math.min(12, remaining);
      const written = realWrite(fd, bufOrStr, offset, sliceLen);
      pauseForever(reachedMarker);
      return written;
    }

    if (mode === 'forget-short-write-fail') {
      writeCalls++;
      if (!injectedShortOnce) {
        injectedShortOnce = true;
        const sliceLen = Math.min(12, remaining);
        const written = realWrite(fd, bufOrStr, offset, sliceLen);
        totalBytesWritten += written;
        return written;
      }
      return 0;
    }

    if (mode === 'forget-append-exception') {
      writeCalls++;
      if (!injectedShortOnce) {
        injectedShortOnce = true;
        const sliceLen = Math.min(12, remaining);
        const written = realWrite(fd, bufOrStr, offset, sliceLen);
        totalBytesWritten += written;
        return written;
      }
      throw enospcError();
    }

    if (mode === 'forget-short-write-resume-utf8') {
      writeCalls++;
      const strCharLength = bufOrStr.toString('utf-8').length;
      if (writeCalls === 1) {
        const sliceLen = Math.min(12, remaining);
        const written = realWrite(fd, bufOrStr, offset, sliceLen);
        totalBytesWritten += written;
        return written;
      }
      if (!injectedEintrOnce) {
        injectedEintrOnce = true;
        throw eintrError();
      }
      if (offset < strCharLength && strCharLength < bufOrStr.length) {
        const toCharLen = Math.min(strCharLength - offset, remaining);
        const written = realWrite(fd, bufOrStr, offset, toCharLen);
        totalBytesWritten += written;
        return written;
      }
      const written = realWrite(fd, bufOrStr, offset, remaining);
      totalBytesWritten += written;
      return written;
    }
  }
  return realWrite(...args);
};

fs.fsyncSync = (...args) => {
  const [fd] = args;
  if (fd === appendFd) {
    if (mode === 'crash-replace-before-journal-sync' || mode === 'crash-supersede-before-journal-sync') {
      pauseForever(reachedMarker);
    }
    if (mode === 'forget-fsync-fail') {
      throw eioError('fsync');
    }
    const result = realFsync(...args);
    journalFsynced = true;
    return result;
  }
  return realFsync(...args);
};

fs.copyFileSync = (...args) => {
  if (
    (mode === 'forget-short-write-fail' ||
      mode === 'forget-short-write-resume-utf8' ||
      mode === 'backup-failures-only') &&
    args[1] === bakPath
  ) {
    throw epermError('backup copy');
  }
  return realCopy(...args);
};

fs.rmSync = (...args) => {
  if (
    (mode === 'forget-short-write-fail' ||
      mode === 'forget-short-write-resume-utf8' ||
      mode === 'backup-failures-only') &&
    args[0] === bakPath
  ) {
    throw epermError('backup removal');
  }
  return realRm(...args);
};

fs.unlinkSync = (...args) => {
  const [target] = args;
  if ((mode === 'lock-racer' || mode === 'lock-racer-delayed') && target === raceLockPath) {
    unlinkAttempted = true;
  }
  if ((mode === 'crash-replace-before-marker-clear' || mode === 'crash-supersede-before-marker-clear') && target === pendingPath) {
    if (!journalFsynced) {
      throw new Error('Invariant violation: attempted to clear pending marker before journal fsyncSync');
    }
    pauseForever(reachedMarker);
  }
  return realUnlink(...args);
};

syncBuiltinESMExports();

const fileLockUrl = pathToFileURL(path.join(path.dirname(distStorePath), 'fileLock.js')).href;
const storeUrl = pathToFileURL(distStorePath).href;

if (mode === 'lock-holder') {
  const { withFileLock } = await import(fileLockUrl);
  withFileLock(raceLockPath, () => {
    fs.writeFileSync(path.join(dir, 'holder-inside'), String(process.pid), 'utf-8');
    waitUntilFile(path.join(dir, 'release-holder'));
  });
  process.exit(0);
}

if (mode === 'lock-racer' || mode === 'lock-racer-delayed') {
  const { acquireFileLock, releaseFileLock } = await import(fileLockUrl);
  const budgetMs = Number.parseInt(extraArg || '400', 10);
  try {
    const lease = acquireFileLock(raceLockPath, budgetMs);
    fs.writeFileSync(path.join(dir, 'racer-inside'), String(process.pid), 'utf-8');
    releaseFileLock(raceLockPath, lease);
    fs.writeFileSync(
      resultFile,
      JSON.stringify({ acquired: true, unlinkAttempted }, null, 2),
      'utf-8'
    );
  } catch (err) {
    fs.writeFileSync(
      resultFile,
      JSON.stringify(
        {
          acquired: false,
          unlinkAttempted,
          errorName: err?.name,
          reason: err?.reason,
          observedPid: err?.observedSentinel?.pid,
          message: err?.message
        },
        null,
        2
      ),
      'utf-8'
    );
  }
  process.exit(0);
}

const { SqliteStore } = await import(storeUrl);
const store = new SqliteStore(dir);

try {
  if (mode.startsWith('crash-replace-')) {
    store.setAndSupersede(
      { id: 'replacement', category: 'decision', content: 'Replacement' },
      (old) => old.id === 'old'
    );
  } else if (mode.startsWith('crash-supersede-')) {
    store.supersede('old', 'replacement');
  } else if (mode === 'backup-failures-only') {
    if (extraArg === 'supersede') {
      store.supersede('old', 'replacement');
    } else {
      store.forget(extraArg || 'old');
    }
  } else {
    store.forget(extraArg || 'old');
  }

  fs.writeFileSync(ackMarker, 'true', 'utf-8');
  fs.writeFileSync(
    resultFile,
    JSON.stringify({ acknowledged: true, writeCalls, totalBytesWritten, journalFsynced }, null, 2),
    'utf-8'
  );
} catch (err) {
  fs.writeFileSync(
    resultFile,
    JSON.stringify(
      {
        acknowledged: false,
        writeCalls,
        totalBytesWritten,
        journalFsynced,
        errorName: err?.name,
        errorCode: err?.code,
        outcome: err?.outcome,
        message: err?.message
      },
      null,
      2
    ),
    'utf-8'
  );
}

process.exit(0);
