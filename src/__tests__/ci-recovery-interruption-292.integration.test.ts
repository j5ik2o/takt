// #292 stage 2: real child-process stops at two exact points, for the synthetic children only.
// (1) after the ledger rename, before the parent-directory fsync;
// (2) after a stub send, before its result is persisted.
// The next child re-reads the same ledger and must not resend the same operation or the remaining targets.
// No process-name matching, no real account, CI, GitHub or external send.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { readCiRecoveryLedgerForResume } from '../infra/workflow/system/ci-recovery-ledger.js';

const execFileAsync = promisify(execFile);
const headSha = 'a'.repeat(40);

const common = `
const fs = require('node:fs');
const { buildRunPaths } = require(process.env.RUNPATHS);
const ledger = require(process.env.LEDGER);
const head = process.env.HEAD;
const project = process.env.PROJECT;
const marker = process.env.MARKER;
const runPaths = buildRunPaths(project, 'run');
`;

const reserveStop = `${common}
const original = fs.fsyncSync;
let directories = 0;
fs.fsyncSync = (descriptor) => {
  if (fs.fstatSync(descriptor).isDirectory()) {
    directories += 1;
    // begin lock+ledger (1, 2) and reserve lock (3) succeed; stop before reserve ledger (4) parent fsync.
    if (directories === 4) process.exit(86);
  }
  return original(descriptor);
};
(async () => {
  await ledger.beginCiRecoveryRun({ runPaths, recoveryRunId: 'run', repository: '/remote', prNumber: 123 });
  await ledger.reserveCiRecoveryOperation({ runPaths, recoveryRunId: 'run', kind: 'rerun', generation: 0,
    headSha: head, runs: [{ id: 10, attempt: 1 }],
    operationId: ledger.ciRecoveryOperationId({ recoveryRunId: 'run', kind: 'rerun', generation: 0, headSha: head }) });
  process.exit(0);
})();
`;

const reserveNext = `${common}
(async () => {
  const result = await ledger.reserveCiRecoveryOperation({ runPaths, recoveryRunId: 'run', kind: 'rerun',
    generation: 0, headSha: head, runs: [{ id: 10, attempt: 1 }],
    operationId: ledger.ciRecoveryOperationId({ recoveryRunId: 'run', kind: 'rerun', generation: 0, headSha: head }) });
  if (result.ok) fs.writeFileSync(marker, 'reserved');
  process.stdout.write(JSON.stringify({ ok: result.ok, reason: result.ok ? null : result.reason }));
})();
`;

const service = `
const { createDefaultSystemStepServices } = require(process.env.DEFAULT_SERVICES);
const failure = { number: 123, headSha: head, complete: true, unavailable: [], checks: [
  { name: 'unit', run: { id: 10, attempt: 1, headSha: head,
    url: 'https://github.com/org/repo/actions/runs/10' },
    jobs: [{ id: 20, name: 'unit',
      url: 'https://github.com/org/repo/actions/runs/10/job/20', log: 'runner outage' }] },
] };
const state = { currentStep: 'rerun_ci',
  structuredOutputs: new Map([['investigate_ci', { verdict: 'external', summary: 'Runner outage' }]]),
  systemContexts: new Map([['wait_ci', { status: { number: 123, headSha: head,
    ci: { finished: true, passed: false } } }]]),
  effectResults: new Map(), stepIterations: new Map() };
let providerCalls = 0;
const provider = { fetchPrStatus: async () => ({ number: 123, headSha: head,
  ci: { finished: true, passed: false }, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED', merged: false }), rerunPrCi: async () => {
    providerCalls += 1;
    fs.writeFileSync(marker, 'sent');
    if (process.env.STOP_AFTER_SEND === '1') process.exit(87);
    return { success: true, failed: false, number: 123, headSha,
      runs: [{ id: 10, attempt: 1 }] };
  } };
const services = createDefaultSystemStepServices({ cwd: '/clone', projectCwd: project, task: 'Review PR',
  runPaths, prExecutionContext: { prNumber: 123, headBranch: 'feature/pr', baseBranch: 'main', headSha: head,
    headRepositoryUrl: '/remote', headRepositoryPushUrls: ['/remote'] }, gitProvider: provider });
`;

