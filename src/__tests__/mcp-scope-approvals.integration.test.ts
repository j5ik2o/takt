import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createWorkspace, type Workspace } from '../infra/config/global/workspaceRegistry.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { fsProbe } from './helpers/mcp-scope-fs-probe.js';
import {
  connectInMemory, createObservedTaktServer, createScopeSandbox, loadScopeModule, resultText, saveGoal, SCOPE_MODULES,
  type ObservedApproval, type ScopeSandbox,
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

interface Attempt {
  status: 'read' | 'rejected';
  workspaceId?: string;
  touched: string[];
}

let sandbox: ScopeSandbox;
let repository: string;
let workspace: Workspace;
let client: Client;
let close: () => Promise<void>;
let observer: (event: ObservedApproval) => void;

beforeEach(async () => {
  sandbox = createScopeSandbox();
  repository = sandbox.repository('project');
  await saveGoal(repository);
  workspace = await createWorkspace({
    globalConfigDirectory: getGlobalConfigDir(), name: 'scope', repositoryDirectories: [repository],
  });
  observer = () => {};
  ({ client, close } = await connectInMemory(createObservedTaktServer({
    toolSet: 'manager', allowedProjectRoot: repository,
    managerAssignment: { kind: 'workspace', workspaceId: workspace.id },
  }, (event) => { observer(event); })));
});
afterEach(async () => { await close(); sandbox.dispose(); });

async function loadReadLedger(): Promise<(target: unknown) => Promise<Workspace>> {
  const readers = await loadScopeModule(SCOPE_MODULES.readers);
  expect(readers).toMatchObject({ readLedger: expect.any(Function) });
  return readers.readLedger as (target: unknown) => Promise<Workspace>;
}

/** 呼んだ非同期の文脈で読み手を呼び、その呼出しが起こした fs の操作だけを集める。 */
function attempt(read: () => Promise<Workspace>): Promise<Attempt> {
  const touched: string[] = [];
  return fsProbe.run(touched, async (): Promise<Attempt> => {
    try { return { status: 'read', workspaceId: (await read()).id, touched }; }
    catch { return { status: 'rejected', touched }; }
  });
}

/** 道具を1回呼び、要求の実行中（承認の通知の中）で action を動かす。 */
async function duringRequest(
  name: string, input: Record<string, unknown>, action: (event: ObservedApproval) => void,
): Promise<ObservedApproval[]> {
  const events: ObservedApproval[] = [];
  observer = (event) => { events.push(event); action(event); };
  const result = await client.callTool({ name, arguments: input });
  observer = () => {};
  expect(result.isError ?? false, resultText(result)).toBe(false);
  return events;
}

const viewWorkspace = () => ({ name: 'takt_list_tasks', input: { cwd: repository, view: 'workspace' } });

/** view=workspace の要求を1回流し、最初の ledger の承認と、実行中に読んだ結果（正例）を返す。 */
async function liveLedgerRead(
  readLedger: (target: unknown) => Promise<Workspace>,
  alongside: (event: ObservedApproval) => void = () => {},
): Promise<{ target: object; live: Attempt }> {
  let first: { target: object; live: Promise<Attempt> } | undefined;
  const { name, input } = viewWorkspace();
  await duringRequest(name, input, (event) => {
    if (event.kind !== 'ledger' || first !== undefined) return;
    first = { target: event.target, live: attempt(() => readLedger(event.target)) };
    alongside(event);
  });
  expect(first, 'view=workspace の要求は ledger の承認を出す').toBeDefined();
  return { target: first!.target, live: await first!.live };
}

function expectLiveRead(live: Attempt): void {
  expect(live).toMatchObject({ status: 'read', workspaceId: workspace.id });
  expect(live.touched.length).toBeGreaterThan(0);
}

describe('偽造・失効した承認を実行時に拒否する', () => {
  it('正例: 実行中の要求の ledger の承認は台帳を読める', async () => {
    const readLedger = await loadReadLedger();
    expectLiveRead((await liveLedgerRead(readLedger)).live);
  });

  it.each([
    ['空のオブジェクト', () => ({})],
    ['本物の展開の写し', (target: object) => ({ ...target })],
    ['本物を prototype に持つオブジェクト', (target: object) => Object.create(target) as object],
    ['本物の JSON の写し', (target: object) => JSON.parse(JSON.stringify(target)) as object],
  ] as const)('偽造した承認は、実行中の要求でも I/O なしで拒む: %s', async (_name, forge) => {
    const readLedger = await loadReadLedger();
    let forged: Promise<Attempt> | undefined;
    const { live } = await liveLedgerRead(readLedger, (event) => {
      forged = attempt(() => readLedger(forge(event.target)));
    });
    expectLiveRead(live);
    expect(await forged!).toEqual({ status: 'rejected', touched: [] });
  });

  it('終了した要求の承認は I/O なしで拒む', async () => {
    const readLedger = await loadReadLedger();
    const { target, live } = await liveLedgerRead(readLedger);
    expectLiveRead(live);
    expect(await attempt(() => readLedger(target))).toEqual({ status: 'rejected', touched: [] });
  });

  it('終了した要求の承認は、別の要求の実行中でも I/O なしで拒む', async () => {
    const readLedger = await loadReadLedger();
    const earlier = await liveLedgerRead(readLedger);
    let reused: Promise<Attempt> | undefined;
    const current = await liveLedgerRead(readLedger, () => {
      reused = attempt(() => readLedger(earlier.target));
    });
    expectLiveRead(current.live);
    expect(await reused!).toEqual({ status: 'rejected', touched: [] });
  });

  it('別の対象種別の承認は、実行中の要求でも I/O なしで拒む', async () => {
    const readLedger = await loadReadLedger();
    const others: Promise<Attempt>[] = [];
    await duringRequest('takt_list_goals', { cwd: repository }, (event) => {
      if (event.kind !== 'ledger') others.push(attempt(() => readLedger(event.target)));
    });
    expect(others.length, 'goal の一覧の要求は ledger 以外の承認も出す').toBeGreaterThan(0);
    for (const other of others) expect(await other).toEqual({ status: 'rejected', touched: [] });
  });
});
