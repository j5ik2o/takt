import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGlobalConfigDir, withGlobalConfigDirOverride } from '../infra/config/paths.js';
import { assertTestConfigDirectory, isTestProcess, resolveGlobalConfigDirectory } from '../infra/config/testConfigDirGuard.js';

const MISSING = 'Refusing to use the TAKT config directory in a test process: TAKT_CONFIG_DIR is not set';
const PROTECTED = 'reaches the protected TAKT directory';

describe('isTestProcess', () => {
  it.each([
    [{ VITEST: 'true' }, true],
    [{ TEST_USER_ISOLATION_ROOT: '/tmp/tt-x' }, true],
    [{}, false],
    [{ VITEST: '', TEST_USER_ISOLATION_ROOT: '' }, false],
  ] as const)('%j is a test process: %s', (env, expected) => {
    expect(isTestProcess(env)).toBe(expected);
  });
});

describe('assertTestConfigDirectory', () => {
  let root: string;
  let isolationRoot: string;
  let outsideHome: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cdg-'));
    isolationRoot = join(root, 'isolated');
    outsideHome = join(root, 'outside-home');
    mkdirSync(join(isolationRoot, 'h'), { recursive: true });
    mkdirSync(join(outsideHome, '.takt'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each([undefined, ''])('refuses %j without reading HOME, so a missing HOME never falls back to the account home', (directory) => {
    expect(() => assertTestConfigDirectory(directory, { VITEST: 'true' })).toThrow(MISSING);
  });

  it('refuses the account home .takt even when HOME points elsewhere', () => {
    const env = { VITEST: 'true', HOME: join(isolationRoot, 'h'), TEST_USER_ISOLATION_ROOT: isolationRoot };
    expect(() => assertTestConfigDirectory(join(userInfo().homedir, '.takt', 'nested'), env)).toThrow(PROTECTED);
  });

  it('refuses the .takt of the HOME the run started with', () => {
    const env = { VITEST: 'true', TEST_USER_ISOLATION_ORIGINAL_HOME: outsideHome };
    expect(() => assertTestConfigDirectory(join(outsideHome, '.takt'), env)).toThrow(PROTECTED);
  });

  it('refuses the TAKT_CONFIG_DIR the run started with', () => {
    const original = join(root, 'exported-config');
    const env = { VITEST: 'true', TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR: original };
    expect(() => assertTestConfigDirectory(join(original, 'sub'), env)).toThrow(PROTECTED);
  });

  it('refuses HOME/.takt and its alias outside an isolated run, where HOME is the user\'s own', () => {
    const alias = join(root, 'alias');
    symlinkSync(join(outsideHome, '.takt'), alias, 'dir');
    const env = { VITEST: 'true', HOME: outsideHome };
    expect(() => assertTestConfigDirectory(join(outsideHome, '.takt'), env)).toThrow(PROTECTED);
    expect(() => assertTestConfigDirectory(alias, env)).toThrow(PROTECTED);
    expect(() => assertTestConfigDirectory(join(alias, 'missing', 'tail'), env)).toThrow(PROTECTED);
  });

  it('follows a symlink before applying the `..` after it', () => {
    mkdirSync(join(outsideHome, '.takt', 'sub'));
    symlinkSync(join(outsideHome, '.takt', 'sub'), join(root, 'link'), 'dir');
    const env = { VITEST: 'true', HOME: outsideHome };
    expect(() => assertTestConfigDirectory(join(root, 'link') + '/../new-config', env)).toThrow(PROTECTED);
  });

  it.skipIf(process.platform === 'win32')('keeps a backslash as part of a link name on POSIX', () => {
    symlinkSync(join(outsideHome, '.takt'), join(root, 'alias\\name'), 'dir');
    const env = { VITEST: 'true', HOME: outsideHome };
    expect(() => assertTestConfigDirectory(join(root, 'alias\\name', 'new'), env)).toThrow(PROTECTED);
  });

  it('allows the run\'s HOME and a fixture HOME below an isolated run, and any other temporary directory', () => {
    const env = { VITEST: 'true', HOME: join(isolationRoot, 'h'), TEST_USER_ISOLATION_ROOT: isolationRoot };
    expect(assertTestConfigDirectory(join(isolationRoot, 'h', '.takt'), env)).toBe(join(isolationRoot, 'h', '.takt'));
    expect(assertTestConfigDirectory(join(outsideHome, '.takt'), { ...env, HOME: outsideHome })).toBe(join(outsideHome, '.takt'));
    expect(assertTestConfigDirectory(join(root, 'elsewhere', '.takt'), { VITEST: 'true', HOME: outsideHome }))
      .toBe(join(root, 'elsewhere', '.takt'));
  });
});

describe('resolveGlobalConfigDirectory', () => {
  it('keeps the normal launch: TAKT_CONFIG_DIR as given, `~/.takt` when it is unset or empty', () => {
    expect(resolveGlobalConfigDirectory('/srv/takt-config', {})).toBe('/srv/takt-config');
    expect(resolveGlobalConfigDirectory('relative/.takt', {})).toBe('relative/.takt');
    expect(resolveGlobalConfigDirectory(undefined, {})).toBe(join(homedir(), '.takt'));
    expect(resolveGlobalConfigDirectory('', {})).toBe(join(homedir(), '.takt'));
  });

  it('uses an explicit empty override as given outside a test process', () => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('TEST_USER_ISOLATION_ROOT', '');
    try {
      expect(withGlobalConfigDirOverride('', () => getGlobalConfigDir())).toBe('');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('applies the test gate in a test process', () => {
    expect(() => resolveGlobalConfigDirectory(undefined, { TEST_USER_ISOLATION_ROOT: '/tmp/tt-x' })).toThrow(MISSING);
  });
});