const sendStop = `${common}${service}
(async () => {
  process.env.STOP_AFTER_SEND = '1';
  await services.executeEffect({ type: 'rerun_ci', pr: 123,
    failure: '{context:collect_ci_failure.failure}' },
  { type: 'rerun_ci', pr: 123, failure }, state);
  process.exit(0);
})();
`;

const sendNext = `${common}${service}
(async () => {
  process.env.STOP_AFTER_SEND = '0';
  const result = await services.executeEffect({ type: 'rerun_ci', pr: 123,
    failure: '{context:collect_ci_failure.failure}' },
  { type: 'rerun_ci', pr: 123, failure }, state);
  process.stdout.write(JSON.stringify({ result, providerCalls }));
})();
`;

describe('#292 interrupted ledger persistence and send', () => {
  let project: string;
  beforeEach(() => { project = mkdtempSync(join(tmpdir(), 'takt-ci-interrupt-292-')); });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  async function runChild(source: string, name: string, marker: string) {
    const script = join(project, `${name}.cts`);
    writeFileSync(script, source);
    try {
      const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', script], {
        cwd: process.cwd(),
        env: { ...process.env,
          LEDGER: fileURLToPath(new URL('../infra/workflow/system/ci-recovery-ledger.ts', import.meta.url)),
          RUNPATHS: fileURLToPath(new URL('../core/workflow/run/run-paths.ts', import.meta.url)),
          DEFAULT_SERVICES: fileURLToPath(new URL('../infra/workflow/system/DefaultSystemStepServices.ts',
            import.meta.url)),
          HEAD: headSha, PROJECT: project, MARKER: join(project, marker) },
        timeout: 30_000,
      });
      return { code: 0, stdout };
    } catch (error) {
      return { code: (error as { code?: number }).code, stdout: (error as { stdout?: string }).stdout ?? '' };
    }
  }

  it('rename後・親fsync前の停止では次プロセスが同じ台帳の未確定予約を再読して再予約しない', async () => {
    const first = await runChild(reserveStop, 'reserve-stop', 'reserve.marker');
    expect(first.code).toBe(86);
    const interrupted = (await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'run'),
      recoveryRunId: 'run' }))!.record;
    expect(interrupted).toMatchObject({ consumedReruns: 1,
      operations: [{ kind: 'rerun', status: 'pending' }] });

    const second = await runChild(reserveNext, 'reserve-next', 'reserve.marker');
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({ ok: false });
    expect(existsSync(join(project, 'reserve.marker'))).toBe(false);
    const reread = (await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'run'),
      recoveryRunId: 'run' }))!.record;
    expect(reread).toMatchObject({ consumedReruns: 1, operations: [{ kind: 'rerun', status: 'pending' }] });
  });

  it('stub送信後・結果保存前の停止では次プロセスが送信を再実行しない', async () => {
    const first = await runChild(sendStop, 'send-stop', 'send.marker');
    expect(first.code).toBe(87);
    expect(readFileSync(join(project, 'send.marker'), 'utf8')).toBe('sent');
    const interrupted = (await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'run'),
      recoveryRunId: 'run' }))!.record;
    expect(interrupted).toMatchObject({ consumedReruns: 1,
      operations: [{ kind: 'rerun', status: 'pending' }] });

    const second = await runChild(sendNext, 'send-next', 'send.marker');
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({ result: { success: false }, providerCalls: 0 });
    expect(readFileSync(join(project, 'send.marker'), 'utf8')).toBe('sent');
    const reread = (await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'run'),
      recoveryRunId: 'run' }))!.record;
    expect(reread).toMatchObject({ consumedReruns: 1, operations: [{ kind: 'rerun', status: 'pending' }] });
  });
});
