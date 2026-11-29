import { execSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real execFile runs; this only records what the preflight asked it to launch.
const probes = vi.hoisted(() => [] as Array<{ file: string; spawned: boolean }>);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const launch = actual.execFile as unknown as (...args: unknown[]) => ChildProcess;
  const execFile = (...args: unknown[]): ChildProcess => {
    if (!Array.isArray(args[1]) || !args[1].includes('--help')) return launch(...args);
    const probe = { file: String(args[0]), spawned: false };
    probes.push(probe);
    const child = launch(...args);
    child.once('spawn', () => { probe.spawned = true; });
    return child;
  };
  Object.defineProperty(execFile, promisify.custom, {
    value: (actual.execFile as unknown as Record<symbol, unknown>)[promisify.custom],
  });
  return { ...actual, execFile, default: { ...actual, execFile } };
});

import {
  inspectManagedProvider, installManagedSdk, managedPackageRoot, type ManagedProviderInstallation,
} from '../infra/managed-providers/package.js';
import { assertClaudeSdkRuntime } from '../infra/claude/sdk-runtime.js';

describe.skipIf(process.platform !== 'win32')('Claude SDK preflight with a takt-managed SDK on Windows', () => {
  let directory: string;
  let npm: string;

  beforeEach(async () => {
    probes.length = 0;
    directory = await realpath(await mkdtemp(join(tmpdir(), 'takt sdk windows ')));
    vi.stubEnv('TAKT_CONFIG_DIR', join(directory, 'config dir'));
    // spawnManagedProcess runs a script with a shebang through Node on Windows too.
    npm = join(directory, 'npm.cjs');
    await writeFile(npm, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const name = '@anthropic-ai/claude-agent-sdk';
const sdk = path.join('node_modules', name);
fs.mkdirSync(sdk, { recursive: true });
fs.writeFileSync(path.join(sdk, 'package.json'), JSON.stringify({ name, version: manifest.dependencies[name], type: 'module', exports: './index.js' }));
fs.writeFileSync(path.join(sdk, 'index.js'), 'export function query() {}\\nexport class AbortError extends Error {}\\n');
const nativeName = name + '-' + process.platform + '-' + process.arch;
const native = path.join('node_modules', nativeName);
fs.mkdirSync(native, { recursive: true });
fs.writeFileSync(path.join(native, 'package.json'), JSON.stringify({ name: nativeName, version: manifest.dependencies[name] }));
fs.copyFileSync(process.execPath, path.join(native, 'claude.exe'));
`);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it('launches the managed claude.exe through the generation junction under a path with a space', async () => {
    await installManagedSdk('claude-sdk', { npmPath: npm });
    const throughJunction = join(managedPackageRoot('claude-sdk'), 'sdk', 'node_modules', '@anthropic-ai',
      `claude-agent-sdk-win32-${process.arch}`, 'claude.exe');
    const hashedCli = await realpath(throughJunction);
    expect(hashedCli).not.toBe(throughJunction);
    expect(hashedCli).toContain(' ');

    const inspected: ManagedProviderInstallation & { cliPath?: string } = await inspectManagedProvider('claude-sdk');
    expect(inspected.cliPath).toBe(hashedCli);
    await expect(assertClaudeSdkRuntime({})).resolves.toBeUndefined();

    expect(probes).toEqual([{ file: hashedCli, spawned: true }]);
  });

  it('rejects a configured .cmd CLI as before', async () => {
    const ran = join(directory, 'cmd-cli-was-run');
    const cmd = join(directory, 'configured cli.cmd');
    await writeFile(cmd, `@echo off\r\necho ran> "${ran}"\r\n`);
    // The file works when a shell runs it, so a missing marker below means nothing launched it.
    execSync(`"${cmd}"`);
    expect(existsSync(ran)).toBe(true);
    await rm(ran);

    const outcome = await assertClaudeSdkRuntime({ pathToClaudeCodeExecutable: cmd })
      .then(() => 'resolved', (error: unknown) => error);

    expect(outcome).toBeInstanceOf(Error);
    // Node refuses to launch .cmd without a shell, whether or not the preflight wraps the error.
    const failure = outcome as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException };
    expect(failure.code ?? failure.cause?.code).toBe('EINVAL');
    expect(probes.filter((probe) => probe.spawned)).toEqual([]);
    expect(existsSync(ran)).toBe(false);
  });
});
