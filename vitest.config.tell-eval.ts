import { defineConfig } from 'vitest/config';
import { createRequire } from 'node:module';
import { scaledMs } from './scripts/test-time-factor.mjs';
import { isolateTaktConfigForAuthenticatedTestRun } from './scripts/test-user-isolation.mjs';

const require = createRequire(import.meta.url);
const { installChildIsolation } = require('./scripts/test-child-isolation.cjs') as typeof import('./scripts/test-child-isolation.cjs');

// The eval reads provider credentials from the real HOME, so only the TAKT
// config directory moves; the guard keeps every worker and child out of <HOME>/.takt.
isolateTaktConfigForAuthenticatedTestRun();
installChildIsolation();

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['eval/scenarios/tell/**/*.test.ts'],
    reporters: ['verbose'],
    setupFiles: ['scripts/test-child-isolation.cjs'],
    testTimeout: scaledMs(300_000),
    // Vitest's default, spelled out so that TEST_TIME_FACTOR reaches it.
    hookTimeout: scaledMs(10_000),
    teardownTimeout: scaledMs(5_000),
  },
});
