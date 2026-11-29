import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Simulate takt installed with npx or a plain npm install: its own node_modules has no Claude SDK.
const isolation = vi.hoisted(() => ({ managedRoot: '' }));
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  const createRequire: typeof actual.createRequire = (origin) => {
    const require = actual.createRequire(origin);
    const originPath = String(origin).replace(/^file:\/\//u, '');
    if (isolation.managedRoot !== '' && originPath.startsWith(isolation.managedRoot)) return require;
    const resolve = ((request: string, options?: { paths?: string[] }) => {
      if (request.startsWith('@anthropic-ai/claude-agent-sdk')) {
        throw Object.assign(new Error(`Cannot find module '${request}'`), { code: 'MODULE_NOT_FOUND' });
      }
      return require.resolve(request, options);
    }) as NodeJS.RequireResolve;
    resolve.paths = require.resolve.paths;
    return Object.assign(require, { resolve });
  };
  return { ...actual, createRequire, default: { ...actual, createRequire } };
});

import { installManagedSdk, managedPackageRoot } from '../infra/managed-providers/package.js';
import { assertClaudeSdkRuntime } from '../infra/claude/sdk-runtime.js';

let directory: string;
let npm: string;
let marker: string;

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

function nativePackage(): string {
  const report = process.report.getReport() as unknown as { header: { glibcVersionRuntime?: string } };
  const suffix = process.platform === 'linux' && !report.header.glibcVersionRuntime ? '-musl' : '';
  return `${SDK_PACKAGE}-${process.platform}-${process.arch}${suffix}`;
}

// A path function only: nothing reads or loads the published generation.
function publishedModule(...segments: string[]): string {
  return join(managedPackageRoot('claude-sdk'), 'sdk', 'node_modules', ...segments);
}

