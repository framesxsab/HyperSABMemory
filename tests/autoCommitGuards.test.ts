import { describe, it, expect, vi } from 'vitest';

/**
 * Argv-level guard tests for AutoCommitEngine.
 * child_process.execFile is mocked here so we can assert the EXACT git argv
 * the engine issues (real-git functional tests live in autoCommit.test.ts).
 */

const { state } = vi.hoisted(() => ({
  state: {
    calls: [] as Array<{ file: string; args: string[] }>,
    handler: null as null | ((args: string[], cb: (err: unknown, out: { stdout: string; stderr: string }) => void) => boolean)
  }
}));

vi.mock('child_process', () => ({
  execFile: (
    file: string,
    args: string[],
    _opts: unknown,
    cb: (err: unknown, out: { stdout: string; stderr: string }) => void
  ) => {
    state.calls.push({ file, args: [...args] });
    if (state.handler && state.handler(args, cb)) return;
    let stdout = '';
    if (args[0] === 'status') stdout = ' M tracked.txt\n';
    else if (args.includes('--short')) stdout = 'abc1234\n';
    else if (args.includes('--git-dir')) stdout = '.git\n';
    else if (args.includes('--show-toplevel')) stdout = 'X:\\does-not-matter\n';
    cb(null, { stdout, stderr: '' });
  }
}));

vi.mock('../src/memory/fileLock.js', () => ({
  acquireFileLockAsync: vi.fn().mockResolvedValue(undefined),
  releaseFileLock: vi.fn()
}));

// eslint-disable-next-line import/first
import { AutoCommitEngine } from '../src/hooks/autoCommit.js';

describe('AutoCommitEngine — git argv guards', () => {
  it('B1: never runs `git config`; signs the commit via leading -c identity flags, keeps --author', async () => {
    state.handler = null;
    state.calls.length = 0;
    const engine = new AutoCommitEngine({ workspaceDir: 'X:\\does-not-matter' });
    const result = await engine.createCheckpoint();

    expect(result.status).toBe('committed');

    // Identity hijack must be gone: no repo-local `git config user.*` writes.
    expect(state.calls.some((c) => c.args[0] === 'config')).toBe(false);

    // Commit carries bot identity per-invocation via -c pairs (leading args).
    const commit = state.calls.find((c) => c.args.includes('commit'));
    expect(commit).toBeDefined();
    expect(commit!.args.slice(0, 4)).toEqual([
      '-c',
      'user.name=hypersabmemory-bot',
      '-c',
      'user.email=hypersabmemory@users.noreply.github.com'
    ]);

    // Existing --author flag stays untouched.
    expect(commit!.args.some((a) => a.startsWith('--author='))).toBe(true);
  });

  it('B2: staging never leaves .hypersabmemory changes in checkpoints (add -A, then tracked-store reset)', async () => {
    state.handler = null;
    state.calls.length = 0;
    const engine = new AutoCommitEngine({ workspaceDir: 'X:\\does-not-matter' });
    await engine.createCheckpoint();

    const add = state.calls.find((c) => c.args[0] === 'add');
    expect(add).toBeDefined();
    expect(add!.args).toEqual(['add', '-A']);

    // Legacy tracked stores are detected via ls-files and reset to HEAD so no
    // store change can enter the commit; untracked stores leave no trace at all.
    const inspect = state.calls.find((c) => c.args[0] === 'ls-files' && c.args.includes('.hypersabmemory'));
    expect(inspect).toBeDefined();

    const inspectIndex = state.calls.indexOf(inspect!);
    const commitIndex = state.calls.findIndex((c) => c.args.includes('commit'));
    expect(inspectIndex).toBeGreaterThan(state.calls.indexOf(add!));
    expect(inspectIndex).toBeLessThan(commitIndex);
  });

  it('B3: awaits all concurrent git child processes before returning after early rejection', async () => {
    const engine = new AutoCommitEngine({ workspaceDir: 'X:\\does-not-matter' });
    for (const [slowArg, invoke] of [
      ['--show-toplevel', () => engine.createCheckpoint().then((res) => expect(res.status).toBe('not-a-repo'))],
      ['--short', () => engine.getSnapshot().then((snap) => expect(snap.gitBranch).toBeUndefined())],
      ['--stat', () => engine.getDiffBetween('deadbeef').then((diff) => expect(diff).toBeNull())]
    ] as const) {
      let siblingSettled = false;
      state.handler = (args, cb) => {
        if (args.includes(slowArg)) {
          setTimeout(() => {
            siblingSettled = true;
            cb(new Error('late exit 128'), { stdout: '', stderr: '' });
          }, 40);
          return true;
        }
        cb(new Error('fast exit 128'), { stdout: '', stderr: '' });
        return true;
      };
      try {
        await invoke();
        expect(siblingSettled).toBe(true);
      } finally {
        state.handler = null;
      }
    }
  });
});
