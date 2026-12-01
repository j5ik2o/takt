// #292 stage 2: a parent-directory fsync failure is a publication failure, not "platform unsupported". The
// injected I/O error must stop the caller before the Git effect; the next owner re-reads the record and sees the
// unconfirmed reservation. EINVAL/ENOTSUP/EBADF/EPERM stay tolerated. Only node:fs is stubbed; no Git or network.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { readCiRecoveryLedgerForResume } from '../infra/workflow/system/ci-recovery-ledger.js';

const fsFault = vi.hoisted(() => ({ failAt: 0, code: 'EIO', failOpen: false, dirFsyncs: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((path: Parameters<typeof actual.openSync>[0], flags: Parameters<typeof actual.openSync>[1],
      mode?: Parameters<typeof actual.openSync>[2]) => {
      if (fsFault.failOpen && flags === 'r' && typeof path === 'string'
        && actual.statSync(path).isDirectory()) {
        const error = new Error('injected directory open failure') as NodeJS.ErrnoException;
        error.code = fsFault.code;
        throw error;
      }
      return actual.openSync(path, flags, mode);
    }) as typeof actual.openSync,
    fsyncSync: (descriptor: number) => {
      if (actual.fstatSync(descriptor).isDirectory()) {
        fsFault.dirFsyncs += 1;
        if (fsFault.failAt !== 0 && fsFault.dirFsyncs === fsFault.failAt) {
          const error = new Error('injected parent fsync failure') as NodeJS.ErrnoException;
          error.code = fsFault.code;
          throw error;
        }
      }
      return actual.fsyncSync(descriptor);
    },
  };
});

const pushEffect = vi.hoisted(() => ({ commitAndPushEffect: vi.fn() }));
vi.mock('../infra/workflow/system/system-pr-code-effects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/workflow/system/system-pr-code-effects.js')>(),
  commitAndPushEffect: pushEffect.commitAndPushEffect,
}));

const headSha = 'a'.repeat(40);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'takt-ci-fsync-292-'));
  const runPaths = buildRunPaths(root, 'run');
  const service = createDefaultSystemStepServices({ cwd: '/clone', projectCwd: '/project', task: 'Review PR',
    runPaths,
    prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha,
      headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/remote'] },
  });
  const config = normalizeWorkflowConfig({ name: 'ci-recovery', initial_step: 'push_ci_fix', max_steps: 3, steps: [
    { name: 'push_ci_fix', mode: 'system', effects: [{ type: 'commit_and_push', pr: 123 }],
      rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
  ] }, '/project');
  const state = createInitialState(config, { provider: 'mock', projectCwd: '/project' });
  state.currentStep = 'push_ci_fix';
  state.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix it' });
  return { root, runPaths, service, state };
}

describe('#292 parent-directory fsync failure at the ledger publication', () => {
  let roots: string[];
  beforeEach(() => {
    roots = [];
    fsFault.failAt = 0;
    fsFault.code = 'EIO';
    fsFault.failOpen = false;
    fsFault.dirFsyncs = 0;
    pushEffect.commitAndPushEffect.mockReset();
    pushEffect.commitAndPushEffect.mockResolvedValue({ success: true, failed: false, headSha });
  });
  afterEach(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it('予約確定の親fsyncがEIOならpush作用を起こさず、次の所有者は未確定予約を再読して止まる', async () => {
    const h = fixture();
    roots.push(h.root);
    fsFault.failAt = 4; // begin lock+ledger (1, 2) and reserve lock (3) succeed; reserve ledger (4) writes then fails its parent fsync.

    await expect(h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .rejects.toThrow(/publication is not durable.*EIO/);
    expect(pushEffect.commitAndPushEffect).not.toHaveBeenCalled();

    const read = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
    expect(read?.record).toMatchObject({ consumedFixes: 1,
      operations: [{ kind: 'fix', status: 'pending' }] });
    expect(read?.refusal.fix).toContain('unconfirmed fix action');
    expect(existsSync(join(h.runPaths.runRootAbs, 'ci-recovery-ledger', 'ledger.json'))).toBe(true);
  });

  it('親fsyncのEINVALはディレクトリ非対応として許容し、予約とpushを一回だけ進める', async () => {
    const h = fixture();
    roots.push(h.root);
    fsFault.failAt = 4; // reserve ledger (4) parent fsync returns EINVAL and is tolerated.
    fsFault.code = 'EINVAL';

    expect(await h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .toMatchObject({ success: true });
    expect(pushEffect.commitAndPushEffect).toHaveBeenCalledOnce();
    const read = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
    expect(read?.record).toMatchObject({ consumedFixes: 1,
      operations: [{ kind: 'fix', status: 'confirmed' }], pushReceipts: [{ status: 'confirmed' }] });
  });

  it('ディレクトリopenのI/O失敗も非対応扱いにせず、push作用の前に止める', async () => {
    const h = fixture();
    roots.push(h.root);
    fsFault.failOpen = true;
    fsFault.failAt = 1;

    await expect(h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .rejects.toThrow(/publication is not durable.*EIO/);
    expect(pushEffect.commitAndPushEffect).not.toHaveBeenCalled();
  });

  it('push受領の永続化に失敗したら成功扱いにせず、結果不明として返す', async () => {
    const h = fixture();
    roots.push(h.root);
    fsFault.failAt = 6; // begin (1, 2), reserve (3, 4), and push receipt lock (5) succeed; push receipt ledger (6) fails.

    expect(await h.service.executeEffect({ type: 'commit_and_push', pr: 123 }, { pr: 123 }, h.state))
      .toMatchObject({ success: false, failed: true,
        error: expect.stringMatching(/push receipt could not be persisted.*unknown/) });
    expect(pushEffect.commitAndPushEffect).toHaveBeenCalledOnce();
    const read = await readCiRecoveryLedgerForResume({ runPaths: h.runPaths, recoveryRunId: 'run' });
    expect(read?.refusal.fix).toContain('unconfirmed fix action');
  });
});
