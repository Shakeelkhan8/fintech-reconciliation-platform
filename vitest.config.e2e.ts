import { defineConfig } from 'vitest/config';

// Real Postgres + Redis via Testcontainers; no mocks on money paths.
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/e2e/**/*.e2e-spec.ts'],
    globalSetup: ['test/e2e/global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    env: { LOG_LEVEL: 'warn' }, // no access line per test request
  },
});
