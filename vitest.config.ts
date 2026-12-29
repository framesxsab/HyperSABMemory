import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, '**/.scratch-sprint2-package/**', 'scratch/**'],
    // Durable NTFS fsync + dual-SQLite TaskLedger writes can exceed Vitest's 5s default
    // under parallel workers on shared Windows CI runners without indicating a hang.
    testTimeout: 20_000
  }
});
