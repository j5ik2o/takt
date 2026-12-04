// #292 N2 through the production resumePoint entrance. A saved run restarts with both `startStep` and a
// `resumePoint`; the engine restores `step_iterations` from the resume frame, reads the trial ledger, and only
// then reaches the system effect. The irreversible Git effect is the only stub.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { createInitialState } from '../core/workflow/engine/state-manager.js';
import { WorkflowResultsStore } from '../core/workflow/run/workflow-results.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { createDefaultSystemStepServices } from '../infra/workflow/system/DefaultSystemStepServices.js';
import {
  beginCiRecoveryRun,
  ciRecoveryOperationId,
  readCiRecoveryLedgerForResume,
  reserveCiRecoveryOperation,
  settleCiRecoveryOperation,
} from '../infra/workflow/system/ci-recovery-ledger.js';

const commitAndPushEffect = vi.hoisted(() => vi.fn());
vi.mock('../infra/workflow/system/system-pr-code-effects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/workflow/system/system-pr-code-effects.js')>(),
  commitAndPushEffect,
}));

const headSha = 'a'.repeat(40);

const recoveryConfig = () => normalizeWorkflowConfig({
  name: 'ci-recovery', initial_step: 'collect_ci_failure', max_steps: 5,
  steps: [
    { name: 'collect_ci_failure', mode: 'system',
      system_inputs: [{ type: 'pr_ci_failure', source: 'current_pr', as: 'failure',
        head_sha: '{context:wait_ci.status.headSha}' }],
      rules: [{ condition: 'when(true)', next: 'push_ci_fix' }] },
    { name: 'push_ci_fix', mode: 'system',
      effects: [{ type: 'commit_and_push', pr: 123 }],
      rules: [{ condition: 'when(true)', next: 'COMPLETE' }] },
  ],
}, '/project');

const normalPushConfig = () => normalizeWorkflowConfig({
  name: 'normal-push', initial_step: 'push', max_steps: 3,
  steps: [{ name: 'push', mode: 'system',
    effects: [{ type: 'commit_and_push', pr: 123 }],
    rules: [{ condition: 'when(true)', next: 'COMPLETE' }] }],
}, '/project');

function resumePoint(): WorkflowResumePoint {
  return {
    version: 2,
    stack: [{ workflow: 'ci-recovery', workflow_ref: 'ci-recovery', step: 'push_ci_fix', kind: 'system',
      occurrence: 1, step_iterations: { push_ci_fix: 1 } }],
    iteration: 1,
    elapsed_ms: 0,
    workflow_call_invocations: {},
    workflow_step_participations: {},
  };
}

const engineOptions = (project: string, overrides: Record<string, unknown> = {}) => ({
  provider: 'mock' as const, projectCwd: project,
  runPathsDirectory: join(project, '.takt', 'runs'), reportDirName: 'target',
  prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha,
    headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/remote'] },
  structuredCaller: { judgeStatus: vi.fn(), evaluateCondition: vi.fn(), decomposeTask: vi.fn(),
    requestMoreParts: vi.fn() },
  systemStepServicesFactory: (options: Parameters<typeof createDefaultSystemStepServices>[0]) =>
    createDefaultSystemStepServices(options),
  ...overrides,
});

async function seedFix(runPaths: ReturnType<typeof buildRunPaths>, status: 'pending' | 'confirmed' | 'unknown') {
  const record = await beginCiRecoveryRun({ runPaths, recoveryRunId: runPaths.slug,
    repository: '/remote', prNumber: 123 });
  const operationId = ciRecoveryOperationId({ recoveryRunId: runPaths.slug, kind: 'fix',
    generation: record.generation, headSha });
  const reserved = await reserveCiRecoveryOperation({ runPaths, recoveryRunId: runPaths.slug, kind: 'fix',
    generation: record.generation, headSha, runs: [], operationId });
  if (!reserved.ok) throw new Error(reserved.reason);
  if (status !== 'pending') await settleCiRecoveryOperation({ runPaths, recoveryRunId: runPaths.slug, operationId, status });
}

function saveResumeResults(project: string, config: ReturnType<typeof recoveryConfig>) {
  const sourceContext = join(project, '.takt', 'runs', 'original', 'context');
  mkdirSync(sourceContext, { recursive: true });
  const saved = createInitialState(config, { projectCwd: project });
  const unavailable = [{ name: 'CI', reason: 'CI evidence saved before the resume is not reused' }];
  saved.systemContexts.set('wait_ci', { status: { number: 123, headSha, ci: { finished: true, passed: false } } });
  saved.systemContexts.set('collect_ci_failure', { failure: { number: 123, headSha, complete: false,
    checks: [], logCount: 0, unavailable, details: JSON.stringify({ unavailable }) } });
  saved.structuredOutputs.set('investigate_ci', { verdict: 'defect', summary: 'Fix the failing clock test' });
  new WorkflowResultsStore(sourceContext, config, saved).save();
}

