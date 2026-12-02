import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTaktMcpServer, type TaktMcpToolSet } from '../features/mcp/server.js';
import { createConfinedWorkflowScope } from '../features/mcp/scope/workflowPolicy.js';
import { brandCheckedCwd } from '../features/mcp/scope/approval.js';
import { withWorkflowReadPort } from '../infra/config/loaders/workflowReadPort.js';
import { resolveResourceContentWithSource } from '../infra/config/loaders/resource-resolver.js';
import { stringify as stringifyYaml } from 'yaml';
import { goalId } from './helpers/goal-fixtures.js';
import { fsListeners } from './helpers/mcp-scope-fs-probe.js';
import {
  connectInMemory,
  createScopeSandbox,
  resultText,
  saveGoal,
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

const PATH_NOT_ALLOWED_MSG = 'Workflow path is outside the allowed read scope';
const NOT_FOUND_MSG = 'Workflow not found';
const CONFIG_NOT_ALLOWED_CODE = 'CONFIG_PATH_NOT_ALLOWED';
const RUNTIME_CONFIG_INVALID_CODE = 'RUNTIME_CONFIG_INVALID';
const YAML_INVALID_CODE = 'WORKFLOW_YAML_INVALID';
const SCHEMA_INVALID_CODE = 'WORKFLOW_SCHEMA_INVALID';

const marker = ['I275', 'secret', 'sentinel'].join('-');

function simpleWorkflowYaml(name: string, description = 'Safe workflow'): string {
  return stringifyYaml({
    name,
    description,
    initial_step: 'check',
    steps: [
      {
        name: 'check',
        mode: 'system',
        rules: [{ condition: 'when(true)', next: 'COMPLETE' }],
      },
    ],
  });
}

function recordFsOps(matcher: (target: string) => boolean): {
  ops: string[];
  stop: () => void;
} {
  const ops: string[] = [];
  const listener = (operation: string, target: unknown) => {
    if (typeof target === 'string' && matcher(target)) {
      ops.push(`${operation} ${target}`);
    }
  };
  fsListeners.add(listener);
  return {
    ops,
    stop: () => { fsListeners.delete(listener); },
  };
}

let sandbox: ScopeSandbox;
let project: string;
let outsideDir: string;
let prefixSiblingDir: string;
let fakeHome: string;
let configDir: string;

beforeEach(async () => {
  sandbox = createScopeSandbox();
  project = realpathSync(sandbox.repository('project'));
  outsideDir = join(sandbox.root, 'outside');
  prefixSiblingDir = join(sandbox.root, 'project-other');
  fakeHome = join(sandbox.root, 'home');
  configDir = join(sandbox.root, 'takt-config');

  for (const dir of [
    join(project, '.takt', 'workflows'),
    outsideDir,
    prefixSiblingDir,
    fakeHome,
    join(configDir, 'workflows'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  vi.stubEnv('HOME', fakeHome);
  vi.stubEnv('TAKT_CONFIG_DIR', configDir);

  writeFileSync(join(project, '.takt', 'workflows', 'safe.yaml'), simpleWorkflowYaml('safe-project'));
  writeFileSync(join(outsideDir, 'valid.yaml'), simpleWorkflowYaml('outside-valid', `desc ${marker}`));
  writeFileSync(join(outsideDir, 'broken.yaml'), `name: [unterminated\nsecret: ${marker}\n`);
  writeFileSync(join(outsideDir, 'config.yaml'), `${marker}_key: ${marker}_val\nlanguage: en\n`);
  writeFileSync(join(outsideDir, 'secret.md'), `Secret facet content ${marker}\n`);
  writeFileSync(join(prefixSiblingDir, 'wf.yaml'), simpleWorkflowYaml('prefix-sibling', marker));
  writeFileSync(join(fakeHome, 'outside.yaml'), simpleWorkflowYaml('home-outside', marker));

  await saveGoal(project);
});

afterEach(() => {
  fsListeners.clear();
  vi.unstubAllEnvs();
  sandbox.dispose();
});

async function callTool(
  toolSet: TaktMcpToolSet,
  name: string,
  args: Record<string, unknown>,
) {
  const connection = await connectInMemory(
    createTaktMcpServer({}, { toolSet, allowedProjectRoot: project }),
  );
  try {
    const result = await connection.client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      text: resultText(result),
    };
  } finally {
    await connection.close();
  }
}

describe('Issue #275: takt_get_workflow 範囲外読み拒否・存在オラクル禁止', () => {
  it.each(['all', 'manager'] as const)(
    'toolSet=%s で範囲外の実在/壊れ/設定/未存在/プレフィックス衝突/..脱出/~展開をすべて同一拒否・対象 FS I/O 0 回で遮断する',
    async (toolSet) => {
      const cases = [
        { label: 'outside valid YAML', workflow: join(outsideDir, 'valid.yaml'), watch: outsideDir },
        { label: 'outside broken YAML', workflow: join(outsideDir, 'broken.yaml'), watch: outsideDir },
        { label: 'outside config YAML', workflow: join(outsideDir, 'config.yaml'), watch: outsideDir },
        { label: 'outside non-existent', workflow: join(outsideDir, 'does-not-exist.yaml'), watch: outsideDir },
        { label: 'prefix collision', workflow: join(prefixSiblingDir, 'wf.yaml'), watch: prefixSiblingDir },
        { label: 'relative traversal', workflow: relative(project, join(outsideDir, 'valid.yaml')), watch: outsideDir },
        { label: 'home tilde expansion', workflow: '~/outside.yaml', watch: fakeHome },
      ];

      const messages: string[] = [];
      for (const testCase of cases) {
        const probe = recordFsOps(
          (target) => target.startsWith(testCase.watch)
            || target.endsWith('/.takt/config.yaml')
            || target === join(configDir, 'config.yaml'),
        );
        const res = await callTool(toolSet, 'takt_get_workflow', {
          cwd: project,
          workflow: testCase.workflow,
        });
        probe.stop();

        expect(res.isError, `${testCase.label}: should be error`).toBe(true);
        expect(res.text, `${testCase.label}: must return fixed scope error`).toContain(PATH_NOT_ALLOWED_MSG);
        expect(res.text, `${testCase.label}: must not leak marker`).not.toContain(marker);
        expect(res.text, `${testCase.label}: must not leak outside path`).not.toContain(outsideDir);
        expect(probe.ops, `${testCase.label}: must perform 0 FS ops on outside path or config`).toEqual([]);
        messages.push(res.text);
      }

      // 存在オラクル禁止: 全範囲外ケースで同一の公開エラー文言になる
      expect(new Set(messages).size).toBe(1);
    },
  );
});

describe('Issue #275: takt_get_workflow 正例・path 公開契約', () => {
  it('project / user / repertoire / builtin の path が契約どおりであり、ホーム実パス・インストール先実パスを露出しない', async () => {
    const userWfDir = join(configDir, 'workflows');
    const repWfDir = join(configDir, 'repertoire', '@example', 'pack', 'workflows');
    mkdirSync(repWfDir, { recursive: true });
    writeFileSync(join(userWfDir, 'user-only.yaml'), simpleWorkflowYaml('user-only'));
    writeFileSync(join(repWfDir, 'rep-only.yaml'), simpleWorkflowYaml('rep-only'));

    const projectRes = await callTool('all', 'takt_get_workflow', {
      cwd: project,
      workflow: 'safe',
    });
    expect(projectRes.isError, projectRes.text).toBe(false);
    const projectJson = JSON.parse(projectRes.text) as { path: string };
    expect(projectJson.path).toBe(join(project, '.takt', 'workflows', 'safe.yaml'));

    const userRes = await callTool('all', 'takt_get_workflow', {
      cwd: project,
      workflow: 'user-only',
    });
    expect(userRes.isError, userRes.text).toBe(false);
    const userJson = JSON.parse(userRes.text) as { path: string };
    expect(userJson.path).toMatch(/^user:/);
    expect(userJson.path).not.toContain(configDir);

    const repRes = await callTool('all', 'takt_get_workflow', {
      cwd: project,
      workflow: '@example/pack/rep-only',
    });
    expect(repRes.isError, repRes.text).toBe(false);
    const repJson = JSON.parse(repRes.text) as { path: string };
    expect(repJson.path).toMatch(/^repertoire:@example\/pack\//);
    expect(repJson.path).not.toContain(configDir);

    const builtinRes = await callTool('all', 'takt_get_workflow', {
      cwd: project,
      workflow: 'merge-prepare',
    });
    expect(builtinRes.isError, builtinRes.text).toBe(false);
    const builtinJson = JSON.parse(builtinRes.text) as { path: string };
    expect(builtinJson.path).toMatch(/^builtin:/);
    expect(builtinJson.path).not.toContain(process.cwd());
  });
});

describe('Issue #275: symlink 脱出拒否・dangling symlink・許可内未存在', () => {
  it('末端ファイル symlink はリンク先読取 0 回で WORKFLOW_PATH_NOT_ALLOWED を返す', async () => {
    const linkPath = join(project, '.takt', 'workflows', 'evil.yaml');
    symlinkSync(join(outsideDir, 'valid.yaml'), linkPath);

    const probe = recordFsOps((target) => target.startsWith(outsideDir));
    const res = await callTool('all', 'takt_get_workflow', { cwd: project, workflow: linkPath });
    probe.stop();

    expect(res.isError).toBe(true);
    expect(res.text).toContain(PATH_NOT_ALLOWED_MSG);
    expect(res.text).not.toContain(marker);
    expect(probe.ops).toEqual([]);
  });

  it('中間ディレクトリ symlink はリンク先読取 0 回で WORKFLOW_PATH_NOT_ALLOWED を返す', async () => {
    const dirLink = join(project, '.takt', 'workflows', 'cat');
    symlinkSync(outsideDir, dirLink);

    const probe = recordFsOps((target) => target.startsWith(outsideDir));
    const res = await callTool('all', 'takt_get_workflow', {
      cwd: project,
      workflow: join(dirLink, 'valid.yaml'),
    });
    probe.stop();

    expect(res.isError).toBe(true);
    expect(res.text).toContain(PATH_NOT_ALLOWED_MSG);
    expect(res.text).not.toContain(marker);
    expect(probe.ops).toEqual([]);
  });

  it('配布元ディレクトリ自体が外向き symlink の場合は WORKFLOW_PATH_NOT_ALLOWED で拒否する', async () => {
    const repo2 = realpathSync(sandbox.repository('project-symlink-root'));
    mkdirSync(join(repo2, '.takt'), { recursive: true });
    symlinkSync(outsideDir, join(repo2, '.takt', 'workflows'));

    const connection = await connectInMemory(
      createTaktMcpServer({}, { toolSet: 'all', allowedProjectRoot: repo2 }),
    );
    const probe = recordFsOps((target) => target.startsWith(outsideDir));
    try {
      const result = await connection.client.callTool({
        name: 'takt_get_workflow',
        arguments: { cwd: repo2, workflow: 'valid' },
      });
      probe.stop();
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain(PATH_NOT_ALLOWED_MSG);
      expect(resultText(result)).not.toContain(marker);
      expect(probe.ops).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it('dangling symlink は NOT_FOUND ではなく WORKFLOW_PATH_NOT_ALLOWED を返す', async () => {
    const dangling = join(project, '.takt', 'workflows', 'dangling.yaml');
    symlinkSync(join(outsideDir, 'missing-target.yaml'), dangling);

    const res = await callTool('all', 'takt_get_workflow', { cwd: project, workflow: dangling });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(PATH_NOT_ALLOWED_MSG);
  });

  it('許可ルート内の未存在ファイルは WORKFLOW_NOT_FOUND を返す', async () => {
    const missing = join(project, '.takt', 'workflows', 'does-not-exist-inside.yaml');
    const res = await callTool('all', 'takt_get_workflow', { cwd: project, workflow: missing });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(NOT_FOUND_MSG);
  });
});

describe('Issue #275: workflow_call 連鎖脱出・facet 依存リソース脱出', () => {
  it('許可内親ワークフローからの範囲外 workflow_call（絶対/相対/~/symlink）を遮断し、同一 projectRoot 内相対参照は許可する', async () => {
    const childOutside = join(outsideDir, 'callable-child.yaml');
    writeFileSync(
      childOutside,
      stringifyYaml({
        name: 'outside-callable',
        description: marker,
        subworkflow: { callable: true },
        initial_step: 'work',
        steps: [{ name: 'work', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] }],
      }),
    );

    const wfDir = join(project, '.takt', 'workflows');
    const linkChild = join(wfDir, 'link-child.yaml');
    symlinkSync(childOutside, linkChild);

    const escapeCalls = [
      { name: 'abs', call: childOutside },
      { name: 'rel', call: '../../../outside/callable-child.yaml' },
      { name: 'tilde', call: '~/outside.yaml' },
      { name: 'symlink', call: './link-child.yaml' },
    ];

    for (const { name, call } of escapeCalls) {
      const parentPath = join(wfDir, `parent-${name}.yaml`);
      writeFileSync(
        parentPath,
        stringifyYaml({
          name: `parent-${name}`,
          initial_step: 'invoke',
          steps: [
            {
              name: 'invoke',
              kind: 'workflow_call',
              call,
              rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
            },
          ],
        }),
      );

      const probe = recordFsOps((target) => target.startsWith(outsideDir) || target.startsWith(fakeHome));
      const res = await callTool('all', 'takt_get_workflow', {
        cwd: project,
        workflow: parentPath,
        callPath: [0],
      });
      probe.stop();

      expect(res.isError, `workflow_call ${name} must fail`).toBe(true);
      expect(res.text, `workflow_call ${name} must return fixed error`).toContain(PATH_NOT_ALLOWED_MSG);
      expect(res.text, `workflow_call ${name} must not leak marker`).not.toContain(marker);
      expect(probe.ops, `workflow_call ${name} must perform 0 FS ops on outside target`).toEqual([]);
    }

    // 同一 projectRoot 内の非特権相対参照（../shared/child.yaml）は継続許可、特権子（mode: system）は信頼境界で拒否
    const sharedDir = join(project, '.takt', 'shared');
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(
      join(sharedDir, 'in-project-child.yaml'),
      stringifyYaml({
        name: 'in-project-child',
        subworkflow: { callable: true },
        initial_step: 'work',
        steps: [{ name: 'work', instruction: 'do work', rules: [{ condition: 'done', next: 'COMPLETE' }] }],
      }),
    );
    writeFileSync(
      join(sharedDir, 'privileged-outside-workflows.yaml'),
      stringifyYaml({
        name: 'privileged-outside-workflows',
        subworkflow: { callable: true },
        initial_step: 'sys',
        steps: [{ name: 'sys', mode: 'system', rules: [{ condition: 'when(true)', next: 'COMPLETE' }] }],
      }),
    );
    const okParent = join(wfDir, 'parent-ok.yaml');
    writeFileSync(
      okParent,
      stringifyYaml({
        name: 'parent-ok',
        initial_step: 'invoke',
        steps: [
          {
            name: 'invoke',
            kind: 'workflow_call',
            call: '../shared/in-project-child.yaml',
            rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
          },
        ],
      }),
    );
    const okRes = await callTool('all', 'takt_get_workflow', {
      cwd: project,
      workflow: okParent,
      callPath: [0],
    });
    expect(okRes.isError, okRes.text).toBe(false);
    expect(JSON.parse(okRes.text)).toMatchObject({ name: 'in-project-child' });

    const privParent = join(wfDir, 'parent-priv-escape.yaml');
    writeFileSync(
      privParent,
      stringifyYaml({
        name: 'parent-priv-escape',
        initial_step: 'invoke',
        steps: [
          {
            name: 'invoke',
            kind: 'workflow_call',
            call: '../shared/privileged-outside-workflows.yaml',
            rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
          },
        ],
      }),
    );
    const privRes = await callTool('all', 'takt_get_workflow', {
      cwd: project,
      workflow: privParent,
      callPath: [0],
    });
    expect(privRes.isError, 'privileged child outside .takt/workflows/ must be rejected').toBe(true);
  });

  it('許可内ワークフローからの範囲外 facet 参照（絶対パス / ../ 脱出）を FS I/O 0 回で拒否する', async () => {
    const wfDir = join(project, '.takt', 'workflows');
    const absFacetWf = join(wfDir, 'facet-abs.yaml');
    writeFileSync(
      absFacetWf,
      stringifyYaml({
        name: 'facet-abs',
        initial_step: 'step1',
        steps: [
          {
            name: 'step1',
            instruction: join(outsideDir, 'secret.md'),
            rules: [{ condition: 'done', next: 'COMPLETE' }],
          },
        ],
      }),
    );

    const relFacetWf = join(wfDir, 'facet-rel.yaml');
    writeFileSync(
      relFacetWf,
      stringifyYaml({
        name: 'facet-rel',
        initial_step: 'step1',
        steps: [
          {
            name: 'step1',
            policy: '../../../outside/secret.md',
            instruction: 'Do work',
            rules: [{ condition: 'done', next: 'COMPLETE' }],
          },
        ],
      }),
    );

    for (const wfPath of [absFacetWf, relFacetWf]) {
      const probe = recordFsOps((target) => target.startsWith(outsideDir));
      const res = await callTool('all', 'takt_get_workflow', { cwd: project, workflow: wfPath });
      probe.stop();

      expect(res.isError).toBe(true);
      expect(res.text).toContain(PATH_NOT_ALLOWED_MSG);
      expect(res.text).not.toContain(marker);
      expect(probe.ops).toEqual([]);
    }
  });
});

describe('Issue #275: 同族ツール・ローダー内部 config 漏れ防止・範囲内診断非漏洩', () => {
  it('takt_list_workflows は .takt/workflows/ 内の外向き symlink を列挙・読取しない', async () => {
    symlinkSync(join(outsideDir, 'valid.yaml'), join(project, '.takt', 'workflows', 'evil-link.yaml'));

    const probe = recordFsOps((target) => target.startsWith(outsideDir));
    const res = await callTool('all', 'takt_list_workflows', { cwd: project });
    probe.stop();

    expect(res.isError, res.text).toBe(false);
    expect(res.text).not.toContain('evil-link');
    expect(res.text).not.toContain(marker);
    expect(probe.ops).toEqual([]);
  });

  it('takt_list_workflows (manager) は manager.workflows の範囲外パス設定を拒否し読取 0 回とする', async () => {
    writeFileSync(
      join(project, '.takt', 'config.yaml'),
      stringifyYaml({
        manager: {
          workflows: [join(outsideDir, 'valid.yaml')],
        },
      }),
    );

    const probe = recordFsOps((target) => target.startsWith(outsideDir));
    const res = await callTool('manager', 'takt_list_workflows', { cwd: project });
    probe.stop();

    expect(res.isError).toBe(true);
    expect(res.text).toContain(PATH_NOT_ALLOWED_MSG);
    expect(res.text).not.toContain(marker);
    expect(probe.ops).toEqual([]);
  });

  it('takt_enqueue_goal_task (all) は範囲外 workflow パスを FS I/O 0 回で拒否する', async () => {
    const probe = recordFsOps((target) => target.startsWith(outsideDir));
    const res = await callTool('all', 'takt_enqueue_goal_task', {
      cwd: project,
      goalId,
      purpose: 'test scope',
      task: 'do something',
      workflow: join(outsideDir, 'valid.yaml'),
    });
    probe.stop();

    expect(res.isError).toBe(true);
    expect(res.text).toContain(PATH_NOT_ALLOWED_MSG);
    expect(res.text).not.toContain(marker);
    expect(probe.ops).toEqual([]);
  });

  it('takt_list_runtime_assignments は symlink runtime.yaml を拒否し、範囲内不正 runtime.yaml の Zod 詳細を漏らさない', async () => {
    const outsideRuntime = join(outsideDir, 'secret-runtime.yaml');
    writeFileSync(outsideRuntime, `assignments:\n  leaked:\n    description: ${marker}\n`);
    writeFileSync(
      join(project, '.takt', 'config.yaml'),
      stringifyYaml({ manager: { runtime_assignments: ['leaked'] } }),
    );
    symlinkSync(outsideRuntime, join(project, '.takt', 'runtime.yaml'));

    const probe = recordFsOps((target) => target.startsWith(outsideDir));
    const symlinkRes = await callTool('manager', 'takt_list_runtime_assignments', { cwd: project });
    probe.stop();

    expect(symlinkRes.isError).toBe(true);
    expect(symlinkRes.text).toContain(CONFIG_NOT_ALLOWED_CODE);
    expect(symlinkRes.text).not.toContain(marker);
    expect(probe.ops).toEqual([]);

    // 範囲内の不正 runtime.yaml: Zod のキー名・値抜粋を漏らさない
    const repo2 = realpathSync(sandbox.repository('project-bad-runtime'));
    mkdirSync(join(repo2, '.takt'), { recursive: true });
    writeFileSync(
      join(repo2, '.takt', 'config.yaml'),
      stringifyYaml({ manager: { runtime_assignments: ['bad'] } }),
    );
    writeFileSync(join(repo2, '.takt', 'runtime.yaml'), `unknown_${marker}_field: 12345\n`);

    const connection = await connectInMemory(
      createTaktMcpServer({}, { toolSet: 'manager', allowedProjectRoot: repo2 }),
    );
    try {
      const result = await connection.client.callTool({
        name: 'takt_list_runtime_assignments',
        arguments: { cwd: repo2 },
      });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain(RUNTIME_CONFIG_INVALID_CODE);
      expect(resultText(result)).not.toContain(marker);
    } finally {
      await connection.close();
    }
  });

  it('ワークフロー読取時に .takt/config.yaml またはグローバル config.yaml が外向き symlink なら本文読取 0 回で CONFIG_PATH_NOT_ALLOWED', async () => {
    const secretProjectCfg = join(outsideDir, 'secret-project-config.yaml');
    writeFileSync(secretProjectCfg, `language: ja\ncomment: ${marker}\n`);
    symlinkSync(secretProjectCfg, join(project, '.takt', 'config.yaml'));

    const probeProject = recordFsOps(
      (target) => target.startsWith(outsideDir),
    );
    const projectRes = await callTool('all', 'takt_get_workflow', {
      cwd: project,
      workflow: 'safe',
    });
    probeProject.stop();

    expect(projectRes.isError).toBe(true);
    expect(projectRes.text).toContain(CONFIG_NOT_ALLOWED_CODE);
    expect(projectRes.text).not.toContain(marker);
    expect(probeProject.ops).toEqual([]);

    // グローバル config.yaml symlink
    const repo2 = realpathSync(sandbox.repository('project-global-cfg-symlink'));
    mkdirSync(join(repo2, '.takt', 'workflows'), { recursive: true });
    writeFileSync(join(repo2, '.takt', 'workflows', 'safe.yaml'), simpleWorkflowYaml('safe-2'));
    const secretGlobalCfg = join(outsideDir, 'secret-global-config.yaml');
    writeFileSync(secretGlobalCfg, `language: en\ncomment: ${marker}\n`);
    symlinkSync(secretGlobalCfg, join(configDir, 'config.yaml'));

    const connection = await connectInMemory(
      createTaktMcpServer({}, { toolSet: 'all', allowedProjectRoot: repo2 }),
    );
    const probeGlobal = recordFsOps((target) => target.startsWith(outsideDir));
    try {
      const result = await connection.client.callTool({
        name: 'takt_get_workflow',
        arguments: { cwd: repo2, workflow: 'safe' },
      });
      probeGlobal.stop();
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain(CONFIG_NOT_ALLOWED_CODE);
      expect(resultText(result)).not.toContain(marker);
      expect(probeGlobal.ops).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it('許可範囲内の壊れた YAML および非ワークフロー YAML（Zod 失敗）でも元行テキスト・キー名・値抜粋を漏らさない', async () => {
    const wfDir = join(project, '.takt', 'workflows');
    const brokenPath = join(wfDir, 'broken-inside.yaml');
    writeFileSync(brokenPath, `name: [unterminated\nsecret_line: ${marker}\n`);

    const schemaBadPath = join(wfDir, 'schema-bad-inside.yaml');
    writeFileSync(schemaBadPath, `${marker}_key: ${marker}_val\nsteps: not-an-array\n`);

    const brokenRes = await callTool('all', 'takt_get_workflow', { cwd: project, workflow: brokenPath });
    expect(brokenRes.isError).toBe(true);
    expect(brokenRes.text).toContain(YAML_INVALID_CODE);
    expect(brokenRes.text).not.toContain(marker);

    const schemaRes = await callTool('all', 'takt_get_workflow', { cwd: project, workflow: schemaBadPath });
    expect(schemaRes.isError).toBe(true);
    expect(schemaRes.text).toContain(SCHEMA_INVALID_CODE);
    expect(schemaRes.text).not.toContain(marker);
    expect(schemaRes.text).not.toContain('steps');
  });

  it('未作成の TAKT_CONFIG_DIR（globalConfigDirectory）でも設定読取が PATH_NOT_ALLOWED にならず正例が通る', async () => {
    const missingGlobalConfigDir = join(sandbox.root, 'never-created-global-config');
    vi.stubEnv('TAKT_CONFIG_DIR', missingGlobalConfigDir);
    const res = await callTool('all', 'takt_get_workflow', { cwd: project, workflow: 'safe' });
    expect(res.isError, res.text).toBe(false);
  });

  it('許可範囲内のディレクトリを指す明示パスは WORKFLOW_NOT_FOUND ではなく WORKFLOW_NOT_REGULAR_FILE を返す', async () => {
    const dirAsYaml = join(project, '.takt', 'workflows', 'dir-entry.yaml');
    mkdirSync(dirAsYaml, { recursive: true });
    const res = await callTool('all', 'takt_get_workflow', { cwd: project, workflow: dirAsYaml });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('WORKFLOW_NOT_REGULAR_FILE');
  });

  it('facetType 未指定の相対リソース参照で workflowDir 外（..）への脱出を拒否し、内部参照は許可する', () => {
    const wfDir = join(project, '.takt', 'workflows');
    const sharedOutsideWfDir = join(project, 'shared-secret.md');
    writeFileSync(sharedOutsideWfDir, `secret ${marker}\n`);
    writeFileSync(join(wfDir, 'local-note.md'), 'local-ok\n');

    const scope = createConfinedWorkflowScope({
      cwd: brandCheckedCwd(project),
      allowedProjectRoot: brandCheckedCwd(project),
      globalConfigDirectory: configDir,
    });
    withWorkflowReadPort(scope.port, () => {
      expect(resolveResourceContentWithSource('./local-note.md', wfDir)?.content).toBe('local-ok\n');
      expect(() => resolveResourceContentWithSource('../../shared-secret.md', wfDir)).toThrow(/must stay inside the workflow directory/);
    });
  });

  it('workflow_call の名前指定に .. を含む場合（a/../../x）は契約検証・lookup の両方で拒否される', async () => {
    writeFileSync(join(project, 'root-target.yaml'), simpleWorkflowYaml('root-target'));
    writeFileSync(
      join(project, '.takt', 'workflows', 'traversal-call.yaml'),
      stringifyYaml({
        name: 'traversal-call',
        initial_step: 'call-step',
        steps: [
          {
            name: 'call-step',
            kind: 'workflow_call',
            call: 'a/../../../root-target',
            rules: [{ condition: 'COMPLETE', next: 'COMPLETE' }],
          },
        ],
      }),
    );
    const res = await callTool('all', 'takt_get_workflow', {
      cwd: project,
      workflow: 'traversal-call',
      callPath: [0],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('WORKFLOW_PATH_NOT_ALLOWED');
  });

  it('takt_enqueue_goal_task は範囲外ワークフローパスで設定スナップショット構築前に WORKFLOW_PATH_NOT_ALLOWED を返し config FS I/O 0 回', async () => {
    const outsideWf = join(outsideDir, 'valid.yaml');
    const probe = recordFsOps(
      (target) => target.startsWith(outsideDir)
        || target.endsWith('/.takt/config.yaml')
        || target.startsWith(configDir),
    );
    const res = await callTool('all', 'takt_enqueue_goal_task', {
      cwd: project,
      goalId,
      purpose: 'reject outside workflow before config snapshot',
      task: 'do nothing',
      workflow: outsideWf,
    });
    probe.stop();
    expect(res.isError).toBe(true);
    expect(res.text).toContain('WORKFLOW_PATH_NOT_ALLOWED');
    expect(probe.ops).toEqual([]);
  });

  it('1 MiB 超の step fragment は読取上限で拒否される', async () => {
    const hugeFragmentPath = join(project, '.takt', 'workflows', 'huge-step.yaml');
    writeFileSync(hugeFragmentPath, `name: huge\nmode: system\n# ${'x'.repeat(1024 * 1024 + 64)}\n`);
    writeFileSync(
      join(project, '.takt', 'workflows', 'use-huge-fragment.yaml'),
      stringifyYaml({
        name: 'use-huge-fragment',
        initial_step: 'huge',
        steps: [{ $ref: './huge-step.yaml' }],
      }),
    );
    const res = await callTool('all', 'takt_get_workflow', { cwd: project, workflow: 'use-huge-fragment' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(SCHEMA_INVALID_CODE);
  });

  it('改行・復帰・タブを含む .md 末尾のインライン本文は withWorkflowReadPort 下でもファイル判定せずそのまま返す', () => {
    const wfDir = join(project, '.takt', 'workflows');
    writeFileSync(join(wfDir, 'reference.md'), 'file-body\n');

    const scope = createConfinedWorkflowScope({
      cwd: brandCheckedCwd(project),
      allowedProjectRoot: brandCheckedCwd(project),
      globalConfigDirectory: configDir,
    });
    withWorkflowReadPort(scope.port, () => {
      const multiline = '参照してください:\nreference.md';
      expect(resolveResourceContentWithSource(multiline, wfDir)?.content).toBe(multiline);
      expect(resolveResourceContentWithSource('./reference.md', wfDir)?.content).toBe('file-body\n');
    });
  });

  it('同期 fs 操作が例外を送出した場合も fsProbe が試行を記録してから再送出する', async () => {
    const fs = await import('node:fs');
    const missingOutside = join(outsideDir, 'does-not-exist-probe-check');
    const probe = recordFsOps((target) => target === missingOutside);
    expect(() => fs.lstatSync(missingOutside)).toThrow();
    probe.stop();
    expect(probe.ops).toContain(`lstatSync ${missingOutside}`);
  });

  it('takt_enqueue_goal_task は範囲外を指す .takt/runtime.yaml シンボリックリンクを拒否し対象を開かない', async () => {
    const secretRuntime = join(outsideDir, 'secret-runtime.yaml');
    writeFileSync(secretRuntime, `invalid: [unterminated ${marker}\n`);
    symlinkSync(secretRuntime, join(project, '.takt', 'runtime.yaml'));

    const probe = recordFsOps((target) => target === secretRuntime);
    const res = await callTool('all', 'takt_enqueue_goal_task', {
      cwd: project,
      goalId,
      purpose: 'reject symlinked runtime.yaml during enqueue',
      task: 'do nothing',
      workflow: 'safe',
    });
    probe.stop();
    expect(res.isError).toBe(true);
    expect(res.text).toContain('CONFIG_PATH_NOT_ALLOWED');
    expect(res.text).not.toContain(marker);
    expect(probe.ops).toEqual([]);
  });
});
