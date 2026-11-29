/**
 * Item 410 (a): the PATH entry TAKT puts first for the commands its children run by name.
 * Rows U1, U3, U3' and U5 of docs/design/daemon-child-path.md section 4.
 */

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { loadOwnBinPath } from './helpers/own-bin-path-module.js';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const packageBin = join(repositoryRoot, 'bin');

it('puts the entries first, once, and leaves every other segment as it was', async () => {
  const { prependPathEntries } = await loadOwnBinPath();
  const cases: readonly (readonly [pathValue: string, entries: readonly string[], platform: NodeJS.Platform, expected: string])[] = [
    ['a::b:', ['/own'], 'linux', '/own:a::b:'],
    ['a:/own:b:/own', ['/own'], 'linux', '/own:a:b'],
    ['a:a', ['/own'], 'linux', '/own:a:a'],
    ['/own/:a', ['/own'], 'linux', '/own:/own/:a'],
    [':', ['/own'], 'linux', '/own::'],
    ['', ['/own'], 'linux', '/own'],
    ['b:/two:a', ['/one', '/two', '/one'], 'darwin', '/one:/two:b:a'],
    ['a;;a;b;', ['C:\\own'], 'win32', 'C:\\own;a;;a;b;'],
    ['a::a:b:', [], 'linux', 'a::a:b:'],
  ];

  expect(cases.map(([pathValue, entries, platform]) => ({
    pathValue, entries, platform, result: prependPathEntries(pathValue, entries, platform),
  }))).toEqual(cases.map(([pathValue, entries, platform, result]) => ({ pathValue, entries, platform, result })));
});

it('ownBinPathEntries names the package bin that holds an executable bin/takt, and nothing on win32', async () => {
  const { ownBinPathEntries } = await loadOwnBinPath();

  // A win32 host's install path holds `:`, so the POSIX answers can only be asked on a POSIX host.
  if (process.platform !== 'win32') {
    expect(ownBinPathEntries()).toEqual([packageBin]);
    expect(ownBinPathEntries('linux')).toEqual([packageBin]);
    expect(ownBinPathEntries('darwin')).toEqual([packageBin]);
    for (const name of ['takt', 'takt-mcp']) {
      const executable = join(packageBin, name);
      expect(statSync(executable).isFile(), executable).toBe(true);
      expect(() => accessSync(executable, constants.X_OK), executable).not.toThrow();
    }
  }
  expect(ownBinPathEntries('win32')).toEqual([]);
});

it('ownBinPathEntries returns nothing when the install path contains the PATH delimiter', async () => {
  const { ownBinPathEntries } = await loadOwnBinPath();

  expect(ownBinPathEntries('linux', '/tmp/a:b/bin')).toEqual([]);
  expect(ownBinPathEntries('darwin', '/tmp/a:b/bin')).toEqual([]);
  expect(ownBinPathEntries('linux', '/tmp/a b/取り込み;/bin')).toEqual(['/tmp/a b/取り込み;/bin']);
});

it('putOwnBinFirstOnProcessPath leaves PATH untouched when there is nothing to add or no PATH', async () => {
  const { putOwnBinFirstOnProcessPath } = await loadOwnBinPath();
  const processPath = process.env.PATH;
  const apply = (env: NodeJS.ProcessEnv, entries: readonly string[]): NodeJS.ProcessEnv => {
    putOwnBinFirstOnProcessPath(env, entries);
    return env;
  };

  // toStrictEqual: a key added with the value undefined must count as a change.
  expect(apply({ PATH: 'a::a:b:' }, [])).toStrictEqual({ PATH: 'a::a:b:' });
  expect(apply({ HOME: '/home/user' }, ['/own'])).toStrictEqual({ HOME: '/home/user' });
  expect(apply({ Path: 'C:\\tools' }, ['/own'])).toStrictEqual({ Path: 'C:\\tools' });
  expect(apply({ PATH: '' }, ['/own'])).toStrictEqual({ PATH: '' });
  expect(apply({ PATH: '/usr/bin' }, ['/own'])).toStrictEqual({ PATH: ['/own', '/usr/bin'].join(delimiter) });
  expect(process.env.PATH).toBe(processPath);
});