function resumeEngine(project: string, config: ReturnType<typeof recoveryConfig>, target = 'target') {
  return new WorkflowEngine(config, project, 'Review PR 123', engineOptions(project, {
    reportDirName: target,
    startStep: 'push_ci_fix', resumePoint: resumePoint(),
    resumeSource: { sourceRunSlug: 'original', resumeMode: 'requeue' as const },
  }));
}

describe('#292 production resumePoint to the pre-action ledger check', () => {
  let project: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'takt-ci-resume-point-292-'));
    commitAndPushEffect.mockReset();
    commitAndPushEffect.mockResolvedValue({ success: true, failed: false, headSha });
  });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  it('確定fix記録だけではpushの未送信と適用済みを区別できず、同一runのresumePoint直接pushも作用ゼロで止まる', async () => {
    const config = recoveryConfig();
    saveResumeResults(project, config);
    await seedFix(buildRunPaths(project, 'target'), 'confirmed');
    const engine = resumeEngine(project, config);
    const aborted = vi.fn();
    engine.on('workflow:abort', (_state, reason) => aborted(reason));

    const state = await engine.run();

    expect(commitAndPushEffect).not.toHaveBeenCalled();
    expect(state.status, String(aborted.mock.calls.at(-1)?.[0])).toBe('aborted');
    expect(state.stepIterations.get('push_ci_fix')).toBe(1);
    const ledger = await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'target'),
      recoveryRunId: 'target' });
    expect(ledger?.record).toMatchObject({ consumedFixes: 1, operations: [{ kind: 'fix', status: 'confirmed' }] });
  });

  it('旧confirmedだけの本番requeueは作用ゼロの停止対照になる', async () => {
    const config = recoveryConfig();
    saveResumeResults(project, config);
    await seedFix(buildRunPaths(project, 'original'), 'confirmed');
    const engine = resumeEngine(project, config);
    const aborted = vi.fn();
    engine.on('workflow:abort', (_state, reason) => aborted(reason));

    const state = await engine.run();

    expect(commitAndPushEffect).not.toHaveBeenCalled();
    expect(state.status).toBe('aborted');
    expect(state.stepIterations.get('push_ci_fix')).toBe(1);
    expect(aborted.mock.calls.at(-1)?.[0]).toContain('trial record is unavailable');
  });

  it('同じsourceの旧confirmedから二つのtargetを続けて再開しても作用は出ない', async () => {
    const config = recoveryConfig();
    saveResumeResults(project, config);
    await seedFix(buildRunPaths(project, 'original'), 'confirmed');
    const outcomes = [];
    for (const target of ['target-a', 'target-b']) {
      const engine = resumeEngine(project, config, target);
      outcomes.push(await engine.run());
    }

    expect(outcomes.map(({ status }) => status)).toEqual(['aborted', 'aborted']);
    expect(commitAndPushEffect).not.toHaveBeenCalled();
  });

  it('保存証拠のない直接push再開は台帳が確定していても作用ゼロで止まる', async () => {
    const config = recoveryConfig();
    await seedFix(buildRunPaths(project, 'target'), 'confirmed');
    const engine = resumeEngine(project, config);

    const state = await engine.run();

    expect(state.status).toBe('aborted');
    expect(commitAndPushEffect).not.toHaveBeenCalled();
  });

  it.each(['pending', 'unknown'] as const)(
    '同一回復実行の%s fix記録があるresumePoint再開はstep_iterationsを復元しても作用ゼロで止まる',
    async (status) => {
      const config = recoveryConfig();
      saveResumeResults(project, config);
      await seedFix(buildRunPaths(project, 'target'), status);
      const engine = resumeEngine(project, config);
      const aborted = vi.fn();
      engine.on('workflow:abort', (_state, reason) => aborted(reason));

      const state = await engine.run();

      expect(state.status).toBe('aborted');
      expect(state.stepIterations.get('push_ci_fix')).toBe(1);
      expect(commitAndPushEffect).not.toHaveBeenCalled();
      expect(aborted.mock.calls.at(-1)?.[0]).toMatch(/not confirmed|unconfirmed/);
      const ledger = await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'target'),
        recoveryRunId: 'target' });
      expect(ledger?.record).toMatchObject({ consumedFixes: 1, operations: [{ kind: 'fix', status }] });
    },
  );

  it('別実行の未確定記録がある通常pushはresumePointを通らず既存どおり作用する', async () => {
    const foreign = buildRunPaths(project, 'other');
    await seedFix(foreign, 'unknown');
    const config = normalPushConfig();
    const engine = new WorkflowEngine(config, project, 'Review PR 123', engineOptions(project));

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(commitAndPushEffect).toHaveBeenCalledOnce();
    const read = await readCiRecoveryLedgerForResume({ runPaths: foreign, recoveryRunId: 'other' });
    expect(read?.refusal.fix).toContain('unconfirmed fix action');
  });
});
