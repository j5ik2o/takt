import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';

/**
 * Preloaded into a lock-race child. Parks the child's first unlink of LOCK_RACE_GATE (an absolute lock path)
 * until the parent creates `<role>-unpause`, so stale-record recovery stops after its last check and before unlink.
 */
const target = process.env.LOCK_RACE_GATE;
const directory = process.env.LOCK_RACE_DIR;
const role = process.env.LOCK_RACE_ROLE;
if (target !== undefined && directory !== undefined && role !== undefined) {
  const require = createRequire(import.meta.url);
  const fs = require('node:fs') as typeof import('node:fs');
  const promises = require('node:fs/promises') as typeof import('node:fs/promises');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let parked = false;
  const park = (path: unknown): void => {
    if (parked || resolve(String(path)) !== target) return;
    parked = true;
    fs.writeFileSync(join(directory, `${role}-paused`), '');
    while (!fs.existsSync(join(directory, `${role}-unpause`))) Atomics.wait(wait, 0, 0, 10);
  };
  const unlinkSync = fs.unlinkSync;
  fs.unlinkSync = (path) => { park(path); unlinkSync(path); };
  const unlink = promises.unlink;
  promises.unlink = async (path) => { park(path); return unlink(path); };
  syncBuiltinESMExports();
}
