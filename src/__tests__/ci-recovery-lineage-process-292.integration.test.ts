// #292 stage 2: two processes select a requeue target from the same source ledger. The request-key CAS must let
// only one choose a target for a source, reuse the same target for the same key, and refuse a second request.
// The fixture only writes ledger records; no target directory, CLI, Git or network is involved.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { decideCiRecoveryRequeue } from '../infra/workflow/system/ci-recovery-lineage.js';
import { readCiRecoveryLedgerForResume } from '../infra/workflow/system/ci-recovery-ledger.js';

const execFileAsync = promisify(execFile);

const workerSource = `
const ledger = await import(process.env.LEDGER_URL);
const lineage = await import(process.env.LINEAGE_URL);
const { buildRunPaths } = await import(process.env.RUN_PATHS_URL);
const source = process.env.SOURCE;
const runPaths = buildRunPaths(process.env.PROJECT, source);
await ledger.beginCiRecoveryRun({ runPaths, recoveryRunId: source, repository: '/remote', prNumber: 123 });
const startAt = Number(process.env.START_AT);
const delay = startAt - Date.now();
if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
const decision = await lineage.decideCiRecoveryRequeue({
  runPaths,
  source: { sourceRunSlug: source, resumeMode: 'requeue' },
  resumePoint: { version: 2, stack: [{ workflow: 'merge', workflow_ref: 'merge', step: 'push_ci_fix',
    kind: 'system', occurrence: 1, step_iterations: { push_ci_fix: 1 } }],
    iteration: Number(process.env.ITERATION), elapsed_ms: 0,
    workflow_call_invocations: {}, workflow_step_participations: {} },
  repository: '/remote', prNumber: 123,
}, process.env.TARGET);
process.stdout.write(JSON.stringify(decision));
`;

describe('#292 cross-process requeue target selection', () => {
  let project: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'takt-ci-lineage-process-292-'));
    writeFileSync(join(project, 'select-worker.mts'), workerSource);
  });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  async function selectInChild(target: string, iteration: number, startAt: number) {
    const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', join(project, 'select-worker.mts')], {
      cwd: process.cwd(),
      env: { ...process.env,
        LEDGER_URL: new URL('../infra/workflow/system/ci-recovery-ledger.ts', import.meta.url).href,
        LINEAGE_URL: new URL('../infra/workflow/system/ci-recovery-lineage.ts', import.meta.url).href,
        RUN_PATHS_URL: new URL('../core/workflow/run/run-paths.ts', import.meta.url).href,
        PROJECT: project, SOURCE: 'source', TARGET: target, ITERATION: String(iteration), START_AT: String(startAt) },
      timeout: 30_000,
    });
    return JSON.parse(stdout) as
      | { kind: 'select'; targetSlug: string; ownerToken: string }
      | { kind: 'reuse'; targetSlug: string; ownerToken: string }
      | { kind: 'refuse'; reason: string }
      | { kind: 'not_applicable' };
  }

  it('同じ要求キーを二プロセスが同時に選んでも同じtargetに収束し、lineageは一つだけ', async () => {
    const startAt = Date.now() + 500;
    const decisions = await Promise.all([
      selectInChild('target-a', 1, startAt),
      selectInChild('target-b', 1, startAt),
    ]);
    const targets = decisions.map((decision) => 'targetSlug' in decision ? decision.targetSlug : undefined);

    expect(decisions.map(({ kind }) => kind).sort(), JSON.stringify(decisions)).toEqual(['reuse', 'select']);
    expect(new Set(targets).size).toBe(1);
    const record = (await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'source'),
      recoveryRunId: 'source' }))!.record;
    expect(record.lineage).toHaveLength(1);
    expect(record.lineage?.[0]).toMatchObject({ targetSlug: targets[0], targetCreated: false,
      published: false });
  });

  it('同じsourceの異なる要求キーを二プロセスが同時に選ぶと一方だけが採用される', async () => {
    const startAt = Date.now() + 500;
    const decisions = await Promise.all([
      selectInChild('target-a', 1, startAt),
      selectInChild('target-b', 2, startAt),
    ]);

    expect(decisions.filter(({ kind }) => kind === 'select')).toHaveLength(1);
    expect(decisions.filter(({ kind }) => kind === 'refuse')).toHaveLength(1);
    const record = (await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'source'),
      recoveryRunId: 'source' }))!.record;
    expect(record.lineage).toHaveLength(1);
  });

  it('target作成前にプロセスが止まっても、同じ要求キーの再試行は記録済みtargetを使う', async () => {
    const first = await selectInChild('target-a', 1, Date.now());
    expect(first.kind).toBe('select');
    const retry = await decideCiRecoveryRequeue({
      runPaths: buildRunPaths(project, 'source'),
      source: { sourceRunSlug: 'source', resumeMode: 'requeue' },
      resumePoint: { version: 2, stack: [{ workflow: 'merge', workflow_ref: 'merge', step: 'push_ci_fix',
        kind: 'system', occurrence: 1, step_iterations: { push_ci_fix: 1 } }],
        iteration: 1, elapsed_ms: 0, workflow_call_invocations: {}, workflow_step_participations: {} },
      repository: '/remote', prNumber: 123,
    }, 'target-b');

    expect(retry).toMatchObject({ kind: 'reuse', targetSlug: 'target-a' });
    const record = (await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'source'),
      recoveryRunId: 'source' }))!.record;
    expect(record.lineage).toHaveLength(1);
    expect(record.lineage?.[0]?.targetCreated).toBe(false);
  });
});
