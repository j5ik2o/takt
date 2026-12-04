import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { synchronizeRetryPrHead } from '../features/merge/retry-sync.js';
import { syncBranchWithRoot } from '../features/tasks/list/taskSyncAction.js';
import { syncPrCloneEffect } from '../infra/workflow/system/system-pr-code-effects.js';
import { resolvePrSyncSessionStore } from '../infra/workflow/system/system-pr-sync-worktree.js';
import { resolveConflictsWithAiEffect, syncWithRootEffect } from '../infra/workflow/system/system-sync-effects.js';
import type { SystemStepGitProvider } from '../core/workflow/system/system-step-services.js';
import { captureSyncConflictFiles } from '../infra/service/syncConflictFiles.js';
import { mergeBranch, tryMergeBranch } from '../features/tasks/list/taskBranchLifecycleActions.js';
import {
  acquireMergeLease,
  assertMergeCloneDisposable,
  assertMergePreservesBothParents,
  buildGitMergeArgs,
  captureMergeStart,
  detectSingleParentTreeCollapse,
  finalizeCleanMerge,
  finalizeMergeCommit,
  finishPublishedMerge,
  MergeFinalizeError,
  type MergeStart,
} from '../infra/task/git-merge-gate.js';

const GIT_LOCATION_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const;

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function expectIsolatedObjects(dir: string, env?: NodeJS.ProcessEnv): void {
  expect(git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], env))
    .toBe(join(dir, '.git', 'objects'));
  expect(git(dir, ['count-objects', '-v'], env)).not.toMatch(/^alternate:/mu);
}

function initRepo(dir: string): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
}

