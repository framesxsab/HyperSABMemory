import * as fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const [mode, modulePath, repoId, missionId, stateRoot, owner, worktreeRoot, targetPath, arg8] = process.argv.slice(2);
const mod = await import(pathToFileURL(modulePath).href);
const { RelayClaimsStore } = mod;

const store = new RelayClaimsStore({
  repoId,
  missionId,
  members: ['worker-a', 'worker-b', 'worker-c'],
  stateRootOverride: stateRoot
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (mode === 'pause-before-commit') {
  store.prewarm();
  process.stdout.write('READY_BEFORE_COMMIT\n');
  // Hold open indefinitely so the parent test can externally kill before any commit occurs.
  await wait(30_000);
} else if (mode === 'commit-and-pause') {
  store.prewarm();
  const res = store.acquire({
    scope: 'default',
    paths: [targetPath],
    owner,
    worktreeRoot,
    taskRevision: 1
  });
  // Signal parent right after WAL commit (before ack/close) so parent can externally kill!
  process.stdout.write(`COMMITTED:${res.status}\n`);
  await wait(30_000);
} else if (mode === 'commit-hold-ack') {
  store.prewarm();
  store.acquire({
    scope: 'default',
    paths: [targetPath],
    owner,
    worktreeRoot,
    taskRevision: 1
  });
  // Deliberately do NOT emit the JSON acknowledgement line before parent kills us!
  process.stdout.write('PRE_ACK\n');
  await wait(30_000);
} else if (mode === 'race-barrier') {
  // Wait on a shared start-barrier file so multiple child workers race simultaneously.
  const barrierFile = arg8;
  store.prewarm();
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(barrierFile) && Date.now() < deadline) {
    await wait(5);
  }
  const res = store.acquire({
    scope: 'default',
    paths: [targetPath],
    owner,
    worktreeRoot,
    taskRevision: 1,
    leaseMs: 30_000
  });
  store.close();
  process.stdout.write(`${JSON.stringify({ owner, status: res.status })}\n`);
} else if (mode === 'acquire-and-exit') {
  store.prewarm();
  const res = store.acquire({
    scope: 'default',
    paths: [targetPath],
    owner,
    worktreeRoot,
    taskRevision: 1
  });
  process.stdout.write(`${JSON.stringify(res)}\n`);
  process.exit(arg8 === 'hard' ? 137 : 0);
} else if (mode === 'contend') {
  store.prewarm();
  const iterations = Number.parseInt(arg8 ?? '15', 10);
  let acquired = 0;
  let conflicts = 0;
  let unavailable = 0;
  for (let i = 0; i < iterations; i += 1) {
    const res = store.acquire({
      scope: 'default',
      paths: [targetPath],
      owner,
      worktreeRoot,
      leaseMs: 120,
      taskRevision: i + 1
    });
    if (res.status === 'acquired') {
      acquired += 1;
      store.release('default', targetPath, owner, res.claims[0].generation, { worktreeRoot });
    } else if (res.status === 'conflict') {
      conflicts += 1;
    } else {
      unavailable += 1;
    }
  }
  store.close();
  process.stdout.write(`${JSON.stringify({ acquired, conflicts, unavailable })}\n`);
}
