import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    minWorkers: 1,
    maxWorkers: 2,
    testTimeout: 15_000,
  },
});