function setupDivergedConflictRepo(dir: string): { prHead: string; mainHead: string } {
  initRepo(dir);
  writeFileSync(join(dir, 'shared.txt'), 'base\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);

  git(dir, ['checkout', '-b', 'pr-branch']);
  writeFileSync(join(dir, 'shared.txt'), 'pr-version\n');
  writeFileSync(join(dir, 'pr-only.txt'), 'from-pr\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'pr changes']);
  const prHead = git(dir, ['rev-parse', 'HEAD']);

  git(dir, ['checkout', 'main']);
  writeFileSync(join(dir, 'shared.txt'), 'main-version\n');
  writeFileSync(join(dir, 'main-only.txt'), 'from-main\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'main changes']);
  const mainHead = git(dir, ['rev-parse', 'HEAD']);

  git(dir, ['checkout', 'pr-branch']);
  expect(() => git(dir, ['merge', '--ff', '--no-edit', 'main'])).toThrow();
  return { prHead, mainHead };
}

describe('git-merge-gate (#226 destructive tree collapse & #47 merge.ff)', () => {
  const tempDirs: string[] = [];
  const savedGitLocation = new Map<string, string>();

  beforeAll(() => {
    for (const key of GIT_LOCATION_KEYS) {
      const value = process.env[key];
      if (value !== undefined) savedGitLocation.set(key, value);
      delete process.env[key];
    }
  });

  afterAll(() => {
    for (const [key, value] of savedGitLocation) process.env[key] = value;
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates the object store used by merge fixtures', () => {
    const dir = makeDir('takt-merge-gate-objects-');
    initRepo(dir);
    expectIsolatedObjects(dir);
  });

  it('rejects 0c8c381-style collapse to second parent (main) in validateAndStage without mutating index', () => {
    const dir = makeDir('takt-merge-gate-0c8c381-');
    setupDivergedConflictRepo(dir);
    const conflictFiles = captureSyncConflictFiles(dir);
    const indexPath = git(dir, ['rev-parse', '--git-path', 'index']);
    const indexBefore = readFileSync(join(dir, indexPath));

    // Overwrite worktree to match MERGE_HEAD (main) identically: discard pr-only.txt and take main's shared.txt
    writeFileSync(join(dir, 'shared.txt'), 'main-version\n');
    rmSync(join(dir, 'pr-only.txt'));

    expect(() => conflictFiles.validateAndStage()).toThrow(/MERGE_HEAD|second_parent|parent/i);
    expect(readFileSync(join(dir, indexPath)).equals(indexBefore)).toBe(true);
  });

  it('rejects ab4c1d4-style collapse to first parent (PR) in validateAndStage without mutating index', () => {
    const dir = makeDir('takt-merge-gate-ab4c1d4-');
    setupDivergedConflictRepo(dir);
    const conflictFiles = captureSyncConflictFiles(dir);
    const indexPath = git(dir, ['rev-parse', '--git-path', 'index']);
    const indexBefore = readFileSync(join(dir, indexPath));

    // Overwrite worktree to match HEAD (PR) identically: discard main-only.txt and take PR's shared.txt
    writeFileSync(join(dir, 'shared.txt'), 'pr-version\n');
    rmSync(join(dir, 'main-only.txt'));

    expect(() => conflictFiles.validateAndStage()).toThrow(/HEAD|first_parent|parent/i);
    expect(readFileSync(join(dir, indexPath)).equals(indexBefore)).toBe(true);
  });

  it('accepts a real combined resolution and finalizes the merge commit', async () => {
    const dir = makeDir('takt-merge-gate-valid-');
    setupDivergedConflictRepo(dir);
    const conflictFiles = captureSyncConflictFiles(dir);

    writeFileSync(join(dir, 'shared.txt'), 'pr-version\nmain-version\n');

    expect(() => conflictFiles.validateAndStage()).not.toThrow();
    await finalizeMergeCommit(dir);
    expect(git(dir, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')).toHaveLength(3);
  });

  it('rejects a pre-staged single-parent collapse in finalizeMergeCommit (preserveConflictState resume path)', async () => {
    const dir = makeDir('takt-merge-gate-resume-');
    setupDivergedConflictRepo(dir);

    // Simulate an already-staged index whose tree equals MERGE_HEAD^{tree} (ls-files -u is empty)
    git(dir, ['read-tree', 'MERGE_HEAD']);
    expect(git(dir, ['ls-files', '-u'])).toBe('');
    await expect(finalizeMergeCommit(dir)).rejects.toThrow(/MERGE_HEAD|second_parent|parent/i);
  });

  it('rejects wholesale collapse when multiple files conflict even without exclusive files', () => {
    const dir = makeDir('takt-merge-gate-multi-conflict-');
    initRepo(dir);
    writeFileSync(join(dir, 'a.txt'), 'base-a\n');
    writeFileSync(join(dir, 'b.txt'), 'base-b\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);

    git(dir, ['checkout', '-b', 'pr-branch']);
    writeFileSync(join(dir, 'a.txt'), 'pr-a\n');
    writeFileSync(join(dir, 'b.txt'), 'pr-b\n');
    git(dir, ['commit', '-am', 'pr']);

    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'a.txt'), 'main-a\n');
    writeFileSync(join(dir, 'b.txt'), 'main-b\n');
    git(dir, ['commit', '-am', 'main']);

    git(dir, ['checkout', 'pr-branch']);
    expect(() => git(dir, ['merge', '--ff', '--no-edit', 'main'])).toThrow();
    const conflictFiles = captureSyncConflictFiles(dir);
    writeFileSync(join(dir, 'a.txt'), 'main-a\n');
    writeFileSync(join(dir, 'b.txt'), 'main-b\n');

    expect(() => conflictFiles.validateAndStage()).toThrow(/MERGE_HEAD|second_parent|parent/i);
  });

  it('does not false-positive on linear history or identical parent trees', () => {
    const dir = makeDir('takt-merge-gate-boundaries-');
    initRepo(dir);
    writeFileSync(join(dir, 'a.txt'), 'v1\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);
    const baseSha = git(dir, ['rev-parse', 'HEAD']);

    git(dir, ['checkout', '-b', 'feat']);
    writeFileSync(join(dir, 'b.txt'), 'same\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'feat']);
    const featSha = git(dir, ['rev-parse', 'HEAD']);
    const featTree = git(dir, ['rev-parse', `${featSha}^{tree}`]);

    // Linear ancestry: baseSha is ancestor of featSha
    expect(detectSingleParentTreeCollapse({
      cwd: dir, firstParent: baseSha, secondParent: featSha, resultTreeOid: featTree,
    })).toBeUndefined();

    // Diverged commits with identical trees
    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'b.txt'), 'same\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'identical on main']);
    const mainSha = git(dir, ['rev-parse', 'HEAD']);

    expect(detectSingleParentTreeCollapse({
      cwd: dir, firstParent: mainSha, secondParent: featSha, resultTreeOid: featTree,
    })).toBeUndefined();
    expect(() => assertMergePreservesBothParents({
      cwd: dir, firstParent: mainSha, secondParent: featSha, resultTreeOid: featTree,
    })).not.toThrow();
  });

  describe('changed-path counting ignores user diff settings', () => {
    function commitAll(dir: string, message: string): string {
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-m', message]);
      return git(dir, ['rev-parse', 'HEAD']);
    }

    function useMisleadingDiffConfig(dir: string): void {
      git(dir, ['config', 'diff.renames', 'true']);
      git(dir, ['config', 'diff.ignoreSubmodules', 'all']);
      git(dir, ['config', 'diff.relative', 'true']);
    }

    it('counts both the rename source and destination', () => {
      const dir = makeDir('takt-merge-gate-rename-');
      initRepo(dir);
      useMisleadingDiffConfig(dir);
      writeFileSync(join(dir, 'a.txt'), 'line 1\nline 2\nline 3\nline 4\n');
      commitAll(dir, 'base');
      git(dir, ['checkout', '-b', 'renamer']);
      git(dir, ['mv', 'a.txt', 'b.txt']);
      const renamer = commitAll(dir, 'rename a to b');
      git(dir, ['checkout', 'main']);
      writeFileSync(join(dir, 'b.txt'), 'unrelated\n');
      const adder = commitAll(dir, 'add b');

      expect(git(dir, ['diff', '--name-only', `${renamer}~1`, renamer])).toBe('b.txt');
      expect(detectSingleParentTreeCollapse({
        cwd: dir, firstParent: adder, secondParent: renamer,
        resultTreeOid: git(dir, ['rev-parse', `${adder}^{tree}`]),
      })?.collapsedTo).toBe('first_parent');
    });

    it('counts gitlink changes even when diff.ignoreSubmodules=all', () => {
      const dir = makeDir('takt-merge-gate-gitlink-');
      initRepo(dir);
      useMisleadingDiffConfig(dir);
      writeFileSync(join(dir, 'shared.txt'), 'base\n');
      const base = commitAll(dir, 'base');
      git(dir, ['checkout', '-b', 'with-gitlink']);
      writeFileSync(join(dir, 'shared.txt'), 'gitlink side\n');
      git(dir, ['add', 'shared.txt']);
      git(dir, ['update-index', '--add', '--cacheinfo', `160000,${base},lib`]);
      git(dir, ['commit', '-m', 'shared + gitlink']);
      const withGitlink = git(dir, ['rev-parse', 'HEAD']);
      git(dir, ['checkout', 'main']);
      writeFileSync(join(dir, 'shared.txt'), 'main side\n');
      const mainHead = commitAll(dir, 'shared only');

      expect(git(dir, ['diff', '--name-only', base, withGitlink])).toBe('shared.txt');
      expect(detectSingleParentTreeCollapse({
        cwd: dir, firstParent: mainHead, secondParent: withGitlink,
        resultTreeOid: git(dir, ['rev-parse', `${mainHead}^{tree}`]),
      })?.collapsedTo).toBe('first_parent');
    });

    it('compares the whole repository when run from a subdirectory with diff.relative=true', () => {
      const dir = makeDir('takt-merge-gate-relative-');
      initRepo(dir);
      useMisleadingDiffConfig(dir);
      mkdirSync(join(dir, 'sub'));
      writeFileSync(join(dir, 'sub', 'x.txt'), 'base\n');
      writeFileSync(join(dir, 'top.txt'), 'base\n');
      commitAll(dir, 'base');
      git(dir, ['checkout', '-b', 'wide']);
      writeFileSync(join(dir, 'sub', 'x.txt'), 'wide\n');
      writeFileSync(join(dir, 'top.txt'), 'wide\n');
      const wide = commitAll(dir, 'sub + top');
      git(dir, ['checkout', 'main']);
      writeFileSync(join(dir, 'sub', 'x.txt'), 'main\n');
      const mainHead = commitAll(dir, 'sub only');

      expect(detectSingleParentTreeCollapse({
        cwd: join(dir, 'sub'), firstParent: mainHead, secondParent: wide,
        resultTreeOid: git(dir, ['rev-parse', `${mainHead}^{tree}`]),
      })?.collapsedTo).toBe('first_parent');
    });

    it('still accepts a single mutually changed path under the same settings', () => {
      const dir = makeDir('takt-merge-gate-single-path-');
      initRepo(dir);
      useMisleadingDiffConfig(dir);
      writeFileSync(join(dir, 'shared.txt'), 'base\n');
      commitAll(dir, 'base');
      git(dir, ['checkout', '-b', 'side']);
      writeFileSync(join(dir, 'shared.txt'), 'side\n');
      const side = commitAll(dir, 'side edits shared');
      git(dir, ['checkout', 'main']);
      writeFileSync(join(dir, 'shared.txt'), 'main\n');
      writeFileSync(join(dir, 'main-only.txt'), 'main\n');
      const mainHead = commitAll(dir, 'main edits shared and adds a file');

      expect(() => assertMergePreservesBothParents({
        cwd: dir, firstParent: mainHead, secondParent: side,
        resultTreeOid: git(dir, ['rev-parse', `${mainHead}^{tree}`]),
      })).not.toThrow();
    });
  });

  it.each([false, true])('keeps an independent edit in a shared file with a content conflict=%s', (overlap) => {
    const dir = makeDir('takt-merge-gate-shared-file-');
    initRepo(dir);
    const file = join(dir, 'shared.txt');
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}\n`);
    const writeChanges = (edits: Partial<Record<number, string>>) =>
      writeFileSync(file, lines.map((line, index) => edits[index] ?? line).join(''));
    writeChanges({});
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);
    git(dir, ['checkout', '-b', 'side']);
    writeChanges({ 1: 'side top\n', ...(overlap ? { 10: 'side middle\n' } : {}) });
    git(dir, ['commit', '-am', 'side']);
    const side = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['checkout', 'main']);
    writeChanges({ 18: 'main bottom\n', ...(overlap ? { 10: 'main middle\n' } : {}) });
    git(dir, ['commit', '-am', 'main']);
    const main = git(dir, ['rev-parse', 'HEAD']);
    const check = { cwd: dir, firstParent: main, secondParent: side };
    for (const parent of [main, side]) {
      const resultTreeOid = git(dir, ['rev-parse', `${parent}^{tree}`]);
      expect(() => assertMergePreservesBothParents({ ...check, resultTreeOid })).toThrow(/Refusing destructive merge/u);
    }
    if (!overlap) {
      const resultTreeOid = git(dir, ['merge-tree', '--write-tree', main, side]);
      expect(() => assertMergePreservesBothParents({ ...check, resultTreeOid })).not.toThrow();
    }
  });

  it('builds explicit merge.ff flags for merge, squash, and abort specs', () => {
    expect(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: 'origin/main' }))
      .toEqual(['merge', '--ff', '--no-edit', 'origin/main']);
    expect(buildGitMergeArgs({ kind: 'merge', ffMode: 'no-ff', ref: 'abc123' }))
      .toEqual(['merge', '--no-ff', '--no-edit', 'abc123']);
    expect(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff-only', ref: 'FETCH_HEAD' }))
      .toEqual(['merge', '--ff-only', 'FETCH_HEAD']);
    expect(buildGitMergeArgs({ kind: 'squash', ref: 'takt/feat' }))
      .toEqual(['merge', '--ff', '--squash', 'takt/feat']);
    expect(buildGitMergeArgs({ kind: 'abort' })).toEqual(['merge', '--abort']);
  });

  it('merges and squash-merges diverged branches under merge.ff=only (#47 + --squash extension)', () => {
    const dir = makeDir('takt-merge-ff-only-');
    initRepo(dir);
    git(dir, ['config', 'merge.ff', 'only']);
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);

    git(dir, ['checkout', '-b', 'takt/feat-squash']);
    writeFileSync(join(dir, 's.txt'), 'squash\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'squash branch']);

    git(dir, ['checkout', 'main']);
    git(dir, ['checkout', '-b', 'takt/feat-merge']);
    writeFileSync(join(dir, 'm.txt'), 'merge\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'merge branch']);

    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'main.txt'), 'main\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'main diverged']);

    const squashTarget = {
      info: { branch: 'takt/feat-squash', commit: git(dir, ['rev-parse', 'takt/feat-squash']) },
      originalInstruction: 'test',
    };
    expect(tryMergeBranch(dir, squashTarget)).toBe(true);
    git(dir, ['reset', '--hard', 'HEAD']);
    git(dir, ['clean', '-fd']);

    const mergeTarget = {
      info: { branch: 'takt/feat-merge', commit: git(dir, ['rev-parse', 'takt/feat-merge']) },
      originalInstruction: 'test',
    };
    expect(mergeBranch(dir, mergeTarget)).toBe(true);
  });
});

describe('finalizeMergeCommit publishes only the checked tree (#341)', () => {
  const tempDirs: string[] = [];
  const savedEnv = new Map<string, string>();

  beforeAll(() => {
    for (const key of GIT_LOCATION_KEYS) {
      const value = process.env[key];
      if (value !== undefined) savedEnv.set(key, value);
      delete process.env[key];
    }
  });

  afterAll(() => {
    for (const [key, value] of savedEnv) process.env[key] = value;
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  /** Isolated from the user's global Git config, with fixed dates so equal commits get equal OIDs. */
  function gitEnv(home: string): NodeJS.ProcessEnv {
    // test-setup.ts injects core.hooksPath and commit.gpgSign=false through GIT_CONFIG_COUNT; drop them so
    // hooks and signing really run.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/u.test(key)));
    return {
      ...inherited,
      HOME: home,
      GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    };
  }

  it('isolates the object store used by finalize fixtures', () => {
    const dir = makeDir('takt-finalize-objects-');
    const env = gitEnv(dir);
    git(dir, ['init', '-q', '-b', 'main'], env);
    expectIsolatedObjects(dir, env);
  });

  interface Repo {
    readonly dir: string;
    readonly env: NodeJS.ProcessEnv;
    readonly run: (args: string[]) => string;
    readonly start: MergeStart;
  }

  /** A conflicted merge of main into pr-branch, resolved in the worktree but not yet staged. */
  function conflictedRepo(prefix: string, configure: (run: (args: string[]) => string, dir: string) => void = () => {}): Repo {
    const dir = makeDir(prefix);
    const home = makeDir(`${prefix}home-`);
    writeFileSync(join(home, 'gitconfig'), '');
    const env = gitEnv(home);
    const run = (args: string[]) => git(dir, args, env);
    run(['init', '-q', '-b', 'main']);
    configure(run, dir);
    writeFileSync(join(dir, 'shared.txt'), 'base\n');
    run(['add', '.']);
    run(['commit', '-q', '-m', 'base']);
    run(['checkout', '-q', '-b', 'pr-branch']);
    writeFileSync(join(dir, 'shared.txt'), 'pr\n');
    writeFileSync(join(dir, 'pr-only.txt'), 'pr\n');
    run(['add', '.']);
    run(['commit', '-q', '-m', 'pr changes']);
    run(['checkout', '-q', 'main']);
    writeFileSync(join(dir, 'shared.txt'), 'main\n');
    writeFileSync(join(dir, 'main-only.txt'), 'main\n');
    run(['add', '.']);
    run(['commit', '-q', '-m', 'main changes']);
    run(['checkout', '-q', 'pr-branch']);
    const start = captureMergeStart(dir, 'main', env);
    expect(() => run(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: 'main', noAutostash: true }))).toThrow();
    writeFileSync(join(dir, 'shared.txt'), 'pr\nmain\n');
    run(['add', 'shared.txt']);
    return { dir, env, run, start };
  }

  function installHook(dir: string, name: string, body: string): void {
    const hooks = join(dir, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }

  /** Harmless hooks that log their name, their arguments' base names, and the message they see. */
  function installLoggingHooks(dir: string): void {
    for (const name of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']) {
      installHook(dir, name, [
        `log="$(git rev-parse --git-dir)/hook.log"`,
        `printf '%s' "${name}" >> "$log"`,
        'for a in "$@"; do printf \' %s\' "$(basename "$a")" >> "$log"; done',
        'printf \'\\n\' >> "$log"',
        'if [ -n "$1" ] && [ -f "$1" ]; then sed \'s/^/  | /\' "$1" >> "$log"; fi',
      ].join('\n'));
    }
  }

  function hookLog(repo: Repo): string {
    try {
      return readFileSync(join(repo.dir, '.git', 'hook.log'), 'utf8');
    } catch {
      return '';
    }
  }

  it('leaves an already cancelled merge unpublished with no candidate', async () => {
    const repo = conflictedRepo('takt-finalize-cancelled-');
    const signal = AbortSignal.abort(new Error('cancel sync'));
    const options = { env: repo.env, start: repo.start, signal };
    await expect(Promise.resolve().then(() => finalizeMergeCommit(repo.dir, options)))
      .rejects.toMatchObject({ kind: 'abortable', cause: signal.reason });
    expect(repo.run(['rev-parse', 'HEAD'])).toBe(repo.start.head);
    expect(readdirSync(join(repo.dir, '.git', 'takt-merge-reentry'))).toEqual([]);
  });

  it('accepts the native merge tree after a multi-file cherry-pick', async () => {
    const repo = cleanRepo('takt-finalize-cherry-pick-', true);
    repo.run(['merge', '--no-commit', '--no-edit', 'clean-side']);
    await finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start });
    expect(repo.run(['rev-parse', 'HEAD^2'])).toBe(repo.start.mergeHead);
  });

  function cleanRepo(prefix: string, cherryPick = false): Repo {
    const dir = makeDir(prefix);
    const home = makeDir('takt-clean-home-');
    const env = gitEnv(home);
    const run = (args: string[]) => git(dir, args, env);
    run(['init', '-q', '-b', 'main']);
    run(['config', 'user.name', 'Test']);
    run(['config', 'user.email', 'test@example.com']);
    run(['commit', '--allow-empty', '-m', 'base']);
    run(['branch', 'pr-branch']);
    run(['checkout', '-b', 'clean-side']);
    writeFileSync(join(dir, 'one.txt'), 'one');
    writeFileSync(join(dir, 'two.txt'), 'two');
    run(['add', '.']);
    run(['commit', '-m', 'add two files']);
    run(['checkout', 'pr-branch']);
    writeFileSync(join(dir, 'three.txt'), 'three');
    run(['add', '.']);
    run(['commit', '-m', 'diverge']);
    if (cherryPick) {
      run(['cherry-pick', 'clean-side']);
      // Some Git versions leave AUTO_MERGE after cherry-pick, a separate state from the merge under test.
      run(['merge', '--quit']);
    }
    return { dir, env, run, start: captureMergeStart(dir, 'clean-side', env) };
  }

  it.each(['task', 'PR clone', 'system normal', 'system AI', 'retry'] as const)(
    'publishes a clean cherry-picked merge through %s sync with the native merge hooks',
    async (entry) => {
      const repo = cleanRepo('takt-clean-sync-', true);
      const remote = makeDir('takt-clean-remote-');
      const project = makeDir('takt-clean-project-');
      repo.run(['clone', '--bare', repo.dir, remote]);
      repo.run(['clone', '-b', 'clean-side', remote, project]);
      for (const name of ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', 'post-commit']) {
        installHook(repo.dir, name, `printf '%s\n' '${name}' >> hook.log`);
      }
      const push = vi.fn(async () => { throw new Error('unexpected push'); });
      const fetch = vi.fn(async (_remote: string, refspec: string) => { repo.run(['fetch', remote, refspec]); });
      const runtimeState = { cache: new Map<string, unknown>(), cleanupHandlers: new Set<() => void>() };
      const unexpected = () => { throw new Error('unexpected provider operation'); };
      const gitProvider = {
        checkCliStatus: () => ({ available: true }),
        fetchPrReviewComments: () => ({
          number: 1, title: 'Fixture', body: '', url: '', headRefName: 'pr-branch', baseRefName: 'clean-side',
          comments: [], reviews: [], files: [],
        }),
        fetchIssue: unexpected, createIssue: unexpected, closeIssue: unexpected, listOpenIssues: unexpected,
        listOpenPrs: unexpected, findExistingPr: unexpected, commentOnPr: unexpected, closePr: unexpected, mergePr: unexpected,
      } satisfies SystemStepGitProvider;
      const systemOptions = { projectCwd: project, cwd: repo.dir, task: 'sync', runtimeState, gitProvider, allowGitHooks: true };
      // Only expose the local fixture's Git configuration to the inherited-environment entrypoints.
      for (const key of Object.keys(process.env).filter((key) => /^GIT_CONFIG_(COUNT|KEY_|VALUE_)/u.test(key))) {
        vi.stubEnv(key, undefined);
      }
      vi.stubEnv('GIT_CONFIG_GLOBAL', repo.env.GIT_CONFIG_GLOBAL);
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      try {
        let head = 'HEAD';
        let headRepo = repo.dir;
        if (entry === 'task') {
          expect(await syncBranchWithRoot(project, {
            kind: 'completed', name: 'fixture', branch: 'pr-branch', createdAt: '', filePath: '',
            content: '', worktreePath: repo.dir,
          })).toBe(true);
          expect(git(remote, ['rev-parse', 'pr-branch'], repo.env)).toBe(repo.run(['rev-parse', 'HEAD']));
        } else if (entry === 'system normal' || entry === 'system AI') {
          resolvePrSyncSessionStore(runtimeState).set(1, { projectCwd: project, branch: 'pr-branch', worktreePath: repo.dir });
          // Capture the hook log outside the sync clone, which is disposed after a successful push.
          for (const name of ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', 'post-commit']) {
            installHook(repo.dir, name, `printf '%s\n' '${name}' >> '${join(project, 'hook.log')}'`);
          }
          const effect = entry === 'system normal' ? syncWithRootEffect : resolveConflictsWithAiEffect;
          expect(await effect(systemOptions, { pr: 1 })).toMatchObject({ success: true, failed: false, conflicted: false });
          head = 'pr-branch';
          headRepo = remote;
        } else if (entry === 'PR clone') {
          expect(await syncPrCloneEffect({
            ...systemOptions,
            prExecutionContext: { prNumber: 1, headBranch: 'pr-branch', baseBranch: 'clean-side',
              headSha: repo.start.head, headRepositoryUrl: remote, headRepositoryPushUrls: [remote] },
            prGitOperations: { fetch, push },
          }, { pr: 1 }, false)).toMatchObject({ success: true, failed: false, conflicted: false });
        } else {
          expect(await synchronizeRetryPrHead({
            projectCwd: project, cwd: repo.dir, headSha: repo.start.mergeHead, headRef: 'refs/heads/clean-side',
            knownRemoteHeadSha: repo.start.mergeHead, isFork: false, environment: repo.env, operations: { fetch, push },
          })).toBe(repo.run(['rev-parse', 'HEAD']));
        }
        expect(git(headRepo, ['rev-parse', `${head}^@`], repo.env).split('\n')).toEqual([repo.start.head, repo.start.mergeHead]);
        expect(git(headRepo, ['ls-tree', '--name-only', head], repo.env)).toContain('two.txt');
        expect(git(headRepo, ['ls-tree', '--name-only', head], repo.env)).toContain('three.txt');
        const logDir = entry.startsWith('system') ? project : repo.dir;
        expect(readFileSync(join(logDir, 'hook.log'), 'utf8')).toBe('pre-merge-commit\nprepare-commit-msg\ncommit-msg\npost-merge\n');
        expect(push).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(['whitespace', 'verbatim', 'strip', 'no-verify', 'signed'] as const)(
    'matches native merge hooks and commit bytes with %s', async (mode) => {
      const native = cleanRepo('takt-native-clean-');
      const gated = cleanRepo('takt-gated-clean-');
      for (const repo of [native, gated]) {
        if (mode !== 'no-verify' && mode !== 'signed') repo.run(['config', 'commit.cleanup', mode]);
        if (mode === 'signed') configureSigningStub(repo.run, repo.dir);
        for (const name of ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', 'post-commit']) {
          installHook(repo.dir, name, [
            `printf '%s|%s|%s|%s|%s\n' '${name}' "${'$'}{GIT_EDITOR-unset}" "${'$'}{GIT_INDEX_FILE-unset}" "$1" "$2" >> .git/hook.log`,
            ...(name === 'post-merge' ? ['git rev-parse --verify MERGE_HEAD >> .git/hook.log'] : []),
            ...(name === 'prepare-commit-msg' ? [`printf '\n# hook comment\nbody\n' >> "$1"`] : []),
          ].join('\n'));
        }
      }
      const noVerify = mode === 'no-verify';
      const flags = ['--no-edit', ...(noVerify ? ['--no-verify'] : [])];
      native.run(['merge', ...flags, 'clean-side']);
      gated.run(['merge', ...flags, '--no-commit', 'clean-side']);
      await finalizeMergeCommit(gated.dir, { env: gated.env, start: gated.start, automatic: 'safe', noVerify });
      expect(hookLog(gated)).toEqual(hookLog(native));
      expect(gated.run(['rev-parse', 'HEAD'])).toBe(native.run(['rev-parse', 'HEAD']));
    },
  );

  it.each([true, false])('matches native automatic merge for a sign-off-only message=%s', async (signOff) => {
    const native = cleanRepo('takt-native-message-');
    const gated = cleanRepo('takt-gated-message-');
    for (const repo of [native, gated]) {
      const message = signOff ? 'Signed-off-by: Test <test@example.com>' : '';
      installHook(repo.dir, 'prepare-commit-msg', "printf '%s\\n' '" + message + "' > \"$1\"");
    }
    gated.run(['merge', '--no-edit', '--no-commit', 'clean-side']);
    const finalize = () => finalizeMergeCommit(gated.dir, { env: gated.env, start: gated.start, automatic: 'safe' });
    if (signOff) {
      native.run(['merge', '--no-edit', 'clean-side']);
      await finalize();
      expect(gated.run(['rev-parse', 'HEAD'])).toBe(native.run(['rev-parse', 'HEAD']));
    } else {
      expect(() => native.run(['merge', '--no-edit', 'clean-side'])).toThrow();
      await expect(finalize()).rejects.toThrow(/empty commit message/u);
    }
  });

  it.each(['inherit', 'safe'] as const)('uses %s visibility for the reference-transaction hook', async (automatic) => {
    const repo = cleanRepo('takt-reference-transaction-');
    repo.run(['merge', '--no-edit', '--no-commit', 'clean-side']);
    const marker = join(repo.dir, '.git', 'reference-prepared');
    installHook(repo.dir, 'reference-transaction', 'if [ "$1" = prepared ]; then touch .git/reference-prepared; exit 1; fi');
    const env = { ...repo.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' };
    for (const key of Object.keys(process.env).filter((key) => /^GIT_CONFIG_(COUNT|KEY_|VALUE_)/u.test(key))) {
      vi.stubEnv(key, undefined);
    }
    try {
      const finalize = () => finalizeMergeCommit(repo.dir, { env, start: repo.start, automatic });
      if (automatic === 'inherit') {
        await expect(finalize()).rejects.toMatchObject({ kind: 'preserve' });
        expect(repo.run(['rev-parse', 'HEAD'])).toBe(repo.start.head);
        expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
        expect(existsSync(marker)).toBe(true);
      } else {
        await finalize();
        expect(repo.run(['rev-parse', 'HEAD^2'])).toBe(repo.start.mergeHead);
        expect(existsSync(marker)).toBe(false);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === 'win32').each(['hook', 'signature'] as const)('cancels a waiting %s before publication and holds the lease through termination', async (phase) => {
    const repo = cleanRepo('takt-finalize-wait-');
    repo.run(['merge', '--no-edit', '--no-commit', 'clean-side']);
    const marker = join(repo.dir, '.git', 'waiting');
    const body = 'printf "%s" "$$" > .git/waiting\nexec sleep 30';
    if (phase === 'hook') {
      installHook(repo.dir, 'pre-merge-commit', body);
    } else {
      installHook(repo.dir, 'test-signer', body);
      repo.run(['config', 'commit.gpgSign', 'true']);
      repo.run(['config', 'gpg.program', join(repo.dir, '.git', 'hooks', 'test-signer')]);
    }
    const controller = new AbortController();
    const pending = finalizeError(() => finalizeMergeCommit(repo.dir, {
      env: repo.env, start: repo.start, signal: controller.signal, automatic: 'safe',
    }));
    try {
      const pid = await vi.waitFor(() => {
        const value = Number(readFileSync(marker, 'utf8'));
        expect(Number.isSafeInteger(value) && value > 1).toBe(true);
        return value;
      });
      controller.abort(new Error('cancel sync'));
      expect(() => acquireMergeLease(repo.dir, repo.env)).toThrow(/retained lock|in use/u);
      expect(await pending).toMatchObject({ kind: 'abortable', cause: controller.signal.reason });
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      expect(repo.run(['rev-parse', 'HEAD'])).toBe(repo.start.head);
      expect(readdirSync(join(repo.dir, '.git', 'takt-merge-reentry'))).toEqual([]);
    } finally {
      controller.abort();
      await pending;
    }
  });

  it.skipIf(process.platform === 'win32')('retains the lease when a hook group outlives its Git leader', async () => {
    const repo = cleanRepo('takt-finalize-group-');
    repo.run(['merge', '--no-edit', '--no-commit', 'clean-side']);
    installHook(repo.dir, 'pre-merge-commit',
      'sleep 5 </dev/null >/dev/null 2>&1 &\nprintf "%s" "$!" > .git/helper');
    const error = await finalizeError(() => finalizeMergeCommit(repo.dir, {
      env: repo.env, start: repo.start, automatic: 'safe',
    }));
    expect(error).toMatchObject({ kind: 'preserve', message: expect.stringContaining('confirm') });
    const pid = Number(readFileSync(join(repo.dir, '.git', 'helper'), 'utf8'));
    expect(pid).toBeGreaterThan(1);
    expect(() => acquireMergeLease(repo.dir, repo.env)).toThrow(/retained lock|in use/u);
    expect(repo.run(['rev-parse', 'HEAD'])).toBe(repo.start.head);
    expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 6000 });
  });

  it.skipIf(process.platform === 'win32')('aborts its clean merge and skips the next operation when retry is cancelled in a merge hook', async () => {
    const repo = cleanRepo('takt-retry-wait-');
    installHook(repo.dir, 'pre-merge-commit', ': > .git/waiting\nexec sleep 30');
    const controller = new AbortController();
    const push = vi.fn(async () => { throw new Error('unexpected push'); });
    const fetch = vi.fn(async () => { repo.run(['fetch', repo.dir, 'refs/heads/clean-side']); });
    const pending = finalizeError(() => synchronizeRetryPrHead({
      cwd: repo.dir, projectCwd: repo.dir, headRef: 'refs/heads/clean-side', headSha: repo.start.mergeHead,
      knownRemoteHeadSha: repo.start.mergeHead, isFork: false, environment: repo.env,
      abortSignal: controller.signal, operations: { fetch, push },
    }));
    try {
      await vi.waitFor(() => expect(existsSync(join(repo.dir, '.git', 'waiting'))).toBe(true));
      controller.abort(new Error('cancel retry sync'));
    } finally {
      controller.abort();
    }
    expect(await pending).toMatchObject({ kind: 'abortable', cause: controller.signal.reason });
    expect(repo.run(['rev-parse', 'HEAD'])).toBe(repo.start.head);
    const lease = acquireMergeLease(repo.dir, repo.env);
    try {
      assertMergeCloneDisposable(repo.dir, lease, repo.env);
    } finally {
      lease.release();
    }
    expect(push).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('keeps staged changes made by a hook before cancellation', async () => {
    const repo = cleanRepo('takt-finalize-wait-staged-');
    repo.run(['merge', '--no-edit', '--no-commit', 'clean-side']);
    installHook(repo.dir, 'pre-merge-commit',
      'printf "edited" > hook-change.txt && git add hook-change.txt && : > .git/waiting\nexec sleep 30');
    const controller = new AbortController();
    const pending = finalizeError(() => finalizeMergeCommit(repo.dir, {
      env: repo.env, start: repo.start, signal: controller.signal, automatic: 'safe',
    }));
    try {
      await vi.waitFor(() => expect(existsSync(join(repo.dir, '.git', 'waiting'))).toBe(true));
    } finally {
      controller.abort();
      await pending;
    }
    expect(await pending).toMatchObject({ kind: 'preserve', cause: controller.signal.reason });
    expect(repo.run(['rev-parse', 'HEAD'])).toBe(repo.start.head);
    expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
    expect(repo.run(['show', ':hook-change.txt'])).toBe('edited');
  });

  it('finishes publication and cleanup when cancelled during the committed ref hook', async () => {
    const repo = cleanRepo('takt-finalize-publish-cancel-');
    repo.run(['merge', '--no-edit', '--no-commit', 'clean-side']);
    installHook(repo.dir, 'reference-transaction', 'if [ "$1" = committed ]; then : > .git/published; sleep 1; fi');
    const controller = new AbortController();
    const pending = finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start, signal: controller.signal, automatic: 'safe' });
    try {
      await vi.waitFor(() => expect(existsSync(join(repo.dir, '.git', 'published'))).toBe(true));
      controller.abort();
      expect(() => acquireMergeLease(repo.dir, repo.env)).toThrow(/retained lock|in use/u);
    } finally {
      await pending;
    }
    expect(repo.run(['rev-parse', 'HEAD^2'])).toBe(repo.start.mergeHead);
    expect(await finishPublishedMerge(repo.dir, repo.env)).toBe('clean');
    expect(readdirSync(join(repo.dir, '.git', 'takt-merge-reentry'))).toEqual([]);
  });

  async function finalizeError(action: () => Promise<unknown>): Promise<MergeFinalizeError> {
    try {
      await action();
    } catch (error) {
      expect(error).toBeInstanceOf(MergeFinalizeError);
      return error as MergeFinalizeError;
    }
    throw new Error('expected finalizeMergeCommit to throw');
  }

  function snapshot(repo: Repo): Record<string, string | undefined> {
    const optional = (name: string) => {
      try {
        return repo.run(['rev-parse', '-q', '--verify', name]);
      } catch {
        return undefined;
      }
    };
    return {
      head: repo.run(['rev-parse', 'HEAD']),
      branch: repo.run(['rev-parse', 'refs/heads/pr-branch']),
      mergeHead: optional('MERGE_HEAD'),
      index: repo.run(['ls-files', '--stage']),
    };
  }

  type Configure = (run: (args: string[]) => string, dir: string) => void;
  interface OracleExpectation {
    readonly hooks?: string;
    readonly header?: RegExp;
  }
  const oracleCases: Array<[string, Configure, boolean, OracleExpectation]> = [
    ['default settings with hooks', (_run, dir) => installLoggingHooks(dir), false,
      { hooks: 'pre-commit\nprepare-commit-msg COMMIT_EDITMSG merge\n' }],
    ['noVerify with hooks', (_run, dir) => installLoggingHooks(dir), true,
      { hooks: 'prepare-commit-msg COMMIT_EDITMSG merge\n' }],
    ['commit.cleanup=strip and core.commentChar', (run, dir) => {
      run(['config', 'commit.cleanup', 'strip']);
      run(['config', 'core.commentChar', ';']);
      installLoggingHooks(dir);
    }, false, { hooks: 'commit-msg COMMIT_EDITMSG\n' }],
    ['commit.cleanup=scissors', (run) => run(['config', 'commit.cleanup', 'scissors']), false, {}],
    ['commit.cleanup=verbatim', (run) => run(['config', 'commit.cleanup', 'verbatim']), false, {}],
    ['i18n.commitEncoding', (run) => run(['config', 'i18n.commitEncoding', 'ISO-8859-1']), false,
      { header: /^encoding ISO-8859-1$/mu }],
    ['non-UTF-8 message bytes under i18n.commitEncoding', (run, dir) => {
      run(['config', 'i18n.commitEncoding', 'ISO-8859-1']);
      installHook(dir, 'prepare-commit-msg', "printf 'Caf\\351 merge\\n' > \"$1\"");
    }, false, { header: /^encoding ISO-8859-1$/mu }],
    ['commit.gpgSign with a stub gpg.program', configureSigningStub, false, { header: /^gpgsig -----BEGIN PGP SIGNATURE-----$/mu }],
  ];

  function configureSigningStub(run: Repo['run'], dir: string): void {
    const stub = join(dir, '..', `${dir.split('/').pop()}-gpg.sh`);
    writeFileSync(stub, [
      '#!/bin/sh',
      'cat > /dev/null',
      "echo '[GNUPG:] SIG_CREATED D 1 8 00 0 0' >&2",
      "printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nstub\\n-----END PGP SIGNATURE-----\\n'",
    ].join('\n'), { mode: 0o755 });
    tempDirs.push(stub);
    run(['config', 'commit.gpgSign', 'true']);
    run(['config', 'gpg.program', stub]);
  }

  it.each(oracleCases)('produces the same commit, hook order, and message as git commit --no-edit: %s', async (
    _label, configure, noVerify, expectation,
  ) => {
    const expected = conflictedRepo('takt-finalize-oracle-a-', configure);
    const actual = conflictedRepo('takt-finalize-oracle-b-', configure);
    expected.run(noVerify ? ['commit', '--no-verify', '--no-edit'] : ['commit', '--no-edit']);

    await finalizeMergeCommit(actual.dir, { env: actual.env, noVerify, start: actual.start });

    expect(actual.run(['rev-parse', 'HEAD'])).toBe(expected.run(['rev-parse', 'HEAD']));
    expect(actual.run(['cat-file', 'commit', 'HEAD'])).toBe(expected.run(['cat-file', 'commit', 'HEAD']));
    expect(hookLog(actual)).toBe(hookLog(expected));
    expect(actual.run(['reflog', '-1', '--format=%gs', 'HEAD'])).toBe(expected.run(['reflog', '-1', '--format=%gs', 'HEAD']));
    expect(actual.run(['status', '--porcelain=v2', '--branch'])).toBe(expected.run(['status', '--porcelain=v2', '--branch']));
    if (expectation.hooks !== undefined) expect(hookLog(actual)).toContain(expectation.hooks);
    if (expectation.header !== undefined) expect(actual.run(['cat-file', 'commit', 'HEAD'])).toMatch(expectation.header);
  });

  it.each([
    ['whitespace', '', false],
    ['verbatim', '', false],
    ['whitespace', ' \t\r\n', false],
    ['verbatim', ' \t\r\n', true],
    ['whitespace', 'Signed-off-by: Test <test@example.com>\n', false],
    ['strip', '# comment\nSigned-off-by: Test <test@example.com>\n', false],
    ['verbatim', 'Signed-off-by: Test <test@example.com>\n', true],
    ['whitespace', 'Signed-off-by:\n', true],
    ['whitespace', 'Body\n\nSigned-off-by: Test <test@example.com>\n', true],
    ['whitespace', '\u00a0\n', true],
    ['whitespace', '\v\n', true],
  ] as const)('matches Git message acceptance for cleanup=%s and message=%j', async (mode, message, accepts) => {
    const configure: Configure = (run) => {
      run(['config', 'commit.cleanup', mode]);
      run(['config', 'i18n.commitEncoding', 'ISO-8859-1']);
    };
    const expected = conflictedRepo('takt-finalize-message-native-', configure);
    const actual = conflictedRepo('takt-finalize-message-gate-', configure);
    for (const repo of [expected, actual]) {
      writeFileSync(join(repo.dir, '.git', 'MERGE_MSG'), Buffer.from(message, 'latin1'));
    }
    if (!accepts) {
      const before = snapshot(actual);
      expect(() => expected.run(['commit', '--no-edit'])).toThrow(/empty commit message/iu);
      const error = await finalizeError(() => finalizeMergeCommit(actual.dir, { env: actual.env, start: actual.start }));
      expect(error.kind).toBe('abortable');
      expect(error.message).toMatch(/empty commit message/iu);
      expect(snapshot(actual)).toEqual(before);
      return;
    }

    expected.run(['commit', '--no-edit']);
    await finalizeMergeCommit(actual.dir, { env: actual.env, start: actual.start });

    expect(actual.run(['rev-parse', 'HEAD'])).toBe(expected.run(['rev-parse', 'HEAD']));
  });

  it.each(['whitespace', 'verbatim'] as const)('gives the manual hook the native initial message with %s cleanup', async (mode) => {
    const native = conflictedRepo('takt-native-manual-message-');
    const gated = conflictedRepo('takt-gated-manual-message-');
    for (const repo of [native, gated]) {
      repo.run(['config', 'commit.cleanup', mode]);
      writeFileSync(join(repo.dir, '.git', 'MERGE_MSG'), '\nSubject  \n\n');
      installHook(repo.dir, 'prepare-commit-msg', 'cp "$1" .git/hook-message');
    }
    native.run(['commit', '--no-edit']);
    await finalizeMergeCommit(gated.dir, { env: gated.env, start: gated.start });
    expect(readFileSync(join(gated.dir, '.git', 'hook-message'), 'utf8'))
      .toBe(readFileSync(join(native.dir, '.git', 'hook-message'), 'utf8'));
    expect(gated.run(['rev-parse', 'HEAD'])).toBe(native.run(['rev-parse', 'HEAD']));
  });

  it('retains the staged merge when MERGE_HEAD disappears before the branch advances', async () => {
    const repo = cleanRepo('takt-finalize-clean-state-');
    repo.run(['merge', '--no-edit', '--no-commit', 'clean-side']);
    const options = { env: repo.env, start: repo.start, automatic: 'safe' } as const;
    repo.run(['merge', '--quit']);
    const stagedTree = repo.run(['write-tree']);
    await expect(finalizeCleanMerge(repo.dir, options)).rejects.toMatchObject({ kind: 'preserve' });
    expect(repo.run(['rev-parse', 'HEAD'])).toBe(repo.start.head);
    expect(repo.run(['write-tree'])).toBe(stagedTree);
  });

  it('accepts a fast-forward after verifying the named branch and both inputs', async () => {
    const repo = cleanRepo('takt-finalize-clean-ff-');
    repo.run(['checkout', '-b', 'ff-branch', 'clean-side~1']);
    const start = captureMergeStart(repo.dir, 'clean-side', repo.env);
    repo.run(['merge', '--ff-only', 'clean-side']);
    await expect(finalizeCleanMerge(repo.dir, { env: repo.env, start, automatic: 'safe' })).resolves.toBeUndefined();
    expect(repo.run(['rev-parse', 'HEAD'])).toBe(start.mergeHead);
  });

  it('records the rerere resolution like git commit does', async () => {
    const enableRerere: Configure = (run) => run(['config', 'rerere.enabled', 'true']);
    const expected = conflictedRepo('takt-finalize-rerere-a-', enableRerere);
    const actual = conflictedRepo('takt-finalize-rerere-b-', enableRerere);
    expected.run(['commit', '--no-edit']);

    await finalizeMergeCommit(actual.dir, { env: actual.env, start: actual.start });

    const postimages = (repo: Repo) => readdirSync(join(repo.dir, '.git', 'rr-cache'))
      .flatMap((id) => readdirSync(join(repo.dir, '.git', 'rr-cache', id)).map((file) => `${id}/${file}`)).sort().join(',');
    expect(postimages(actual)).toBe(postimages(expected));
    expect(postimages(actual)).toContain('postimage');
  });

  it.each([0, 1])('keeps the merge state and the index when a hook stages changes and exits %s', async (status) => {
    const repo = conflictedRepo('takt-finalize-hook-index-');
    installHook(repo.dir, 'pre-commit', `echo formatted > formatted.txt && git add formatted.txt && exit ${status}`);
    const head = repo.run(['rev-parse', 'HEAD']);

    const error = await finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start }));

    expect(error.kind).toBe('preserve');
    expect(error.message).toMatch(/index changed/);
    expect(repo.run(['rev-parse', 'HEAD'])).toBe(head);
    expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
    expect(repo.run(['diff', '--cached', '--name-only', 'HEAD'])).toContain('formatted.txt');
  });

  it('reports a rejecting hook as abortable only while the merge is the one the caller started', async () => {
    const repo = conflictedRepo('takt-finalize-hook-reject-');
    installHook(repo.dir, 'pre-commit', 'exit 1');
    const before = snapshot(repo);

    expect((await finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start }))).kind).toBe('abortable');
    expect((await finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env }))).kind).toBe('preserve');
    expect(snapshot(repo)).toEqual(before);
  });

  it('keeps everything when the branch moves before the compare-and-swap', async () => {
    const repo = conflictedRepo('takt-finalize-moved-');
    installHook(repo.dir, 'pre-commit', 'git update-ref HEAD "$(git commit-tree HEAD^{tree} -p HEAD -m moved)"');

    const error = await finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start }));

    expect(error.kind).toBe('preserve');
    expect(repo.run(['log', '-1', '--format=%s', 'HEAD'])).toBe('moved');
    expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
    expect(repo.run(['rev-list', '--merges', 'HEAD'])).toBe('');
  });

  it('keeps everything when the branch moved after the merge started and no record names it', async () => {
    const repo = conflictedRepo('takt-finalize-unknown-');
    repo.run(['update-ref', 'HEAD', repo.run(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'other writer'])]);
    const before = snapshot(repo);

    const error = await finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env }));

    expect(error.kind).toBe('preserve');
    expect(snapshot(repo)).toEqual(before);
  });

  it('keeps a merge that is not the one the caller started', async () => {
    const repo = conflictedRepo('takt-finalize-other-start-');
    const before = snapshot(repo);

    const error = await finalizeError(() => finalizeMergeCommit(repo.dir, {
      env: repo.env, start: { ...repo.start, mergeHead: repo.start.head },
    }));

    expect(error.kind).toBe('preserve');
    expect(snapshot(repo)).toEqual(before);
  });

  describe('re-entry after the merge commit was published but cleanup did not finish', () => {
    /** The state an attempt leaves when it stops after update-ref and before merge --quit. */
    function publishedWithoutCleanup(repo: Repo): string {
      const tree = repo.run(['write-tree']);
      const commit = repo.run(['commit-tree', tree, '-p', repo.start.head, '-p', repo.start.mergeHead, '-m', 'merge']);
      writeFileSync(join(repo.dir, repo.run(['rev-parse', '--git-path', 'takt-merge-finalize'])), JSON.stringify({
        gitDir: repo.run(['rev-parse', '--absolute-git-dir']), ref: 'refs/heads/pr-branch',
        mergeHead: repo.start.mergeHead, origHead: repo.start.head, tree, commit,
      }));
      repo.run(['update-ref', 'HEAD', commit, repo.start.head]);
      return commit;
    }

    function mergeCommitsOf(repo: Repo): string[] {
      return repo.run(['rev-list', '--merges', 'HEAD']).split('\n').filter(Boolean);
    }

    it('only cleans up and never creates a second merge commit', async () => {
      const repo = conflictedRepo('takt-finalize-resume-');
      const commit = publishedWithoutCleanup(repo);

      await finalizeMergeCommit(repo.dir, { env: repo.env });

      expect(repo.run(['rev-parse', 'HEAD'])).toBe(commit);
      expect(mergeCommitsOf(repo)).toEqual([commit]);
      expect(() => repo.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow();
      expect(existsSync(join(repo.dir, '.git', 'takt-merge-finalize'))).toBe(false);
    });

    it('only cleans up when the branch already moved past the recorded commit', async () => {
      const repo = conflictedRepo('takt-finalize-resume-past-');
      const commit = publishedWithoutCleanup(repo);
      const later = repo.run(['commit-tree', `${commit}^{tree}`, '-p', commit, '-m', 'later']);
      repo.run(['update-ref', 'HEAD', later, commit]);

      await finalizeMergeCommit(repo.dir, { env: repo.env });

      expect(repo.run(['rev-parse', 'HEAD'])).toBe(later);
      expect(mergeCommitsOf(repo)).toEqual([commit]);
    });

    it('lets callers finish only the cleanup before they merge again', async () => {
      const repo = conflictedRepo('takt-finalize-finish-');
      const commit = publishedWithoutCleanup(repo);

      expect(await finishPublishedMerge(repo.dir, repo.env)).toBe('cleaned');

      expect(repo.run(['rev-parse', 'HEAD'])).toBe(commit);
      expect(() => repo.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow();
      expect(repo.run(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: 'main', noAutostash: true })))
        .toMatch(/Already up to date/u);
      expect(mergeCommitsOf(repo)).toEqual([commit]);
    });

    it.each([false, true])('checks post-cleanup state without repeating its hook (partial=%s)', async (partial) => {
      const repo = conflictedRepo('takt-finalize-quit-response-');
      const commit = publishedWithoutCleanup(repo);
      const legacyPath = join(repo.dir, '.git', 'takt-merge-finalize');
      const journal = join(repo.dir, '.git', 'takt-merge-reentry');
      mkdirSync(journal);
      writeFileSync(join(journal, `${commit}.json`), JSON.stringify({
        ...JSON.parse(readFileSync(legacyPath, 'utf8')),
        phase: 'quitting',
        index: repo.run(['rev-parse', '--path-format=absolute', '--git-path', 'index']),
      }));
      installHook(repo.dir, 'post-commit', 'touch repeated-hook');
      if (partial) {
        rmSync(join(repo.dir, '.git', 'MERGE_HEAD'));
        const before = snapshot(repo);
        const message = readFileSync(join(repo.dir, '.git', 'MERGE_MSG'));
        await expect(finishPublishedMerge(repo.dir, repo.env)).rejects.toMatchObject({ kind: 'committed' });
        expect(snapshot(repo)).toEqual(before);
        expect(readFileSync(join(repo.dir, '.git', 'MERGE_MSG'))).toEqual(message);
        expect(readdirSync(journal)).toEqual([`${commit}.json`]);
        expect(existsSync(join(repo.dir, 'repeated-hook'))).toBe(false);
        return;
      }
      repo.run(['merge', '--quit']);

      expect(await finishPublishedMerge(repo.dir, repo.env)).toBe('cleaned');
      expect(await finishPublishedMerge(repo.dir, repo.env)).toBe('clean');
      expect(existsSync(join(repo.dir, 'repeated-hook'))).toBe(false);
      expect(readdirSync(journal)).toEqual([]);
      expect(mergeCommitsOf(repo)).toEqual([commit]);
    });

    it('does not repeat post-merge if the first attempt stopped before quit', async () => {
      const repo = cleanRepo('takt-post-merge-reentry-');
      repo.run(['merge', '--no-edit', '--no-commit', 'clean-side']);
      installHook(repo.dir, 'post-merge', 'git rev-parse --verify MERGE_HEAD >> .git/hook.log');
      const bin = makeDir('takt-post-merge-wrapper-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      writeFileSync(join(bin, 'git'), [
        '#!/bin/sh',
        'if [ "$1" = merge ] && [ "$2" = --quit ] && [ ! -e .git/quit-attempted ]; then',
        '  touch .git/quit-attempted',
        '  exit 1',
        'fi',
        'exec "$REAL_GIT" "$@"',
      ].join('\n'), { mode: 0o755 });
      const env = { ...repo.env, REAL_GIT: realGit, PATH: bin + ':' + repo.env.PATH };
      await expect(finalizeMergeCommit(repo.dir, { env, start: repo.start, automatic: 'safe' }))
        .rejects.toMatchObject({ kind: 'committed' });
      expect(hookLog(repo)).toBe(repo.start.mergeHead + '\n');
      expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
      expect(await finishPublishedMerge(repo.dir, env)).toBe('cleaned');
      expect(hookLog(repo)).toBe(repo.start.mergeHead + '\n');
      expect(() => repo.run(['rev-parse', '--verify', 'MERGE_HEAD'])).toThrow();
    });

    it('cleans the winner and retires its unattempted peer without changing the branch', async () => {
      const repo = conflictedRepo('takt-finalize-retire-peer-');
      const commit = publishedWithoutCleanup(repo);
      const tree = repo.run(['write-tree']);
      const peer = repo.run(['commit-tree', tree, '-p', repo.start.head, '-p', repo.start.mergeHead, '-m', 'peer']);
      const journal = join(repo.dir, '.git', 'takt-merge-reentry');
      mkdirSync(journal);
      writeFileSync(join(journal, `${peer}.json`), JSON.stringify({
        gitDir: repo.run(['rev-parse', '--absolute-git-dir']), ref: repo.start.ref,
        mergeHead: repo.start.mergeHead, origHead: repo.start.head, tree, commit: peer,
        index: repo.run(['rev-parse', '--path-format=absolute', '--git-path', 'index']), phase: 'prepared',
      }));

      expect(await finishPublishedMerge(repo.dir, repo.env)).toBe('cleaned');
      expect(readdirSync(journal)).toEqual([]);
      expect(mergeCommitsOf(repo)).toEqual([commit]);
    });

    it('leaves an unpublished merge to the caller', async () => {
      const repo = conflictedRepo('takt-finalize-finish-none-');
      const before = snapshot(repo);

      expect(await finishPublishedMerge(repo.dir, repo.env)).toBe('unpublished');
      expect(snapshot(repo)).toEqual(before);
    });

    it('keeps everything when the index no longer matches the recorded tree', async () => {
      const repo = conflictedRepo('takt-finalize-resume-index-');
      publishedWithoutCleanup(repo);
      writeFileSync(join(repo.dir, 'shared.txt'), 'redone\n');
      repo.run(['add', 'shared.txt']);
      const before = snapshot(repo);
      const indexPath = join(repo.dir, '.git', 'index');
      const index = readFileSync(indexPath);

      expect((await finalizeError(() => finishPublishedMerge(repo.dir, repo.env))).kind).toBe('committed');
      expect((await finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env }))).kind).toBe('committed');
      expect(snapshot(repo)).toEqual(before);
      expect(readFileSync(indexPath)).toEqual(index);
    });

    it('stops task sync, PR sync, AI sync, and retry before any fetch on staged changes after publication', async () => {
      const repo = conflictedRepo('takt-finalize-entrypoints-');
      const commit = publishedWithoutCleanup(repo);
      writeFileSync(join(repo.dir, 'shared.txt'), 'restaged\n');
      repo.run(['add', 'shared.txt']);
      const before = snapshot(repo);
      const projectCwd = makeDir('takt-finalize-project-');
      repo.run(['clone', '--bare', repo.dir, projectCwd]);
      const probe = makeDir('takt-finalize-fetch-probe-');
      repo.run(['clone', repo.dir, probe]);
      git(probe, ['fetch', projectCwd, 'HEAD:refs/remotes/root/sync-target'], repo.env);
      expect(git(probe, ['rev-parse', 'refs/remotes/root/sync-target'], repo.env)).toBe(commit);
      const fetch = vi.fn(async () => { throw new Error('unexpected fetch'); });
      const push = vi.fn(async () => { throw new Error('unexpected push'); });
      const options = {
        projectCwd, cwd: repo.dir, task: 'resolve conflicts',
        prExecutionContext: {
          prNumber: 1, headBranch: 'pr-branch', baseBranch: 'main', headSha: commit,
          headRepositoryUrl: projectCwd, headRepositoryPushUrls: [projectCwd],
        },
        prGitOperations: { fetch, push },
      };
      for (const resolve of [false, true]) {
        expect(await syncPrCloneEffect(options, { pr: 1 }, resolve)).toMatchObject({
          success: false, failed: true, conflicted: false, error: expect.stringContaining(commit),
        });
      }
      await expect(synchronizeRetryPrHead({
        projectCwd, cwd: repo.dir, headSha: commit, headRef: 'refs/heads/pr-branch',
        knownRemoteHeadSha: repo.start.head, isFork: false, environment: repo.env, operations: { fetch, push },
      })).rejects.toMatchObject({ kind: 'committed' });
      expect(await syncBranchWithRoot(projectCwd, {
        kind: 'completed', name: 'fixture', branch: 'pr-branch', createdAt: '', filePath: '',
        content: '', worktreePath: repo.dir,
      })).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
      expect(() => repo.run(['rev-parse', '--verify', 'refs/remotes/root/sync-target'])).toThrow();
      expect(snapshot(repo)).toEqual(before);
    });

    it.each(['normal', 'AI', 'retry'] as const)(
      'cleans a matching published merge before %s synchronization fetches',
      async (entry) => {
        const repo = conflictedRepo('takt-finalize-resume-sync-');
        const commit = publishedWithoutCleanup(repo);
        const projectCwd = makeDir('takt-finalize-project-');
        const fetch = vi.fn(async (_remote: string, refspec: string) => {
          expect(() => repo.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow();
          repo.run(['fetch', repo.dir, refspec]);
        });
        const push = vi.fn(async () => { throw new Error('unexpected push'); });
        if (entry === 'retry') {
          await expect(synchronizeRetryPrHead({
            projectCwd, cwd: repo.dir, headSha: commit, headRef: 'refs/heads/pr-branch',
            knownRemoteHeadSha: repo.start.head, isFork: false, environment: repo.env, operations: { fetch, push },
          })).resolves.toBe(commit);
        } else {
          const result = await syncPrCloneEffect({
            projectCwd, cwd: repo.dir, task: 'resolve conflicts',
            prExecutionContext: {
              prNumber: 1, headBranch: 'pr-branch', baseBranch: 'main', headSha: commit,
              headRepositoryUrl: projectCwd, headRepositoryPushUrls: [projectCwd], preserveConflictState: true,
            },
            prGitOperations: { fetch, push },
          }, { pr: 1 }, entry === 'AI');
          expect(result).toMatchObject({ success: true, failed: false, conflicted: false });
        }
        expect(fetch).toHaveBeenCalledOnce();
        expect(push).not.toHaveBeenCalled();
        expect(mergeCommitsOf(repo)).toEqual([commit]);
      },
    );

    it.each(['mismatch', 'busy', 'unknown'] as const)(
      'keeps a %s system sync clone through the effect and workflow cleanup',
      async (kind) => {
        const repo = conflictedRepo('takt-finalize-session-');
        const commit = publishedWithoutCleanup(repo);
        if (kind === 'mismatch') {
          writeFileSync(join(repo.dir, 'shared.txt'), 'restaged\n');
          repo.run(['add', 'shared.txt']);
        }
        if (kind === 'unknown') writeFileSync(join(repo.dir, '.git', 'takt-merge-finalize'), '{');
        const owner = kind === 'busy' ? acquireMergeLease(repo.dir, repo.env) : undefined;
        const before = snapshot(repo);
        const projectCwd = makeDir('takt-finalize-session-project-');
        const runtimeState = { cache: new Map<string, unknown>(), cleanupHandlers: new Set<() => void>() };
        const sessions = resolvePrSyncSessionStore(runtimeState);
        sessions.set(1, { projectCwd, branch: 'pr-branch', worktreePath: repo.dir });
        const unexpected = () => { throw new Error('unexpected provider operation'); };
        const gitProvider = {
          checkCliStatus: () => ({ available: true }),
          fetchPrReviewComments: () => ({
            number: 1, title: 'Fixture', body: '', url: '', headRefName: 'pr-branch', baseRefName: 'main',
            comments: [], reviews: [], files: [],
          }),
          fetchIssue: unexpected, createIssue: unexpected, closeIssue: unexpected, listOpenIssues: unexpected,
          listOpenPrs: unexpected, findExistingPr: unexpected, commentOnPr: unexpected, closePr: unexpected,
          mergePr: unexpected,
        } satisfies SystemStepGitProvider;
        const options = { projectCwd, cwd: projectCwd, task: 'sync', runtimeState, gitProvider };
        const error = { mismatch: commit, busy: 'in use', unknown: 'Cannot verify merge state' }[kind];
        try {
          for (const effect of [syncWithRootEffect, resolveConflictsWithAiEffect]) {
            expect(await effect(options, { pr: 1 })).toMatchObject({
              success: false, failed: true, conflicted: false, error: expect.stringContaining(error),
            });
          }
          for (const cleanup of runtimeState.cleanupHandlers) cleanup();
          expect(sessions.get(1)?.worktreePath).toBe(repo.dir);
          expect(snapshot(repo)).toEqual(before);
        } finally {
          owner?.release();
        }
      },
    );

    it.each([syncWithRootEffect, resolveConflictsWithAiEffect])(
      'keeps the recovered sync clone until a subsequent successful push',
      async (effect) => {
        const repo = conflictedRepo('takt-finalize-recovered-');
        const remote = makeDir('takt-finalize-recovered-origin-');
        repo.run(['clone', '--bare', repo.dir, remote]);
        const commit = publishedWithoutCleanup(repo);
        const projectCwd = makeDir('takt-finalize-recovered-project-');
        git(projectCwd, ['init', '-b', 'main']);
        git(projectCwd, ['remote', 'add', 'origin', join(projectCwd, 'unavailable')]);
        const runtimeState = { cache: new Map<string, unknown>(), cleanupHandlers: new Set<() => void>() };
        const sessions = resolvePrSyncSessionStore(runtimeState);
        sessions.set(1, { projectCwd, branch: 'pr-branch', worktreePath: repo.dir });
        const unexpected = () => { throw new Error('unexpected provider operation'); };
        const gitProvider = {
          checkCliStatus: () => ({ available: true }),
          fetchPrReviewComments: () => ({
            number: 1, title: 'Fixture', body: '', url: '', headRefName: 'pr-branch', baseRefName: 'main',
            comments: [], reviews: [], files: [],
          }),
          fetchIssue: unexpected, createIssue: unexpected, closeIssue: unexpected, listOpenIssues: unexpected,
          listOpenPrs: unexpected, findExistingPr: unexpected, commentOnPr: unexpected, closePr: unexpected, mergePr: unexpected,
        } satisfies SystemStepGitProvider;
        const options = { projectCwd, cwd: projectCwd, task: 'sync', runtimeState, gitProvider };

        for (let attempt = 0; attempt < 2; attempt++) {
          expect(await effect(options, { pr: 1 })).toMatchObject({ success: false, failed: true });
          expect(sessions.get(1)?.worktreePath).toBe(repo.dir);
          expect(repo.run(['rev-parse', 'HEAD'])).toBe(commit);
          expect(existsSync(join(repo.dir, '.git', 'takt-merge-finalize'))).toBe(false);
        }
        git(projectCwd, ['remote', 'set-url', 'origin', remote]);
        expect(await effect(options, { pr: 1 })).toMatchObject({ success: true, failed: false });
        expect(git(remote, ['rev-parse', 'pr-branch'])).toBe(commit);
        expect(sessions.has(1)).toBe(false);
        expect(existsSync(repo.dir)).toBe(false);
      },
    );

    it('keeps everything when the record belongs to another worktree', async () => {
      const repo = conflictedRepo('takt-finalize-resume-other-');
      publishedWithoutCleanup(repo);
      const recordPath = join(repo.dir, '.git', 'takt-merge-finalize');
      writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, 'utf8')), gitDir: '/elsewhere/.git' }));
      const before = snapshot(repo);

      expect((await finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env }))).kind).toBe('preserve');
      expect(snapshot(repo)).toEqual(before);
    });
  });

  describe('the compare-and-swap target', () => {
    /** Redoes the conflicted merge after `setup`, in `dir` (a linked worktree of repo, or repo itself). */
    function remerge(repo: Repo, setup: (run: (args: string[]) => string) => string = () => repo.dir): Repo {
      repo.run(['merge', '--abort']);
      const dir = setup(repo.run);
      const run = (args: string[]) => git(dir, args, repo.env);
      const start = captureMergeStart(dir, 'main', repo.env);
      expect(() => run(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: 'main', noAutostash: true }))).toThrow();
      writeFileSync(join(dir, 'shared.txt'), 'pr\nmain\n');
      run(['add', 'shared.txt']);
      return { dir, env: repo.env, run, start };
    }

    /** An env whose `git` runs `before` and `after` around the first `git update-ref`, using ordinary Git commands. */
    function aroundFirstUpdateRef(repo: Repo, before: string, after = ''): NodeJS.ProcessEnv {
      const bin = makeDir('takt-finalize-git-wrapper-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      writeFileSync(join(bin, 'git'), [
        '#!/bin/sh',
        `REAL_GIT='${realGit}'`,
        `MARK='${join(bin, 'done')}'`,
        'if [ "$1" = "update-ref" ] && [ ! -e "$MARK" ]; then',
        '  : > "$MARK"',
        `  ${before || ':'}`,
        '  "$REAL_GIT" "$@" || exit $?',
        `  ${after || ':'}`,
        '  exit 0',
        'fi',
        'exec "$REAL_GIT" "$@"',
      ].join('\n'), { mode: 0o755 });
      return { ...repo.env, PATH: `${bin}:${repo.env.PATH ?? ''}` };
    }

    function parentsOf(repo: Repo, commit: string): string[] {
      return repo.run(['rev-parse', `${commit}^@`]).split('\n');
    }

    it('publishes to the checked branch even when HEAD is switched to another branch just before the swap', async () => {
      const repo = conflictedRepo('takt-finalize-cas-switch-');
      const index = repo.run(['ls-files', '--stage']);
      const env = aroundFirstUpdateRef(repo, '"$REAL_GIT" branch other && "$REAL_GIT" symbolic-ref HEAD refs/heads/other');

      const error = await finalizeError(() => finalizeMergeCommit(repo.dir, { env, start: repo.start }));

      expect(error.kind).toBe('committed');
      expect(repo.run(['rev-parse', 'refs/heads/other'])).toBe(repo.start.head);
      const published = repo.run(['rev-parse', 'refs/heads/pr-branch']);
      expect(parentsOf(repo, published)).toEqual([repo.start.head, repo.start.mergeHead]);
      expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
      expect(repo.run(['ls-files', '--stage'])).toBe(index);
      expect(readdirSync(join(repo.dir, '.git', 'takt-merge-reentry'))).toEqual([
        `${repo.run(['rev-parse', 'refs/heads/pr-branch'])}.json`,
      ]);
    });

    it('leaves MERGE_HEAD, the index, and the record when the index changes right after the swap', async () => {
      const repo = conflictedRepo('takt-finalize-cas-after-');
      const env = aroundFirstUpdateRef(repo, '', 'echo changed > shared.txt && "$REAL_GIT" add shared.txt');

      const error = await finalizeError(() => finalizeMergeCommit(repo.dir, { env, start: repo.start }));

      expect(error.kind).toBe('committed');
      expect(parentsOf(repo, 'HEAD')).toEqual([repo.start.head, repo.start.mergeHead]);
      expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
      expect(repo.run(['diff', '--cached', '--name-only', 'HEAD'])).toBe('shared.txt');
      expect(readdirSync(join(repo.dir, '.git', 'takt-merge-reentry'))).toEqual([
        `${repo.run(['rev-parse', 'refs/heads/pr-branch'])}.json`,
      ]);
    });

    it('reconciles the branch after the successful update loses its response', async () => {
      const repo = conflictedRepo('takt-finalize-cas-response-');
      const env = aroundFirstUpdateRef(repo, '', 'exit 1');

      await finalizeMergeCommit(repo.dir, { env, start: repo.start });

      expect(parentsOf(repo, 'HEAD')).toEqual([repo.start.head, repo.start.mergeHead]);
      expect(await finishPublishedMerge(repo.dir, repo.env)).toBe('clean');
      expect(readdirSync(join(repo.dir, '.git', 'takt-merge-reentry'))).toEqual([]);
    });

    it('refuses a detached HEAD before writing anything', async () => {
      const repo = remerge(conflictedRepo('takt-finalize-detached-'), (run) => {
        run(['checkout', '-q', '--detach']);
        return run(['rev-parse', '--show-toplevel']);
      });
      const before = snapshot(repo);

      const error = await finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start }));

      expect(error.kind).toBe('preserve');
      expect(error.message).toMatch(/HEAD is detached/u);
      expect(await finishPublishedMerge(repo.dir, repo.env)).toBe('unpublished');
      expect(snapshot(repo)).toEqual(before);
      expect(() => repo.run(['symbolic-ref', '-q', 'HEAD'])).toThrow();
      expect(existsSync(join(repo.dir, '.git', 'takt-merge-finalize'))).toBe(false);
    });

    it('publishes in a linked worktree without touching the main worktree', async () => {
      const main = conflictedRepo('takt-finalize-linked-');
      const linkedDir = join(makeDir('takt-finalize-linked-wt-'), 'wt');
      const repo = remerge(main, (run) => {
        run(['worktree', 'add', '-q', '-b', 'wt-branch', linkedDir, 'pr-branch']);
        return linkedDir;
      });

      await finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start });

      expect(repo.run(['symbolic-ref', 'HEAD'])).toBe('refs/heads/wt-branch');
      expect(parentsOf(repo, 'HEAD')).toEqual([repo.start.head, repo.start.mergeHead]);
      expect(repo.run(['reflog', '-1', '--format=%gs', 'HEAD'])).toMatch(/^commit \(merge\): /u);
      expect(main.run(['symbolic-ref', 'HEAD'])).toBe('refs/heads/pr-branch');
      expect(main.run(['rev-parse', 'HEAD'])).toBe(repo.start.head);
      expect(() => repo.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow();
      expect(existsSync(repo.run(['rev-parse', '--git-path', 'takt-merge-finalize']))).toBe(false);
    });
  });

  describe('autostash', () => {
    it('lets Git refuse a TAKT merge over overlapping local changes and keeps them, even with merge.autoStash', () => {
      const repo = conflictedRepo('takt-finalize-autostash-refuse-');
      repo.run(['merge', '--abort']);
      repo.run(['config', 'merge.autoStash', 'true']);
      writeFileSync(join(repo.dir, 'shared.txt'), 'local edit\n');

      expect(() => repo.run(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: 'main', noAutostash: true }))).toThrow();

      expect(readFileSync(join(repo.dir, 'shared.txt'), 'utf8')).toBe('local edit\n');
      expect(() => repo.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow();
      expect(repo.run(['stash', 'list'])).toBe('');
    });

    it('leaves a merge that carries MERGE_AUTOSTASH untouched', async () => {
      const repo = conflictedRepo('takt-finalize-autostash-keep-');
      repo.run(['merge', '--abort']);
      writeFileSync(join(repo.dir, 'pr-only.txt'), 'local edit\n');
      expect(() => repo.run(['merge', '--autostash', '--no-edit', 'main'])).toThrow();
      writeFileSync(join(repo.dir, 'shared.txt'), 'pr\nmain\n');
      repo.run(['add', 'shared.txt']);
      const before = snapshot(repo);

      const error = await finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env }));

      expect(error.kind).toBe('preserve');
      expect(error.message).toMatch(/MERGE_AUTOSTASH/);
      expect(snapshot(repo)).toEqual(before);
      expect(existsSync(join(repo.dir, '.git', 'MERGE_AUTOSTASH'))).toBe(true);
    });
  });
});