// A CLI that records that it ran, so the test can tell which file the preflight launched.
async function writeRecordingCli(path: string, ranMarker: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\n: > ${JSON.stringify(ranMarker)}\necho "--tools --strict-mcp-config --json-schema"\n`, { mode: 0o755 });
}

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'takt-sdk-precheck-')));
  // test-setup.ts gives each test its own config root; the managed SDK goes under it.
  isolation.managedRoot = `${process.env.TAKT_CONFIG_DIR!}${sep}`;
  npm = join(directory, 'npm.cjs');
  marker = join(directory, 'cli-was-run');
  const binary = join(directory, 'claude');
  vi.stubEnv('TAKT_TEST_FAKE_CLAUDE', binary);
  await writeFile(binary, `#!/bin/sh\n: > ${JSON.stringify(marker)}\necho "--tools --strict-mcp-config --json-schema"\n`, { mode: 0o755 });
  await writeFile(npm, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const name = '@anthropic-ai/claude-agent-sdk';
const sdk = path.join('node_modules', name);
fs.mkdirSync(sdk, { recursive: true });
fs.writeFileSync(path.join(sdk, 'package.json'), JSON.stringify({ name, version: manifest.dependencies[name], type: 'module', exports: './index.js' }));
fs.writeFileSync(path.join(sdk, 'index.js'), 'export function query() {}\\nexport class AbortError extends Error {}\\n');
if (process.env.TAKT_TEST_SDK_WITHOUT_QUERY) fs.writeFileSync(path.join(sdk, 'index.js'), 'export class AbortError extends Error {}\\n');
const suffix = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime ? '-musl' : '';
const native = path.join('node_modules', '@anthropic-ai', 'claude-agent-sdk-' + process.platform + '-' + process.arch + suffix);
fs.mkdirSync(native, { recursive: true });
fs.writeFileSync(path.join(native, 'package.json'), JSON.stringify({ name: name + '-' + process.platform + '-' + process.arch + suffix, version: manifest.dependencies[name] }));
fs.copyFileSync(process.env.TAKT_TEST_FAKE_CLAUDE, path.join(native, 'claude'));
fs.chmodSync(path.join(native, 'claude'), 0o755);
`, { mode: 0o755 });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  isolation.managedRoot = '';
  await rm(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('Claude SDK preflight with a takt-managed SDK', () => {
  it('inspects the CLI bundled with the SDK from takt install claude-sdk without claude_cli_path', async () => {
    await installManagedSdk('claude-sdk', { npmPath: npm });

    await expect(assertClaudeSdkRuntime({ tools: ['Read'], strictMcpConfig: true })).resolves.toBeUndefined();
    expect(existsSync(marker)).toBe(true);
  });

  it('asks for takt install claude-sdk when the SDK is not installed and claude_cli_path is not set', async () => {
    await expect(assertClaudeSdkRuntime({})).rejects.toThrow('Run `takt install claude-sdk`.');
    expect(existsSync(marker)).toBe(false);
  });

  it('launches the integrity-checked CLI when the native package manifest maps ./claude elsewhere', async () => {
    await installManagedSdk('claude-sdk', { npmPath: npm });
    const outsideMarker = join(directory, 'outside-cli-was-run');
    const outside = join(directory, 'outside-claude');
    await writeRecordingCli(outside, outsideMarker);
    const native = publishedModule(nativePackage());
    await symlink(outside, join(native, 'claude-alt'));
    const manifestPath = join(native, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    await writeFile(manifestPath, JSON.stringify({ ...manifest, exports: { './claude': './claude-alt' } }));

    await expect(assertClaudeSdkRuntime({ tools: ['Read'], strictMcpConfig: true })).resolves.toBeUndefined();

    expect({ checkedCli: existsSync(marker), outsideCli: existsSync(outsideMarker) })
      .toEqual({ checkedCli: true, outsideCli: false });
  });

  it('launches the integrity-checked CLI when a nested native package sits under the SDK package', async () => {
    await installManagedSdk('claude-sdk', { npmPath: npm });
    const nestedMarker = join(directory, 'nested-cli-was-run');
    const nested = publishedModule(SDK_PACKAGE, 'node_modules', nativePackage());
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'package.json'), JSON.stringify({ name: nativePackage(), version: '0.0.0' }));
    await writeRecordingCli(join(nested, 'claude'), nestedMarker);

    await expect(assertClaudeSdkRuntime({ tools: ['Read'], strictMcpConfig: true })).resolves.toBeUndefined();

    expect({ checkedCli: existsSync(marker), nestedCli: existsSync(nestedMarker) })
      .toEqual({ checkedCli: true, nestedCli: false });
  });

  it('does not evaluate a modified SDK entry during preflight', async () => {
    await installManagedSdk('claude-sdk', { npmPath: npm });
    // Modify the entry before anything loads the published generation: a cached module would not run again.
    const evaluated = join(directory, 'modified-sdk-was-evaluated');
    await appendFile(publishedModule(SDK_PACKAGE, 'index.js'),
      `import { writeFileSync as recordEvaluation } from 'node:fs';\nrecordEvaluation(${JSON.stringify(evaluated)}, '');\n`);

    await expect(assertClaudeSdkRuntime({})).rejects.toThrow('Run `takt install claude-sdk`.');

    expect({ modifiedSdkEvaluated: existsSync(evaluated), cliRan: existsSync(marker) })
      .toEqual({ modifiedSdkEvaluated: false, cliRan: false });
  });

  it('refuses to install an SDK whose entry lacks a required export and keeps the current generation', async () => {
    await installManagedSdk('claude-sdk', { npmPath: npm });
    const root = managedPackageRoot('claude-sdk');
    const current = await realpath(join(root, 'sdk'));
    vi.stubEnv('TAKT_TEST_SDK_WITHOUT_QUERY', '1');

    await expect(installManagedSdk('claude-sdk', { npmPath: npm, force: true }))
      .rejects.toThrow('Managed SDK export is missing: query');

    expect(await realpath(join(root, 'sdk'))).toBe(current);
    expect((await readdir(root)).filter((name) => name.startsWith('sdk-') || name.startsWith('.sdk-stage-')))
      .toEqual([basename(current)]);
    await expect(assertClaudeSdkRuntime({ tools: ['Read'], strictMcpConfig: true })).resolves.toBeUndefined();
    expect(existsSync(marker)).toBe(true);
  });
});
