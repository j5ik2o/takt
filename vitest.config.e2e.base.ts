import type { TestUserConfig } from 'vitest/config';
import { createRequire } from 'node:module';
import { scaledMs } from './scripts/test-time-factor.mjs';
import { isolateTaktConfigForAuthenticatedTestRun } from './scripts/test-user-isolation.mjs';

const require = createRequire(import.meta.url);
const { installChildIsolation } = require('./scripts/test-child-isolation.cjs') as typeof import('./scripts/test-child-isolation.cjs');

// Provider E2E reads credentials from the real HOME, so only the TAKT config
// directory moves; the guard keeps every worker and child out of <HOME>/.takt.
isolateTaktConfigForAuthenticatedTestRun();
installChildIsolation();

export const e2eBaseTestConfig: TestUserConfig = {
  environment: 'node',
  globals: false,
  testTimeout: scaledMs(240000),
  hookTimeout: scaledMs(60000),
  teardownTimeout: scaledMs(30000),
  forceExit: true,
  pool: 'threads',
  maxWorkers: 1,
  reporters: ['verbose', 'json'],
  setupFiles: ['scripts/test-child-isolation.cjs', 'scripts/test-real-git-config-watch.mjs'],
};
