// #292 stage 1: the trial ledger must serialise reservations across processes, not only within one Node
// process. Two synthetic child processes start at the same instant against the same run directory; only one may
// reserve the single shared rerun slot and write its synthetic action marker. Different run directories must not
// interfere. No GitHub, Git remote, task runner, or real effect is involved.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { readCiRecoveryLedgerForResume } from '../infra/workflow/system/ci-recovery-ledger.js';

const execFileAsync = promisify(execFile);
const headSha = 'a'.repeat(40);

const workerSource = `
import { writeFileSync } from 'node:fs';
const ledger = await import(process.env.LEDGER_URL);
const { buildRunPaths } = await import(process.env.RUN_PATHS_URL);
const runPaths = buildRunPaths(process.env.PROJECT, process.env.SLUG);
const startAt = Number(process.env.START_AT);
const delay = startAt - Date.now();
if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
const record = await ledger.beginCiRecoveryRun({ runPaths, recoveryRunId: process.env.SLUG,
  repository: '/remote', prNumber: 123 });
const operationId = ledger.ciRecoveryOperationId({ recoveryRunId: process.env.SLUG, kind: 'rerun',
  generation: record.generation, headSha: process.env.HEAD });
const result = await ledger.reserveCiRecoveryOperation({ runPaths, recoveryRunId: process.env.SLUG,
  kind: 'rerun', generation: record.generation, headSha: process.env.HEAD,
  runs: [{ id: 10, attempt: 1 }], operationId });
if (result.ok) writeFileSync(process.env.MARKER, 'applied');
process.stdout.write(JSON.stringify({ ok: result.ok, reason: result.ok ? null : result.reason }));
`;

describe('#292 cross-process trial ledger reservation', () => {
  let project: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'takt-ci-ledger-process-292-'));
    writeFileSync(join(project, 'reserve-worker.mts'), workerSource);
  });
  afterEach(() => { rmSync(project, { recursive: true, force: true }); });

  async function reserveInChild(slug: string, marker: string, startAt: number) {
    const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', join(project, 'reserve-worker.mts')], {
      cwd: process.cwd(),
      env: { ...process.env, LEDGER_URL: new URL('../infra/workflow/system/ci-recovery-ledger.ts', import.meta.url).href,
        RUN_PATHS_URL: new URL('../core/workflow/run/run-paths.ts', import.meta.url).href,
        PROJECT: project, SLUG: slug, HEAD: headSha, MARKER: join(project, marker), START_AT: String(startAt) },
      timeout: 30_000,
    });
    return JSON.parse(stdout) as { ok: boolean; reason: string | null };
  }

  it('同じ台帳へ二プロセスが同時に予約すると一方だけが通り、他方は作用を残さない', async () => {
    const startAt = Date.now() + 500;
    const results = await Promise.all([
      reserveInChild('run', 'first.marker', startAt),
      reserveInChild('run', 'second.marker', startAt),
    ]);

    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect([existsSync(join(project, 'first.marker')), existsSync(join(project, 'second.marker'))]
      .filter(Boolean)).toHaveLength(1);
    const read = await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, 'run'), recoveryRunId: 'run' });
    expect(read?.record).toMatchObject({ version: 2, consumedReruns: 1,
      operations: [{ kind: 'rerun', status: 'pending' }] });
    expect(read?.record.operations).toHaveLength(1);
    expect(existsSync(join(project, '.takt', 'runs', 'run', 'ci-recovery-ledger', 'ledger.json.lock'))).toBe(false);
  });

  it('別の台帳への同時予約は互いに干渉せず、両方が作用を残す', async () => {
    const startAt = Date.now() + 500;
    const results = await Promise.all([
      reserveInChild('run-a', 'a.marker', startAt),
      reserveInChild('run-b', 'b.marker', startAt),
    ]);

    expect(results.map(({ ok }) => ok)).toEqual([true, true]);
    expect(existsSync(join(project, 'a.marker'))).toBe(true);
    expect(existsSync(join(project, 'b.marker'))).toBe(true);
    for (const slug of ['run-a', 'run-b']) {
      const read = await readCiRecoveryLedgerForResume({ runPaths: buildRunPaths(project, slug),
        recoveryRunId: slug });
      expect(read?.record).toMatchObject({ version: 2, consumedReruns: 1 });
      expect(read?.record.operations).toHaveLength(1);
    }
  });
});
