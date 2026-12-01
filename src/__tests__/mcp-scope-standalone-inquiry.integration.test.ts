import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { projectIdForCanonicalDirectory } from '../infra/config/global/projectRegistry.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { StandaloneInquiryStore, type InquiryOwner } from '../infra/goals/standalone-inquiries.js';
import { ensureManagerRun } from '../features/manager/autoRun.js';
import { fsListeners, fsProbe } from './helpers/mcp-scope-fs-probe.js';
import {
  connectInMemory, createObservedTaktServer, createScopeSandbox, loadScopeModule, resultText,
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

/**
 * Issue #260 固定回帰テスト（実行時契約: 根例外の撤廃・単独リポジトリ互換・単一関所）。
 */
let sandbox: ScopeSandbox;
let configDirectory: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  sandbox = createScopeSandbox();
  configDirectory = join(sandbox.root, 'takt-config');
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  previousConfigDir = process.env.TAKT_CONFIG_DIR;
  process.env.TAKT_CONFIG_DIR = configDirectory;
  vi.mocked(ensureManagerRun).mockClear();
});

afterEach(() => {
  fsListeners.clear();
  if (previousConfigDir === undefined) delete process.env.TAKT_CONFIG_DIR;
  else process.env.TAKT_CONFIG_DIR = previousConfigDir;
  sandbox.dispose();
});

function parseJsonResult<T>(result: Awaited<ReturnType<Client['callTool']>>): T {
  const text = resultText(result);
  expect(result.isError ?? false, text).toBe(false);
  return JSON.parse(text) as T;
}

async function askViaMcp(allowedProjectRoot: string, cwd: string, body: string): Promise<string> {
  const connection = await connectInMemory(createObservedTaktServer(
    { toolSet: 'all', allowedProjectRoot },
    () => {},
  ));
  try {
    const result = await connection.client.callTool({
      name: 'takt_ask_standalone_question',
      arguments: { cwd, body },
    });
    return parseJsonResult<{ questionId: string }>(result).questionId;
  } finally {
    await connection.close();
  }
}

function writeLegacyInquiryFile(owner: InquiryOwner, body: string): { id: string; filePath: string; raw: string } {
  const question = createInquiry({ body });
  const baseDirectory = owner.kind === 'workspace'
    ? join(configDirectory, 'workspaces', owner.workspaceId, 'inquiries')
    : join(configDirectory, 'projects', projectIdForCanonicalDirectory(owner.repositoryDirectory), 'inquiries');
  mkdirSync(baseDirectory, { recursive: true, mode: 0o700 });
  const filePath = join(baseDirectory, `${question.id}.json`);
  const raw = `${JSON.stringify(question, null, 2)}\n`;
  writeFileSync(filePath, raw, { mode: 0o600 });
  return { id: question.id, filePath, raw };
}

function writeBrokenProjectConfig(repositoryDirectory: string): string {
  const taktDir = join(repositoryDirectory, '.takt');
  mkdirSync(taktDir, { recursive: true });
  const configPath = join(taktDir, 'config.yaml');
  writeFileSync(configPath, 'notifications: [\n  unclosed: yaml\n', 'utf8');
  return configPath;
}

