import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { captureSyncConflictFiles } from '../infra/service/syncConflictFiles.js';
import { mergeBranch, tryMergeBranch } from '../features/tasks/list/taskBranchLifecycleActions.js';
import {
  assertMergePreservesBothParents,
  buildGitMergeArgs,
  captureMergeStart,
  detectSingleParentTreeCollapse,
  finalizeMergeCommit,
  finishPublishedMerge,
  MergeFinalizeError,
  type MergeStart,
} from '../infra/task/git-merge-gate.js';

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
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
  const inheritedGitLocationKeys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'] as const;
  const savedGitLocation = new Map<string, string>();

  beforeAll(() => {
    for (const key of inheritedGitLocationKeys) {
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

  it('accepts a real combined resolution and finalizes the merge commit', () => {
    const dir = makeDir('takt-merge-gate-valid-');
    setupDivergedConflictRepo(dir);
    const conflictFiles = captureSyncConflictFiles(dir);

    writeFileSync(join(dir, 'shared.txt'), 'pr-version\nmain-version\n');

    expect(() => conflictFiles.validateAndStage()).not.toThrow();
    expect(() => finalizeMergeCommit(dir)).not.toThrow();
    expect(git(dir, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')).toHaveLength(3);
  });

  it('rejects a pre-staged single-parent collapse in finalizeMergeCommit (preserveConflictState resume path)', () => {
    const dir = makeDir('takt-merge-gate-resume-');
    setupDivergedConflictRepo(dir);

    // Simulate an already-staged index whose tree equals MERGE_HEAD^{tree} (ls-files -u is empty)
    git(dir, ['read-tree', 'MERGE_HEAD']);
    expect(git(dir, ['ls-files', '-u'])).toBe('');
    expect(() => finalizeMergeCommit(dir)).toThrow(/MERGE_HEAD|second_parent|parent/i);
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

      expect(detectSingleParentTreeCollapse({
        cwd: dir, firstParent: mainHead, secondParent: side,
        resultTreeOid: git(dir, ['rev-parse', `${mainHead}^{tree}`]),
      })).toBeUndefined();
    });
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
  const clearedKeys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'] as const;

  beforeAll(() => {
    for (const key of clearedKeys) {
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

  function finalizeError(action: () => void): MergeFinalizeError {
    try {
      action();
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
    ['commit.gpgSign with a stub gpg.program', (run, dir) => {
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
    }, false, { header: /^gpgsig -----BEGIN PGP SIGNATURE-----$/mu }],
  ];

  it.each(oracleCases)('produces the same commit, hook order, and message as git commit --no-edit: %s', (
    _label, configure, noVerify, expectation,
  ) => {
    const expected = conflictedRepo('takt-finalize-oracle-a-', configure);
    const actual = conflictedRepo('takt-finalize-oracle-b-', configure);
    expected.run(noVerify ? ['commit', '--no-verify', '--no-edit'] : ['commit', '--no-edit']);

    finalizeMergeCommit(actual.dir, { env: actual.env, noVerify, start: actual.start });

    expect(actual.run(['rev-parse', 'HEAD'])).toBe(expected.run(['rev-parse', 'HEAD']));
    expect(actual.run(['cat-file', 'commit', 'HEAD'])).toBe(expected.run(['cat-file', 'commit', 'HEAD']));
    expect(hookLog(actual)).toBe(hookLog(expected));
    expect(actual.run(['reflog', '-1', '--format=%gs', 'HEAD'])).toBe(expected.run(['reflog', '-1', '--format=%gs', 'HEAD']));
    expect(actual.run(['status', '--porcelain=v2', '--branch'])).toBe(expected.run(['status', '--porcelain=v2', '--branch']));
    if (expectation.hooks !== undefined) expect(hookLog(actual)).toContain(expectation.hooks);
    if (expectation.header !== undefined) expect(actual.run(['cat-file', 'commit', 'HEAD'])).toMatch(expectation.header);
  });

  it('records the rerere resolution like git commit does', () => {
    const enableRerere: Configure = (run) => run(['config', 'rerere.enabled', 'true']);
    const expected = conflictedRepo('takt-finalize-rerere-a-', enableRerere);
    const actual = conflictedRepo('takt-finalize-rerere-b-', enableRerere);
    expected.run(['commit', '--no-edit']);

    finalizeMergeCommit(actual.dir, { env: actual.env, start: actual.start });

    const postimages = (repo: Repo) => readdirSync(join(repo.dir, '.git', 'rr-cache'))
      .flatMap((id) => readdirSync(join(repo.dir, '.git', 'rr-cache', id)).map((file) => `${id}/${file}`)).sort().join(',');
    expect(postimages(actual)).toBe(postimages(expected));
    expect(postimages(actual)).toContain('postimage');
  });

  it('keeps the merge state and the hook-written index when a hook changes the index', () => {
    const repo = conflictedRepo('takt-finalize-hook-index-');
    installHook(repo.dir, 'pre-commit', 'echo formatted > formatted.txt && git add formatted.txt');
    const head = repo.run(['rev-parse', 'HEAD']);

    const error = finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start }));

    expect(error.kind).toBe('preserve');
    expect(error.message).toMatch(/index changed/);
    expect(repo.run(['rev-parse', 'HEAD'])).toBe(head);
    expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
    expect(repo.run(['diff', '--cached', '--name-only', 'HEAD'])).toContain('formatted.txt');
  });

  it('reports a rejecting hook as abortable only while the merge is the one the caller started', () => {
    const repo = conflictedRepo('takt-finalize-hook-reject-');
    installHook(repo.dir, 'pre-commit', 'exit 1');
    const before = snapshot(repo);

    expect(finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start })).kind).toBe('abortable');
    expect(finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env })).kind).toBe('preserve');
    expect(snapshot(repo)).toEqual(before);
  });

  it('keeps everything when the branch moves before the compare-and-swap', () => {
    const repo = conflictedRepo('takt-finalize-moved-');
    installHook(repo.dir, 'pre-commit', 'git update-ref HEAD "$(git commit-tree HEAD^{tree} -p HEAD -m moved)"');

    const error = finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start }));

    expect(error.kind).toBe('preserve');
    expect(repo.run(['log', '-1', '--format=%s', 'HEAD'])).toBe('moved');
    expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
    expect(repo.run(['rev-list', '--merges', 'HEAD'])).toBe('');
  });

  it('keeps everything when the branch moved after the merge started and no record names it', () => {
    const repo = conflictedRepo('takt-finalize-unknown-');
    repo.run(['update-ref', 'HEAD', repo.run(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'other writer'])]);
    const before = snapshot(repo);

    const error = finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env }));

    expect(error.kind).toBe('preserve');
    expect(snapshot(repo)).toEqual(before);
  });

  it('keeps a merge that is not the one the caller started', () => {
    const repo = conflictedRepo('takt-finalize-other-start-');
    const before = snapshot(repo);

    const error = finalizeError(() => finalizeMergeCommit(repo.dir, {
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

    it('only cleans up and never creates a second merge commit', () => {
      const repo = conflictedRepo('takt-finalize-resume-');
      const commit = publishedWithoutCleanup(repo);

      finalizeMergeCommit(repo.dir, { env: repo.env });

      expect(repo.run(['rev-parse', 'HEAD'])).toBe(commit);
      expect(mergeCommitsOf(repo)).toEqual([commit]);
      expect(() => repo.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow();
      expect(existsSync(join(repo.dir, '.git', 'takt-merge-finalize'))).toBe(false);
    });

    it('only cleans up when the branch already moved past the recorded commit', () => {
      const repo = conflictedRepo('takt-finalize-resume-past-');
      const commit = publishedWithoutCleanup(repo);
      const later = repo.run(['commit-tree', `${commit}^{tree}`, '-p', commit, '-m', 'later']);
      repo.run(['update-ref', 'HEAD', later, commit]);

      finalizeMergeCommit(repo.dir, { env: repo.env });

      expect(repo.run(['rev-parse', 'HEAD'])).toBe(later);
      expect(mergeCommitsOf(repo)).toEqual([commit]);
    });

    it('lets callers finish only the cleanup before they merge again', () => {
      const repo = conflictedRepo('takt-finalize-finish-');
      const commit = publishedWithoutCleanup(repo);

      expect(finishPublishedMerge(repo.dir, repo.env)).toBe(true);

      expect(repo.run(['rev-parse', 'HEAD'])).toBe(commit);
      expect(() => repo.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow();
      expect(repo.run(buildGitMergeArgs({ kind: 'merge', ffMode: 'ff', ref: 'main', noAutostash: true })))
        .toMatch(/Already up to date/u);
      expect(mergeCommitsOf(repo)).toEqual([commit]);
    });

    it('leaves an unpublished merge to the caller', () => {
      const repo = conflictedRepo('takt-finalize-finish-none-');
      const before = snapshot(repo);

      expect(finishPublishedMerge(repo.dir, repo.env)).toBe(false);
      expect(snapshot(repo)).toEqual(before);
    });

    it('keeps everything when the index no longer matches the recorded tree', () => {
      const repo = conflictedRepo('takt-finalize-resume-index-');
      publishedWithoutCleanup(repo);
      writeFileSync(join(repo.dir, 'shared.txt'), 'redone\n');
      repo.run(['add', 'shared.txt']);
      const before = snapshot(repo);

      expect(finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env })).kind).toBe('preserve');
      expect(snapshot(repo)).toEqual(before);
    });

    it('keeps everything when the record belongs to another worktree', () => {
      const repo = conflictedRepo('takt-finalize-resume-other-');
      publishedWithoutCleanup(repo);
      const recordPath = join(repo.dir, '.git', 'takt-merge-finalize');
      writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, 'utf8')), gitDir: '/elsewhere/.git' }));
      const before = snapshot(repo);

      expect(finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env })).kind).toBe('preserve');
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

    it('publishes to the checked branch even when HEAD is switched to another branch just before the swap', () => {
      const repo = conflictedRepo('takt-finalize-cas-switch-');
      const index = repo.run(['ls-files', '--stage']);
      const env = aroundFirstUpdateRef(repo, '"$REAL_GIT" branch other && "$REAL_GIT" symbolic-ref HEAD refs/heads/other');

      const error = finalizeError(() => finalizeMergeCommit(repo.dir, { env, start: repo.start }));

      expect(error.kind).toBe('committed');
      expect(repo.run(['rev-parse', 'refs/heads/other'])).toBe(repo.start.head);
      const published = repo.run(['rev-parse', 'refs/heads/pr-branch']);
      expect(parentsOf(repo, published)).toEqual([repo.start.head, repo.start.mergeHead]);
      expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
      expect(repo.run(['ls-files', '--stage'])).toBe(index);
      expect(existsSync(join(repo.dir, '.git', 'takt-merge-finalize'))).toBe(true);
    });

    it('leaves MERGE_HEAD, the index, and the record when the index changes right after the swap', () => {
      const repo = conflictedRepo('takt-finalize-cas-after-');
      const env = aroundFirstUpdateRef(repo, '', 'echo changed > shared.txt && "$REAL_GIT" add shared.txt');

      const error = finalizeError(() => finalizeMergeCommit(repo.dir, { env, start: repo.start }));

      expect(error.kind).toBe('committed');
      expect(parentsOf(repo, 'HEAD')).toEqual([repo.start.head, repo.start.mergeHead]);
      expect(repo.run(['rev-parse', 'MERGE_HEAD'])).toBe(repo.start.mergeHead);
      expect(repo.run(['diff', '--cached', '--name-only', 'HEAD'])).toBe('shared.txt');
      expect(existsSync(join(repo.dir, '.git', 'takt-merge-finalize'))).toBe(true);
    });

    it('refuses a detached HEAD before writing anything', () => {
      const repo = remerge(conflictedRepo('takt-finalize-detached-'), (run) => {
        run(['checkout', '-q', '--detach']);
        return run(['rev-parse', '--show-toplevel']);
      });
      const before = snapshot(repo);

      const error = finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start }));

      expect(error.kind).toBe('preserve');
      expect(error.message).toMatch(/HEAD is detached/u);
      expect(finishPublishedMerge(repo.dir, repo.env)).toBe(false);
      expect(snapshot(repo)).toEqual(before);
      expect(() => repo.run(['symbolic-ref', '-q', 'HEAD'])).toThrow();
      expect(existsSync(join(repo.dir, '.git', 'takt-merge-finalize'))).toBe(false);
    });

    it('publishes in a linked worktree without touching the main worktree', () => {
      const main = conflictedRepo('takt-finalize-linked-');
      const linkedDir = join(makeDir('takt-finalize-linked-wt-'), 'wt');
      const repo = remerge(main, (run) => {
        run(['worktree', 'add', '-q', '-b', 'wt-branch', linkedDir, 'pr-branch']);
        return linkedDir;
      });

      finalizeMergeCommit(repo.dir, { env: repo.env, start: repo.start });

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

    it('leaves a merge that carries MERGE_AUTOSTASH untouched', () => {
      const repo = conflictedRepo('takt-finalize-autostash-keep-');
      repo.run(['merge', '--abort']);
      writeFileSync(join(repo.dir, 'pr-only.txt'), 'local edit\n');
      expect(() => repo.run(['merge', '--autostash', '--no-edit', 'main'])).toThrow();
      writeFileSync(join(repo.dir, 'shared.txt'), 'pr\nmain\n');
      repo.run(['add', 'shared.txt']);
      const before = snapshot(repo);

      const error = finalizeError(() => finalizeMergeCommit(repo.dir, { env: repo.env }));

      expect(error.kind).toBe('preserve');
      expect(error.message).toMatch(/MERGE_AUTOSTASH/);
      expect(snapshot(repo)).toEqual(before);
      expect(existsSync(join(repo.dir, '.git', 'MERGE_AUTOSTASH'))).toBe(true);
    });
  });
});
