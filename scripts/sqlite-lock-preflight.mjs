#!/usr/bin/env node
// Measures what the SQLite lock relies on in this Node build and prints one JSON report.
// Exit code is non-zero when any check fails. Run with the Node build you want to measure.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (process.argv[2] === 'hold') {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(`${pathToFileURL(process.argv[3]).href}?mode=rw`, { timeout: 0 });
  db.exec('BEGIN IMMEDIATE');
  process.stdout.write('held\n');
  setInterval(() => {}, 1000);
} else {
  const warning = spawnSync(process.execPath, ['--input-type=module', '-e', "import 'node:sqlite'; process.stdout.write('ok')"], { encoding: 'utf8' });
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(join(tmpdir(), 'takt-sqlite-preflight-'));
  const uri = (path) => `${pathToFileURL(path).href}?mode=rw`;
  const isBusy = (error) => error?.code === 'ERR_SQLITE_ERROR' && (error.errcode & 0xff) === 5;
  const open = (path) => new DatabaseSync(uri(path), { timeout: 0 });
  const tryAcquire = (path) => {
    const db = open(path);
    try { db.exec('BEGIN IMMEDIATE'); return db; } catch (error) { db.close(); if (isBusy(error)) return undefined; throw error; }
  };
  const release = (db) => { db.exec('ROLLBACK'); db.close(); };
  // The product issues each key as an empty file carrying an identity token in its header.
  const createEmpty = (path) => {
    closeSync(openSync(path, 'wx', 0o600));
    const db = open(path);
    try { db.exec('PRAGMA user_version = 373'); } finally { db.close(); }
  };
  const token = (db) => db.prepare('PRAGMA user_version').get().user_version;
  const checks = {};
  const check = async (name, run) => {
    try { checks[name] = { ok: true, ...(await run()) }; } catch (error) { checks[name] = { ok: false, error: String(error?.stack ?? error) }; }
  };
  try {
    await check('emptyDatabase', () => {
      const path = join(root, 'empty.db');
      createEmpty(path);
      const holder = tryAcquire(path);
      if (holder === undefined) throw new Error('first acquisition was busy');
      if (token(holder) !== 373) throw new Error('identity token not readable inside the transaction');
      const contender = tryAcquire(path);
      if (contender !== undefined) throw new Error('second connection acquired while held');
      const journalWhileHeld = existsSync(`${path}-journal`);
      release(holder);
      const after = tryAcquire(path);
      if (after === undefined) throw new Error('acquisition after release was busy');
      release(after);
      return { sizeAfterUse: statSync(path).size, journalWhileHeld, leftovers: readdirSync(root).filter((name) => name.startsWith('empty.db')) };
    });
    await check('missingDatabaseIsRefused', () => {
      const path = join(root, 'missing.db');
      let error;
      try { open(path).close(); } catch (value) { error = value; }
      if (error === undefined) throw new Error('mode=rw opened a missing database');
      if (existsSync(path)) throw new Error('mode=rw created the missing database');
      return { errcode: error.errcode, message: error.message };
    });
    await check('deletionBeforeOpenIsRefused', () => {
      const path = join(root, 'deleted.db');
      createEmpty(path);
      if (!existsSync(path)) throw new Error('fixture missing');
      unlinkSync(path);
      let error;
      try { open(path).close(); } catch (value) { error = value; }
      if (error === undefined) throw new Error('opened a database deleted after the existence check');
      if (existsSync(path)) throw new Error('recreated the deleted database');
      return { errcode: error.errcode };
    });
    await check('reacquireAfterKill', async () => {
      const path = join(root, 'killed.db');
      createEmpty(path);
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'hold', path], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exited = new Promise((resolve) => child.once('exit', resolve));
      try {
        let timer;
        await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('holder did not report held within 30 seconds')), 30_000);
          child.stdout.on('data', (data) => { if (String(data).includes('held')) resolve(); });
          child.once('exit', () => reject(new Error('holder exited early')));
        }).finally(() => clearTimeout(timer));
        const contender = tryAcquire(path);
        if (contender !== undefined) { release(contender); throw new Error('acquired while the child held the lock'); }
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
      const after = tryAcquire(path);
      if (after === undefined) throw new Error('busy after the holder was killed');
      release(after);
      return {};
    });
    await check('experimentalWarning', () => {
      if (warning.stdout !== 'ok') throw new Error(`stdout carried more than the program output: ${JSON.stringify(warning.stdout)}`);
      return { stderr: warning.stderr.trim() };
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
  const report = {
    platform: process.platform, arch: process.arch, node: process.version, sourceUrl: process.release.sourceUrl,
    sqlite: process.versions.sqlite, node_use_sqlite: process.config.variables.node_use_sqlite,
    node_shared_sqlite: process.config.variables.node_shared_sqlite, checks,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = Object.values(checks).every((value) => value.ok) ? 0 : 1;
}
