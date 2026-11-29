/**
 * Item 410 (a): the daemon, takt-mcp and the takt CLI put this install's `bin` first on PATH, so a
 * child that runs `takt` by name gets this install even when another `takt` comes first.
 * Rows H1 to H3 of docs/design/daemon-child-path.md section 4.
 *
 * Every child is started from the built entrypoint with an env composed here: nothing but the listed
 * variables is passed on, and its PATH starts with a fake `takt` and never names the repository.
 */

import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { scaledMs } from '../../scripts/test-time-factor.mjs';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { readDaemonOwner } from '../infra/daemon/owner.js';
import { GoalStore } from '../infra/goals/store.js';
import { TaskRunner } from '../infra/task/runner.js';
import { initializeGitFixture } from './helpers/git-fixture.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { managerDaemonFixture, submitManagerText, waitForManager } from './helpers/manager-daemon-tui.js';
import { firstTextContent } from './helpers/mcp-content.js';

const repositoryRoot = realpathSync(resolve(fileURLToPath(new URL('../..', import.meta.url))));
const packageBin = join(repositoryRoot, 'bin');
const packageTakt = join(packageBin, 'takt');
const built = (path: string): string => join(repositoryRoot, 'dist', path);
const FINISH_HOOK = ['/bin/sh', '-c', 'command -v takt > "$TAKT_FINISH_PROJECT_DIR/which-takt"'];

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-410-child-path-')));
  directories.push(root);
  return root;
}

