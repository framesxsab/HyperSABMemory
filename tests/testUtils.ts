import * as fs from 'fs';
import fsDefault from 'fs';
import { syncBuiltinESMExports } from 'node:module';
import { vi } from 'vitest';
import { sameCanonicalPath } from '../src/harness/gitWorktree.js';

export const TEST_DIR_RM_OPTIONS: fs.RmOptions = {
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 50
};

export function removeTestDirs(dirs: string[]): void {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, TEST_DIR_RM_OPTIONS);
}

export function matchesTargetFile(file: fs.PathOrFileDescriptor, targetPath: string): boolean {
  return typeof file === 'string' && sameCanonicalPath(file, targetPath);
}

export function spyWorkspaceFileReads(
  targetPath: string,
  onAfterRead?: (count: number) => void
): { getCount: () => number } {
  const origOpen = fsDefault.openSync;
  const origClose = fsDefault.closeSync;
  const origReadFile = fsDefault.readFileSync;
  const trackedFds = new Set<number>();
  let count = 0;

  vi.spyOn(fsDefault, 'openSync').mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    const fd = origOpen(file, flags as never, mode as never);
    if (typeof file === 'string' && matchesTargetFile(file, targetPath)) {
      trackedFds.add(fd);
    }
    return fd;
  }) as typeof fsDefault.openSync);

  vi.spyOn(fsDefault, 'closeSync').mockImplementation(((fd: number) => {
    origClose(fd);
    if (trackedFds.delete(fd)) {
      count++;
      onAfterRead?.(count);
    }
  }) as typeof fsDefault.closeSync);

  vi.spyOn(fsDefault, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
    const result = origReadFile(file, options as never);
    if (matchesTargetFile(file, targetPath)) {
      count++;
      onAfterRead?.(count);
    }
    return result;
  }) as typeof fsDefault.readFileSync);

  syncBuiltinESMExports();
  return { getCount: () => count };
}
