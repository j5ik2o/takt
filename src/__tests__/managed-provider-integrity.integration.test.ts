import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasFilesystemRootAlias, mkdtempThroughFilesystemRootAlias } from './helpers/filesystem-root-alias.js';
import {
  inspectManagedProvider, installManagedSdk, managedPackageRoot, type ManagedProviderInstallation,
} from '../infra/managed-providers/package.js';
import { loadManagedSdk, ManagedProviderInstallRequiredError } from '../infra/managed-providers/loader.js';

const readFailure = vi.hoisted(() => ({ enabled: false, closed: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const file = await actual.open(...args);
      if (readFailure.enabled && String(args[0]).endsWith('/claude') && args[1] === 'r') {
        vi.spyOn(file, 'read').mockRejectedValue(new Error('Injected read failure'));
        const close = file.close.bind(file);
        vi.spyOn(file, 'close').mockImplementation(async () => { readFailure.closed(); await close(); });
      }
      return file;
    },
  };
});

let directory: string;
let binary: string;
let npm: string;
beforeEach(async () => {
  readFailure.enabled = false;
  readFailure.closed.mockClear();
  directory = await mkdtemp(join(process.cwd(), '.managed-integrity-'));
  binary = join(directory, 'binary');
  npm = join(directory, 'npm.cjs');
  vi.stubEnv('TAKT_CONFIG_DIR', join(directory, 'config'));
  vi.stubEnv('TAKT_TEST_INTEGRITY_BINARY', binary);
  await writeFile(npm, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const name = '@anthropic-ai/claude-agent-sdk';
const sdk = path.join('node_modules', name);
fs.mkdirSync(sdk, { recursive: true });
fs.writeFileSync(path.join(sdk, 'package.json'), JSON.stringify({ name, version: manifest.dependencies[name], type: 'module', exports: './index.js' }));
fs.writeFileSync(path.join(sdk, 'index.js'), 'export function query() {}\\nexport class AbortError extends Error {}\\n');
const suffix = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime ? '-musl' : '';
const native = path.join('node_modules', '@anthropic-ai', 'claude-agent-sdk-' + process.platform + '-' + process.arch + suffix);
fs.mkdirSync(native, { recursive: true });
fs.copyFileSync(process.env.TAKT_TEST_INTEGRITY_BINARY, path.join(native, process.platform === 'win32' ? 'claude.exe' : 'claude'));
if (process.env.TAKT_TEST_SDK_DEPENDENCY) {
  // dep.js is a dependency of the entry that .ready.json does not record.
  fs.writeFileSync(path.join(sdk, 'dep.js'), 'export const dependency = true;\\n');
  fs.writeFileSync(path.join(sdk, 'index.js'), "import './dep.js';\\nexport function query() {}\\nexport class AbortError extends Error {}\\n");
}
if (process.env.TAKT_TEST_INTEGRITY_LINKS) {
  // Both recorded paths become links to another file inside node_modules.
  const relocated = path.join('node_modules', '.relocated');
  fs.mkdirSync(relocated, { recursive: true });
  const cli = path.join(native, 'claude');
  fs.renameSync(cli, path.join(relocated, 'claude'));
  fs.symlinkSync(path.relative(native, path.join(relocated, 'claude')), cli);
  fs.renameSync(path.join(sdk, 'index.js'), path.join(sdk, 'entry-real.js'));
  fs.symlinkSync('entry-real.js', path.join(sdk, 'index.js'));
}
`, { mode: 0o755 });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

async function writeBinary(size: number): Promise<string> {
  const chunk = Buffer.alloc(64 * 1024, 0x5a);
  const digest = createHash('sha256');
  const file = await open(binary, 'w');
  try {
    for (let written = 0; written < size;) {
      const bytes = chunk.subarray(0, Math.min(chunk.length, size - written));
      await file.write(bytes);
      digest.update(bytes);
      written += bytes.length;
    }
  } finally { await file.close(); }
  return digest.digest('hex');
}

async function installedBinary(): Promise<{ directory: string; path: string }> {
  const inspected = await inspectManagedProvider('claude-sdk');
  expect(inspected.state).toBe('ready');
  const marker = JSON.parse(await readFile(join(inspected.directory!, '.ready.json'), 'utf8')) as { files: Record<string, string> };
  const name = Object.keys(marker.files).find((name) => /\/claude(?:\.exe)?$/u.test(name));
  expect(name).toBeDefined();
  return { directory: inspected.directory!, path: join(inspected.directory!, name!) };
}

interface Measurement { peakBuffers: number; maxRss: number; state: string; sha256?: string; repeatedBinaryBytes?: number }
async function measure(mode: 'buffer' | 'inspect', path: string): Promise<Measurement> {
  const script = `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
const { inspectManagedProvider } = await import(${JSON.stringify(fileURLToPath(new URL('../infra/managed-providers/package.ts', import.meta.url)))});
const targetBinary = ${JSON.stringify(path)};
global.gc();
const baseline = process.memoryUsage().arrayBuffers;
let peakBuffers = 0;
let binaryBytesRead = 0;
const sample = () => { peakBuffers = Math.max(peakBuffers, process.memoryUsage().arrayBuffers - baseline); };
const read = fs.readFile;
fs.readFile = async (...args) => { const result = await read(...args); sample(); return result; };
const open = fs.open;
fs.open = async (...args) => {
  const isTargetBinary = String(args[0]) === targetBinary;
  const file = await open(...args);
  const read = file.read.bind(file);
  file.read = async (...readArgs) => {
    const result = await read(...readArgs);
    if (isTargetBinary) binaryBytesRead += result.bytesRead;
    sample();
    return result;
  };
  return file;
};
syncBuiltinESMExports();
let state = 'ready', sha256, repeatedBinaryBytes;
if (${JSON.stringify(mode)} === 'buffer') sha256 = createHash('sha256').update(await fs.readFile(${JSON.stringify(path)})).digest('hex');
else {
  state = (await inspectManagedProvider('claude-sdk')).state;
  const firstInspectionBytes = binaryBytesRead;
  state = (await inspectManagedProvider('claude-sdk')).state;
  repeatedBinaryBytes = binaryBytesRead - firstInspectionBytes;
}
sample();
console.log(JSON.stringify({ peakBuffers, maxRss: process.resourceUsage().maxRSS, state, sha256, repeatedBinaryBytes }));
`;
  const child = spawn(process.execPath, ['--expose-gc', '--import', 'tsx', '--input-type=module', '-e', script], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', error = '';
  child.stdout.on('data', (data: Buffer) => { output += data.toString(); });
  child.stderr.on('data', (data: Buffer) => { error += data.toString(); });
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  expect(code, error).toBe(0);
  return JSON.parse(output.trim()) as Measurement;
}

describe('managed provider binary integrity', () => {
  it.each([0, 65535, 65536, 65537])('preserves SHA-256 at the %i byte boundary and rejects changed content after mtime restoration', async (size) => {
    const expected = await writeBinary(size);
    await installManagedSdk('claude-sdk', { npmPath: npm });
    const installed = await installedBinary();
    const marker = JSON.parse(await readFile(join(installed.directory, '.ready.json'), 'utf8')) as { files: Record<string, string> };
    expect(marker.files[relative(installed.directory, installed.path)]).toBe(expected);
    expect(typeof (await loadManagedSdk('claude-sdk')).modules[0].query).toBe('function');
    const restoredMtime = new Date('2020-01-01T00:00:00.000Z');
    await utimes(installed.path, restoredMtime, restoredMtime);
    expect((await inspectManagedProvider('claude-sdk')).state).toBe('ready');
    const file = await open(installed.path, 'r+');
    try { await file.write(Buffer.from([0x5b]), 0, 1, Math.max(0, size - 1)); } finally { await file.close(); }
    await utimes(installed.path, restoredMtime, restoredMtime);
    expect((await inspectManagedProvider('claude-sdk')).state).toBe('missing');
    await expect(loadManagedSdk('claude-sdk')).rejects.toThrow('takt install claude-sdk');
  });

  it.skipIf(!hasFilesystemRootAlias)('installs and loads when the config directory is spelled through a filesystem-root alias', async () => {
    const aliasedBase = mkdtempThroughFilesystemRootAlias('takt-managed-alias-');
    try {
      vi.stubEnv('TAKT_CONFIG_DIR', join(aliasedBase, 'config'));
      await writeBinary(65537);

      await installManagedSdk('claude-sdk', { npmPath: npm });

      expect((await inspectManagedProvider('claude-sdk')).state).toBe('ready');
      expect(typeof (await loadManagedSdk('claude-sdk')).modules[0].query).toBe('function');
    } finally {
      await rm(aliasedBase, { recursive: true, force: true });
    }
  });

  it('closes a failed read and preserves the published generation', async () => {
    await writeBinary(65537);
    await installManagedSdk('claude-sdk', { npmPath: npm });
    const installed = await installedBinary();
    readFailure.enabled = true;
    await expect(installManagedSdk('claude-sdk', { npmPath: npm, force: true })).rejects.toThrow('Injected read failure');
    expect(readFailure.closed).toHaveBeenCalled();
    readFailure.enabled = false;
    expect((await inspectManagedProvider('claude-sdk')).directory).toBe(installed.directory);
    expect((await inspectManagedProvider('claude-sdk')).state).toBe('ready');
  });

  it('preserves the publication error when the current generation cannot be resolved during cleanup', async () => {
    await writeBinary(65537);
    const current = join(directory, 'config', 'claude-sdk', 'sdk');
    await mkdir(current, { recursive: true });

    let installError: unknown;
    try {
      await installManagedSdk('claude-sdk', { npmPath: npm, force: true });
    } catch (caught) {
      installError = caught;
    }

    expect(installError).toBeInstanceOf(Error);
    expect((installError as Error).message).not.toBe('Managed current generation is not a link.');
    expect((await stat(current)).isDirectory()).toBe(true);
    expect((await readdir(join(directory, 'config', 'claude-sdk'))).filter((name) => /^sdk-/u.test(name))).toHaveLength(0);
  });

  it('bounds binary retention for 32 MiB and 256 MiB while the former whole-buffer method grows', async () => {
    const results: Array<{ size: number; buffer: Measurement; inspect: Measurement }> = [];
    for (const size of [32, 256]) {
      const expected = await writeBinary(size * 1024 * 1024);
      await installManagedSdk('claude-sdk', { npmPath: npm, force: true });
      const installed = await installedBinary();
      const marker = JSON.parse(await readFile(join(installed.directory, '.ready.json'), 'utf8')) as { files: Record<string, string> };
      expect(marker.files[relative(installed.directory, installed.path)]).toBe(expected);
      const buffer = await measure('buffer', installed.path);
      const inspect = await measure('inspect', installed.path);
      expect(buffer.sha256).toBe(expected);
      expect(inspect.state).toBe('ready');
      expect(inspect.repeatedBinaryBytes).toBe(size * 1024 * 1024);
      expect(inspect.peakBuffers).toBeLessThan(8 * 1024 * 1024);
      results.push({ size, buffer, inspect });
    }
    expect(results[1]!.buffer.peakBuffers - results[0]!.buffer.peakBuffers).toBeGreaterThan(200 * 1024 * 1024);
    expect(Math.abs(results[1]!.inspect.peakBuffers - results[0]!.inspect.peakBuffers)).toBeLessThan(4 * 1024 * 1024);
    expect(results[1]!.buffer.maxRss - results[0]!.buffer.maxRss).toBeGreaterThan(128 * 1024);
    expect(Math.abs(results[1]!.inspect.maxRss - results[0]!.inspect.maxRss)).toBeLessThan(32 * 1024);
    console.log('managed binary memory measurements', JSON.stringify(results));
  }, 60_000);
});

// The fields #245 adds to the inspection and load results.
interface VerifiedPaths { cliPath?: string; entries?: string[] }

const E3_FIRST_SENTENCE = 'Managed SDK failed to load although its recorded files passed the integrity check.';

function nativeCliSegments(): string[] {
  const report = process.report.getReport() as unknown as { header: { glibcVersionRuntime?: string } };
  const suffix = process.platform === 'linux' && !report.header.glibcVersionRuntime ? '-musl' : '';
  return ['node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}${suffix}`,
    process.platform === 'win32' ? 'claude.exe' : 'claude'];
}

const SDK_ENTRY_SEGMENTS = ['node_modules', '@anthropic-ai', 'claude-agent-sdk', 'index.js'];

// Installs without inspecting or loading the published generation: an earlier load would
// leave its modules cached and hide what a later load of changed files does.
async function installUnreadGeneration(): Promise<string> {
  await writeBinary(64);
  await installManagedSdk('claude-sdk', { npmPath: npm });
  return realpath(join(managedPackageRoot('claude-sdk'), 'sdk'));
}

async function loadFailure(): Promise<Error> {
  const error = await loadManagedSdk('claude-sdk').then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ManagedProviderInstallRequiredError);
  expect((error as Error).message).toContain('Run `takt install claude-sdk`.');
  return error as Error;
}

