// #292: the evidence rules that the reviewed design (docs/design/issue-292-ci-recovery-decision.md)
// requires from the current GitHub collector, and the restored `pr_ci_failure` shape.
//
// N4/N5: a GitHub cancellation or fail-fast whose origin cannot be proven must stay `insufficient`.
// The positive cases that need a typed, trusted cancellation contract are not written here: the
// product has no such contract yet (design line 19). They remain for the implementation that adds it.
//
// N5: a job-specific check whose job is absent, an unknown conclusion, and an unfinished job are
// evidence holes even when another job in the same run has a log.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrStatus } from '../core/workflow/system/pr-execution-context.js';
import { collectPrCiFailure } from '../infra/github/pr-ci.js';
import { invalidateRestoredCiFailure } from '../core/workflow/system/pr-ci.js';

const { runPrCommand } = vi.hoisted(() => ({ runPrCommand: vi.fn() }));
vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand }));

const headSha = 'a'.repeat(40);
const runUrl = 'https://github.com/org/repo/actions/runs/10';
const ranSteps = [{ name: 'test', status: 'completed', conclusion: 'failure', number: 1 }];
const cancelledMidSteps = [
  { name: 'Set up job', status: 'completed', conclusion: 'success', number: 1 },
  { name: 'Run tests', status: 'completed', conclusion: 'cancelled', number: 2 },
];

const job = (id: number, name: string, conclusion: string | null, steps: unknown[],
  status = 'completed') => ({ databaseId: id, name, url: `${runUrl}/job/${id}`, status, conclusion, steps });
const listed = (name: string, jobId?: number, conclusion = 'FAILURE') => ({ kind: 'CheckRun', name,
  url: jobId === undefined ? runUrl : `${runUrl}/job/${jobId}`, finished: true, passed: false, conclusion });
const annotation = (message: string) => ({ path: '.github', annotation_level: 'failure', message });
const exitCode2 = annotation('Process completed with exit code 2.');
const failFast = (name: string) => annotation(`The strategy configuration was canceled because "${name}" failed.`);

interface Scenario {
  checks: ReturnType<typeof listed>[];
  jobs: ReturnType<typeof job>[];
  logs: Record<number, string>;
  annotations?: Record<number, unknown[]>;
  runStatus?: string;
}

const status = (checks: ReturnType<typeof listed>[]): PrStatus => ({
  number: 123, headSha,
  ci: { finished: true, passed: false, checks },
} as unknown as PrStatus);

