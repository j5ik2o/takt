import { describe, expect, it } from 'vitest';
import { childIsolationPreload, withChildIsolationEnv } from '../../scripts/test-child-isolation.cjs';

const preloadOption = `--require=${JSON.stringify(childIsolationPreload)}`;

describe('withChildIsolationEnv', () => {
  it('adds the isolation markers this process carries to an environment that lacks them', () => {
    const result = withChildIsolationEnv({ PATH: '/bin' });

    expect(result.TEST_USER_ISOLATION_ROOT).toBe(process.env.TEST_USER_ISOLATION_ROOT);
    expect(result.TEST_USER_ISOLATION_ORIGINAL_HOME).toBe(process.env.TEST_USER_ISOLATION_ORIGINAL_HOME);
    expect(result.TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR).toBe(process.env.TEST_USER_ISOLATION_ORIGINAL_TAKT_CONFIG_DIR);
    expect(result.PATH).toBe('/bin');
  });

  it('keeps a marker the caller set, even to an empty value', () => {
    const result = withChildIsolationEnv({ TEST_USER_ISOLATION_ROOT: '', TEST_USER_ISOLATION_ORIGINAL_HOME: '/fake/home' });

    expect(result.TEST_USER_ISOLATION_ROOT).toBe('');
    expect(result.TEST_USER_ISOLATION_ORIGINAL_HOME).toBe('/fake/home');
  });

  it('puts the preload in front of cleared or existing NODE_OPTIONS once', () => {
    expect(withChildIsolationEnv({ NODE_OPTIONS: '' }).NODE_OPTIONS).toBe(preloadOption);
    const existing = withChildIsolationEnv({ NODE_OPTIONS: '--no-warnings' }).NODE_OPTIONS;
    expect(existing).toBe(`${preloadOption} --no-warnings`);
    expect(withChildIsolationEnv({ NODE_OPTIONS: existing }).NODE_OPTIONS).toBe(existing);
  });

  it('does not change the environment it was given', () => {
    const env = { NODE_OPTIONS: '--no-warnings' };
    withChildIsolationEnv(env);
    expect(env).toEqual({ NODE_OPTIONS: '--no-warnings' });
  });
});
