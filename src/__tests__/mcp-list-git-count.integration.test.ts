import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { listTaktTasks } from '../features/mcp/operations.js';
import { GoalStore } from '../infra/goals/store.js';
import { TaskRecordSchema } from '../infra/task/schema.js';
import { TaskStore } from '../infra/task/store.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { firstTextContent } from './helpers/mcp-content.js';

it.skipIf(process.platform === 'win32')('does not repeat Git ancestry checks when polling unchanged goal tasks', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'takt-mcp-git-count-'));
  try {
    const runGit = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    runGit('init', '--quiet');
    runGit('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false',
      '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '--quiet', '-m', 'Goal task');
    const sha = runGit('rev-parse', 'HEAD');
    const goal = goalRecord();
    runGit('branch', goal.branch);
    await new GoalStore(cwd).create(goal);
    new TaskStore(cwd).update(() => ({
      tasks: Array.from({ length: 71 }, (_, index) => TaskRecordSchema.parse({
        name: `task-${index}`,
        content: 'Implement goal task',
        status: 'completed',
        goal_id: goal.id,
        created_at: '2026-10-30T00:00:00Z',
        started_at: '2026-10-30T00:01:00Z',
        completed_at: '2026-10-30T00:02:00Z',
        completion: { success: true, interrupted: false, sha },
      })),
    }));
    const counts = join(cwd, 'git-counts');
    writeFileSync(join(cwd, 'git'), `#!/bin/sh
(
  while [ "$1" = -c ]; do shift 2; done
  printf '%s\\n' "$1" >> "$PWD/git-counts"
)
export PATH="\${PATH#*:}"
exec git "$@"
`, { mode: 0o700 });
    vi.stubEnv('PATH', `${cwd}${delimiter}${process.env.PATH ?? ''}`);

    async function listAllPages() {
      const pages = await Promise.all([0, 50].map(async (offset) => {
        const response = await listTaktTasks({ cwd, limit: 50, offset });
        expect(response.isError).toBeUndefined();
        return firstTextContent(response.content);
      }));
      return pages;
    }

    const first = await listAllPages();
    const pageSchema = z.object({ tasks: z.array(z.object({ goalIntegration: z.literal('integrated') })) });
    expect(first.map((page) => pageSchema.parse(JSON.parse(page)).tasks.length)).toEqual([50, 21]);
    expect(readFileSync(counts, 'utf8')).toContain('merge-base\n');

    writeFileSync(counts, '');
    expect(await listAllPages()).toEqual(first);
    const commands = readFileSync(counts, 'utf8').trim().split('\n');
    expect(commands.filter((command) => command === 'merge-base')).toHaveLength(0);
    expect(commands.sort()).toEqual(['config', 'config', 'rev-parse', 'rev-parse']);
  } finally {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
});
