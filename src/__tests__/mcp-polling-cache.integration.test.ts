import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearGoalListCache, listTaktGoals, listTaktTasks } from '../features/mcp/operations.js';
import { clearTaskGoalIntegrationCache } from '../features/mcp/goalTaskIntegration.js';
import { GoalStore } from '../infra/goals/store.js';
import { GoalSchema } from '../infra/goals/schema.js';
import * as goalGit from '../infra/goals/git-command.js';
import { clearTaskStoreCache, TaskStore } from '../infra/task/store.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TaskRecordSchema } from '../infra/task/schema.js';
import * as yamlUtils from '../shared/utils/yaml.js';
import * as privateFile from '../shared/utils/private-file.js';
import { firstTextContent } from './helpers/mcp-content.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';

function createTempRepo(): string {
  return mkdtempSync(join(tmpdir(), 'takt-mcp-polling-cache-'));
}

function makeTaskRecord(overrides: Record<string, unknown> = {}) {
  return TaskRecordSchema.parse({
    name: 'task-1',
    content: 'Implement feature',
    status: 'completed',
    goal_id: goalId,
    created_at: '2026-10-30T00:00:00Z',
    started_at: '2026-10-30T00:01:00Z',
    completed_at: '2026-10-30T00:02:00Z',
    completion: {
      success: true,
      interrupted: false,
      sha: 'a'.repeat(40),
    },
    ...overrides,
  });
}

