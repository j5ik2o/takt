/**
 * A test process must not reach a protected TAKT directory, even when it runs
 * outside the shared Vitest setup or in a child process (#124).
 *
 * Every child below gets an explicit fake HOME (the sentinel). The real
 * account home is never handed to a child: a child without HOME would fall
 * back to it, so the HOME-missing refusal is covered by the pure resolver test
 * in config-dir-test-guard.test.ts instead.
 */
import { execFileSync, execSync, fork, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repositoryRoot = process.cwd();
const tsxLoader = createRequire(import.meta.url).resolve('tsx/esm');
const MISSING = 'Refusing to use the TAKT config directory in a test process: TAKT_CONFIG_DIR is not set';
const PROTECTED = 'reaches the protected TAKT directory';

type Entry = { readonly path: string; readonly kind: 'dir' | 'file' | 'symlink'; readonly sha256?: string; readonly mtimeMs: number };
type Snapshot = { readonly realpath: string; readonly entries: readonly Entry[] };

/** Normalized path, listing, SHA-256, and mtime of every entry below `root`. */
function snapshotTree(root: string): Snapshot {
  const entries: Entry[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const stats = lstatSync(path);
      const rel = relative(root, path);
      if (stats.isSymbolicLink()) entries.push({ path: rel, kind: 'symlink', mtimeMs: stats.mtimeMs });
      else if (stats.isDirectory()) {
        entries.push({ path: rel, kind: 'dir', mtimeMs: stats.mtimeMs });
        walk(path);
      } else entries.push({ path: rel, kind: 'file', sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), mtimeMs: stats.mtimeMs });
    }
  };
  walk(root);
  return { realpath: realpathSync.native(root), entries };
}

type Outcome = { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly output: string; readonly endedAt: string };

