import {
  chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, rmdirSync,
  statSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { realpathNative } from '../../shared/utils/pathBoundary.js';
import { hasSameIdentity } from './hook-boundary.js';

export class AgyStagingFiles {
  readonly root: string;
  private readonly owned = new Map<string, BigIntStats>();
  private readonly parent: string;
  private readonly parentStat: BigIntStats;

  constructor(private readonly input: string) {
    const created = lstatSync(input, { bigint: true });
    this.root = realpathNative(input);
    this.parent = dirname(this.root);
    this.parentStat = lstatSync(this.parent, { bigint: true });
    const rootStat = lstatSync(this.root, { bigint: true });
    if (!this.parentStat.isDirectory() || !rootStat.isDirectory() || !hasSameIdentity(created, rootStat)) {
      throw new Error('agy sandbox hook staging directory identity is unavailable');
    }
    this.owned.set(this.root, rootStat);
    this.assertRootUnchanged();
  }

  assertRootUnchanged(): void {
    if (realpathNative(this.input) !== this.root) {
      throw new Error('agy sandbox hook staging directory identity changed');
    }
    this.assertOwned(this.root);
  }

  private assertOwned(path: string): BigIntStats {
    const expected = this.owned.get(path);
    if (expected === undefined || !hasSameIdentity(expected, lstatSync(path, { bigint: true }))) {
      throw new Error('agy sandbox hook staging entry identity changed');
    }
    if (path !== this.root) {
      this.assertOwned(dirname(path));
    } else if (!hasSameIdentity(this.parentStat, lstatSync(this.parent, { bigint: true }))) {
      throw new Error('agy sandbox hook staging parent identity changed');
    }
    return expected;
  }

  mkdir(parent: string, name: string): { path: string; identity: BigIntStats } {
    this.assertOwned(parent);
    const path = join(parent, name);
    mkdirSync(path, { mode: 0o700 });
    const identity = lstatSync(path, { bigint: true });
    if (!identity.isDirectory() || realpathNative(path) !== path) {
      throw new Error('agy sandbox hook staging directory identity is unavailable');
    }
    this.owned.set(path, identity);
    return { path, identity };
  }

  write(path: string, content: string, mode: number): void {
    this.assertOwned(dirname(path));
    const fd = openSync(path, 'wx', mode);
    try {
      this.owned.set(path, fstatSync(fd, { bigint: true }));
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
  }

  chmod(path: string, mode: number): void {
    this.assertOwned(path);
    chmodSync(path, mode);
  }

  cleanup(protectedDirs: readonly string[], removeRoot: boolean): void {
    const protectedOwned = new Set(
      [...this.owned].filter(([path, stat]) => stat.isDirectory()
        && protectedDirs.some((dir) => protectsDirectory(dir, path, stat))).map(([path]) => path),
    );
    for (const [path, stat] of [...this.owned].reverse()) {
      if (!removeRoot && path === this.root) continue;
      try {
        if (this.hasProtectedAncestor(path, protectedOwned)) continue;
        this.assertOwned(path);
        if (stat.isDirectory()) {
          if (process.platform !== 'win32') this.chmod(path, 0o700);
          rmdirSync(path);
        } else {
          if (process.platform === 'win32') this.chmod(path, 0o600);
          else this.chmod(dirname(path), 0o700);
          unlinkSync(path);
        }
      } catch {
        // Best effort: leave unknown, replaced and nonempty directories alone.
      }
    }
  }

  private hasProtectedAncestor(path: string, protectedOwned: ReadonlySet<string>): boolean {
    for (let current = path; this.owned.has(current); current = dirname(current)) {
      if (protectedOwned.has(current)) return true;
      if (current === this.root) return false;
    }
    return false;
  }
}

function protectsDirectory(input: string, path: string, identity: BigIntStats): boolean {
  if (input === path) return true;
  try {
    return hasSameIdentity(identity, statSync(input, { bigint: true }));
  } catch (error) {
    return !(typeof error === 'object' && error !== null && 'code' in error
      && (error.code === 'ENOENT' || error.code === 'ENOTDIR'));
  }
}