/** A PATH on which an unrelated `takt`, standing in for the npm install, comes first. */
function pathWithOtherTaktFirst(root: string): { path: string; otherTakt: string } {
  const bin = join(root, 'npm-bin');
  mkdirSync(bin);
  const otherTakt = join(bin, 'takt');
  writeFileSync(otherTakt, '#!/bin/sh\necho 0.77.0\n');
  chmodSync(otherTakt, 0o755);
  return { path: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'), otherTakt };
}

function childEnv(path: string, extra: Record<string, string> = {}): Record<string, string> {
  const isolation = Object.entries(process.env).filter((entry): entry is [string, string] =>
    (entry[0] === 'TMPDIR' || entry[0].startsWith('GIT_CONFIG_') || entry[0] === 'GIT_TEMPLATE_DIR')
    && entry[1] !== undefined);
  // The MCP SDK fills SHELL, TERM, USER and LOGNAME from this process unless they are given.
  return { ...Object.fromEntries(isolation), SHELL: '/bin/sh', TERM: 'dumb', USER: 'takt-test', LOGNAME: 'takt-test',
    PATH: path, ...extra };
}

/** A fresh HOME, global config and git project whose finish hook records which `takt` it finds. */
function projectWithFinishHook(root: string): { home: string; config: string; project: string } {
  const home = join(root, 'home');
  const config = join(root, 'config');
  const project = join(root, 'project');
  for (const directory of [home, config, project]) mkdirSync(directory);
  writeFileSync(join(config, 'config.yaml'), 'language: en\nprovider: mock\n');
  initializeGitFixture(project, []);
  mkdirSync(join(project, '.takt'), { recursive: true });
  writeFileSync(join(project, '.takt', 'config.yaml'), stringifyYaml({
    language: 'en', provider: 'mock', task_finish_hook: { command: FINISH_HOOK },
  }));
  return { home, config, project };
}

function savedTaskStatuses(project: string): [string, string][] {
  const saved = parseYaml(readFileSync(join(project, '.takt', 'tasks.yaml'), 'utf-8')) as
    { tasks: { name: string; status: string }[] };
  return saved.tasks.map((task) => [task.name, task.status]);
}

function expectHookFoundThisInstall(project: string, startedWith: unknown): void {
  const recorded = join(project, 'which-takt');
  expect(existsSync(recorded), 'the finish hook did not run').toBe(true);
  expect(readFileSync(recorded, 'utf-8').trim(), JSON.stringify(startedWith)).toBe(packageTakt);
}

describe.skipIf(process.platform === 'win32')('takt run by name from a TAKT child (410)', () => {
  it('a daemon started from a PATH where another takt comes first gives its turn process this install\'s takt', async () => {
    const root = temporaryRoot();
    const { path } = pathWithOtherTaktFirst(root);
    const record = join(getGlobalConfigDir(), 'turn-takt.json');
    // Runs inside the daemon's turn process. It only reads PATH; it never changes it.
    const preload = `
import { execFileSync as run410 } from 'node:child_process';
import { writeFileSync as write410 } from 'node:fs';
import { MockProvider as Provider410 } from ${JSON.stringify(pathToFileURL(built('infra/providers/mock.js')).href)};
{
  const setup = Provider410.prototype.setup;
  Provider410.prototype.setup = function (config) {
    const agent = setup.call(this, config);
    return { ...agent, call: async (prompt, options) => {
      if (config.name === 'manager') {
        const takt = run410('/bin/sh', ['-c', 'command -v takt || true'], { encoding: 'utf8' }).trim();
        try {
          write410(${JSON.stringify(record)}, JSON.stringify({ pid: process.pid, script: process.argv[1],
            path: process.env.PATH, takt }), { flag: 'wx' });
        } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      return agent.call(prompt, options);
    } };
  };
}
`;
    const reply = 'The turn process answered.';
    const fixture = managerDaemonFixture('en', [reply], false, { env: childEnv(path), preload });
    try {
      // `runManager` is called directly, so only the daemon entrypoint can change the daemon's PATH.
      const tui = await fixture.start(fixture.repository, undefined);
      await waitForManager(tui, 'Discuss your goal');
      const owner = await readDaemonOwner(fixture.directory);
      await submitManagerText(tui, 'Run takt by name');
      fixture.release();
      await waitForManager(tui, reply);
      await vi.waitFor(async () => expect(await fixture.state()).toMatchObject({ running: null, turn: null }),
        { timeout: 30000 });
      expect(fixture.readObservations()).toContainEqual(
        expect.objectContaining({ event: 'provider_complete', agent: 'manager' }));

      const seen = JSON.parse(readFileSync(record, 'utf-8')) as { pid: number; script: string; path: string; takt: string };
      expect(owner?.cliPath).toBe(built('app/daemon/index.js'));
      expect(seen.script).toBe(built('app/daemon-turn/index.js'));
      expect([owner?.pid, tui.child.pid]).not.toContain(seen.pid);
      expect({ first: seen.path.split(':')[0], takt: seen.takt }, JSON.stringify({ startedWith: path, seen }))
        .toEqual({ first: packageBin, takt: packageTakt });
      await tui.exit();
    } finally {
      await fixture.cleanup();
    }
  }, scaledMs(120_000));

  it('takt-mcp over stdio runs a finish hook that resolves takt to this install', async () => {
    const root = temporaryRoot();
    const { path } = pathWithOtherTaktFirst(root);
    const { home, config, project } = projectWithFinishHook(root);
    await new GoalStore(project).create(goalRecord());
    const task = new TaskRunner(project).addTask('Wait for the goal', { workflow: 'default', goal_id: goalId });
    expect(savedTaskStatuses(project)).toEqual([[task.name, 'pending']]);

    const args = [built('app/mcp/index.js')];
    const client = new Client({ name: 'takt-410-child-path-client', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath, args, cwd: project, stderr: 'pipe',
      env: childEnv(path, { HOME: home, TAKT_CONFIG_DIR: config }),
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on('data', (chunk: Buffer) => { stderr.push(chunk); });
    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: 'takt_abort_goal', arguments: { cwd: project, goalId, reason: 'Run the finish hook' },
      });

      const output = `${firstTextContent(result.content)}\n${Buffer.concat(stderr).toString('utf-8')}`;
      expect(result.isError, output).toBeUndefined();
      expect(JSON.parse(firstTextContent(result.content))).toEqual({ goalId, executionStatus: 'aborted' });
      expect(savedTaskStatuses(project)).toEqual([[task.name, 'failed']]);
      expectHookFoundThisInstall(project, { path, args, output });
    } finally {
      await client.close();
    }
  }, scaledMs(120_000));

  it('importing the takt-mcp module without running it leaves PATH as it was', () => {
    const root = temporaryRoot();
    const { path } = pathWithOtherTaktFirst(root);
    const { home, config } = projectWithFinishHook(root);
    const script = `
const module = await import(${JSON.stringify(pathToFileURL(built('app/mcp/index.js')).href)});
process.stdout.write(JSON.stringify({ imported: typeof module.connectTaktMcpServerToHttp, path: process.env.PATH }));
`;

    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root, encoding: 'utf8', timeout: scaledMs(60_000),
      env: childEnv(path, { HOME: home, TAKT_CONFIG_DIR: config }),
    });

    expect(JSON.parse(output)).toEqual({ imported: 'function', path });
  }, scaledMs(90_000));

  it('takt run started from a PATH where another takt comes first runs the finish hook with this install\'s takt', async () => {
    const root = temporaryRoot();
    const { path } = pathWithOtherTaktFirst(root);
    const { home, config, project } = projectWithFinishHook(root);
    const workflow = join(repositoryRoot, 'e2e', 'fixtures', 'workflows', 'mock-single-step.yaml');
    writeFileSync(join(project, '.takt', 'tasks.yaml'), stringifyYaml({ tasks: [{
      name: 'child-path-run-task', status: 'pending', content: 'Do the work', workflow,
      created_at: new Date().toISOString(), started_at: null, completed_at: null,
    }] }));
    const scenario = join(root, 'scenario.json');
    writeFileSync(scenario, JSON.stringify([{ status: 'done', content: 'Task completed.' }]));
    const args = [built('app/cli/index.js'), '--no-update-notifier', 'run', '--provider', 'mock'];

    const run = await promisify(execFile)(process.execPath, args, {
      cwd: project, encoding: 'utf8', timeout: scaledMs(90_000),
      env: childEnv(path, { HOME: home, TAKT_CONFIG_DIR: config, TAKT_NO_TTY: '1', TAKT_MOCK_SCENARIO: scenario }),
    });

    // A non-zero exit rejects above, with the child's output in the error.
    expect(savedTaskStatuses(project), `${run.stdout}\n${run.stderr}`).toEqual([['child-path-run-task', 'completed']]);
    expectHookFoundThisInstall(project, { path, args, output: `${run.stdout}\n${run.stderr}` });
  }, scaledMs(120_000));
});