/** Run a child to its end, killing it after `timeoutMs` so an unrefused daemon cannot outlive the case. */
async function runChild(child: ChildProcess, timeoutMs: number): Promise<Outcome> {
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const closed = new Promise<Outcome>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, output, endedAt: new Date().toISOString() }));
  });
  const timer = setTimeout(() => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 2000).unref(); }, timeoutMs);
  try {
    return await closed;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

describe('TAKT config directory in test processes', () => {
  let root: string;
  let sentinelHome: string;
  let sentinelTakt: string;
  let allowedTakt: string;
  let before: Snapshot;
  let allowedBefore: Snapshot;
  const timeline: Array<{ readonly event: string; readonly at: string }> = [];

  beforeEach(() => {
    // Short prefix: the daemon's IPC socket path below it is limited to 104 bytes on macOS.
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cg-')));
    sentinelHome = join(root, 'home');
    sentinelTakt = join(sentinelHome, '.takt');
    allowedTakt = join(root, 'allowed', '.takt');
    mkdirSync(join(sentinelTakt, 'claude-sdk'), { recursive: true });
    mkdirSync(join(sentinelTakt, 'projects'), { recursive: true });
    mkdirSync(join(sentinelTakt, 'workspaces', 'sentinel'), { recursive: true });
    writeFileSync(join(sentinelTakt, 'config.yaml'), 'provider: claude-sdk\n');
    writeFileSync(join(sentinelTakt, 'claude-sdk', 'marker'), 'installed\n');
    writeFileSync(join(sentinelTakt, 'projects', 'sentinel.json'), '{"sentinel":true}\n');
    writeFileSync(join(sentinelTakt, 'workspaces', 'sentinel', 'workspace.json'), '{"sentinel":true}\n');
    mkdirSync(allowedTakt, { recursive: true });
    timeline.length = 0;
    before = snapshotTree(sentinelHome);
    allowedBefore = snapshotTree(allowedTakt);
    timeline.push({ event: 'sentinel and allowed area recorded', at: new Date().toISOString() });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Compare both areas before cleanup, so an exit-time removal cannot make them look
   * untouched, and print the record so a passing run keeps it too.
   */
  function expectSentinelUnchanged(options: { readonly allowedWrites?: boolean } = {}): void {
    const sentinel = snapshotTree(sentinelHome);
    const allowed = snapshotTree(allowedTakt);
    timeline.push({ event: 'sentinel and allowed area compared', at: new Date().toISOString() });
    console.info(`[config-dir-guard] ${JSON.stringify({
      test: expect.getState().currentTestName,
      sentinel: { realpath: sentinel.realpath, entries: sentinel.entries.length },
      allowed: { realpath: allowed.realpath, added: allowed.entries.length - allowedBefore.entries.length },
      timeline,
    })}`);
    expect(sentinel, JSON.stringify(timeline)).toEqual(before);
    if (options.allowedWrites !== true) expect(allowed, JSON.stringify(timeline)).toEqual(allowedBefore);
  }

  /**
   * The environment of a run that never loaded the shared setup: no isolation
   * root, no recorded original home, no inherited TAKT settings, HOME at the sentinel.
   */
  function adHocEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!/^(TAKT_|TEST_USER_ISOLATION_|VITEST)/.test(key)) env[key] = value;
    }
    return {
      ...env,
      HOME: sentinelHome,
      USERPROFILE: sentinelHome,
      TEST_USER_ISOLATION_ROOT: '',
      TEST_USER_ISOLATION_ORIGINAL_HOME: '',
      TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR: '',
      TAKT_NO_TTY: '1',
      ...extra,
    };
  }

  function configDirCases(): Array<{ name: string; env: NodeJS.ProcessEnv; message: string }> {
    const alias = join(root, 'alias-to-sentinel');
    symlinkSync(sentinelTakt, alias, 'dir');
    return [
      { name: 'unset', env: {}, message: MISSING },
      { name: 'empty', env: { TAKT_CONFIG_DIR: '' }, message: MISSING },
      { name: 'the protected directory', env: { TAKT_CONFIG_DIR: sentinelTakt }, message: PROTECTED },
      { name: 'an alias of the protected directory', env: { TAKT_CONFIG_DIR: alias }, message: PROTECTED },
    ];
  }

  describe('disposable Vitest run without the shared setup', () => {
    /** A throwaway config and test that write config, a project, and a workspace the way daemonFixture() does. */
    function writeProbe(stage: 'load' | 'hook'): string {
      const probeRoot = join(root, 'probe');
      mkdirSync(probeRoot, { recursive: true });
      symlinkSync(join(repositoryRoot, 'node_modules'), join(probeRoot, 'node_modules'), 'dir');
      writeFileSync(join(probeRoot, 'vitest.config.mjs'), "export default { test: { include: ['probe.test.ts'], environment: 'node', pool: 'threads' } };\n");
      const source = (path: string): string => JSON.stringify(join(repositoryRoot, 'src', path));
      writeFileSync(join(probeRoot, 'probe.test.ts'), [
        "import { execFileSync } from 'node:child_process';",
        "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "import { beforeAll, it } from 'vitest';",
        `import { getGlobalConfigDir } from ${source('infra/config/paths.ts')};`,
        `import { registerProject } from ${source('infra/config/global/projectRegistry.ts')};`,
        `import { createWorkspace } from ${source('infra/config/global/workspaceRegistry.ts')};`,
        'let directory: string;',
        'const resolve = (): string => {',
        '  try { return getGlobalConfigDir(); }',
        "  catch (error) { appendFileSync(process.env.PROBE_EVENTS!, `REFUSED_AT=${new Date().toISOString()}\\n`); throw error; }",
        '};',
        stage === 'load' ? 'directory = resolve();' : 'beforeAll(() => { directory = resolve(); });',
        "it('writes config, a project, and a workspace', async () => {",
        '  mkdirSync(directory, { recursive: true });',
        "  writeFileSync(join(directory, 'config.yaml'), 'provider: mock\\n');",
        "  const repository = join(directory, 'repository');",
        "  mkdirSync(join(repository, '.takt'), { recursive: true });",
        "  execFileSync('git', ['init', '-q', '-b', 'main', repository]);",
        "  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });",
        "  await createWorkspace({ globalConfigDirectory: directory, name: 'wait workspace', repositoryDirectories: [repository] });",
        "  appendFileSync(process.env.PROBE_EVENTS!, `WROTE_AT=${new Date().toISOString()}\\n`);",
        '});',
        '',
      ].join('\n'));
      return probeRoot;
    }

    /** The probe's own record of when it was refused or finished writing. */
    function probeEvents(): string {
      try { return readFileSync(join(root, 'probe-events.log'), 'utf-8'); } catch { return ''; }
    }

    function runProbe(probeRoot: string, env: NodeJS.ProcessEnv): Promise<Outcome> {
      return runChild(spawn(process.execPath, [join(repositoryRoot, 'node_modules', 'vitest', 'vitest.mjs'), 'run',
        '--config', join(probeRoot, 'vitest.config.mjs'), '--root', probeRoot], {
        cwd: probeRoot, env: adHocEnv({ ...env, TMPDIR: join(root, 'probe-tmp'), PROBE_EVENTS: join(root, 'probe-events.log') }), stdio: ['ignore', 'pipe', 'pipe'],
      }), 90_000);
    }

    it.each([
      ['unset', 'load'],
      ['empty', 'hook'],
      ['the protected directory', 'hook'],
      ['an alias of the protected directory', 'load'],
    ] as const)('refuses TAKT_CONFIG_DIR %s at %s time before the first write', async (name, stage) => {
      const testCase = configDirCases().find((candidate) => candidate.name === name)!;
      mkdirSync(join(root, 'probe-tmp'));
      const outcome = await runProbe(writeProbe(stage), testCase.env);
      timeline.push({ event: `probe ended ${outcome.code}`, at: outcome.endedAt });

      expect(outcome.code, outcome.output).not.toBe(0);
      expect(outcome.output).toContain(testCase.message);
      expect(probeEvents()).toMatch(/^REFUSED_AT=\S+\n$/);
      timeline.push({ event: probeEvents().trim(), at: outcome.endedAt });
      expectSentinelUnchanged();
    }, 120_000);

    it('writes config, the project, and the workspace only below a temporary TAKT_CONFIG_DIR', async () => {
      mkdirSync(join(root, 'probe-tmp'));
      const outcome = await runProbe(writeProbe('load'), { TAKT_CONFIG_DIR: allowedTakt });
      timeline.push({ event: `probe ended ${outcome.code}`, at: outcome.endedAt });

      expect(outcome.code, outcome.output).toBe(0);
      expect(probeEvents()).toMatch(/^WROTE_AT=\S+\n$/);
      timeline.push({ event: probeEvents().trim(), at: outcome.endedAt });
      const allowed = snapshotTree(allowedTakt).entries.map((entry) => entry.path);
      expect(allowed).toContain('config.yaml');
      expect(allowed.filter((path) => /^projects[\\/][^\\/]+\.json$/.test(path))).toHaveLength(1);
      expect(allowed.filter((path) => /^workspaces[\\/][^\\/]+[\\/]workspace\.json$/.test(path))).toHaveLength(1);
      expectSentinelUnchanged({ allowedWrites: true });
    }, 120_000);
  });

  describe('daemon child', () => {
    function runDaemonChild(env: NodeJS.ProcessEnv): Promise<Outcome> {
      return runChild(spawn(process.execPath, ['--import', tsxLoader, join(repositoryRoot, 'src', 'app', 'daemon', 'index.ts')], {
        cwd: root, env: adHocEnv({ VITEST: 'true', ...env }), stdio: ['ignore', 'pipe', 'pipe'],
      }), 20_000);
    }

    it.each(['unset', 'empty', 'the protected directory', 'an alias of the protected directory'])(
      'refuses TAKT_CONFIG_DIR %s at startup before registering an owner',
      async (name) => {
        const testCase = configDirCases().find((candidate) => candidate.name === name)!;
        const outcome = await runDaemonChild(testCase.env);
        timeline.push({ event: `daemon ended ${outcome.code ?? outcome.signal}`, at: outcome.endedAt });

        expect(outcome.signal, outcome.output).toBeNull();
        expect(outcome.code, outcome.output).not.toBe(0);
        expect(outcome.output).toContain(testCase.message);
        expectSentinelUnchanged();
      },
      60_000,
    );
  });

  describe('MCP child started through the SDK transport', () => {
    async function connectMcp(env: Record<string, string>): Promise<{ readonly connected: boolean; readonly stderr: string; readonly endedAt: string }> {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', tsxLoader, join(repositoryRoot, 'src', 'app', 'mcp', 'index.ts')],
        // The SDK keeps only HOME, PATH, and a few others from the parent; the marker has to be passed.
        env: { HOME: sentinelHome, USERPROFILE: sentinelHome, VITEST: 'true', TEST_USER_ISOLATION_ROOT: '',
          TEST_USER_ISOLATION_ORIGINAL_HOME: '', TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR: '', ...env },
        cwd: root,
        stderr: 'pipe',
      });
      let stderr = '';
      transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      const client = new Client({ name: 'config-dir-guard', version: '1' });
      let connected = false;
      try {
        await client.connect(transport);
        await client.listTools();
        connected = true;
      } catch {
        // A refused server exits before it answers the handshake.
      } finally {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
      }
      return { connected, stderr, endedAt: new Date().toISOString() };
    }

    it.each(['unset', 'empty', 'the protected directory', 'an alias of the protected directory'])(
      'refuses TAKT_CONFIG_DIR %s at startup',
      async (name) => {
        const testCase = configDirCases().find((candidate) => candidate.name === name)!;
        const env = Object.fromEntries(Object.entries(testCase.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
        const result = await connectMcp(env);
        timeline.push({ event: `mcp ended connected=${result.connected}`, at: result.endedAt });

        expect(result.connected, result.stderr).toBe(false);
        expect(result.stderr).toContain(testCase.message);
        expectSentinelUnchanged();
      },
      60_000,
    );

    it('starts with a temporary TAKT_CONFIG_DIR', async () => {
      const result = await connectMcp({ TAKT_CONFIG_DIR: allowedTakt });

      expect(result.connected, result.stderr).toBe(true);
      expectSentinelUnchanged({ allowedWrites: true });
    }, 60_000);
  });

  describe('Node child writing files directly', () => {
    const writer = (target: string): string[] => ['-e', `require('node:fs').writeFileSync(${JSON.stringify(target)}, 'overwritten\\n')`];

    it.each([
      ['an inherited environment', (): NodeJS.ProcessEnv => ({ ...process.env })],
      ['NODE_OPTIONS cleared', (): NodeJS.ProcessEnv => ({ ...process.env, NODE_OPTIONS: '' })],
      ['a replaced environment', (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH })],
    ] as const)('refuses a write into the protected directory with %s', async (_name, baseEnv) => {
      const env = { ...baseEnv(), TEST_USER_ISOLATION_ORIGINAL_HOME: sentinelHome };
      const outcome = await runChild(spawn(process.execPath, writer(join(sentinelTakt, 'config.yaml')), {
        cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
      }), 20_000);
      timeline.push({ event: `writer ended ${outcome.code}`, at: outcome.endedAt });

      expect(outcome.code, outcome.output).not.toBe(0);
      expect(outcome.output).toContain('it reaches the real user TAKT directory');
      expectSentinelUnchanged();
    }, 30_000);

    it('lets the same child write below the allowed temporary directory', async () => {
      const target = join(allowedTakt, 'config.yaml');
      const outcome = await runChild(spawn(process.execPath, writer(target), {
        cwd: root, env: { ...process.env, TEST_USER_ISOLATION_ORIGINAL_HOME: sentinelHome }, stdio: ['ignore', 'pipe', 'pipe'],
      }), 20_000);
      timeline.push({ event: `writer ended ${outcome.code}`, at: outcome.endedAt });

      expect(outcome.code, outcome.output).toBe(0);
      expect(readFileSync(target, 'utf-8')).toBe('overwritten\n');
      expectSentinelUnchanged({ allowedWrites: true });
    }, 30_000);
  });

  describe('child started with a replaced environment that has no marker', () => {
    /** A child as a test might start one: PATH and a HOME only, no marker, no TAKT_CONFIG_DIR. */
    const replacedEnv = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: sentinelHome, USERPROFILE: sentinelHome });

    function writeResolver(): string {
      const script = join(root, 'resolve.mts');
      writeFileSync(script, `import { getGlobalConfigDir } from ${JSON.stringify(join(repositoryRoot, 'src', 'infra', 'config', 'paths.ts'))};\n`
        + 'process.stdout.write(getGlobalConfigDir());\n');
      return script;
    }

    function syncOutcome(run: () => string): { code: number; output: string } {
      try {
        return { code: 0, output: run() };
      } catch (error) {
        const failed = error as { status?: number; stdout?: string; stderr?: string };
        return { code: failed.status ?? -1, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
      }
    }

    it.each(['spawn', 'spawnSync', 'execFileSync', 'execSync', 'fork'] as const)(
      '%s carries the marker, so the child refuses to fall back to HOME/.takt',
      async (method) => {
        const script = writeResolver();
        const args = ['--import', tsxLoader, script];
        const options = { cwd: root, env: replacedEnv(), encoding: 'utf-8' as const, timeout: 30_000 };
        const outcome = method === 'spawn'
          ? await runChild(spawn(process.execPath, args, { cwd: root, env: replacedEnv(), stdio: ['ignore', 'pipe', 'pipe'] }), 30_000)
          : method === 'fork'
            ? await runChild(fork(script, [], { cwd: root, env: replacedEnv(), execArgv: ['--import', tsxLoader], silent: true }), 30_000)
            : method === 'spawnSync'
              ? (({ status, stdout, stderr }) => ({ code: status, output: `${stdout}${stderr}` }))(spawnSync(process.execPath, args, options))
              : syncOutcome(() => method === 'execFileSync'
                ? execFileSync(process.execPath, args, { ...options, stdio: 'pipe' })
                : execSync([process.execPath, ...args].map((arg) => JSON.stringify(arg)).join(' '), { ...options, stdio: 'pipe' }));
        timeline.push({ event: `${method} child ended ${outcome.code}`, at: new Date().toISOString() });

        expect(outcome.code, outcome.output).not.toBe(0);
        expect(outcome.output).toContain(MISSING);
        expectSentinelUnchanged();
      },
      60_000,
    );

    it('a worker thread refuses a direct write into the protected directory', async () => {
      const target = join(sentinelTakt, 'config.yaml');
      const worker = new Worker(`require('node:fs').writeFileSync(${JSON.stringify(target)}, 'overwritten\\n')`, {
        eval: true, env: { ...process.env, TEST_USER_ISOLATION_ORIGINAL_HOME: sentinelHome },
      });
      const error = await new Promise<unknown>((resolve) => {
        worker.once('error', resolve);
        worker.once('exit', () => resolve(undefined));
      });
      timeline.push({ event: 'worker ended', at: new Date().toISOString() });

      expect(String(error)).toContain('it reaches the real user TAKT directory');
      expectSentinelUnchanged();
    }, 30_000);
  });

  describe('normal launch without a test marker', () => {
    /** A user's launch: no VITEST, no isolation root, HOME at a temporary home that is not the sentinel. */
    function normalEnv(home: string, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
      const env = adHocEnv({ HOME: home, USERPROFILE: home, ...extra });
      delete env.VITEST;
      return env;
    }

    function prepare(): { home: string; cwd: string } {
      const home = join(root, 'user-home');
      const cwd = join(root, 'cwd');
      mkdirSync(home, { recursive: true });
      mkdirSync(cwd, { recursive: true });
      return { home, cwd };
    }

    it.each([
      ['TAKT_CONFIG_DIR over HOME', (): NodeJS.ProcessEnv => ({ TAKT_CONFIG_DIR: allowedTakt }), (): string => allowedTakt],
      ['HOME/.takt when TAKT_CONFIG_DIR is unset', (): NodeJS.ProcessEnv => ({}), (home: string): string => join(home, '.takt')],
      ['HOME/.takt when TAKT_CONFIG_DIR is empty', (): NodeJS.ProcessEnv => ({ TAKT_CONFIG_DIR: '' }), (home: string): string => join(home, '.takt')],
      ['a relative TAKT_CONFIG_DIR from the launch directory', (): NodeJS.ProcessEnv => ({ TAKT_CONFIG_DIR: join('rel', '.takt') }),
        (_home: string, cwd: string): string => join(cwd, 'rel', '.takt')],
    ] as const)('the CLI registers a worker under %s', async (_name, configEnv, expected) => {
      const { home, cwd } = prepare();
      const outcome = await runChild(spawn(process.execPath, ['--import', tsxLoader, join(repositoryRoot, 'src', 'app', 'cli', 'index.ts'),
        '--no-update-notifier', 'worker', 'add', 'w1', '--concurrency', '1'], {
        cwd, env: normalEnv(home, configEnv()), stdio: ['ignore', 'pipe', 'pipe'],
      }), 60_000);

      expect(outcome.code, outcome.output).toBe(0);
      expect(readdirSync(expected(home, cwd))).toContain('workers.json');
      expectSentinelUnchanged({ allowedWrites: expected(home, cwd) === allowedTakt });
    }, 90_000);

    it('the CLI refuses to start in HOME when TAKT_CONFIG_DIR is unset, because HOME/.takt is also the project directory', async () => {
      const { home } = prepare();
      const outcome = await runChild(spawn(process.execPath, ['--import', tsxLoader, join(repositoryRoot, 'src', 'app', 'cli', 'index.ts'),
        '--no-update-notifier', 'task description'], {
        cwd: home, env: normalEnv(home, {}), stdio: ['ignore', 'pipe', 'pipe'],
      }), 60_000);

      expect(outcome.code, outcome.output).toBe(1);
      expect(outcome.output).toContain(join(home, '.takt'));
      expect(outcome.output).toMatch(/TAKT_CONFIG_DIR.*different directory/i);
      expect(readdirSync(home)).toEqual([]);
      expectSentinelUnchanged();
    }, 90_000);

    it('the daemon registers its owner under HOME/.takt when TAKT_CONFIG_DIR is unset', async () => {
      const { home } = prepare();
      const child = spawn(process.execPath, ['--import', tsxLoader, join(repositoryRoot, 'src', 'app', 'daemon', 'index.ts')], {
        cwd: root, env: normalEnv(home, {}), stdio: ['ignore', 'pipe', 'pipe'],
      });
      const ended = runChild(child, 60_000);
      const owner = join(home, '.takt', 'daemon.json');
      try {
        await expect.poll(() => { try { return lstatSync(owner).isFile(); } catch { return false; } }, { timeout: 45_000 }).toBe(true);
      } finally {
        child.kill('SIGTERM');
      }
      const outcome = await ended;
      expect(outcome.code ?? outcome.signal, outcome.output).not.toBeNull();
      expectSentinelUnchanged();
    }, 90_000);

    it('the MCP server starts with HOME/.takt when TAKT_CONFIG_DIR is unset', async () => {
      const { home } = prepare();
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', tsxLoader, join(repositoryRoot, 'src', 'app', 'mcp', 'index.ts')],
        env: { HOME: home, USERPROFILE: home, TEST_USER_ISOLATION_ROOT: '', TEST_USER_ISOLATION_ORIGINAL_HOME: '',
          TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR: '' },
        cwd: root,
        stderr: 'pipe',
      });
      const client = new Client({ name: 'config-dir-guard', version: '1' });
      try {
        await client.connect(transport);
        expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      } finally {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
      }
      expectSentinelUnchanged();
    }, 60_000);
  });
});
