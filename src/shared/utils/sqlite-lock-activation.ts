/**
 * Whether the seven shared lock keys use the SQLite lock storage instead of the lock-record files.
 * The value is fixed when TAKT is built. No environment variable, configuration value or argument changes it:
 * the old CLI versions in use cannot be kept out of the same storage yet, so this build keeps the record files.
 */
const ENABLED_IN_THIS_BUILD = false as boolean;

let enabledForTests = false;

export function sqliteLocksEnabled(): boolean {
  return ENABLED_IN_THIS_BUILD || enabledForTests;
}

/**
 * Test setup only. Production code never imports this; a test checks that, and the Vitest guard keeps
 * a stray call outside a test run from changing anything.
 */
export function enableSqliteLocksForTests(enabled: boolean): void {
  if (process.env.VITEST !== 'true') {
    throw new Error('SQLite locks can only be switched by a test setup');
  }
  enabledForTests = enabled;
}

const uuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const migratedLockPaths = [
  /(^|[\\/])\.takt[\\/](goal-execution|tasks\.yaml)\.lock$/,
  new RegExp(`(^|[\\\\/])\\.takt[\\\\/]goals[\\\\/]${uuidPattern}[\\\\/]goal\\.json\\.lock$`, 'i'),
  /(^|[\\/])conversations[\\/](manager-locks|assignment-locks)[\\/][^\\/]+\.lock$/,
  new RegExp(`(^|[\\\\/])workspaces[\\\\/]${uuidPattern}[\\\\/]epics\\.lock$`, 'i'),
];

/**
 * While SQLite locks are on, the record-file lock APIs refuse the paths of the seven migrated keys,
 * so a hand-built old path or a missed caller cannot take a second, separate lock on the same resource.
 */
export function assertNotMigratedLockPath(path: string): void {
  if (sqliteLocksEnabled() && migratedLockPaths.some((pattern) => pattern.test(path))) {
    throw new Error(`This lock moved to the SQLite lock storage; use its typed lock entry: ${path}`);
  }
}
