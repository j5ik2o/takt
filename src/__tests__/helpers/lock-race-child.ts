import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withManagerLifecycleLock } from '../../infra/conversations/managerLifecycleLock.js';
import { withWorkspaceEpicLock } from '../../infra/epics/lock.js';
import { withGoalExecutionLock } from '../../infra/goals/execution-lock.js';
import { withGoalRecordLock } from '../../infra/goals/goal-lock.js';
import { TaskStore } from '../../infra/task/store.js';
import { withSqliteLocks } from '../../infra/locks/acquireAsync.js';
import { reserveRepositoryLockKeys } from '../../infra/locks/registry.js';
import { FileLockBusyError } from '../../infra/daemon/lock.js';
import { useLockImplementationInThisProcess, type LockRaceRoots } from './lock-roots.js';

const [scenario, roleArgument, directoryArgument, serializedRoots] = process.argv.slice(2);
if (scenario === undefined || roleArgument === undefined || directoryArgument === undefined || serializedRoots === undefined) {
  throw new Error('Missing lock-race child arguments');
}
const role: string = roleArgument;
const directory: string = directoryArgument;
const roots = JSON.parse(serializedRoots) as LockRaceRoots;
const wait = new Int32Array(new SharedArrayBuffer(4));
const marker = (name: string, owner = role) => join(directory, `${owner}-${name}`);

/** The protected section: announce entry, note any other owner inside, wait for the parent, then commit one write. */
function critical(): void {
  writeFileSync(marker('in'), '');
  for (const other of ['A', 'B', 'K']) {
    if (other !== role && existsSync(marker('in', other))) writeFileSync(marker('overlap'), other);
  }
  while (!existsSync(marker('go'))) Atomics.wait(wait, 0, 0, 10);
  appendFileSync(join(directory, 'ledger'), `${role}\n`);
  rmSync(marker('in'));
}

const scenarios: Record<string, () => unknown> = {
  'daemon-lifecycle': () => withManagerLifecycleLock(roots.config, roots.managerId, new AbortController().signal, async () => critical()),
  'private-file-async-epics': () => withWorkspaceEpicLock(roots.config, roots.workspaceId, async () => critical()),
  'private-file-sync-goal-execution': () => withGoalExecutionLock(roots.repository, critical),
  'file-lock-goal-record': () => withGoalRecordLock(roots.repository, roots.goalId, critical),
  'file-lock-direct-create-tasks': () => new TaskStore(roots.repository).update(() => { critical(); return undefined; }),
  // The asynchronous entry the daemon uses for the same keys; LOCK_RACE_IMMEDIATE tries once without waiting.
  'async-tasks': () => withSqliteLocks(roots.repository, [{ kind: 'tasks' }], async () => critical(), asyncOptions()),
  // Several processes reserve the same repository at once, released together by the parent's go marker.
  'reserve': async () => {
    while (!existsSync(marker('go'))) await new Promise((resolve) => setTimeout(resolve, 2));
    await reserveRepositoryLockKeys(roots.config, roots.repository);
  },
  'async-goal-execution': () => withSqliteLocks(roots.repository, [{ kind: 'goal-execution' }], async () => critical(), asyncOptions()),
};

function asyncOptions() {
  return { signal: new AbortController().signal, timeoutMs: 20_000, ...(process.env.LOCK_RACE_IMMEDIATE === '1' ? { failIfLocked: true as const } : {}) };
}

try {
  useLockImplementationInThisProcess();
  const run = scenarios[scenario];
  if (run === undefined) throw new Error(`Unknown lock-race scenario: ${scenario}`);
  writeFileSync(marker('ready'), '');
  // LOCK_RACE_PROBE names a key to try once before the real entry, so the parent sees the contention, not a delay.
  const probe = process.env.LOCK_RACE_PROBE;
  if (probe === 'tasks' || probe === 'goal-execution') {
    try {
      const release = await withSqliteLocks(roots.repository, [{ kind: probe }], async () => 'free',
        { signal: new AbortController().signal, timeoutMs: 1000, failIfLocked: true });
      writeFileSync(marker(release === 'free' ? 'uncontended' : 'contended'), '');
    } catch (error) {
      if (!(error instanceof FileLockBusyError)) throw error;
      writeFileSync(marker('contended'), '');
    }
  }
  await run();
  writeFileSync(marker('done'), '');
} catch (error) {
  writeFileSync(marker('error'), error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exitCode = 1;
}
