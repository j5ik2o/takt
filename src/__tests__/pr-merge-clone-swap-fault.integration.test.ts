import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneAndIsolateAbortable } from '../infra/task/clone-exec.js';
// Registers the production journal close owner (clone.ts calls registerJournalClose at load).
import '../infra/task/clone.js';
import {
  acquireCloneGateForPath, acquireSavedPrMergeCloneGate, isQuietManagedClonePath, quietCloneGateKey,
} from '../features/merge/clone-swap-fault-injection.js';
import { acquirePlannedCloneGateKey } from '../features/merge/clone-swap-gate.js';
import { TaskRunner } from '../infra/task/index.js';
import {
  PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED, cloneSwapSibling, createJournalSink, evidenceArguments,
  findOpenJournal, readJournal, swapUnpreparedPrMergeClone,
  type CloneSwapEvidence, type CloneSwapHooks, type CloneSwapOperation, type CloneSwapRequest,
  type CloneSwapStage,
} from '../features/merge/pr-merge-clone-swap.js';

interface Fixture {
  readonly project: string;
  readonly baseDir: string;
  readonly cwd: string;
  readonly head: string;
  readonly tagOid: string;
}

interface HookOptions {
  gated?: (call: number) => void | Promise<void>;
  recordPrepared?: (operationId: string, call: number) => void | Promise<void>;
  writePreparedRecord?: (operationId: string) => { prepared: boolean; operationId: string | undefined };
  syncPreparedRecord?: () => void;
  evidence?: (directory: string, branch: string, call: number) => CloneSwapEvidence;
  prepareCandidate?: (candidatePath: string) => void | Promise<void>;
}

const ROOT_PREFIX = 'takt-294-swap-fault-';
const TAG = 'v-fetched-294';

