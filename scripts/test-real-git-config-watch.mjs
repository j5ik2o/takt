import { fileURLToPath } from 'node:url';
import { afterAll, expect } from 'vitest';
import { watchRealGitIdentity } from './real-git-config-guard.mjs';

const watch = watchRealGitIdentity(fileURLToPath(new URL('..', import.meta.url)));

afterAll(() => {
  watch.check(expect.getState().testPath ?? 'this test file');
});
