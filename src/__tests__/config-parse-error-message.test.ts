import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { invalidateGlobalConfigCache, loadGlobalConfig } from '../infra/config/global/globalConfig.js';
import { getGlobalConfigPath, getProjectConfigPath } from '../infra/config/paths.js';
import { loadProjectConfig } from '../infra/config/project/projectConfig.js';

/** A made-up secret placed on configuration lines, built at run time. */
const MARKER = ['Zq24Zq', 'fake', 'fake', 'fake'].join('');

// The codes and positions are what yaml 2.9.1 reports for these documents. An unresolved alias is
// not a YAMLParseError, so only the error name is expected for it.
const BROKEN_DOCUMENTS = [
  { shape: 'a duplicate key', content: `note: ${MARKER}-1\nnote: ${MARKER}-2\n`,
    expected: ['DUPLICATE_KEY', 'line 2, column 1'] },
  { shape: 'an unclosed flow sequence', content: `language: ja\nmanager: [${MARKER}-on-error-line\n`,
    expected: ['BAD_INDENT', 'line 3, column 1'] },
  { shape: 'an unresolved alias', content: `language: *${MARKER}\n`,
    expected: ['ReferenceError'] },
];

function thrownBy(load: () => unknown): Error {
  try { load(); }
  catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('Loading the broken configuration did not throw');
}

function writeConfig(configPath: string, content: string): void {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, content);
}

describe('configuration parse errors', () => {
  let projectDirectory: string;

  beforeEach(() => {
    projectDirectory = mkdtempSync(join(tmpdir(), 'takt-config-parse-error-'));
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    invalidateGlobalConfigCache();
    rmSync(projectDirectory, { recursive: true, force: true });
  });

  function expectNoConfigurationLines(error: Error, prefix: string, expected: readonly string[]): void {
    expect(error.message).toContain(prefix);
    expect(error.message).not.toContain(MARKER);
    for (const part of expected) expect(error.message).toContain(part);
    expect(error.cause).toBeUndefined();
  }

  it.each(BROKEN_DOCUMENTS)('does not echo the lines of a global configuration with $shape', ({ content, expected }) => {
    const configPath = getGlobalConfigPath();
    writeConfig(configPath, content);

    const error = thrownBy(() => loadGlobalConfig());

    expectNoConfigurationLines(error, `Configuration error: failed to parse global configuration ${configPath}`, expected);
  });

  it.each(BROKEN_DOCUMENTS)('does not echo the lines of a project configuration with $shape', ({ content, expected }) => {
    const configPath = getProjectConfigPath(projectDirectory);
    writeConfig(configPath, content);

    const error = thrownBy(() => loadProjectConfig(projectDirectory));

    expectNoConfigurationLines(error, `Configuration error: failed to parse ${configPath}`, expected);
  });
});