function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function evidenceFor(directory: string, _branch: string, prHead: string): CloneSwapEvidence {
  return {
    head: git(directory, 'rev-parse', 'HEAD'),
    refs: git(directory, ...evidenceArguments()),
    worktree: [
      git(directory, 'status', '--porcelain=v1', '--untracked-files=all'),
      git(directory, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'),
    ].join('\u0000'),
    prHead,
  };
}

describe('PR merge clone swap fault injection', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), ROOT_PREFIX));
    const gitConfig = join(root, 'gitconfig');
    writeFileSync(gitConfig, '');
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  async function makeFixture(): Promise<Fixture> {
    const project = join(root, 'project');
    mkdirSync(project);
    git(project, 'init', '-q', '--initial-branch=main');
    git(project, 'config', 'user.name', 'Swap Fixture');
    git(project, 'config', 'user.email', 'swap@example.invalid');
    writeFileSync(join(project, 'base.txt'), 'base\n');
    git(project, 'add', 'base.txt');
    git(project, 'commit', '-qm', 'base');
    const head = git(project, 'rev-parse', 'HEAD');
    git(project, 'checkout', '-qb', 'upstream-side');
    writeFileSync(join(project, 'upstream.txt'), 'upstream\n');
    git(project, 'add', 'upstream.txt');
    git(project, 'commit', '-qm', 'upstream side');
    const tagOid = git(project, 'rev-parse', 'HEAD');
    git(project, 'tag', TAG, tagOid);
    git(project, 'checkout', '-q', 'main');
    git(project, 'branch', '-qD', 'upstream-side');
    const baseDir = join(root, 'clones');
    mkdirSync(baseDir);
    const cwd = join(baseDir, 'task-clone');
    await cloneAndIsolateAbortable(project, cwd);
    return { project, baseDir, cwd, head, tagOid };
  }

  function requestFor(
    fixture: Fixture, prepared: { prepared?: boolean; operationId?: string } = {},
  ): CloneSwapRequest {
    let saved: { prepared: boolean | undefined; operationId: string | undefined } = {
      prepared: prepared.prepared, operationId: prepared.operationId,
    };
    return {
      projectDir: fixture.project, cwd: fixture.cwd, taskName: 'task-294', prNumber: 1,
      headBranch: 'main', headSha: fixture.head,
      headRepositoryUrl: `file://${fixture.project}`, headRepositoryPushUrls: [],
      baseRepositoryUrl: `file://${fixture.project}`,
      preparedRecord: {
        read: () => saved,
        write: (operationId) => {
          saved = { prepared: true, operationId };
          return { prepared: true, operationId };
        },
      },
    };
  }

  function hooksFor(fixture: Fixture, options: HookOptions = {}): CloneSwapHooks {
    let gatedCalls = 0;
    let preparedCalls = 0;
    let evidenceCalls = 0;
    return {
      async gated() {
        gatedCalls += 1;
        await options.gated?.(gatedCalls);
      },
      async recordPrepared(operationId) {
        preparedCalls += 1;
        await options.recordPrepared?.(operationId, preparedCalls);
      },
      writePreparedRecord: options.writePreparedRecord,
      syncPreparedRecord: options.syncPreparedRecord ?? (() => undefined),
      // #294: the fixture reports the branch Git sees in this clone, exactly as the product does.
      async checkedOutBranch(directory) {
        try {
          const branch = git(directory, 'symbolic-ref', '--short', 'HEAD');
          return branch === '' ? undefined : branch;
        } catch {
          return undefined;
        }
      },
      async evidence(directory, branch) {
        evidenceCalls += 1;
        return options.evidence?.(directory, branch, evidenceCalls) ?? evidenceFor(directory, branch, fixture.head);
      },
      async prepareCandidate(candidatePath) {
        if (options.prepareCandidate !== undefined) {
          await options.prepareCandidate(candidatePath);
          return;
        }
        await cloneAndIsolateAbortable(fixture.project, candidatePath);
      },
    };
  }

  function findEntry(fixture: Fixture, suffix: string): string | undefined {
    const name = readdirSync(fixture.baseDir)
      .find((entry) => entry.startsWith('task-clone--') && entry.endsWith(suffix));
    return name === undefined ? undefined : join(fixture.baseDir, name);
  }

  function findJournal(fixture: Fixture): string | undefined {
    const name = readdirSync(fixture.baseDir).find((entry) => entry.startsWith('task-clone--journal-'));
    return name === undefined ? undefined : join(fixture.baseDir, name);
  }

  function findSwapJournal(fixture: Fixture): string | undefined {
    // #294: the fixed product writes `<clone>--journal-<operation>`; an earlier product wrote
    // `<clone>--<operation>--journal`. The fixture locates either name; expectations do not change.
    const name = readdirSync(fixture.baseDir).find((entry) => entry.startsWith('task-clone--')
      && (entry.includes('--journal-') || entry.endsWith('--journal')));
    return name === undefined ? undefined : join(fixture.baseDir, name);
  }

  function lastStage(fixture: Fixture): string | undefined {
    const directory = findSwapJournal(fixture);
    if (directory === undefined) return undefined;
    const records = readJournal(directory);
    const last = records?.at(-1);
    return last?.type === 'stage' ? last.stage : undefined;
  }

  function markerOf(fixture: Fixture): string {
    return join(fixture.cwd, '.git', 'zz-294-old-marker');
  }

  function oldMarker(fixture: Fixture): void {
    writeFileSync(markerOf(fixture), 'old\n');
  }

  function writeOpenJournal(fixture: Fixture, operationId: string, stages: CloneSwapStage[]): {
    candidatePath: string; backupPath: string; journalDirectory: string;
  } {
    const { candidatePath, backupPath } = cloneSwapSibling(fixture.cwd, operationId);
    const journalDirectory = join(fixture.baseDir, `${basename(fixture.cwd)}--journal-${operationId}`);
    const checked = evidenceFor(fixture.cwd, 'main', fixture.head);
    const gitUrls = { headRepositoryUrl: `file://${fixture.project}`, baseRepositoryUrl: `file://${fixture.project}` };
    const operation: CloneSwapOperation = {
      operationId, projectDir: fixture.project, taskName: 'task-294', prNumber: 1,
      headBranch: 'main', headSha: fixture.head, baseRepositoryUrl: gitUrls.baseRepositoryUrl,
      cwd: fixture.cwd, candidatePath, backupPath, journalDirectory, checked,
    };
    const journal = createJournalSink(operation);
    journal.append({
      type: 'start', operationId, projectDir: fixture.project, taskName: 'task-294', prNumber: 1,
      headBranch: 'main', headSha: fixture.head, baseRepositoryUrl: gitUrls.baseRepositoryUrl,
      cwd: fixture.cwd, candidatePath, backupPath, journalDirectory,
      checked, candidate: checked, git: gitUrls,
    });
    for (const stage of stages) journal.append({ type: 'stage', operationId, stage });
    return { candidatePath, backupPath, journalDirectory };
  }

  it('replaces a clone whose fetched tags match and keeps the old backup (auto-removal disabled)', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooksFor(fixture));
    expect(result.outcome).toBe('replaced');
    expect(PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED).toBe(false);
    expect(git(fixture.cwd, 'rev-parse', 'HEAD')).toBe(fixture.head);
    expect(git(fixture.cwd, 'rev-parse', `refs/tags/${TAG}`)).toBe(fixture.tagOid);
    const backup = findEntry(fixture, '--backup');
    expect(backup).toBeDefined();
    expect(readFileSync(join(backup!, '.git', 'zz-294-old-marker'), 'utf8')).toBe('old\n');
    // Both clones keep the verified ref: the installed clone and the parked old backup.
    expect(git(backup!, 'rev-parse', `refs/tags/${TAG}`)).toBe(fixture.tagOid);
    expect(findJournal(fixture)).toBeUndefined();
    expect(findEntry(fixture, '--candidate')).toBeUndefined();
  });

  // RED: the swap writes `<clone>--<operation>--journal`, but the recovery reader scans
  // `<clone>--journal-<operation>`. The interruption below is missed and its candidate is removed.
  it('keeps the old clone and candidate when interrupted before parking', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      gated: (call) => { if (call === 2) throw new Error('interrupt before park'); },
    });
    await expect(swapUnpreparedPrMergeClone(requestFor(fixture), hooks)).rejects.toThrow('interrupt before park');
    expect(existsSync(fixture.cwd)).toBe(true);
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(findSwapJournal(fixture)).toBeDefined();
    expect(findOpenJournal(fixture.project, fixture.baseDir, fixture.cwd))
      .toMatchObject({ outcome: 'unfinished', stage: 'parkIntent' });
    expect(findEntry(fixture, '--backup')).toBeDefined();
    expect(findEntry(fixture, '--candidate')).toBeDefined();
    expect(await swapUnpreparedPrMergeClone(requestFor(fixture), hooksFor(fixture)))
      .toMatchObject({ outcome: 'held' });
    expect(existsSync(markerOf(fixture))).toBe(true);
  });

  it('keeps the parked old clone and candidate when interrupted before installing', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      gated: (call) => { if (call === 3) throw new Error('interrupt before install'); },
    });
    await expect(swapUnpreparedPrMergeClone(requestFor(fixture), hooks)).rejects.toThrow('interrupt before install');
    const backup = findEntry(fixture, '--backup');
    expect(backup).toBeDefined();
    expect(readFileSync(join(backup!, '.git', 'zz-294-old-marker'), 'utf8')).toBe('old\n');
    expect(existsSync(fixture.cwd)).toBe(false);
    expect(findSwapJournal(fixture)).toBeDefined();
    expect(findOpenJournal(fixture.project, fixture.baseDir, fixture.cwd))
      .toMatchObject({ outcome: 'unfinished', stage: 'installIntent' });
    expect(findEntry(fixture, '--candidate')).toBeDefined();
  });

  it('keeps the installed candidate and backup when interrupted before prepared is written', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      gated: (call) => { if (call === 4) throw new Error('interrupt before prepared'); },
    });
    await expect(swapUnpreparedPrMergeClone(requestFor(fixture), hooks)).rejects.toThrow('interrupt before prepared');
    expect(git(fixture.cwd, 'rev-parse', 'HEAD')).toBe(fixture.head);
    const backup = findEntry(fixture, '--backup');
    expect(backup).toBeDefined();
    expect(readFileSync(join(backup!, '.git', 'zz-294-old-marker'), 'utf8')).toBe('old\n');
    expect(lastStage(fixture)).toBe('prepareIntent');
  });

  it('keeps both clones when prepared persistence fails after installing', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      recordPrepared: () => { throw new Error('prepared sync failed'); },
    });
    await expect(swapUnpreparedPrMergeClone(requestFor(fixture), hooks)).rejects.toThrow('prepared sync failed');
    expect(git(fixture.cwd, 'rev-parse', 'HEAD')).toBe(fixture.head);
    const backup = findEntry(fixture, '--backup');
    expect(backup).toBeDefined();
    expect(readFileSync(join(backup!, '.git', 'zz-294-old-marker'), 'utf8')).toBe('old\n');
    expect(lastStage(fixture)).toBe('prepareIntent');
  });

  it('keeps both clones when the old evidence changes after all old tags matched', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      evidence: (directory, branch, call) => {
        const normal = evidenceFor(directory, branch, fixture.head);
        return call === 3
          ? { ...normal, refs: `${normal.refs}\nrefs/tags/v-late\t${'a'.repeat(40)}` }
          : normal;
      },
    });
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooks);
    expect(result).toMatchObject({ outcome: 'held', reason: 'Old clone changed while the replacement was prepared' });
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(findEntry(fixture, '--backup')).toBeUndefined();
    expect(findEntry(fixture, '--candidate')).toBeDefined();
    expect(lastStage(fixture)).toBe('staged');
  });

  it('keeps both clones when the candidate evidence changes after the comparison', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      evidence: (directory, branch, call) => {
        const normal = evidenceFor(directory, branch, fixture.head);
        return call === 4
          ? { ...normal, refs: `${normal.refs}\nrefs/tags/v-candidate-late\t${'b'.repeat(40)}` }
          : normal;
      },
    });
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooks);
    expect(result).toMatchObject({ outcome: 'held', reason: 'Candidate clone changed while it was compared' });
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(findEntry(fixture, '--backup')).toBeUndefined();
    expect(findEntry(fixture, '--candidate')).toBeDefined();
  });

  it('holds the old clone when the swap journal cannot be read', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const journalDirectory = join(fixture.baseDir, `task-clone--journal-${'c'.repeat(32)}`);
    mkdirSync(journalDirectory);
    writeFileSync(join(journalDirectory, '001.json'), '{not json');
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooksFor(fixture));
    expect(result).toMatchObject({ outcome: 'held' });
    expect((result as { reason: string }).reason).toContain('cannot be read');
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(findEntry(fixture, '--candidate')).toBeUndefined();
    expect(findEntry(fixture, '--backup')).toBeUndefined();
  });

  it('holds the old clone when evidence cannot be read', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      evidence: () => { throw new Error('evidence unavailable'); },
    });
    await expect(swapUnpreparedPrMergeClone(requestFor(fixture), hooks)).rejects.toThrow('evidence unavailable');
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(findEntry(fixture, '--candidate')).toBeUndefined();
    expect(findEntry(fixture, '--backup')).toBeUndefined();
  });

  it('restores the old clone when the installed candidate no longer matches', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      evidence: (directory, branch, call) => {
        const normal = evidenceFor(directory, branch, fixture.head);
        return call === 5
          ? { ...normal, refs: `${normal.refs}\nrefs/tags/v-installed\t${'d'.repeat(40)}` }
          : normal;
      },
    });
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooks);
    expect(result).toMatchObject({ outcome: 'held', reason: 'Installed clone does not match the checked candidate' });
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(git(fixture.cwd, 'rev-parse', 'HEAD')).toBe(fixture.head);
    expect(findEntry(fixture, '--unchecked')).toBeDefined();
    expect(lastStage(fixture)).toBe('restored');
  });

  // The restore-failure branch (`restoreFailed`) is not reachable through the current hooks:
  // both rename calls are inside the product and there is no seam between moving the installed
  // clone aside and restoring the parked one. This pins the reachable behavior when the parked
  // backup cannot be proven an owned sibling anymore: no restore and both copies stay in place.
  it('leaves the installed clone and the moved old clone when the backup cannot be proven', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      evidence: (directory, branch, call) => {
        const normal = evidenceFor(directory, branch, fixture.head);
        if (call !== 5) return normal;
        const backup = findEntry(fixture, '--backup');
        if (backup !== undefined) renameSync(backup, `${backup}--moved`);
        return { ...normal, refs: `${normal.refs}\nrefs/tags/v-installed\t${'e'.repeat(40)}` };
      },
    });
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooks);
    expect(result).toMatchObject({ outcome: 'held' });
    expect(lastStage(fixture)).toBe('installed');
    expect(existsSync(fixture.cwd)).toBe(true);
    expect(findEntry(fixture, '--unchecked')).toBeUndefined();
    const moved = findEntry(fixture, '--backup--moved');
    expect(moved).toBeDefined();
    expect(readFileSync(join(moved!, '.git', 'zz-294-old-marker'), 'utf8')).toBe('old\n');
    expect(findSwapJournal(fixture)).toBeDefined();
  });

  it('holds both copies for a journal that persisted a restore failure', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const operationId = 'f'.repeat(32);
    const { candidatePath, backupPath } = cloneSwapSibling(fixture.cwd, operationId);
    const journalDirectory = join(fixture.baseDir, `${basename(fixture.cwd)}--journal-${operationId}`);
    const checked = evidenceFor(fixture.cwd, 'main', fixture.head);
    const gitUrls = { headRepositoryUrl: `file://${fixture.project}`, baseRepositoryUrl: `file://${fixture.project}` };
    const operation: CloneSwapOperation = {
      operationId, projectDir: fixture.project, taskName: 'task-294', prNumber: 1,
      headBranch: 'main', headSha: fixture.head, baseRepositoryUrl: gitUrls.baseRepositoryUrl,
      cwd: fixture.cwd, candidatePath, backupPath, journalDirectory, checked,
    };
    const journal = createJournalSink(operation);
    journal.append({
      type: 'start', operationId, projectDir: fixture.project, taskName: 'task-294', prNumber: 1,
      headBranch: 'main', headSha: fixture.head, baseRepositoryUrl: gitUrls.baseRepositoryUrl,
      cwd: fixture.cwd, candidatePath, backupPath, journalDirectory,
      checked, candidate: checked, git: { headRepositoryUrl: gitUrls.headRepositoryUrl,
        baseRepositoryUrl: gitUrls.baseRepositoryUrl },
    });
    for (const stage of ['staged', 'checked', 'parkIntent', 'parked', 'installIntent',
      'installed', 'restoreIntent', 'restoreFailed'] as const) {
      journal.append({ type: 'stage', operationId, stage });
    }
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooksFor(fixture));
    expect(result).toMatchObject({ outcome: 'held' });
    expect(findOpenJournal(fixture.project, fixture.baseDir, fixture.cwd))
      .toMatchObject({ outcome: 'unfinished', stage: 'restoreFailed' });
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(findEntry(fixture, '--candidate')).toBeUndefined();
    expect(findEntry(fixture, '--backup')).toBeUndefined();
    expect(findJournal(fixture)).toBeDefined();
  });

  it('writes the prepared flag and generated operation ID together for a verified swap', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    let saved: { prepared: boolean; operationId: string | undefined } = { prepared: false, operationId: undefined };
    const request: CloneSwapRequest = {
      ...requestFor(fixture),
      preparedRecord: {
        read: () => saved,
        write: (operationId) => {
          saved = { prepared: true, operationId };
          return { prepared: true, operationId };
        },
      },
    };
    const seen: string[] = [];
    const hooks = hooksFor(fixture, { recordPrepared: (operationId) => { seen.push(operationId); } });
    expect(await swapUnpreparedPrMergeClone(request, hooks)).toMatchObject({ outcome: 'replaced' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^[0-9a-f]{32}$/u);
    expect(saved).toEqual({ prepared: true, operationId: seen[0] });
  });

  it.each([
    ['another operation is prepared', { prepared: true, operationId: 'b'.repeat(32) }, /another operation/u],
    ['prepared has no operation', { prepared: true, operationId: undefined }, /another operation/u],
    ['an operation ID is saved without prepared', { prepared: false, operationId: 'b'.repeat(32) },
      /another clone swap value/u],
  ] as const)('stops before creating paths when %s', async (_label, prepared, reason) => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture, prepared), hooksFor(fixture));
    expect(result).toMatchObject({ outcome: 'held' });
    expect(String((result as { reason: string }).reason)).toMatch(reason);
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(findEntry(fixture, '--candidate')).toBeUndefined();
    expect(findEntry(fixture, '--backup')).toBeUndefined();
  });

  it('keeps both copies when the prepared write returns a different operation ID', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      writePreparedRecord: () => ({ prepared: true, operationId: 'c'.repeat(32) }),
    });
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooks);
    expect(result).toMatchObject({ outcome: 'held' });
    expect(String((result as { reason: string }).reason)).toMatch(/not saved/u);
    expect(git(fixture.cwd, 'rev-parse', 'HEAD')).toBe(fixture.head);
    const backup = findEntry(fixture, '--backup');
    expect(backup).toBeDefined();
    expect(readFileSync(join(backup!, '.git', 'zz-294-old-marker'), 'utf8')).toBe('old\n');
    expect(lastStage(fixture)).toBe('prepareIntent');
  });

  it('keeps both copies when the prepared record cannot be synced', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      writePreparedRecord: () => { throw new Error('store sync failed'); },
    });
    await expect(swapUnpreparedPrMergeClone(requestFor(fixture), hooks)).rejects.toThrow('store sync failed');
    expect(git(fixture.cwd, 'rev-parse', 'HEAD')).toBe(fixture.head);
    const backup = findEntry(fixture, '--backup');
    expect(backup).toBeDefined();
    expect(readFileSync(join(backup!, '.git', 'zz-294-old-marker'), 'utf8')).toBe('old\n');
    expect(lastStage(fixture)).toBe('prepareIntent');
  });

  it('keeps both copies when a journal says staged but the old clone was physically moved', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const operationId = 'a'.repeat(32);
    const { backupPath } = writeOpenJournal(fixture, operationId, ['staged']);
    mkdirSync(backupPath);
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooksFor(fixture));
    expect(result).toMatchObject({ outcome: 'held' });
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(existsSync(backupPath)).toBe(true);
    expect(findOpenJournal(fixture.project, fixture.baseDir, fixture.cwd))
      .toMatchObject({ outcome: 'unfinished', stage: 'staged' });
  });

  it('keeps the old cwd when a journal says parked but the clone was not moved', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const operationId = 'b'.repeat(32);
    writeOpenJournal(fixture, operationId, ['staged', 'checked', 'parkIntent', 'parked']);
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooksFor(fixture));
    expect(result).toMatchObject({ outcome: 'held' });
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(findOpenJournal(fixture.project, fixture.baseDir, fixture.cwd))
      .toMatchObject({ outcome: 'unfinished', stage: 'parked' });
  });

  it('keeps both copies for a journal that stopped during cleanup', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const operationId = 'c'.repeat(32);
    const { backupPath } = writeOpenJournal(fixture, operationId, ['staged', 'checked', 'parkIntent', 'parked',
      'installIntent', 'installed', 'prepareIntent', 'preparedWritten', 'cleanupStarted', 'partial']);
    mkdirSync(backupPath);
    writeFileSync(join(backupPath, 'old-note.txt'), 'old\n');
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooksFor(fixture));
    expect(result).toMatchObject({ outcome: 'held' });
    expect(PR_MERGE_CLONE_BACKUP_REMOVAL_ENABLED).toBe(false);
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(readFileSync(join(backupPath, 'old-note.txt'), 'utf8')).toBe('old\n');
    expect(findOpenJournal(fixture.project, fixture.baseDir, fixture.cwd))
      .toMatchObject({ outcome: 'unfinished', stage: 'partial' });
  });

  it('holds the saved clone gate shared by claim, retry and the startup preflight key', async () => {
    const project = join(root, 'project');
    const managedRoot = join(root, 'takt-worktrees');
    const cloneName = '20260101T0000-merge-pr-123-0123456789abcdef';
    const clonePath = join(managedRoot, cloneName);
    mkdirSync(project, { recursive: true });
    mkdirSync(clonePath, { recursive: true });
    const gate = await acquireCloneGateForPath(project, clonePath);
    expect(gate.outcome).toBe('acquired');
    if (gate.outcome !== 'acquired') return;
    try {
      expect(isQuietManagedClonePath(project, clonePath)).toBe(true);
      expect(quietCloneGateKey(project, clonePath)).toMatchObject({ name: cloneName });
      const held = await acquireSavedPrMergeCloneGate(project, {
        merge_task: true, worktree_path: clonePath, merge_clone_prepared: false,
      });
      expect(held).toMatchObject({ outcome: 'held' });
      expect(String((held as { reason?: string }).reason)).toMatch(/gate/iu);
    } finally {
      await gate.release();
    }
    const acquired = await acquireSavedPrMergeCloneGate(project, {
      merge_task: true, worktree_path: clonePath, merge_clone_prepared: false,
    });
    expect(acquired).toMatchObject({ outcome: 'acquired' });
    if (acquired.outcome === 'acquired') await acquired.release();
  });

  it('keeps both copies when the prepared record parent cannot be synced', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const hooks = hooksFor(fixture, {
      syncPreparedRecord: () => { throw new Error('parent fsync failed'); },
    });
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooks);
    expect(result).toMatchObject({ outcome: 'held' });
    expect(String((result as { reason: string }).reason)).toMatch(/could not be synced/u);
    expect(git(fixture.cwd, 'rev-parse', 'HEAD')).toBe(fixture.head);
    const backup = findEntry(fixture, '--backup');
    expect(backup).toBeDefined();
    expect(readFileSync(join(backup!, '.git', 'zz-294-old-marker'), 'utf8')).toBe('old\n');
    expect(lastStage(fixture)).toBe('preparedWritten');
  });

  it('holds both copies for a journal that reached the committed stage', async () => {
    const fixture = await makeFixture();
    oldMarker(fixture);
    const operationId = 'd'.repeat(32);
    const { backupPath } = writeOpenJournal(fixture, operationId, ['staged', 'checked', 'parkIntent',
      'parked', 'installIntent', 'installed', 'prepareIntent', 'preparedWritten', 'committed']);
    mkdirSync(backupPath);
    writeFileSync(join(backupPath, 'old-note.txt'), 'old\n');
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooksFor(fixture));
    expect(result).toMatchObject({ outcome: 'held' });
    expect(findOpenJournal(fixture.project, fixture.baseDir, fixture.cwd))
      .toMatchObject({ outcome: 'unfinished', stage: 'committed' });
    expect(existsSync(markerOf(fixture))).toBe(true);
    expect(readFileSync(join(backupPath, 'old-note.txt'), 'utf8')).toBe('old\n');
    expect(existsSync(fixture.cwd)).toBe(true);
  });

  it('refuses a held planned clone path and an unmanaged planned path', async () => {
    const project = join(root, 'planned-project');
    const plannedRoot = join(root, 'takt-worktrees');
    const planned = join(plannedRoot, '20260101T0000-merge-pr-123-0123456789abcdef');
    mkdirSync(project, { recursive: true });
    mkdirSync(plannedRoot, { recursive: true });
    const first = await acquirePlannedCloneGateKey(project, planned);
    expect(first.outcome).toBe('acquired');
    if (first.outcome !== 'acquired') return;
    try {
      // The same planned cwd is already held by this execution; the second entry is refused.
      expect((await acquirePlannedCloneGateKey(project, planned)).outcome).not.toBe('acquired');
    } finally {
      await first.release();
    }
    expect(await acquirePlannedCloneGateKey(project, join(root, '..', 'takt-294-unmanaged-planned', 'clone')))
      .toMatchObject({ outcome: 'unavailable' });
  });

  it('creates an unused managed plan and keeps occupied or unmanaged clone contents', async () => {
    const project = join(root, 'plan-contract');
    const managed = join(project, '.takt', 'worktrees');
    const plan = (number: number, parent: string) => ({
      prNumber: number, headBranch: 'feature/pr', baseBranch: 'main', headSha: '1'.repeat(40),
      headRepositoryUrl: 'https://example.invalid/fake.git',
      headRepositoryPushUrls: ['https://example.invalid/fake.git'],
      workflow: 'merge-review-fix-simple', method: 'squash' as const,
      worktreePath: join(parent, `20260101T0000-merge-pr-${number}-0123456789abcdef`),
      threatCheckMaxDiffBytes: 1024,
    });
    mkdirSync(managed, { recursive: true });
    const runner = new TaskRunner(project);
    const unused = plan(1, managed);
    const gate = await acquirePlannedCloneGateKey(project, unused.worktreePath);
    expect(gate.outcome).toBe('acquired');
    if (gate.outcome !== 'acquired') throw new Error('Expected a managed plan gate');
    try {
      runner.startPrMergeTask(unused, gate.lease);
    } finally {
      await gate.release();
    }
    expect(existsSync(unused.worktreePath)).toBe(false);

    const occupied = plan(2, managed);
    mkdirSync(occupied.worktreePath);
    const managedMarker = join(occupied.worktreePath, 'marker');
    writeFileSync(managedMarker, 'FAKE_MANAGED');
    const occupiedGate = await acquirePlannedCloneGateKey(project, occupied.worktreePath);
    expect(occupiedGate.outcome).toBe('acquired');
    if (occupiedGate.outcome !== 'acquired') throw new Error('Expected a managed plan gate');
    try {
      expect(() => runner.startPrMergeTask(occupied, occupiedGate.lease)).toThrow(/already in use/u);
    } finally {
      await occupiedGate.release();
    }
    expect(readFileSync(managedMarker, 'utf8')).toBe('FAKE_MANAGED');

    const outside = plan(3, join(root, 'outside-plan'));
    mkdirSync(outside.worktreePath, { recursive: true });
    const outsideMarker = join(outside.worktreePath, 'marker');
    writeFileSync(outsideMarker, 'FAKE_OUTSIDE');
    expect(await acquirePlannedCloneGateKey(project, outside.worktreePath))
      .toMatchObject({ outcome: 'unavailable' });
    expect(readFileSync(outsideMarker, 'utf8')).toBe('FAKE_OUTSIDE');
    expect(runner.listAllTaskItems()).toMatchObject([{ worktreePath: unused.worktreePath }]);
  });

  it('saves a prepared swap only for the execution that claimed the task', async () => {
    const project = join(root, 'record-project');
    const cloneName = '20260101T0000-merge-pr-123-0123456789abcdef';
    const clone = join(root, 'takt-worktrees', cloneName);
    mkdirSync(project, { recursive: true });
    mkdirSync(clone, { recursive: true });
    const runner = new TaskRunner(project);
    const created = runner.addTask('Merge PR #123', {
      worktree: true, worktree_path: clone, source: 'pr_review', pr_number: 123,
      branch: 'feature/pr', base_branch: 'main', workflow: 'merge-review-fix-simple',
      merge_task: true, merge_method: 'squash', merge_threat_check_max_diff_bytes: 1024,
      merge_head_repository_url: 'https://example.invalid/fork.git',
      merge_head_repository_push_urls: ['https://example.invalid/fork.git'],
      merge_initial_head_sha: '1'.repeat(40), merge_clone_prepared: false,
    });
    const claimed = runner.claimNextTasks(1)[0]!;
    const operationId = 'a'.repeat(32);
    expect(() => runner.recordPrMergeClonePreparedForOperation(created.name, {
      operationId, prNumber: 123, cwd: clone, executionId: 'another-execution',
    })).toThrow(/another execution/u);
    expect(runner.recordPrMergeClonePreparedForOperation(created.name, {
      operationId, prNumber: 123, cwd: clone, executionId: claimed.executionId,
    })).toEqual({ prepared: true, operationId });
  });

  function stashOldClone(fixture: Fixture): string {
    writeFileSync(join(fixture.cwd, 'stash-note.txt'), 'stash history\n');
    git(fixture.cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
      'add', '--', 'stash-note.txt');
    git(fixture.cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
      'stash', 'push', '-m', 'stash history');
    return git(fixture.cwd, 'rev-parse', 'refs/stash');
  }

  it('keeps a stashed clone on its normal branch', async () => {
    const fixture = await makeFixture();
    const stashOid = stashOldClone(fixture);
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooksFor(fixture));
    expect(result).toMatchObject({ outcome: 'held' });
    expect(existsSync(fixture.cwd)).toBe(true);
    expect(git(fixture.cwd, 'rev-parse', 'refs/stash')).toBe(stashOid);
  });

  it('keeps a stashed clone when the checked-out branch is detached', async () => {
    const fixture = await makeFixture();
    const stashOid = stashOldClone(fixture);
    const hooks = { ...hooksFor(fixture), checkedOutBranch: async () => undefined };
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooks);
    expect(result).toMatchObject({ outcome: 'held' });
    expect(existsSync(fixture.cwd)).toBe(true);
    expect(git(fixture.cwd, 'rev-parse', 'refs/stash')).toBe(stashOid);
  });

  it('keeps a stashed clone when the checked-out branch cannot be read', async () => {
    const fixture = await makeFixture();
    const stashOid = stashOldClone(fixture);
    const hooks = {
      ...hooksFor(fixture),
      checkedOutBranch: async (): Promise<string | undefined> => {
        throw new Error('branch unavailable');
      },
    };
    const result = await swapUnpreparedPrMergeClone(requestFor(fixture), hooks);
    expect(result).toMatchObject({ outcome: 'held' });
    expect(existsSync(fixture.cwd)).toBe(true);
    expect(git(fixture.cwd, 'rev-parse', 'refs/stash')).toBe(stashOid);
  });
});
