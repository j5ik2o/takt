// #256: the inputs that reached fix_ci or rerun_ci although a failed job had no log, followed through the real
// collector and the real evidence storage into the `refresh_ci` rules of an old workflow copy and the shipped one.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { WorkflowState } from '../core/models/types.js';
import { evaluateWhenExpression } from '../core/workflow/evaluation/when-evaluator.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import type { PrStatus } from '../core/workflow/system/pr-execution-context.js';
import { collectPrCiFailure } from '../infra/github/pr-ci.js';
import { saveCiFailureEvidence } from '../infra/workflow/system/ci-failure-evidence.js';

const { runPrCommand } = vi.hoisted(() => ({ runPrCommand: vi.fn() }));
vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand }));

const headSha = 'a'.repeat(40);
const runUrl = 'https://github.com/org/repo/actions/runs/10';
const ranSteps = [{ name: 'test', status: 'completed', conclusion: 'failure', number: 1 }];
const cancelledMidSteps = [
  { name: 'Set up job', status: 'completed', conclusion: 'success', number: 1 },
  { name: 'Run tests', status: 'completed', conclusion: 'cancelled', number: 2 },
];

const job = (id: number, name: string, conclusion: string, steps: unknown[], completedSecond?: number) => ({
  databaseId: id, name, url: `${runUrl}/job/${id}`, status: 'completed', conclusion, steps,
  ...(completedSecond === undefined ? {} : { startedAt: '2026-10-05T12:00:00Z',
    completedAt: new Date(Date.UTC(2026, 9, 5, 12, 0, completedSecond)).toISOString() }),
});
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
}

const unitAndE2eJobs = [job(20, 'unit', 'failure', ranSteps), job(22, 'e2e', 'failure', ranSteps)];
const unitLog = { 20: 'AssertionError: 2 != 3' };
const unitBesideCancelled = {
  checks: [listed('unit', 20), listed('test', 87, 'CANCELLED')],
  jobs: [job(20, 'unit', 'failure', ranSteps), job(87, 'test', 'cancelled', [])],
  logs: unitLog,
};
const failFastRun = {
  jobs: [job(30, 'build', 'failure', ranSteps, 30), job(31, 'lint', 'failure', ranSteps, 40),
    job(32, 'test', 'cancelled', [{ name: 'run', status: 'completed', conclusion: 'cancelled' }], 50)],
  logs: { 31: 'lint error' },
  annotations: { 32: [failFast('build')] },
};

const stopped = { defect: 'ci_stopped', external: 'ci_stopped' } as const;
const recovers = { defect: 'fix_ci', external: 'rerun_ci' } as const;

// The labels are the row numbers of the table in section 2-8 of the design.
const scenarios: Array<[string, Scenario, Record<'defect' | 'external', string>]> = [
  ['1a', { checks: [listed('unit', 20)], jobs: unitAndE2eJobs, logs: unitLog }, stopped],
  ['1b', { checks: [listed('unit')], jobs: unitAndE2eJobs, logs: unitLog }, stopped],
  ['1c', { checks: [listed('unit', 20), listed('e2e', 22)], jobs: unitAndE2eJobs, logs: unitLog }, stopped],
  ['2a', { checks: [listed('test', 87, 'CANCELLED')], jobs: [job(87, 'test', 'cancelled', [])], logs: {},
    annotations: { 87: [exitCode2] } }, stopped],
  ['2b', { checks: [listed('test', 87, 'CANCELLED')], jobs: [job(87, 'test', 'cancelled', [])],
    logs: { 87: 'make: *** [test] Error 2' }, annotations: { 87: [exitCode2] } }, recovers],
  ['2c（終了コードの注釈あり）', { ...unitBesideCancelled, annotations: { 87: [exitCode2] } }, stopped],
  ['2c（注釈なし）', unitBesideCancelled, stopped],
  ['3', { checks: [listed('macos', 21, 'CANCELLED'), listed('linux', 23, 'CANCELLED')],
    jobs: [job(21, 'macos', 'cancelled', []), job(23, 'linux', 'cancelled', [])], logs: {} }, stopped],
  ['4a', { ...failFastRun, checks: [listed('lint', 31), listed('test', 32, 'CANCELLED')] }, stopped],
  ['4b', { ...failFastRun,
    checks: [listed('build', 30), listed('lint', 31), listed('test', 32, 'CANCELLED')] }, stopped],
  ['#126', { checks: [listed('unit', 20), listed('e2e', 22, 'CANCELLED')],
    jobs: [job(20, 'unit', 'failure', ranSteps, 60), job(22, 'e2e', 'cancelled', cancelledMidSteps, 65)],
    logs: { 20: 'expected 2 to equal 3', 22: '' },
    annotations: { 22: [failFast('test.unit'), annotation('The operation was canceled.')] } }, stopped],
];

