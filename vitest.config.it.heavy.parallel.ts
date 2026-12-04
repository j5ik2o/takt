import { availableParallelism } from 'node:os';
import { relative } from 'node:path';
import { defineConfig } from 'vitest/config';
import type { Reporter } from 'vitest/reporters';
import { heavyItGuard } from './scripts/vitest-heavy-it-guard.js';
import {
  commonSrcTestConfig,
  heavyParallelItTestExcludes,
  heavyParallelItTestGlobs,
  parallelSrcRunnerConfig,
} from './vitest.config.shared.js';

const moduleProgress: Reporter = {
  onTestModuleQueued(module) {
    console.error(`[takt] Heavy IT queued ${relative(process.cwd(), module.moduleId)}`);
  },
};

export function resolveHeavyItMaxWorkers(cpuCount: number, isCi: boolean): number {
  return isCi || cpuCount <= 2 ? 1 : Math.min(4, Math.floor(cpuCount / 2));
}

export default defineConfig({
  plugins: [heavyItGuard],
  test: {
    ...commonSrcTestConfig,
    ...parallelSrcRunnerConfig,
    ...(process.platform === 'win32' && process.env.CI
      ? { reporters: ['default', moduleProgress] }
      : {}),
    // CI keeps one worker per runner and scales out with job-level shards.
    // Locally use half the CPUs, capped at four to limit IO contention from
    // Git, child processes, and fsync-heavy stores.
    maxWorkers: resolveHeavyItMaxWorkers(availableParallelism(), Boolean(process.env.CI)),
    include: heavyParallelItTestGlobs,
    exclude: heavyParallelItTestExcludes,
  },
});
