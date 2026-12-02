import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addWorkspaceRepository,
  createWorkspace,
  readWorkspace,
  readWorkspaceRegistry,
  renameWorkspace,
} from '../infra/config/global/workspaceRegistry.js';
import { deleteFinishedGoal } from '../infra/goals/deletion.js';

vi.mock('../infra/task/repositoryDirectory.js', () => ({
  resolveGitRepositoryDirectory: async (directory: string) => directory,
}));

const marker = ['Zq24Zq', 'fake', 'fake'].join('-');
const healthyId = '550e8400-e29b-41d4-a716-446655440101';
const brokenId = '650e8400-e29b-41d4-a716-446655440293';
const emptyDirId = '750e8400-e29b-41d4-a716-446655440294';

describe('workspaceRegistry fault isolation and strict write invariants', () => {
  let root: string;
  let globalConfigDir: string;
  let chmodTargets: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-ws-isolation-'));
    globalConfigDir = join(root, 'global-takt');
    chmodTargets = [];
  });

  afterEach(() => {
    for (const target of chmodTargets) {
      try { chmodSync(target, 0o600); } catch { /* ignore cleanup errors */ }
    }
    rmSync(root, { recursive: true, force: true });
  });

  function writeRawWorkspace(id: string, content: string): string {
    const dir = join(globalConfigDir, 'workspaces', id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'workspace.json');
    writeFileSync(file, content, { mode: 0o600 });
    return file;
  }

  function writeHealthyWorkspace(id: string, repoPath: string): void {
    writeRawWorkspace(id, JSON.stringify({
      id,
      name: 'healthy-workspace',
      repositoryDirectories: [repoPath],
    }));
  }

  it.each([
    ['broken JSON', () => writeRawWorkspace(brokenId, `${marker} broken-json`), 'invalid JSON'],
    ['empty file', () => writeRawWorkspace(brokenId, ''), 'invalid JSON'],
    ['invalid schema', () => writeRawWorkspace(brokenId, JSON.stringify({ id: brokenId, name: marker })), 'invalid schema'],
    ['mismatched ID', () => writeRawWorkspace(brokenId, JSON.stringify({
      id: '850e8400-e29b-41d4-a716-446655440295', name: marker, repositoryDirectories: [],
    })), 'Workspace ID differs from its directory'],
    ['symlink file', () => {
      const secretFile = join(root, 'outside-secret.txt');
      writeFileSync(secretFile, `${marker} secret`, { mode: 0o600 });
      const dir = join(globalConfigDir, 'workspaces', brokenId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      symlinkSync(secretFile, join(dir, 'workspace.json'));
    }, 'must be a regular file'],
    ['oversized file', () => {
      const oversized = `${marker}${'x'.repeat(1024 * 1024 + 16)}`;
      writeRawWorkspace(brokenId, oversized);
    }, 'file too large'],
  ])('normalizes readWorkspace error without leaking fragments: %s', async (_label, setup, expectedMessage) => {
    setup();
    let caught: unknown;
    try {
      await readWorkspace(globalConfigDir, brokenId);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain(expectedMessage);
    expect(message).not.toContain(marker);
    expect(message).not.toContain('Zq24Zq');
  });

  it('skips broken, symlinked, oversized, and unreadable entries in default readWorkspaceRegistry while keeping healthy ones', async () => {
    const repoA = join(root, 'repo-a');
    writeHealthyWorkspace(healthyId, repoA);
    writeRawWorkspace(brokenId, `${marker} broken`);

    const symlinkDirId = '950e8400-e29b-41d4-a716-446655440296';
    const outsideDir = join(root, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'workspace.json'), `${marker} symlink-dir`, { mode: 0o600 });
    symlinkSync(outsideDir, join(globalConfigDir, 'workspaces', symlinkDirId));

    if (process.getuid?.() !== 0) {
      const unreadableId = 'a50e8400-e29b-41d4-a716-446655440297';
      const unreadableFile = writeRawWorkspace(unreadableId, `${marker} unreadable`);
      chmodSync(unreadableFile, 0o000);
      chmodTargets.push(unreadableFile);
    }

    const workspaces = await readWorkspaceRegistry(globalConfigDir);
    expect(workspaces).toEqual([
      { id: healthyId, name: 'healthy-workspace', repositoryDirectories: [repoA] },
    ]);
  });

  it('keeps strict readWorkspaceRegistry fail-closed on broken entries without leaking fragments, while ignoring UUID dirs without workspace.json', async () => {
    const repoA = join(root, 'repo-a');
    writeHealthyWorkspace(healthyId, repoA);
    // UUID directory without workspace.json (e.g. inquiry/lock dir) is treated as absent workspace
    mkdirSync(join(globalConfigDir, 'workspaces', emptyDirId), { recursive: true, mode: 0o700 });

    await expect(readWorkspaceRegistry(globalConfigDir, { strict: true })).resolves.toEqual([
      { id: healthyId, name: 'healthy-workspace', repositoryDirectories: [repoA] },
    ]);

    writeRawWorkspace(brokenId, `${marker} broken`);
    let caught: unknown;
    try {
      await readWorkspaceRegistry(globalConfigDir, { strict: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('invalid JSON');
    expect((caught as Error).message).not.toContain(marker);
    expect((caught as Error).message).not.toContain('Zq24Zq');
  });

  it('keeps write invariants (createWorkspace, addWorkspaceRepository, deleteFinishedGoal) fail-closed when another workspace is broken', async () => {
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeHealthyWorkspace(healthyId, repoA);
    writeRawWorkspace(brokenId, `${marker} broken`);

    for (const attempt of [
      () => createWorkspace({ globalConfigDirectory: globalConfigDir, name: 'new', repositoryDirectories: [repoB] }),
      () => addWorkspaceRepository(globalConfigDir, healthyId, repoB),
      () => deleteFinishedGoal(repoA, '550e8400-e29b-41d4-a716-446655440999', globalConfigDir, undefined),
    ]) {
      let caught: unknown;
      try {
        await attempt();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain('invalid JSON');
      expect((caught as Error).message).not.toContain(marker);
      expect((caught as Error).message).not.toContain('Zq24Zq');
    }
  });

  it('rejects oversized workspace writes before creating files and allows normal-sized workspaces', async () => {
    await expect(createWorkspace({
      globalConfigDirectory: globalConfigDir,
      name: 'x'.repeat(1024 * 1024),
      repositoryDirectories: [],
    })).rejects.toThrow('Invalid workspace configuration: file too large');

    await expect(createWorkspace({
      globalConfigDirectory: globalConfigDir,
      name: 'あ'.repeat(350_000),
      repositoryDirectories: [],
    })).rejects.toThrow('Invalid workspace configuration: file too large');

    expect(existsSync(join(globalConfigDir, 'workspaces'))).toBe(false);
    await expect(readWorkspaceRegistry(globalConfigDir, { strict: true })).resolves.toEqual([]);

    const created = await createWorkspace({
      globalConfigDirectory: globalConfigDir,
      name: 'normal-workspace',
      repositoryDirectories: [],
    });
    expect(existsSync(join(globalConfigDir, 'workspaces', created.id, 'workspace.json'))).toBe(true);
    await expect(readWorkspace(globalConfigDir, created.id)).resolves.toEqual(created);

    await expect(renameWorkspace(globalConfigDir, created.id, 'x'.repeat(1024 * 1024)))
      .rejects.toThrow('Invalid workspace configuration: file too large');
    await expect(readWorkspace(globalConfigDir, created.id)).resolves.toEqual(created);
    await expect(readWorkspaceRegistry(globalConfigDir, { strict: true })).resolves.toEqual([created]);
  });
});