describe('MCP polling cache regressions (#52, #330, #331)', () => {
  const tempDirs: string[] = [];

  function trackTempRepo(): string {
    const dir = createTempRepo();
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    clearTaskGoalIntegrationCache();
    clearGoalListCache();
    clearTaskStoreCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  afterEach(() => {
    clearTaskGoalIntegrationCache();
    clearGoalListCache();
    clearTaskStoreCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('getTaskGoalIntegrations cache (#52 / #330)', () => {
    it('reuses isGoalCommitIncluded and goal.json projection across consecutive polls without re-spawning git or re-parsing goal.json', async () => {
      const cwd = trackTempRepo();
      await new GoalStore(cwd).create(goalRecord());
      const sha1 = '1'.repeat(40);
      const sha2 = '2'.repeat(40);
      const branchSha = 'b'.repeat(40);
      new TaskStore(cwd).update(() => ({
        tasks: [
          makeTaskRecord({ name: 'completed-1', completion: { success: true, interrupted: false, sha: sha1 } }),
          makeTaskRecord({ name: 'completed-2', completion: { success: true, interrupted: false, sha: sha2 } }),
          makeTaskRecord({
            name: 'merge-task',
            source: 'pr_review',
            merge_task: true,
            pr_number: 42,
            branch: 'takt/pr-42',
            base_branch: 'main',
            worktree: true,
            merge_until: 'merge',
            merge_method: 'squash',
            merge_head_repository_url: 'https://github.com/example/repo.git',
            merge_head_repository_push_urls: ['https://github.com/example/repo.git'],
            merge_initial_head_sha: 'a'.repeat(40),
            merge_threat_check_max_diff_bytes: 1024,
            merge_clone_prepared: false,
          }),
          makeTaskRecord({ name: 'pending-task', status: 'pending', started_at: null, completed_at: null, completion: undefined }),
        ],
      }));

      vi.spyOn(goalGit, 'buildGoalGitEnvironment').mockResolvedValue({});
      vi.spyOn(goalGit, 'resolveGoalBranchSha').mockResolvedValue(branchSha);
      const includedSpy = vi.spyOn(goalGit, 'isGoalCommitIncluded').mockImplementation(async (_cwd, source) => source === sha1);
      const goalParseSpy = vi.spyOn(GoalSchema, 'parse');
      const readFileSpy = vi.spyOn(privateFile, 'readPrivateFileState');

      const first = JSON.parse(firstTextContent((await listTaktTasks({ cwd })).content)) as { tasks: Record<string, unknown>[] };
      expect(first.tasks.map((t) => t.goalIntegration)).toEqual(['integrated', 'not_integrated', 'direct_push', 'not_integrated']);
      expect(includedSpy).toHaveBeenCalledTimes(2);
      const firstGoalParses = goalParseSpy.mock.calls.length;
      const firstGoalReads = readFileSpy.mock.calls.filter(([filePath]) => String(filePath).endsWith('goal.json')).length;
      expect(firstGoalParses).toBe(1);
      expect(firstGoalReads).toBe(1);

      const second = JSON.parse(firstTextContent((await listTaktTasks({ cwd })).content)) as { tasks: Record<string, unknown>[] };
      expect(second.tasks.map((t) => t.goalIntegration)).toEqual(['integrated', 'not_integrated', 'direct_push', 'not_integrated']);
      expect(includedSpy).toHaveBeenCalledTimes(2);
      expect(goalParseSpy).toHaveBeenCalledTimes(firstGoalParses);
      expect(readFileSpy.mock.calls.filter(([filePath]) => String(filePath).endsWith('goal.json')).length).toBe(firstGoalReads);
    });

    it('misses immediately when branch tip advances or is force-pushed, and retries after unknown errors', async () => {
      const cwd = trackTempRepo();
      await new GoalStore(cwd).create(goalRecord());
      const completionSha = '3'.repeat(40);
      const branchSha1 = 'c'.repeat(40);
      const branchSha2 = 'd'.repeat(40);
      const branchSha3 = 'e'.repeat(40);
      new TaskStore(cwd).update(() => ({
        tasks: [makeTaskRecord({ completion: { success: true, interrupted: false, sha: completionSha } })],
      }));

      vi.spyOn(goalGit, 'buildGoalGitEnvironment').mockResolvedValue({});
      const resolveSpy = vi.spyOn(goalGit, 'resolveGoalBranchSha')
        .mockResolvedValueOnce(branchSha1)
        .mockResolvedValueOnce(branchSha2)
        .mockResolvedValueOnce(branchSha3)
        .mockResolvedValueOnce(branchSha3);
      const includedSpy = vi.spyOn(goalGit, 'isGoalCommitIncluded')
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('transient git error'))
        .mockResolvedValueOnce(false);
      vi.spyOn(goalGit, 'runGoalGit').mockResolvedValue({ output: Buffer.alloc(0), code: 0, truncated: false });

      expect((JSON.parse(firstTextContent((await listTaktTasks({ cwd })).content)) as { tasks: Record<string, unknown>[] }).tasks[0]?.goalIntegration).toBe('not_integrated');
      expect((JSON.parse(firstTextContent((await listTaktTasks({ cwd })).content)) as { tasks: Record<string, unknown>[] }).tasks[0]?.goalIntegration).toBe('integrated');
      expect((JSON.parse(firstTextContent((await listTaktTasks({ cwd })).content)) as { tasks: Record<string, unknown>[] }).tasks[0]?.goalIntegration).toBe('unknown');
      expect((JSON.parse(firstTextContent((await listTaktTasks({ cwd })).content)) as { tasks: Record<string, unknown>[] }).tasks[0]?.goalIntegration).toBe('not_integrated');
      expect(resolveSpy).toHaveBeenCalledTimes(4);
      expect(includedSpy).toHaveBeenCalledTimes(4);
    });

    it('reflects goal.json branch update and goal deletion immediately', async () => {
      const cwd = trackTempRepo();
      const store = new GoalStore(cwd);
      await store.create(goalRecord());
      const completionSha = '4'.repeat(40);
      new TaskStore(cwd).update(() => ({
        tasks: [makeTaskRecord({ completion: { success: true, interrupted: false, sha: completionSha } })],
      }));

      vi.spyOn(goalGit, 'buildGoalGitEnvironment').mockResolvedValue({});
      const resolveSpy = vi.spyOn(goalGit, 'resolveGoalBranchSha').mockImplementation(async (_cwd, branch) => (
        branch === 'takt/updated-branch' ? 'f'.repeat(40) : 'b'.repeat(40)
      ));
      vi.spyOn(goalGit, 'isGoalCommitIncluded').mockImplementation(async (_cwd, _source, target) => target === 'f'.repeat(40));

      const first = JSON.parse(firstTextContent((await listTaktTasks({ cwd })).content)) as { tasks: Record<string, unknown>[] };
      expect(first.tasks[0]?.goalIntegration).toBe('not_integrated');
      expect(resolveSpy).toHaveBeenLastCalledWith(cwd, goalRecord().branch, undefined, {});

      await store.update(goalId, (current) => ({ ...current, branch: 'takt/updated-branch' }));
      const second = JSON.parse(firstTextContent((await listTaktTasks({ cwd })).content)) as { tasks: Record<string, unknown>[] };
      expect(second.tasks[0]?.goalIntegration).toBe('integrated');
      expect(resolveSpy).toHaveBeenLastCalledWith(cwd, 'takt/updated-branch', undefined, {});

      await store.delete(goalId, () => {});
      const third = JSON.parse(firstTextContent((await listTaktTasks({ cwd })).content)) as { tasks: Record<string, unknown>[] };
      expect(third.tasks[0]?.goalIntegration).toBe('unknown');
    });

    it('isolates cache entries across repositories and expires entries deterministically by TTL', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));

      const cwdA = trackTempRepo();
      const cwdB = trackTempRepo();
      await new GoalStore(cwdA).create(goalRecord());
      await new GoalStore(cwdB).create(goalRecord());
      const sha = '5'.repeat(40);
      const branchSha = '6'.repeat(40);
      new TaskStore(cwdA).update(() => ({ tasks: [makeTaskRecord({ completion: { success: true, interrupted: false, sha } })] }));
      new TaskStore(cwdB).update(() => ({ tasks: [makeTaskRecord({ completion: { success: true, interrupted: false, sha } })] }));

      vi.spyOn(goalGit, 'buildGoalGitEnvironment').mockResolvedValue({});
      vi.spyOn(goalGit, 'resolveGoalBranchSha').mockResolvedValue(branchSha);
      const includedSpy = vi.spyOn(goalGit, 'isGoalCommitIncluded').mockImplementation(async (repoCwd) => repoCwd === cwdA);

      const resA1 = JSON.parse(firstTextContent((await listTaktTasks({ cwd: cwdA })).content)) as { tasks: Record<string, unknown>[] };
      const resB1 = JSON.parse(firstTextContent((await listTaktTasks({ cwd: cwdB })).content)) as { tasks: Record<string, unknown>[] };
      expect(resA1.tasks[0]?.goalIntegration).toBe('integrated');
      expect(resB1.tasks[0]?.goalIntegration).toBe('not_integrated');
      expect(includedSpy).toHaveBeenCalledTimes(2);

      // After 5m + 1ms: false (cwdB) expires, true (cwdA) still cached
      vi.advanceTimersByTime(5 * 60_000 + 1);
      await listTaktTasks({ cwd: cwdA });
      expect(includedSpy).toHaveBeenCalledTimes(2);
      await listTaktTasks({ cwd: cwdB });
      expect(includedSpy).toHaveBeenCalledTimes(3);

      // After 30m total: true (cwdA) also expires
      vi.advanceTimersByTime(25 * 60_000);
      await listTaktTasks({ cwd: cwdA });
      expect(includedSpy).toHaveBeenCalledTimes(4);
    });
  });

  describe('GoalStore / listTaktGoals stat cache (#331)', () => {
    it('skips re-parsing unchanged goal.json files and immediately reflects create, update, delete, corruption, and TTL expiry', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));

      const cwd = trackTempRepo();
      const store = new GoalStore(cwd);
      const secondId = '550e8400-e29b-41d4-a716-446655440001';
      await store.create(goalRecord());
      await store.create({
        ...goalRecord(),
        id: secondId,
        status: 'completed',
        branch: 'takt/second',
        completion: {
          goalBranch: 'takt/second',
          goalSha: 'a'.repeat(40),
          targetBranch: 'main',
          targetSha: 'b'.repeat(40),
          summary: 'Integrated',
          instructions: [],
          changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
        },
      });

      const goalParseSpy = vi.spyOn(GoalSchema, 'parse');
      const first = JSON.parse(firstTextContent((await listTaktGoals({ cwd }, {})).content)) as { goals: { id: string; objective: string }[]; totalCount: number };
      expect(first.totalCount).toBe(2);
      expect(goalParseSpy).toHaveBeenCalledTimes(2);

      // Second call with different state filter reuses cached projections without re-parsing
      const filtered = JSON.parse(firstTextContent((await listTaktGoals({ cwd, state: 'finished' }, {})).content)) as { goals: { id: string }[]; totalCount: number };
      expect(filtered.goals.map((g) => g.id)).toEqual([secondId]);
      expect(filtered.totalCount).toBe(1);
      expect(goalParseSpy).toHaveBeenCalledTimes(2);

      // Update reflects immediately
      await store.update(goalId, (current) => ({ ...current, objective: '更新後の目的' }));
      goalParseSpy.mockClear();
      const afterUpdate = JSON.parse(firstTextContent((await listTaktGoals({ cwd }, {})).content)) as { goals: { id: string; objective: string }[] };
      expect(afterUpdate.goals.find((g) => g.id === goalId)?.objective).toBe('更新後の目的');
      expect(goalParseSpy).toHaveBeenCalledTimes(1);

      // Corruption is fail-closed (not served from stale cache) and recovers after repair
      const brokenPath = join(cwd, '.takt', 'goals', goalId, 'goal.json');
      writeFileSync(brokenPath, '{broken json', 'utf-8');
      const brokenResult = await listTaktGoals({ cwd }, {});
      expect(brokenResult.isError).toBe(true);
      const brokenBody = JSON.parse(firstTextContent(brokenResult.content)) as { goals: { id: string }[]; errors: { goalId: string }[] };
      expect(brokenBody.goals.map((g) => g.id)).toEqual([secondId]);
      expect(brokenBody.errors.map((e) => e.goalId)).toEqual([goalId]);

      writeFileSync(brokenPath, JSON.stringify({ ...goalRecord(), objective: '修復後の目的' }), 'utf-8');
      const repaired = JSON.parse(firstTextContent((await listTaktGoals({ cwd }, {})).content)) as { goals: { id: string; objective: string }[] };
      expect(repaired.goals.find((g) => g.id === goalId)?.objective).toBe('修復後の目的');

      // Delete removes entry immediately
      await store.delete(secondId, () => {});
      const afterDelete = JSON.parse(firstTextContent((await listTaktGoals({ cwd }, {})).content)) as { goals: { id: string }[]; totalCount: number };
      expect(afterDelete.goals.map((g) => g.id)).toEqual([goalId]);
      expect(afterDelete.totalCount).toBe(1);

      // TTL expiry forces re-parse after 5 minutes
      goalParseSpy.mockClear();
      vi.advanceTimersByTime(5 * 60_000 + 1);
      await listTaktGoals({ cwd }, {});
      expect(goalParseSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('TaskStore stat cache and N1 freeze isolation (#331)', () => {
    it('skips parseYaml on unchanged tasks.yaml and reflects updates, external writes, deletions, corruption, and TTL expiry', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));

      const cwd = trackTempRepo();
      const store = new TaskStore(cwd);
      store.update(() => ({ tasks: [makeTaskRecord({ name: 't1' })] }));

      const parseSpy = vi.spyOn(yamlUtils, 'parseYaml');
      expect(new TaskStore(cwd).read().tasks.map((t) => t.name)).toEqual(['t1']);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Consecutive read hits cache without calling parseYaml
      expect(new TaskStore(cwd).read().tasks.map((t) => t.name)).toEqual(['t1']);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Rapid same-millisecond updates invalidate cache immediately
      for (let i = 0; i < 5; i += 1) {
        store.update(() => ({ tasks: [makeTaskRecord({ name: `rapid-${i}` })] }));
        expect(new TaskStore(cwd).read().tasks[0]?.name).toBe(`rapid-${i}`);
      }

      // External direct write is detected
      const tasksFile = store.getTasksFilePath();
      const beforeExternal = new TaskStore(cwd).read();
      expect(beforeExternal.tasks[0]?.name).toBe('rapid-4');
      writeFileSync(tasksFile, 'tasks:\n  - name: external-edit\n    content: updated\n    status: pending\n    created_at: "2026-10-30T00:00:00Z"\n    started_at: null\n    completed_at: null\n', 'utf-8');
      expect(new TaskStore(cwd).read().tasks[0]?.name).toBe('external-edit');

      // Corruption is fail-closed and recovers when fixed
      writeFileSync(tasksFile, 'tasks: [unterminated', 'utf-8');
      expect(() => new TaskStore(cwd).read()).toThrow(/Invalid tasks\.yaml/);
      writeFileSync(tasksFile, 'tasks:\n  - name: recovered\n    content: ok\n    status: pending\n    created_at: "2026-10-30T00:00:00Z"\n    started_at: null\n    completed_at: null\n', 'utf-8');
      expect(new TaskStore(cwd).read().tasks[0]?.name).toBe('recovered');

      // Deletion returns empty list immediately
      rmSync(tasksFile);
      expect(new TaskStore(cwd).read()).toEqual({ tasks: [] });

      // TTL expiry forces re-parse after 5 minutes
      store.update(() => ({ tasks: [makeTaskRecord({ name: 'ttl-task' })] }));
      parseSpy.mockClear();
      expect(new TaskStore(cwd).read().tasks[0]?.name).toBe('ttl-task');
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(new TaskStore(cwd).read().tasks[0]?.name).toBe('ttl-task');
      expect(parseSpy).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(5 * 60_000 + 1);
      expect(new TaskStore(cwd).read().tasks[0]?.name).toBe('ttl-task');
      expect(parseSpy).toHaveBeenCalledTimes(2);
    });

    it('keeps general TaskStore.read() and TaskRunner.listTaskStateItems() mutable (N1) while isolating cache and exposing frozen readReadOnly()', () => {
      const cwdA = trackTempRepo();
      const cwdB = trackTempRepo();
      new TaskStore(cwdA).update(() => ({
        tasks: [
          makeTaskRecord({ name: 'repo-a' }),
          makeTaskRecord({ name: 'repo-a-failed', status: 'failed', completion: undefined, failure: { error: 'boom', step: 'review' } }),
        ],
      }));
      new TaskStore(cwdB).update(() => ({
        tasks: [makeTaskRecord({ name: 'repo-b' })],
      }));

      // General TaskStore.read() returns mutable objects and does not pollute cache
      const dataA = new TaskStore(cwdA).read();
      dataA.tasks[0]!.name = 'mutated-by-caller';
      dataA.tasks[0]!.completion!.sha = '0'.repeat(40);
      expect(new TaskStore(cwdA).read().tasks[0]?.name).toBe('repo-a');
      expect(new TaskStore(cwdA).read().tasks[0]?.completion?.sha).toBe('a'.repeat(40));

      // Derived TaskState nested fields from TaskRunner.listTaskStateItems() are mutable (no freeze leak)
      const states = new TaskRunner(cwdA).listTaskStateItems();
      states[0]!.completion!.sha = '9'.repeat(40);
      states[1]!.failure!.step = 'mutated-step';
      expect(new TaskRunner(cwdA).listTaskStateItems()[0]?.completion?.sha).toBe('a'.repeat(40));
      expect(new TaskRunner(cwdA).listTaskStateItems()[1]?.failure?.step).toBe('review');

      // Dedicated readReadOnly() returns deeply frozen shared reference
      const frozen1 = new TaskStore(cwdA).readReadOnly();
      const frozen2 = new TaskStore(cwdA).readReadOnly();
      expect(frozen1).toBe(frozen2);
      expect(Object.isFrozen(frozen1)).toBe(true);
      expect(Object.isFrozen(frozen1.tasks)).toBe(true);
      expect(Object.isFrozen(frozen1.tasks[0])).toBe(true);
      expect(Object.isFrozen(frozen1.tasks[0]?.completion)).toBe(true);
      expect(() => {
        (frozen1.tasks[0] as { name: string }).name = 'forbidden';
      }).toThrow(TypeError);

      // Multi-repo isolation
      expect(new TaskStore(cwdB).read().tasks[0]?.name).toBe('repo-b');
    });

    it('evicts the least-recently-used repository when TaskStore cache exceeds its 64-entry bound', () => {
      const repos = Array.from({ length: 65 }, (_, index) => {
        const dir = trackTempRepo();
        new TaskStore(dir).update(() => ({ tasks: [makeTaskRecord({ name: `repo-${index}` })] }));
        return dir;
      });

      const parseSpy = vi.spyOn(yamlUtils, 'parseYaml');
      // Populate 64 entries (0..63)
      for (let i = 0; i < 64; i += 1) {
        expect(new TaskStore(repos[i]!).read().tasks[0]?.name).toBe(`repo-${i}`);
      }
      expect(parseSpy).toHaveBeenCalledTimes(64);

      // Re-reading repo-0 hits cache and promotes it as most recently used; repo-1 becomes LRU
      expect(new TaskStore(repos[0]!).read().tasks[0]?.name).toBe('repo-0');
      expect(parseSpy).toHaveBeenCalledTimes(64);

      // Reading repo-64 evicts repo-1 (LRU)
      expect(new TaskStore(repos[64]!).read().tasks[0]?.name).toBe('repo-64');
      expect(parseSpy).toHaveBeenCalledTimes(65);

      // repo-0 is still cached, repo-1 was evicted and must re-parse
      expect(new TaskStore(repos[0]!).read().tasks[0]?.name).toBe('repo-0');
      expect(parseSpy).toHaveBeenCalledTimes(65);
      expect(new TaskStore(repos[1]!).read().tasks[0]?.name).toBe('repo-1');
      expect(parseSpy).toHaveBeenCalledTimes(66);
    });
  });
});
