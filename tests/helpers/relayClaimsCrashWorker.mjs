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

if (mode === 'acquire-and-exit') {
  const res = store.acquire({
    scope: 'default',
    paths: [targetPath],
    owner,
    worktreeRoot,
    taskRevision: 1
  });
  process.stdout.write(JSON.stringify(res) + '\n');
  // Intentionally crash hard after commit without clean close to verify WAL durability!
  process.exit(arg8 === 'hard' ? 137 : 0);
} else if (mode === 'contend') {
  const iterations = Number.parseInt(arg8 ?? '15', 10);
  let acquired = 0;
  let conflicts = 0;
  let unavailable = 0;
  for (let i = 0; i < iterations; i++) {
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
      store.release('default', targetPath, owner, res.claims[0].generation);
    } else if (res.status === 'conflict') {
      conflicts += 1;
    } else {
      unavailable += 1;
    }
  }
  store.close();
  process.stdout.write(JSON.stringify({ acquired, conflicts, unavailable }) + '\n');
}
