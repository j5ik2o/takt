import { constants as fsConstants, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { goalId } from './helpers/goal-fixtures.js';
import { fsListeners, fsProbe } from './helpers/mcp-scope-fs-probe.js';
import {
  connectInMemory,
  createObservedTaktServer,
  createScopeSandbox,
  loadScopeModule,
  resultText,
  saveGoal,
  SCOPE_MODULES,
  type ObservedApproval,
  type ScopeSandbox,
} from './helpers/mcp-scope-fixtures.js';

vi.mock('node:fs', async (original) => {
  const { recordingFs } = await import('./helpers/mcp-scope-fs-probe.js');
  return recordingFs(await original<Record<string, unknown>>(), false);
});
vi.mock('node:fs/promises', async (original) => {
  const { recordingFs } = await import('./helpers/mcp-scope-fs-probe.js');
  return recordingFs(await original<Record<string, unknown>>(), true);
});
vi.mock('../features/manager/autoRun.js', () => ({ ensureManagerRun: vi.fn(async () => {}) }));

interface WorkflowReaders {
  readApprovedWorkflow: (target: unknown, configApproval: unknown, input: { identifier: string }) => unknown;
  listApprovedWorkflows: (target: unknown, configApproval: unknown, input: Record<string, unknown>) => unknown;
  readApprovedRuntimeAssignments: (target: unknown, input: { configuredNames: readonly unknown[] }) => unknown;
  readApprovedConfigSnapshot: (target: unknown) => unknown;
}

interface SyncAttempt {
  status: 'read' | 'rejected';
  touched: string[];
  errorMessage?: string;
}

function trySyncRead(fn: () => unknown): SyncAttempt {
  const touched: string[] = [];
  return fsProbe.run(touched, (): SyncAttempt => {
    try {
      fn();
      return { status: 'read', touched };
    } catch (error) {
      return {
        status: 'rejected',
        touched,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

async function loadWorkflowReaders(): Promise<WorkflowReaders> {
  const mod = await loadScopeModule(SCOPE_MODULES.readers);
  expect(mod).toMatchObject({
    readApprovedWorkflow: expect.any(Function),
    listApprovedWorkflows: expect.any(Function),
    readApprovedRuntimeAssignments: expect.any(Function),
    readApprovedConfigSnapshot: expect.any(Function),
  });
  return mod as unknown as WorkflowReaders;
}

let sandbox: ScopeSandbox;
let project: string;
let configDir: string;
let wfFile: string;
let client: Client;
let close: () => Promise<void>;
let observer: (event: ObservedApproval) => void;

beforeEach(async () => {
  sandbox = createScopeSandbox();
  project = realpathSync(sandbox.repository('project'));
  configDir = join(sandbox.root, 'takt-config');
  mkdirSync(join(project, '.takt', 'workflows'), { recursive: true });
  mkdirSync(join(configDir, 'workflows'), { recursive: true });
  vi.stubEnv('TAKT_CONFIG_DIR', configDir);

  wfFile = join(project, '.takt', 'workflows', 'safe.yaml');
  writeFileSync(
    wfFile,
    stringifyYaml({
      name: 'safe-wf',
      initial_step: 'check',
      steps: [{ name: 'check', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] }],
    }),
  );
  await saveGoal(project);

  observer = () => {};
  ({ client, close } = await connectInMemory(
    createObservedTaktServer(
      { toolSet: 'all', allowedProjectRoot: project },
      (event) => { observer(event); },
    ),
  ));
});

afterEach(async () => {
  fsListeners.clear();
  await close();
  vi.unstubAllEnvs();
  sandbox.dispose();
});

async function duringRequest(
  name: string,
  input: Record<string, unknown>,
  action: (event: ObservedApproval) => void = () => {},
  expectSuccess = true,
): Promise<{ events: ObservedApproval[]; text: string; isError: boolean }> {
  const events: ObservedApproval[] = [];
  observer = (event) => {
    events.push(event);
    action(event);
  };
  const result = await client.callTool({ name, arguments: input });
  observer = () => {};
  const text = resultText(result);
  const isError = result.isError === true;
  if (expectSuccess) {
    expect(isError, text).toBe(false);
  }
  return { events, text, isError };
}

describe('Issue #275 (review-r2 M1\'): 承認併発と confinedReader 通過観測', () => {
  it('takt_get_workflow 正例は同一 requestId で workflow/get と config/get を併発し、confinedReader（openSync + fstatSync、生 readFileSync 0 回）を通過する', async () => {
    const wfFds = new Set<number>();
    const wfOpenFlags: number[] = [];
    const wfFstatFds: number[] = [];
    const wfReadSyncFds: number[] = [];
    const wfReadFileSyncTargets: unknown[] = [];
    const listener = (operation: string, target: unknown, args?: readonly unknown[], result?: unknown) => {
      if (operation === 'openSync' && target === wfFile && typeof result === 'number') {
        wfFds.add(result);
        if (typeof args?.[1] === 'number') {
          wfOpenFlags.push(args[1]);
        }
      }
      if (operation === 'fstatSync' && typeof target === 'number' && wfFds.has(target)) {
        wfFstatFds.push(target);
      }
      if (operation === 'readSync' && typeof target === 'number' && wfFds.has(target)) {
        wfReadSyncFds.push(target);
      }
      if (operation === 'readFileSync' && (target === wfFile || (typeof target === 'number' && wfFds.has(target)))) {
        wfReadFileSyncTargets.push(target);
      }
    };
    fsListeners.add(listener);

    const { events } = await duringRequest('takt_get_workflow', { cwd: project, workflow: 'safe' });
    fsListeners.delete(listener);

    const wfEvent = events.find((e) => e.tool === 'takt_get_workflow' && e.kind === 'workflow' && e.purpose === 'get');
    const cfgEvent = events.find((e) => e.tool === 'takt_get_workflow' && e.kind === 'config' && e.purpose === 'get');
    expect(wfEvent, 'workflow/get 承認が発行されること').toBeDefined();
    expect(cfgEvent, 'config/get 承認が併発されること').toBeDefined();
    expect(cfgEvent!.requestId).toBe(wfEvent!.requestId);

    // 正例での confinedReader 通過観測（対象ワークフロー fd に対する O_NOFOLLOW openSync + fstatSync + readSync、生 readFileSync 0 回）
    expect(wfFds.size).toBeGreaterThan(0);
    if (fsConstants.O_NOFOLLOW !== undefined) {
      expect(wfOpenFlags.every((flag) => (flag & fsConstants.O_NOFOLLOW) !== 0)).toBe(true);
    }
    expect(wfFstatFds.length).toBeGreaterThan(0);
    expect(wfReadSyncFds.length).toBeGreaterThan(0);
    expect(wfReadFileSyncTargets).toEqual([]);
  });

  it('takt_list_workflows 正例は同一 requestId で workflow/list と config/get を併発する', async () => {
    const { events } = await duringRequest('takt_list_workflows', { cwd: project });
    const wfEvent = events.find((e) => e.tool === 'takt_list_workflows' && e.kind === 'workflow' && e.purpose === 'list');
    const cfgEvent = events.find((e) => e.tool === 'takt_list_workflows' && e.kind === 'config' && e.purpose === 'get');
    expect(wfEvent).toBeDefined();
    expect(cfgEvent).toBeDefined();
    expect(cfgEvent!.requestId).toBe(wfEvent!.requestId);
  });

  it.each([
    [
      'takt_requeue_goal_task',
      () => ({ cwd: project, goalId, taskName: 'nonexistent-task' }),
    ],
    [
      'takt_retry_goal_task',
      () => ({ cwd: project, goalId, taskName: 'nonexistent-task', task: 'corrected instructions' }),
    ],
  ] as const)('%s は project/mutate と同一 requestId で config/get と config/list 承認を併発し、種別不一致にならない', async (tool, makeArgs) => {
    const { events, text } = await duringRequest(tool, makeArgs(), () => {}, false);
    expect(text).not.toContain('APPROVAL_INVALID');
    expect(text).toContain('Task does not belong to this goal');

    const projectEvent = events.find((e) => e.tool === tool && e.kind === 'project' && e.purpose === 'mutate');
    const cfgGetEvent = events.find((e) => e.tool === tool && e.kind === 'config' && e.purpose === 'get');
    const cfgListEvent = events.find((e) => e.tool === tool && e.kind === 'config' && e.purpose === 'list');
    expect(projectEvent).toBeDefined();
    expect(cfgGetEvent).toBeDefined();
    expect(cfgListEvent).toBeDefined();
    expect(cfgGetEvent!.requestId).toBe(projectEvent!.requestId);
    expect(cfgListEvent!.requestId).toBe(projectEvent!.requestId);
  });
});

describe('Issue #275: 承認済み reader 単体の偽造・失効・別要求・異種・異用途拒否（I/O 0 回）', () => {
  it.each([
    ['空オブジェクト', () => ({})],
    ['スプレッドコピー', (target: object) => ({ ...target })],
    ['Object.create', (target: object) => Object.create(target) as object],
    ['JSON クローン', (target: object) => JSON.parse(JSON.stringify(target)) as object],
  ] as const)('偽造承認は実行中の要求でも FS I/O 0 回で拒否される: %s', async (_label, forge) => {
    const readers = await loadWorkflowReaders();
    const results: SyncAttempt[] = [];
    let capturedWf: object | undefined;
    let capturedCfg: object | undefined;

    await duringRequest('takt_get_workflow', { cwd: project, workflow: 'safe' }, (event) => {
      if (event.kind === 'workflow') capturedWf = event.target;
      if (event.kind === 'config') capturedCfg = event.target;
      if (capturedWf !== undefined && capturedCfg !== undefined && results.length === 0) {
        results.push(
          trySyncRead(() => readers.readApprovedWorkflow(forge(capturedWf!), capturedCfg, { identifier: 'safe' })),
          trySyncRead(() => readers.readApprovedWorkflow(capturedWf, forge(capturedCfg!), { identifier: 'safe' })),
          trySyncRead(() => readers.listApprovedWorkflows(forge(capturedWf!), capturedCfg, {})),
          trySyncRead(() => readers.readApprovedConfigSnapshot(forge(capturedCfg!))),
          trySyncRead(() => readers.readApprovedRuntimeAssignments(forge(capturedCfg!), { configuredNames: [] })),
        );
      }
    });

    expect(results.length).toBe(5);
    for (const attempt of results) {
      expect(attempt.status).toBe('rejected');
      expect(attempt.touched).toEqual([]);
      expect(attempt.errorMessage).toContain('APPROVAL_INVALID');
    }
  });

  it('終了した要求の承認・別要求の承認・異種 Kind・異用途 purpose はすべて FS I/O 0 回で拒否される', async () => {
    const readers = await loadWorkflowReaders();
    let expiredWf: object | undefined;
    let expiredCfg: object | undefined;

    await duringRequest('takt_get_workflow', { cwd: project, workflow: 'safe' }, (event) => {
      if (event.kind === 'workflow') expiredWf = event.target;
      if (event.kind === 'config') expiredCfg = event.target;
    });
    expect(expiredWf).toBeDefined();
    expect(expiredCfg).toBeDefined();

    // 終了した要求の承認
    for (const expiredAttempt of [
      trySyncRead(() => readers.readApprovedWorkflow(expiredWf, expiredCfg, { identifier: 'safe' })),
      trySyncRead(() => readers.listApprovedWorkflows(expiredWf, expiredCfg, {})),
      trySyncRead(() => readers.readApprovedConfigSnapshot(expiredCfg)),
    ]) {
      expect(expiredAttempt.status).toBe('rejected');
      expect(expiredAttempt.touched).toEqual([]);
      expect(expiredAttempt.errorMessage).toContain('APPROVAL_INVALID');
    }

    // 別要求での再利用 + 異用途 (list 承認を get reader に渡す) + 異種 (workflow を config に渡す)
    const crossAndMismatch: SyncAttempt[] = [];
    let listWf: object | undefined;
    let listCfg: object | undefined;
    await duringRequest('takt_list_workflows', { cwd: project }, (event) => {
      if (event.kind === 'workflow') listWf = event.target;
      if (event.kind === 'config') listCfg = event.target;
      if (listWf !== undefined && listCfg !== undefined && crossAndMismatch.length === 0) {
        // 別要求の承認
        crossAndMismatch.push(
          trySyncRead(() => readers.readApprovedWorkflow(expiredWf, listCfg, { identifier: 'safe' })),
          // 異用途: list 用の workflow 承認を readApprovedWorkflow (get) に渡す
          trySyncRead(() => readers.readApprovedWorkflow(listWf, listCfg, { identifier: 'safe' })),
          // 異用途: get 用の workflow 承認を listApprovedWorkflows (list) に渡す
          trySyncRead(() => readers.listApprovedWorkflows(expiredWf, listCfg, {})),
          // 異用途: get 用の config 承認を readApprovedRuntimeAssignments (list) に渡す
          trySyncRead(() => readers.readApprovedRuntimeAssignments(listCfg, { configuredNames: [] })),
          // 異種: workflow 承認を readApprovedConfigSnapshot (config) に渡す
          trySyncRead(() => readers.readApprovedConfigSnapshot(listWf)),
        );
      }
    });

    expect(crossAndMismatch.length).toBe(5);
    for (const attempt of crossAndMismatch) {
      expect(attempt.status).toBe('rejected');
      expect(attempt.touched).toEqual([]);
      expect(attempt.errorMessage).toContain('APPROVAL_INVALID');
    }
  });
});
