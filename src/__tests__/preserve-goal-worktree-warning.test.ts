import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';

it.each([
  [false, undefined], [undefined, false], [false, false], [true, true], [undefined, undefined],
] as const)('warns once per ineffective configuration file (project %s, global %s)', async (project, global) => {
  vi.resetModules();
  const pathMarker = 'Zq24Zq'.repeat(3);
  const valueMarker = 'fake'.repeat(6);
  const root = mkdtempSync(join(tmpdir(), pathMarker));
  const projectDir = join(root, 'project');
  const globalDir = join(root, 'global');
  const stderr = vi.spyOn(process.stderr, 'write');
  const warnings: Error[] = [];
  const listener = (warning: Error) => warnings.push(warning);
  process.on('warning', listener);
  try {
    vi.stubEnv('TAKT_CONFIG_DIR', globalDir);
    for (const [dir, value] of [[join(projectDir, '.takt'), project], [globalDir, global]] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'config.yaml'), [
        `${dir === globalDir ? 'worktree_dir' : 'base_branch'}: ${valueMarker}`, 'manager:', '  auto_run: false',
        ...(value === undefined ? [] : [`  preserve_goal_worktree: ${value}`]),
      ].join('\n'));
    }
    const { loadProjectConfig } = await import('../infra/config/project/projectConfig.js');
    const { loadGlobalConfig, invalidateGlobalConfigCache } = await import('../infra/config/global/globalConfig.js');
    const { resolveManagerConfig } = await import('../infra/config/managerConfig.js');
    for (let i = 0; i < 2; i++) {
      loadProjectConfig(projectDir);
      invalidateGlobalConfigCache();
      loadGlobalConfig();
    }
    for (let i = 0; i < 3; i++) resolveManagerConfig(projectDir);
    await setImmediate();
    const expected = [
      ...(project === false ? ['the project .takt/config.yaml'] : []),
      ...(global === false ? ['the global config file'] : []),
    ].map(source => `TAKT ignores manager.preserve_goal_worktree: false in ${source} and keeps goal task work clones after integration. Check the contents before deleting a clone manually. A safe deletion command is planned in #279.`);
    expect(warnings.filter(warning => (warning as NodeJS.ErrnoException).code === 'TAKT_INEFFECTIVE_CONFIG')
      .map(warning => warning.message).sort()).toEqual(expected.sort());
    const output = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(output).not.toContain(pathMarker);
    expect(output).not.toContain(valueMarker);
  } finally {
    process.off('warning', listener);
    stderr.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
