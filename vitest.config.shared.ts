import type { TestUserConfig } from 'vitest/config';
import { createRequire } from 'node:module';
import {
  heavyParallelIntegrationTestFiles,
  lightIntegrationTestFiles,
  parallelIntegrationTestFiles,
  parallelIntegrationTestGlobs,
  serialGitTestFiles,
  serialWorkflowTestFiles,
} from './scripts/test-classification.mjs';
import { scaledMs } from './scripts/test-time-factor.mjs';
import { isolateUserDirectoriesForTestRun } from './scripts/test-user-isolation.mjs';

const require = createRequire(import.meta.url);
const { installChildIsolation } = require('./scripts/test-child-isolation.cjs') as typeof import('./scripts/test-child-isolation.cjs');

// Runs in the parent Vitest process before any worker exists, so threads,
// forks, and their child processes all inherit the temporary user directories
// and the guard that keeps them out of the real TAKT directories.
isolateUserDirectoriesForTestRun();
installChildIsolation();

export const srcTestInclude = [
  'src/__tests__/**/*.test.ts',
  'src/__tests__/**/*.test.tsx',
];

export const itTestGlobs = [
  ...parallelIntegrationTestGlobs,
  ...parallelIntegrationTestFiles,
];

export const lightItTestGlobs = [
  ...lightIntegrationTestFiles,
];

export const heavyParallelItTestGlobs = [
  ...parallelIntegrationTestGlobs,
  ...heavyParallelIntegrationTestFiles,
];

export const heavyParallelItTestExcludes = [
  ...lightIntegrationTestFiles,
  ...serialGitTestFiles,
  ...serialWorkflowTestFiles,
];

// These files create real repositories and mutate branches/commits. Keep them
// serial to avoid IO-heavy git operations competing inside the same pool.
export const itSerialGitTestGlobs = [
  ...serialGitTestFiles,
];

export const itSerialWorkflowLoaderTestGlobs = [
  ...serialWorkflowTestFiles,
];

export const itSerialTestGlobs = [
  ...itSerialGitTestGlobs,
  ...itSerialWorkflowLoaderTestGlobs,
];

export const unitTestExcludes = [...itTestGlobs, ...itSerialTestGlobs];

// Some workflow tests spawn processes and perform fsync-heavy persistence.
// Keep one sufficiently large ceiling for every platform and runner.
// TEST_TIME_FACTOR stretches every limit here on a loaded or slow machine.
const testTimeout = scaledMs(120_000);

const { installNotificationSilence } = require('./scripts/test-notification-silence.cjs') as typeof import('./scripts/test-notification-silence.cjs');
installNotificationSilence();

export const commonSrcTestConfig = {
  env: {
    // The isolated directory, not '': an empty value made getGlobalConfigDir()
    // fall back to homedir()/.takt at module load and in beforeAll/afterAll.
    TAKT_CONFIG_DIR: process.env.TAKT_CONFIG_DIR!,
    TAKT_NOTIFY_WEBHOOK: '',
  },
  // Local runs execute an adaptive unit-shard wave plus fork workers and
  // spawnSync-heavy tests on one machine. A worker whose event loop is starved
  // past 60s trips birpc's fixed RPC timeout and vitest surfaces it as an
  // unhandled error ("Timeout calling onTaskUpdate") even though every test
  // passed. Keep unhandled errors fatal when CI is set. The blocking
  // pull-request matrix keeps one shard per runner; the on-demand /ci comment
  // workflow is a documented single-runner exception and opts into one strict
  // wrapper re-measurement without changing Vitest's CI-fatal handling.
  dangerouslyIgnoreUnhandledErrors: !process.env.CI,
  environment: 'node',
  globals: false,
  reporters: ['dot'],
  setupFiles: ['scripts/test-child-isolation.cjs', 'scripts/test-notification-silence.cjs', 'scripts/test-real-git-config-watch.mjs', 'src/__tests__/test-setup.ts'],
  testTimeout,
  // Vitest's default, spelled out so that TEST_TIME_FACTOR reaches it.
  hookTimeout: scaledMs(10_000),
  teardownTimeout: scaledMs(5000),
  coverage: {
    provider: 'v8',
    reporter: ['text', 'json', 'html'],
    include: ['src/**/*.ts'],
    exclude: ['src/__tests__/**', 'src/**/*.d.ts'],
  },
} satisfies TestUserConfig;

export const parallelSrcRunnerConfig = {
  pool: 'forks',
  fileParallelism: true,
  maxWorkers: '50%',
} satisfies TestUserConfig;

export const serialSrcRunnerConfig = {
  testTimeout,
  passWithNoTests: true,
  pool: 'threads',
  maxWorkers: 1,
} satisfies TestUserConfig;