describe('#292 CI recovery evidence from the current GitHub adapter', () => {
  let project: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'takt-ci-292-'));
    runPrCommand.mockReset();
  });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  function install(scenario: Scenario) {
    runPrCommand.mockImplementation(async (args: string[]) => {
      if (args[0] === 'api') {
        const id = Number(/check-runs\/(\d+)\/annotations/.exec(args.join(' '))?.[1]);
        return JSON.stringify([scenario.annotations?.[id] ?? []]);
      }
      if (args.includes('--log-failed')) {
        return scenario.logs[Number(args[args.indexOf('--job') + 1])] ?? '';
      }
      return JSON.stringify({ databaseId: 10, url: runUrl, headSha, attempt: 1,
        status: scenario.runStatus ?? 'completed', conclusion: 'failure', jobs: scenario.jobs });
    });
  }

  async function collect(scenario: Scenario) {
    install(scenario);
    return collectPrCiFailure(status(scenario.checks), headSha, project);
  }

  describe('N4 GitHub 由来を立証できない開始前取消は不足', () => {
    it('開始前取消に見えるjobは注釈があってもログが空なら不足にし、除外の印を付けない', async () => {
      const evidence = await collect({ checks: [listed('macos', 21, 'CANCELLED')],
        jobs: [job(21, 'macos', 'cancelled', [])], logs: { 21: '' }, annotations: { 21: [exitCode2] } });

      expect(evidence.complete).toBe(false);
      expect(evidence.checks).toHaveLength(1);
      expect(evidence.checks[0]!.jobs[0]).toEqual({ id: 21, name: 'macos', url: `${runUrl}/job/21` });
      expect(evidence.unavailable).toEqual([{ name: 'macos', url: `${runUrl}/job/21`,
        reason: 'Failed job 21 has no log content' }]);
    });

    it('実行途中取消の注釈が兄弟の失敗と一致しても、ログが空なら不足にする', async () => {
      const evidence = await collect({
        checks: [listed('unit', 20), listed('e2e', 22, 'CANCELLED')],
        jobs: [job(20, 'unit', 'failure', ranSteps),
          job(22, 'e2e', 'cancelled', cancelledMidSteps)],
        logs: { 20: 'expected 2 to equal 3', 22: '' }, annotations: { 22: [failFast('unit')] },
      });

      expect(evidence.complete).toBe(false);
      expect(evidence.unavailable.map((item) => item.name)).toEqual(['e2e']);
      expect(evidence.checks.flatMap(({ jobs }) => jobs.map(({ id }) => id))).toEqual([20, 22]);
    });
  });

  describe('N5 fail-fast と証拠集合の不足', () => {
    it('jobを指すcheckのjobが一覧に無ければ、同じrunの別jobのログで代用しない', async () => {
      const evidence = await collect({ checks: [listed('unit', 999)],
        jobs: [job(20, 'unit', 'failure', ranSteps)], logs: { 20: 'expected 2 to equal 3' } });

      expect(evidence.complete).toBe(false);
      expect(evidence.unavailable).not.toEqual([]);
    });

    it('結論を認識できないjobは、ログがあっても不足にする', async () => {
      const evidence = await collect({ checks: [listed('unit')],
        jobs: [job(20, 'unit', 'unexpected-conclusion', ranSteps)], logs: { 20: 'expected 2 to equal 3' } });

      expect(evidence.complete).toBe(false);
      expect(evidence.unavailable).not.toEqual([]);
    });

    it('attemptの一覧に未完了のjobがあれば、ほかの失敗jobのログで不足を埋めない', async () => {
      const evidence = await collect({ checks: [listed('unit')],
        jobs: [job(20, 'unit', null, [], 'in_progress'), job(22, 'e2e', 'failure', ranSteps)],
        logs: { 22: 'expected 2 to equal 3' } });

      expect(evidence.complete).toBe(false);
      expect(evidence.unavailable).not.toEqual([]);
    });

    it('runだけを指すcheckは、そのattemptの失敗job全件を評価する', async () => {
      const evidence = await collect({ checks: [listed('unit')],
        jobs: [job(20, 'unit', 'failure', ranSteps), job(22, 'e2e', 'failure', ranSteps)],
        logs: { 20: 'expected 2 to equal 3', 22: 'e2e failed' } });

      expect(evidence.complete).toBe(true);
      expect(evidence.unavailable).toEqual([]);
      expect(evidence.checks[0]!.jobs.map(({ id }) => id)).toEqual([20, 22]);
      expect(evidence.checks[0]!.jobs.map(({ log }) => log)).toEqual(['expected 2 to equal 3', 'e2e failed']);
    });

    it('jobを指すcheckが扱わない失敗jobも、同じrunの完全な一覧から補う', async () => {
      const evidence = await collect({ checks: [listed('unit', 20)],
        jobs: [job(20, 'unit', 'failure', ranSteps), job(22, 'e2e', 'failure', ranSteps)],
        logs: { 20: 'expected 2 to equal 3', 22: 'e2e failed' } });

      expect(evidence.complete).toBe(true);
      expect(evidence.checks.map(({ name }) => name).sort()).toEqual(['e2e', 'unit']);
      expect(evidence.checks.flatMap(({ jobs }) => jobs.map(({ id }) => id)).sort()).toEqual([20, 22]);
    });

    it('PRのHEADまたは終了済み失敗を確認できなければ、jobのログがあっても不足にする', async () => {
      install({ checks: [listed('unit', 20)], jobs: [job(20, 'unit', 'failure', ranSteps)],
        logs: { 20: 'expected 2 to equal 3' } });
      const evidence = await collectPrCiFailure({ ...status([listed('unit', 20)]),
        ci: { finished: false, passed: false } } as PrStatus, headSha, project);

      expect(evidence.complete).toBe(false);
      expect(evidence.checks).toEqual([]);
      expect(evidence.unavailable).not.toEqual([]);
    });
  });

  describe('N3 復元した pr_ci_failure の形', () => {
    it('識別情報を読めない保存値は復元せず、pr_ci_failureのキーを消せる値にする', () => {
      expect(invalidateRestoredCiFailure({ number: 0, headSha: '', complete: true })).toBeUndefined();
      expect(invalidateRestoredCiFailure({ number: 123, headSha: '', complete: true })).toBeUndefined();
      expect(invalidateRestoredCiFailure({ number: 123, headSha })).toMatchObject({ number: 123, headSha });
    });

    it('保存ログ・checks・externalを捨て、不足理由とrecoveryErrorだけをdetailsへ残す', () => {
      const restored = invalidateRestoredCiFailure({
        number: 123, headSha, complete: true, fixRounds: 1, rerunCount: 2,
        checks: [{ name: 'unit', run: { id: 10, attempt: 1, headSha, url: runUrl },
          jobs: [{ id: 20, name: 'unit', url: `${runUrl}/job/20`, log: 'secret assertion text' }] }],
        external: [{ name: 'third-party', url: 'https://ci.example.test/builds/1' }],
        unavailable: [], recoveryError: { code: 'HTTP 403', message: 'rerun denied' },
      }) as Record<string, unknown>;

      expect(restored).toMatchObject({ number: 123, headSha, complete: false, checks: [], logCount: 0,
        fixRounds: 1, rerunCount: 2,
        unavailable: [{ name: 'CI', reason: 'CI evidence saved before the resume is not reused' }],
        recoveryError: { code: 'HTTP 403', message: 'rerun denied' } });
      expect(restored.promptEvidence).toContain('insufficient_evidence');
      const details = JSON.parse(String(restored.details)) as Record<string, unknown>;
      expect(Object.keys(details).sort()).toEqual(['recoveryError', 'unavailable']);
      expect(JSON.stringify(restored)).not.toContain('secret assertion text');
      expect(JSON.stringify(restored)).not.toContain('third-party');
    });
  });
});