describe('Issue #260: workspace メンバー根起動での根例外撤廃', () => {
  it('根起動の非 manager takt-mcp は範囲外メンバーの質問を一覧に出さず、範囲外ファイルを読まない', async () => {
    const projectA = sandbox.repository('project-a');
    const outside = sandbox.repository('outside');
    const workspace = await createWorkspace({
      globalConfigDirectory: configDirectory,
      name: 'shared-ws',
      repositoryDirectories: [projectA, outside],
    });

    const fromA1 = await askViaMcp(projectA, projectA, 'question from project-a');
    const fromO1 = await askViaMcp(outside, outside, 'question from outside #1');
    const fromO2 = await askViaMcp(outside, outside, 'question from outside #2');
    writeBrokenProjectConfig(outside);

    const outsideInquiryPaths = new Set([
      join(configDirectory, 'workspaces', workspace.id, 'inquiries', `${fromO1}.json`),
      join(configDirectory, 'workspaces', workspace.id, 'inquiries', `${fromO2}.json`),
    ]);

    const connection = await connectInMemory(createObservedTaktServer(
      { toolSet: 'all', allowedProjectRoot: projectA },
      () => {},
    ));
    const touchedOutsideFiles: string[] = [];
    try {
      fsListeners.add((operation, target) => {
        if (typeof target !== 'string') return;
        if (outsideInquiryPaths.has(target) && (operation === 'readFile' || operation === 'open')) {
          touchedOutsideFiles.push(`${operation} ${target}`);
        }
      });

      const result = await connection.client.callTool({
        name: 'takt_list_standalone_inquiries',
        arguments: { cwd: projectA },
      });
      fsListeners.clear();

      const page = parseJsonResult<{ inquiries: Array<{ id: string }>; totalCount: number }>(result);
      expect(page.inquiries.map((item) => item.id)).toEqual([fromA1]);
      expect(page.totalCount).toBe(1);
      expect(touchedOutsideFiles).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it('根起動の非 manager takt-mcp は範囲外メンバーの質問を取り下げられず、保存不変かつ I/O 0 回', async () => {
    const projectA = sandbox.repository('project-a');
    const outside = sandbox.repository('outside');
    const workspace = await createWorkspace({
      globalConfigDirectory: configDirectory,
      name: 'shared-ws',
      repositoryDirectories: [projectA, outside],
    });

    const fromO1 = await askViaMcp(outside, outside, 'question from outside');
    writeBrokenProjectConfig(outside);

    const store = new StandaloneInquiryStore(configDirectory, { kind: 'workspace', workspaceId: workspace.id });
    const before = await store.get(fromO1);
    const outsideFilePath = join(configDirectory, 'workspaces', workspace.id, 'inquiries', `${fromO1}.json`);

    const connection = await connectInMemory(createObservedTaktServer(
      { toolSet: 'all', allowedProjectRoot: projectA },
      () => {},
    ));
    const touchedOutsideFile: string[] = [];
    try {
      const unknownResult = await connection.client.callTool({
        name: 'takt_withdraw_standalone_inquiry',
        arguments: { cwd: projectA, id: randomUUID(), reason: 'probe' },
      });
      expect(unknownResult.isError).toBe(true);

      fsListeners.add((operation, target) => {
        if (typeof target !== 'string') return;
        if (target === outsideFilePath && (operation === 'readFile' || operation === 'open' || operation === 'writeFile')) {
          touchedOutsideFile.push(`${operation} ${target}`);
        }
      });

      const withdrawOutside = await connection.client.callTool({
        name: 'takt_withdraw_standalone_inquiry',
        arguments: { cwd: projectA, id: fromO1, reason: 'cross-member attempt' },
      });
      fsListeners.clear();

      expect(withdrawOutside.isError).toBe(true);
      expect(resultText(withdrawOutside)).toBe(resultText(unknownResult));
      expect(await store.get(fromO1)).toEqual(before);
      expect(touchedOutsideFile).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it('根起動での新規登録は範囲外メンバーの破損 config を読まずに自リポジトリ分として一覧・取り下げできる', async () => {
    const projectA = sandbox.repository('project-a');
    const outside = sandbox.repository('outside');
    await createWorkspace({
      globalConfigDirectory: configDirectory,
      name: 'shared-ws',
      repositoryDirectories: [projectA, outside],
    });

    const fromO1 = await askViaMcp(outside, outside, 'question from outside');
    const brokenOutsideConfig = writeBrokenProjectConfig(outside);

    const connection = await connectInMemory(createObservedTaktServer(
      { toolSet: 'all', allowedProjectRoot: projectA },
      () => {},
    ));
    const touchedBrokenConfig: string[] = [];
    try {
      fsListeners.add((operation, target) => {
        if (typeof target === 'string' && target === brokenOutsideConfig) {
          touchedBrokenConfig.push(`${operation} ${target}`);
        }
      });

      const asked = await connection.client.callTool({
        name: 'takt_ask_standalone_question',
        arguments: { cwd: projectA, body: 'new question from project-a' },
      });
      fsListeners.clear();

      const { questionId } = parseJsonResult<{ questionId: string }>(asked);
      expect(touchedBrokenConfig).toEqual([]);

      const listed = await connection.client.callTool({
        name: 'takt_list_standalone_inquiries',
        arguments: { cwd: projectA },
      });
      const page = parseJsonResult<{ inquiries: Array<{ id: string }>; totalCount: number }>(listed);
      expect(page.inquiries.map((item) => item.id)).toEqual([questionId]);
      expect(page.inquiries.map((item) => item.id)).not.toContain(fromO1);
      expect(page.totalCount).toBe(1);

      const withdrawn = await connection.client.callTool({
        name: 'takt_withdraw_standalone_inquiry',
        arguments: { cwd: projectA, id: questionId, reason: 'done' },
      });
      expect(withdrawn.isError ?? false, resultText(withdrawn)).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it('起動根内のサブディレクトリ・別メンバー cwd でも外部メンバーを含む workspace に対して同一の限定可視集合を返す（#278 整合）', async () => {
    const projectA = sandbox.repository('project-a');
    const projectB = sandbox.repository('project-b');
    const outsideSandbox = createScopeSandbox();
    try {
      const outside = outsideSandbox.repository('outside');
      const subDir = join(projectA, 'sub');
      mkdirSync(subDir, { recursive: true });
      await createWorkspace({
        globalConfigDirectory: configDirectory,
        name: 'mixed-ws',
        repositoryDirectories: [projectA, projectB, outside],
      });

      const fromA = await askViaMcp(projectA, projectA, 'from A');
      const fromB = await askViaMcp(projectB, projectB, 'from B');
      const fromO = await askViaMcp(outside, outside, 'from O');
      const expectedIds = [fromA, fromB].sort();

      const connection = await connectInMemory(createObservedTaktServer(
        { toolSet: 'all', allowedProjectRoot: sandbox.root },
        () => {},
      ));
      try {
        for (const cwd of [projectA, subDir, projectB]) {
          const listed = await connection.client.callTool({
            name: 'takt_list_standalone_inquiries',
            arguments: { cwd },
          });
          const page = parseJsonResult<{ inquiries: Array<{ id: string }>; totalCount: number }>(listed);
          expect(page.inquiries.map((item) => item.id).sort()).toEqual(expectedIds);
          expect(page.inquiries.map((item) => item.id)).not.toContain(fromO);
          expect(page.totalCount).toBe(2);
        }
      } finally {
        await connection.close();
      }
    } finally {
      outsideSandbox.dispose();
    }
  });
});

describe('Issue #260: 明示委任 manager と単独リポジトリ互換・旧質問の扱い', () => {
  it('明示委任の manager は workspace 全件（範囲外メンバー分・移行前の旧質問を含む）を一覧・取り下げできる', async () => {
    const projectA = sandbox.repository('project-a');
    const outside = sandbox.repository('outside');
    const workspace = await createWorkspace({
      globalConfigDirectory: configDirectory,
      name: 'manager-ws',
      repositoryDirectories: [projectA, outside],
    });

    const fromA = await askViaMcp(projectA, projectA, 'from A');
    const fromO = await askViaMcp(outside, outside, 'from O');
    const legacy = writeLegacyInquiryFile({ kind: 'workspace', workspaceId: workspace.id }, 'legacy workspace question');

    const connection = await connectInMemory(createObservedTaktServer(
      {
        toolSet: 'manager',
        allowedProjectRoot: projectA,
        managerAssignment: { kind: 'workspace', workspaceId: workspace.id },
      },
      () => {},
    ));
    try {
      const listed = await connection.client.callTool({
        name: 'takt_list_standalone_inquiries',
        arguments: { cwd: projectA },
      });
      const page = parseJsonResult<{ inquiries: Array<{ id: string }>; totalCount: number }>(listed);
      expect(page.inquiries.map((item) => item.id).sort()).toEqual([fromA, fromO, legacy.id].sort());
      expect(page.totalCount).toBe(3);

      const withdrawnLegacy = await connection.client.callTool({
        name: 'takt_withdraw_standalone_inquiry',
        arguments: { cwd: projectA, id: legacy.id, reason: 'manager cleanup' },
      });
      expect(withdrawnLegacy.isError ?? false, resultText(withdrawnLegacy)).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it('単独リポジトリは新規質問の登録・一覧・取り下げを維持し、移行前の索引なし旧質問は保全しつつ全読者から隠す', async () => {
    const solo = sandbox.repository('solo');
    const legacy = writeLegacyInquiryFile({ kind: 'repository', repositoryDirectory: solo }, 'legacy solo question');

    const connection = await connectInMemory(createObservedTaktServer(
      { toolSet: 'all', allowedProjectRoot: solo },
      () => {},
    ));
    try {
      const asked = await connection.client.callTool({
        name: 'takt_ask_standalone_question',
        arguments: { cwd: solo, body: 'fresh solo question' },
      });
      const { questionId } = parseJsonResult<{ questionId: string }>(asked);

      const listed = await connection.client.callTool({
        name: 'takt_list_standalone_inquiries',
        arguments: { cwd: solo },
      });
      const page = parseJsonResult<{ inquiries: Array<{ id: string }>; totalCount: number }>(listed);
      expect(page.inquiries.map((item) => item.id)).toEqual([questionId]);
      expect(page.totalCount).toBe(1);

      const unknownResult = await connection.client.callTool({
        name: 'takt_withdraw_standalone_inquiry',
        arguments: { cwd: solo, id: randomUUID(), reason: 'probe' },
      });
      const withdrawLegacy = await connection.client.callTool({
        name: 'takt_withdraw_standalone_inquiry',
        arguments: { cwd: solo, id: legacy.id, reason: 'legacy attempt' },
      });
      expect(withdrawLegacy.isError).toBe(true);
      expect(resultText(withdrawLegacy)).toBe(resultText(unknownResult));
      expect(readFileSync(legacy.filePath, 'utf8')).toBe(legacy.raw);

      const withdrawFresh = await connection.client.callTool({
        name: 'takt_withdraw_standalone_inquiry',
        arguments: { cwd: solo, id: questionId, reason: 'resolved' },
      });
      expect(withdrawFresh.isError ?? false, resultText(withdrawFresh)).toBe(false);
    } finally {
      await connection.close();
    }
  });
});

describe('Issue #260: 単一関所 authorizeStandaloneInquiry と承認束縛・拒否時抑止', () => {
  it('外向き .takt/config.yaml symlink による拒否時は承認イベント 0 回かつ autoRun 0 回', async () => {
    const projectA = sandbox.repository('project-a');
    const outsideConfig = join(sandbox.root, 'outside-config.yaml');
    writeFileSync(outsideConfig, 'language: ja\n', 'utf8');
    mkdirSync(join(projectA, '.takt'), { recursive: true });
    symlinkSync(outsideConfig, join(projectA, '.takt', 'config.yaml'));

    const events: ObservedApproval[] = [];
    const connection = await connectInMemory(createObservedTaktServer(
      { toolSet: 'all', allowedProjectRoot: projectA },
      (event) => { events.push(event); },
    ));
    try {
      const asked = await connection.client.callTool({
        name: 'takt_ask_standalone_question',
        arguments: { cwd: projectA, body: 'should be refused' },
      });
      expect(asked.isError).toBe(true);
      expect(events).toEqual([]);
      expect(ensureManagerRun).not.toHaveBeenCalled();
    } finally {
      await connection.close();
    }
  });

  it('authorizeStandaloneInquiry・対象アクセサ・approvalKindForTool(questionStore)・inquiryReaders が公開され偽造承認を I/O 0 回で拒否する', async () => {
    const scopeMod = await loadScopeModule('../../features/mcp/standaloneInquiryScope.js');
    expect(scopeMod).toMatchObject({ authorizeStandaloneInquiry: expect.any(Function) });

    const approvalMod = await loadScopeModule('../../features/mcp/scope/approval.js');
    expect(approvalMod).toMatchObject({
      questionStoreTargetOf: expect.any(Function),
      questionTargetOf: expect.any(Function),
      approvalKindForTool: expect.any(Function),
    });
    const approvalKindForTool = approvalMod.approvalKindForTool as (name: string) => string;
    expect(approvalKindForTool('takt_list_standalone_inquiries')).toBe('questionStore');
    expect(approvalKindForTool('takt_ask_standalone_question')).toBe('question');
    expect(approvalKindForTool('takt_withdraw_standalone_inquiry')).toBe('question');

    const readersMod = await loadScopeModule('../../features/mcp/scope/inquiryReaders.js');
    expect(readersMod).toMatchObject({
      listStandaloneInquiries: expect.any(Function),
      createStandaloneInquiry: expect.any(Function),
      withdrawStandaloneInquiry: expect.any(Function),
    });

    const listStandaloneInquiries = readersMod.listStandaloneInquiries as (target: unknown, page: { offset: number; limit: number }) => Promise<unknown>;
    const withdrawStandaloneInquiry = readersMod.withdrawStandaloneInquiry as (target: unknown, reason?: string) => Promise<unknown>;

    const touched: string[] = [];
    await fsProbe.run(touched, async () => {
      await expect(listStandaloneInquiries({}, { offset: 0, limit: 50 })).rejects.toThrow();
      await expect(withdrawStandaloneInquiry({}, 'forged')).rejects.toThrow();
    });
    expect(touched).toEqual([]);
  });
});