interface RouteRule { condition: string; next: string }

function refreshCiRules(path: string): RouteRule[] {
  const workflow = parseYaml(readFileSync(path, 'utf8')) as { steps: Array<{ name: string; rules?: RouteRule[] }> };
  const rules = workflow.steps.find((step) => step.name === 'refresh_ci')?.rules;
  if (!rules) throw new Error(`Missing refresh_ci rules: ${path}`);
  return rules;
}

const workflowRules = {
  // The merge-prepare.yaml of f6c0d505b, which has no `logCount` gate.
  旧コピー: refreshCiRules(join(import.meta.dirname, 'fixtures', 'ci-recovery-256-old-copy-merge-prepare.yaml')),
  配布するYAML: refreshCiRules(join(import.meta.dirname, '..', '..', 'builtins', 'ja', 'workflows', 'merge-prepare.yaml')),
};

const routes = scenarios.flatMap(([label, scenario, expected]) => (['defect', 'external'] as const)
  .flatMap((verdict) => (['旧コピー', '配布するYAML'] as const)
    .map((copy) => [label, verdict, copy, expected[verdict], scenario] as const)));

describe('#256 CI recovery from the collected evidence to the refresh_ci rules', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-256-')); });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  function installGh(scenario: Scenario) {
    runPrCommand.mockReset().mockImplementation(async (args: string[]) => {
      if (args[0] === 'api') {
        const id = Number(/check-runs\/(\d+)\/annotations/.exec(args.join(' '))?.[1]);
        // `gh api --paginate --slurp` returns one array per page.
        return JSON.stringify([scenario.annotations?.[id] ?? []]);
      }
      if (args.includes('--log-failed')) return scenario.logs[Number(args[args.indexOf('--job') + 1])] ?? '';
      return JSON.stringify({ databaseId: 10, url: runUrl, headSha, attempt: 1, status: 'completed',
        conclusion: 'failure', jobs: scenario.jobs });
    });
  }

  it.each(routes)('%sの入力は、判断が%sなら%sのrefresh_ciで%sへ進む', async (_label, verdict, copy, destination, scenario) => {
    installGh(scenario);
    const status = { number: 123, headSha, ci: { finished: true, passed: false, checks: scenario.checks } };

    const collected = await collectPrCiFailure(status as unknown as PrStatus, headSha, project);
    const saved = await saveCiFailureEvidence(collected, buildRunPaths(project, 'run'), project, 0, 0, undefined);

    const state = {
      systemContexts: new Map<string, Record<string, unknown>>([
        ['refresh_ci', { status: { headSha, ci: { finished: true, passed: false } } }],
        ['collect_ci_failure', { failure: { ...saved.failure, logCount: saved.logCount, fixRounds: 0, rerunCount: 0 } }],
      ]),
      structuredOutputs: new Map([['investigate_ci', { verdict }]]),
      effectResults: new Map([['caccia', { caccia: { headSha } }]]),
    } as unknown as WorkflowState;
    const matched = workflowRules[copy].find(({ condition }) =>
      evaluateWhenExpression(/^when\((.*)\)$/.exec(condition)![1]!, state));
    expect(matched?.next).toBe(destination);
  });
});
