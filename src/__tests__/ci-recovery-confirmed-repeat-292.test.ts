// #292 repeated confirmed terminal: after a continuation is released, the same request is answered from the
// saved terminal result without starting an engine or rewriting the terminal result. A missing or mismatched
// saved result stops before any run. The workflow is a no-op system step; no provider, Git, GitHub or external
// effect runs.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowResumePoint } from '../core/models/types.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { runWorkflowExecution } from '../features/tasks/execute/workflowExecutionApi.js';
import { beginCiRecoveryRun } from '../infra/workflow/system/ci-recovery-ledger.js';

const point = (iteration: number): WorkflowResumePoint => ({
  version: 2,
  stack: [{ workflow: 'noop', workflow_ref: 'noop', step: 'noop', kind: 'system', occurrence: 1,
    step_iterations: { noop: 1 } }],
  iteration,
  elapsed_ms: 0,
  workflow_call_invocations: {},
  workflow_step_participations: {},
});

describe('#292 a repeated confirmed request returns its saved terminal result', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-confirmed-repeat-292-')); });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  const targetPaths = () => buildRunPaths(project, 'target-b');
  const resultPath = () => join(targetPaths().runRootAbs, 'ci-recovery-terminal-result.json');
  const metaPath = () => join(targetPaths().runRootAbs, 'meta.json');
  const ledgerPath = () => join(buildRunPaths(project, 'source').runRootAbs, 'ci-recovery-ledger', 'ledger.json');
  const logsSnapshot = () => readdirSync(targetPaths().logsAbs).sort()
    .map((name) => [name, statSync(join(targetPaths().logsAbs, name)).size]);

  const request = (reportDirName: string) => ({
    cwd: project, projectCwd: project, workflowIdentifier: join(project, 'noop.yaml'),
    task: 'Requeue the CI recovery', outputMode: 'silent' as const, reportDirName,
    runPathsDirectory: join(project, '.takt', 'runs'),
    resumeSource: { sourceRunSlug: 'source', resumeMode: 'requeue' as const },
    resumePoint: point(1),
    prContext: { source: 'pr_review' as const, prNumber: 123, baseBranch: 'main',
      headBranch: 'feature/pr', baseBranchSource: 'pull_request' as const },
  });

  async function seedSource() {
    mkdirSync(buildRunPaths(project, 'source').reportsAbs, { recursive: true });
    await beginCiRecoveryRun({ runPaths: buildRunPaths(project, 'source'),
      recoveryRunId: 'source', repository: 'pr:123', prNumber: 123 });
    writeFileSync(join(project, 'noop.yaml'), ['name: noop', 'initial_step: noop', 'steps:',
      '  - name: noop', '    mode: system', '    rules:', '      - condition: when(true)',
      '        next: COMPLETE', ''].join('\n'));
  }

  it('同じ要求は保存済み結果を返し、エンジン・終端結果・run meta を書き換えない', async () => {
    await seedSource();
    const first = await runWorkflowExecution(request('target-b'));
    expect(first.success).toBe(true);
    const saved = readFileSync(resultPath(), 'utf8');
    const savedMtime = statSync(resultPath()).mtimeMs;
    const metaMtime = statSync(metaPath()).mtimeMs;
    const ledger = readFileSync(ledgerPath(), 'utf8');
    const ledgerMtime = statSync(ledgerPath()).mtimeMs;
    const logs = logsSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 30));

    const second = await runWorkflowExecution(request('target-b2'));

    expect(second.success).toBe(true);
    expect(second.runDirectory).toBe(first.runDirectory);
    expect(statSync(resultPath()).mtimeMs).toBe(savedMtime);
    expect(readFileSync(resultPath(), 'utf8')).toBe(saved);
    expect(statSync(metaPath()).mtimeMs).toBe(metaMtime);
    expect(statSync(ledgerPath()).mtimeMs).toBe(ledgerMtime);
    expect(readFileSync(ledgerPath(), 'utf8')).toBe(ledger);
    expect(logsSnapshot()).toEqual(logs);
    expect(existsSync(join(project, '.takt', 'runs', 'target-b2'))).toBe(false);
  });

  it('保存済み結果が欠落していれば走らずに停止する', async () => {
    await seedSource();
    await runWorkflowExecution(request('target-b'));
    const metaMtime = statSync(metaPath()).mtimeMs;
    const ledger = readFileSync(ledgerPath(), 'utf8');
    const logs = logsSnapshot();
    rmSync(resultPath());

    await expect(runWorkflowExecution(request('target-b2')))
      .rejects.toThrow(/confirmed result is unavailable/);

    expect(existsSync(resultPath())).toBe(false);
    expect(statSync(metaPath()).mtimeMs).toBe(metaMtime);
    expect(readFileSync(ledgerPath(), 'utf8')).toBe(ledger);
    expect(logsSnapshot()).toEqual(logs);
    expect(existsSync(join(project, '.takt', 'runs', 'target-b2'))).toBe(false);
  });

  it('保存済み結果が記録と一致しなければ走らず、そのファイルを上書きしない', async () => {
    await seedSource();
    await runWorkflowExecution(request('target-b'));
    const parsed = JSON.parse(readFileSync(resultPath(), 'utf8'));
    parsed.result.reason = 'tampered';
    writeFileSync(resultPath(), `${JSON.stringify(parsed, null, 2)}\n`);
    const tampered = readFileSync(resultPath(), 'utf8');
    const ledger = readFileSync(ledgerPath(), 'utf8');
    const logs = logsSnapshot();

    await expect(runWorkflowExecution(request('target-b2')))
      .rejects.toThrow(/confirmed result is unavailable/);

    expect(readFileSync(resultPath(), 'utf8')).toBe(tampered);
    expect(readFileSync(ledgerPath(), 'utf8')).toBe(ledger);
    expect(logsSnapshot()).toEqual(logs);
    expect(existsSync(join(project, '.takt', 'runs', 'target-b2'))).toBe(false);
  });
});
