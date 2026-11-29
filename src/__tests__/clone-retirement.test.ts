import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import * as clone from '../infra/task/clone.js';
import { getCloneMetaPath, saveCloneMeta } from '../infra/task/clone-meta.js';
import { TaskStore } from '../infra/task/store.js';

import { keptCloneFirstLine } from '../features/tasks/list/keptCloneNotice.js';

function tree(root: string): unknown {
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink()) return { link: fs.readlinkSync(root) };
  if (stat.isFile()) return fs.readFileSync(root);
  return fs.readdirSync(root).sort().map(name => [name, tree(join(root, name))]);
}

const cases = [
  ['metadata only with ENOTDIR', 'unknown'], ['metadata only with ENOENT', 'none'],
  ['no claims', 'none'], ['metadata only', 'unknown'], ['missing directory', 'none'],
  ['lstat fails with ENOTDIR', 'unverified'], ['different metadata path', 'unknown'],
  ['no metadata', 'verified'], ['invalid metadata', 'verified'], ['same real path', 'unknown'],
  ['invalid task ledger', 'unknown'], ['outside directory', 'unverified'], ['regular file', 'unverified'],
  ['link outside', 'unverified'], ['invalid directory name', 'unverified'], ['nested directory', 'unverified'],
  ['direct child', 'verified'], ['second task nested inside first', 'verified'],
] as const;

it.each(cases)('retires a clone with %s as %s and preserves every file', (scenario, outcome) => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'clone-retirement-')));
  try {
    const projectDir = join(root, 'project');
    const base = join(root, 'takt-worktrees');
    const a = join(base, 'clone-a');
    const b = join(base, 'clone-b');
    const outside = join(root, 'outside');
    for (const dir of [a, b, outside, join(a, 'nested'), join(base, '@name')]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(join(dir, 'marker.mp4'), Buffer.from([0, 255, 1]));
    }
    const plain = join(base, 'file');
    fs.writeFileSync(plain, 'fake'.repeat(3));
    fs.symlinkSync(outside, join(base, 'link'));
    fs.symlinkSync(a, join(base, 'alias'));
    const paths: Record<string, string | undefined> = {
      'metadata only with ENOTDIR': undefined, 'metadata only with ENOENT': undefined,
      'no claims': undefined, 'metadata only': undefined, 'missing directory': join(base, 'absent'),
      'lstat fails with ENOTDIR': join(plain, 'child'), 'outside directory': outside, 'regular file': plain,
      'link outside': join(base, 'link'), 'invalid directory name': join(base, '@name'), 'nested directory': join(a, 'nested'),
    };
    const worktreePath = Object.hasOwn(paths, scenario) ? paths[scenario] : a;
    const task = { name: 'task-a', branch: 'branch-a', worktreePath };
    const record = { name: task.name, status: 'pending' as const, branch: task.branch, content: 'work',
      created_at: '2026-01-01T00:00:00Z', started_at: null, completed_at: null, worktree_path: worktreePath };
    const store = new TaskStore(projectDir);
    const records = [record];
    if (scenario === 'same real path' || scenario === 'second task nested inside first') {
      records.push({ ...record, name: 'task-b', branch: 'branch-b', worktree_path:
        scenario === 'same real path' ? join(base, 'alias') : join(a, 'nested') });
    }
    store.update(() => ({ tasks: records }));
    if (scenario === 'invalid task ledger') fs.writeFileSync(store.getTasksFilePath(), 'tasks: [');
    saveCloneMeta(projectDir, 'unrelated', b);
    if (scenario !== 'no claims' && scenario !== 'no metadata') {
      saveCloneMeta(projectDir, task.branch, scenario === 'different metadata path' ? b : worktreePath ?? a);
    }
    if (scenario === 'metadata only with ENOTDIR') saveCloneMeta(projectDir, task.branch, join(plain, 'child'));
    if (scenario === 'metadata only with ENOENT') saveCloneMeta(projectDir, task.branch, join(base, 'absent'));
    if (scenario === 'invalid metadata') fs.writeFileSync(getCloneMetaPath(projectDir, task.branch), '{');
    const before = tree(root);
    const retire = (clone as typeof clone & { retireClone(request: { projectDir: string; task: typeof task }): unknown }).retireClone;
    const result = retire({ projectDir, task });
    expect(tree(root)).toEqual(before);
    if (outcome === 'verified') {
      expect(result).toEqual({ outcome: 'kept', location: { verified: true, path: a, name: basename(a) } });
    } else if (outcome === 'unverified') {
      expect(result).toEqual({ outcome: 'kept', location: { verified: false } });
    } else {
      expect(result).toEqual({ outcome: outcome === 'unknown' ? 'kept-ownership-unknown' : 'none' });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('escapes terminal controls in a verified clone location with an unsafe ancestor', () => {
  const path = '/tmp/line\nnext\x1b[2J/worktrees/clone-a';
  expect(keptCloneFirstLine({ outcome: 'kept', location: { verified: true, name: 'clone-a', path } }, 'en'))
    .toBe('Kept the work clone without deleting it: /tmp/line\\nnext/worktrees/clone-a');
});