describe('managed provider verified paths and load order', () => {
  it('does not evaluate a modified SDK entry while inspecting the installation', async () => {
    const generation = await installUnreadGeneration();
    const evaluated = join(directory, 'modified-sdk-was-evaluated');
    await appendFile(join(generation, ...SDK_ENTRY_SEGMENTS),
      `import { writeFileSync as recordEvaluation } from 'node:fs';\nrecordEvaluation(${JSON.stringify(evaluated)}, '');\n`);

    const inspected = await inspectManagedProvider('claude-sdk');

    expect({ state: inspected.state, modifiedSdkEvaluated: existsSync(evaluated) })
      .toEqual({ state: 'missing', modifiedSdkEvaluated: false });
  });

  it.skipIf(process.platform === 'win32')('returns the real paths of the CLI and the SDK entry it hashed', async () => {
    vi.stubEnv('TAKT_TEST_INTEGRITY_LINKS', '1');
    const generation = await installUnreadGeneration();
    const linkedCli = join(generation, ...nativeCliSegments());
    const linkedEntry = join(generation, ...SDK_ENTRY_SEGMENTS);
    const hashedCli = await realpath(linkedCli);
    const hashedEntry = await realpath(linkedEntry);
    expect(hashedCli).not.toBe(linkedCli);
    expect(hashedEntry).not.toBe(linkedEntry);

    const inspected: ManagedProviderInstallation & VerifiedPaths = await inspectManagedProvider('claude-sdk');

    expect(inspected.state).toBe('ready');
    const marker = JSON.parse(await readFile(join(generation, '.ready.json'), 'utf8')) as { files: Record<string, string> };
    expect(Object.keys(marker.files)).toEqual(expect.arrayContaining([
      relative(generation, hashedCli), relative(generation, hashedEntry),
    ]));
    expect({ cliPath: inspected.cliPath, entries: inspected.entries })
      .toEqual({ cliPath: hashedCli, entries: [hashedEntry] });
  });

  it('asks for takt install when a verified SDK lacks a required export', async () => {
    const generation = await installUnreadGeneration();
    const entry = join(generation, ...SDK_ENTRY_SEGMENTS);
    const withoutQuery = 'export class AbortError extends Error {}\n';
    await writeFile(entry, withoutQuery);
    const markerPath = join(generation, '.ready.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { files: Record<string, string> };
    const recorded = relative(generation, entry);
    expect(marker.files).toHaveProperty([recorded]);
    marker.files[recorded] = createHash('sha256').update(withoutQuery).digest('hex');
    await writeFile(markerPath, JSON.stringify(marker));

    const cause = (await loadFailure()).cause as Error;

    expect(cause.message).toContain(E3_FIRST_SENTENCE);
    expect((cause.cause as Error).message).toBe('Managed SDK export is missing: query');
  });

  it('loads the verified SDK and returns the hashed CLI path', async () => {
    const generation = await installUnreadGeneration();
    const hashedCli = await realpath(join(generation, ...nativeCliSegments()));

    const loaded = await loadManagedSdk('claude-sdk');
    const { cliPath } = loaded as typeof loaded & VerifiedPaths;

    expect(typeof loaded.modules[0].query).toBe('function');
    expect(cliPath).toBe(hashedCli);
    const inspected: ManagedProviderInstallation & VerifiedPaths = await inspectManagedProvider('claude-sdk');
    expect(inspected.cliPath).toBe(cliPath);
  });

  it('reports ready but asks for takt install when an unrecorded dependency is missing', async () => {
    vi.stubEnv('TAKT_TEST_SDK_DEPENDENCY', '1');
    const generation = await installUnreadGeneration();
    await rm(join(generation, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'dep.js'));

    expect((await inspectManagedProvider('claude-sdk')).state).toBe('ready');
    const cause = (await loadFailure()).cause as Error;

    expect(cause.message).toContain(E3_FIRST_SENTENCE);
    expect((cause.cause as NodeJS.ErrnoException).code).toBe('ERR_MODULE_NOT_FOUND');
  });

  it('repairs an installation that passes the file check but fails to load with a plain takt install', async () => {
    vi.stubEnv('TAKT_TEST_SDK_DEPENDENCY', '1');
    const broken = await installUnreadGeneration();
    await rm(join(broken, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'dep.js'));

    await installManagedSdk('claude-sdk', { npmPath: npm });

    const repaired = await realpath(join(managedPackageRoot('claude-sdk'), 'sdk'));
    expect(repaired).not.toBe(broken);
    await expect(loadManagedSdk('claude-sdk')).resolves.toMatchObject({ directory: repaired, stale: false });
  });
});
