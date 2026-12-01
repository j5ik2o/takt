// Opt-in contract for #259. The test-only commit intentionally precedes check 4.
// npm run build && node --test test/check-takt-runtime-daemon.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { fixture, listen, ownerFor, repo, retired, signalZero, writeRecord } from './fixtures/check-takt-runtime/fixture.mjs';

const supported = ['darwin', 'linux'].includes(process.platform);

function verdict(result, expected, status = expected.startsWith('NG:') ? 1 : 0) {
  assert.equal(result.watchdog, false, 'public entry returned before the fixture watchdog');
  const lines = result.stdout.split('\n').slice(0, -1);
  assert.ok(lines.length >= 4, 'public entry emitted no fourth check');
  assert.equal(result.stderr.length, 0, 'public stderr must be empty');
  assert.equal(result.status, status, 'public exit status');
  assert.ok(result.stdout.endsWith('\n'), 'output must be newline terminated');
  assert.equal(lines.length, 4, 'exactly one verdict follows the first three checks');
  if (expected === 'ok: ready') {
    assert.ok(/^ok: ready[ \t]+\S/.test(lines[3]), 'expected ready with owner details');
  } else {
    assert.equal(lines[3], expected);
  }
}

function ready(result, owner, server, status = 0, { controls = false, expectedHellos = 1 } = {}) {
  verdict(result, 'ok: ready', status);
  const line = result.stdout.split('\n').at(-2);
  assert.match(line, new RegExp(`\\b${owner.pid}\\b`));
  assert.ok(line.includes(owner.identity.startTime), 'ready carries the observed start time');
  assert.equal(server.count(), expectedHellos, 'authenticated hello observed');
  assert.equal(server.leakedCapability(result.stdout + result.stderr), false, 'capability kept private');
  if (controls) {
    assert.ok(line.includes('before') && line.includes('after') && line.includes('escape.js'),
      'entry details survived escaping');
    assert.equal(line.includes('after\tescape'), false, 'path tab must be escaped');
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(line), 'ready contains no raw control characters');
  } else {
    assert.ok(line.includes(owner.cliPath), 'ready carries the installed entry path');
  }
}

function reaped(install) {
  const pids = install.readerPids();
  assert.equal(pids.length, 1, 'exactly one inspection child reached the owner reader');
  assert.notEqual(pids[0], process.pid);
  assert.equal(signalZero(pids[0]), false, 'inspection child no longer exists at public return');
}

describe('fixture controls', { skip: !supported }, () => {
  it('uses a real owner reader and authenticated readiness without starting a daemon', async (t) => {
    const install = fixture(t);
    const owner = await ownerFor(install);
    const server = await listen(t, install.config, owner);
    const { readDaemonOwner } = await import(join(repo, 'dist/infra/daemon/owner.js'));
    const { isConversationIpcReady } = await import(join(repo, 'dist/features/daemon/conversationReadiness.js'));
    assert.deepEqual(await readDaemonOwner(install.config), owner);
    assert.equal(await isConversationIpcReady(install.config, owner), true);
    assert.equal(server.count(), 1);
  });

  for (const home of [undefined, '']) {
    it(`isolates the existing config resolver for HOME ${home === undefined ? 'unset' : 'empty'}`, (t) => {
      const install = fixture(t);
      const oracle = configOracle(install, home);
      assert.equal(oracle, home === undefined ? install.config : join(install.work, '.takt'));
    });
  }
});

function homeEnvironment(install, home) {
  return {
    ...install.env,
    HOME: home,
    FIXTURE_OS_HOME: install.home,
    NODE_OPTIONS: install.nodeHomeOptions(),
    TAKT_CONFIG_DIR: '',
  };
}

function configOracle(install, home) {
  const paths = join(repo, 'dist/infra/config/paths.js');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { resolve } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { getGlobalConfigDir } = await import(pathToFileURL(process.argv[1]));
    process.stdout.write(resolve(getGlobalConfigDir()));
  `, paths], { cwd: install.work, env: homeEnvironment(install, home), encoding: 'utf8', timeout: 4000 });
  assert.equal(result.status, 0, 'existing runtime config resolver executed inside the fixture');
  assert.equal(result.stderr.length, 0);
  return result.stdout;
}

describe('public check 4', { skip: !supported }, () => {
  it('reports ordinary absence without creating a config directory', async (t) => {
    const install = fixture(t);
    chmodSync(install.config, 0o751);
    const missing = join(install.work, 'missing');
    const result = await install.run({ TAKT_CONFIG_DIR: missing + '/leaf' });
    assert.equal(existsSync(missing), false);
    verdict(result, 'ok: absent');
    const existing = await install.run();
    assert.equal(statSync(install.config).mode & 0o777, 0o751);
    verdict(existing, 'ok: absent');
  });

  it('reports a stale owner separately from absence and readiness', async (t) => {
    const install = fixture(t);
    const owner = await ownerFor(install);
    const suffix = owner.identity.startTime.match(/\d+$/)[0];
    const differentStart = owner.identity.startTime.slice(0, -suffix.length) + (BigInt(suffix) + 1n);
    writeRecord(join(install.config, 'daemon.json'), { ...owner, identity: { startTime: differentStart } });
    verdict(await install.run(), 'ok: stale');
    assert.ok(signalZero(owner.pid));
  });

  it('accepts a responding owner with the expected entry through a stable link', async (t) => {
    const install = fixture(t);
    const owner = await ownerFor(install);
    const server = await listen(t, install.config, owner);
    symlinkSync(install.config, join(install.work, 'route'));
    ready(await install.run({ TAKT_CONFIG_DIR: 'route' }), owner, server);
  });

  it('rejects a live old npm owner even when its version matches', async (t) => {
    const install = fixture(t);
    const owner = await ownerFor(install);
    const cliPath = join(install.work, 'npm/lib/node_modules/takt/dist/app/daemon/index.js');
    mkdirSync(dirname(cliPath), { recursive: true });
    writeFileSync(cliPath, '');
    const server = await listen(t, install.config, { ...owner, cliPath });
    verdict(await install.run(), 'NG: wrong-installation');
    assert.equal(server.count(), 0, 'wrong installation rejected before IPC');
    assert.ok(signalZero(owner.pid));
  });

  it('rejects an authenticated endpoint that receives hello and does not answer', async (t) => {
    const install = fixture(t);
    const owner = await ownerFor(install);
    const server = await listen(t, install.config, owner, { reply: false });
    const result = await install.run();
    verdict(result, 'NG: ipc-unconfirmed');
    assert.equal(server.count(), 1);
    assert.equal(server.leakedCapability(result.stdout + result.stderr), false);
    assert.ok(result.elapsed < 2500, 'IPC timeout precedes the inspection deadline');
    assert.ok(signalZero(owner.pid));
  });

  it('rejects a corrupt IPC record even when the owner matches', async (t) => {
    const install = fixture(t);
    writeRecord(join(install.config, 'daemon.json'), await ownerFor(install));
    const marker = 'fixture-ipc-marker';
    writeFileSync(join(install.config, 'daemon-ipc.json'), '{' + marker, { mode: 0o600 });
    const result = await install.run();
    assert.equal((result.stdout + result.stderr).includes(marker), false);
    verdict(result, 'NG: ipc-unconfirmed');
  });

  for (const absolute of [true, false]) {
    for (const missingSuffix of [false, true]) {
      it(`follows physical '..' with an ${absolute ? 'absolute' : 'equivalent relative'} input and a ${missingSuffix ? 'missing' : 'present'} suffix`, async (t) => {
        const install = fixture(t);
        const owner = await ownerFor(install);
        const server = await listen(t, install.config, owner);
        const physical = join(install.work, 'physical');
        mkdirSync(join(physical, 'child'), { recursive: true });
        mkdirSync(join(physical, '.takt'));
        symlinkSync(join(physical, 'child'), join(install.home, 'route'));
        mkdirSync(join(install.home, 'gap'));
        symlinkSync(install.config, join(install.home, 'gap/leaf'));
        const link = absolute ? install.home + '/route' : 'home/route';
        const raw = link + '/../' + (missingSuffix ? 'gap/leaf' : '.takt');
        const result = await install.run({ TAKT_CONFIG_DIR: raw });
        assert.equal(existsSync(join(physical, 'gap')), false, 'inspection creates no physical suffix');
        verdict(result, 'ok: absent');
        assert.equal(server.count(), 0, 'no hello at lexical decoy');
        if (!missingSuffix) {
          const physicalServer = await listen(t, join(physical, '.takt'), owner);
          ready(await install.run({ TAKT_CONFIG_DIR: raw }), owner, physicalServer);
          assert.equal(server.count(), 0, 'the lexical owner remains distinct');
        }
      });
    }
  }

  it('rejects a parent traversal after a missing physical component', async (t) => {
    const install = fixture(t);
    const physical = join(install.work, 'physical');
    mkdirSync(join(physical, 'child'), { recursive: true });
    symlinkSync(join(physical, 'child'), join(install.work, 'route'));
    const result = await install.run({ TAKT_CONFIG_DIR: 'route/../gap/../.takt' });
    assert.equal(existsSync(join(physical, 'gap')), false);
    verdict(result, 'NG: unverifiable');
  });

  for (const swap of ['specified link', 'same-name directory']) {
    it(`detects a replaced ${swap} during hello even with an identical owner`, async (t) => {
      const install = fixture(t);
      const owner = await ownerFor(install);
      const route = join(install.work, 'route');
      const replacement = join(install.work, 'replacement');
      mkdirSync(replacement);
      writeRecord(join(replacement, 'daemon.json'), owner);
      symlinkSync(install.config, route);
      const server = await listen(t, install.config, owner, {
        onHello() {
          if (swap === 'specified link') {
            symlinkSync(replacement, route + '.next');
            renameSync(route + '.next', route);
          } else {
            const original = statSync(install.config);
            renameSync(install.config, install.config + '.previous');
            renameSync(replacement, install.config);
            assert.notEqual(statSync(install.config).ino, original.ino);
          }
        },
      });
      verdict(await install.run({ TAKT_CONFIG_DIR: swap === 'specified link' ? route : install.config }), 'NG: changed');
      assert.equal(server.count(), 1, 'injected swap only after owner observation reached hello');
      assert.ok(signalZero(owner.pid));
    });
  }

  for (const mutation of ['removed', 'replaced', 'corrupted']) {
    it(`gives owner reread priority when hello succeeds and the owner is ${mutation}`, async (t) => {
      const install = fixture(t);
      const owner = await ownerFor(install);
      const record = join(install.config, 'daemon.json');
      const server = await listen(t, install.config, owner, {
        onHello() {
          if (mutation === 'removed') rmSync(record);
          else if (mutation === 'replaced') writeRecord(record, { ...owner, resident: false });
          else writeFileSync(record, '{');
        },
      });
      verdict(await install.run(), mutation === 'corrupted' ? 'NG: reread-error' : 'NG: changed');
      assert.equal(server.count(), 1);
    });
  }

  for (const kind of ['empty', 'broken JSON', 'wrong shape', 'too large', 'directory', 'symlink']) {
    it(`reports a fixed safe error for a ${kind} owner record`, async (t) => {
      const install = fixture(t);
      const record = join(install.config, 'daemon.json');
      const marker = 'fixture-record-marker';
      if (kind === 'directory') mkdirSync(record);
      else if (kind === 'symlink') {
        const target = join(install.work, 'owner');
        writeRecord(target, await ownerFor(install));
        symlinkSync(target, record);
      } else {
        const content = { empty: '', 'broken JSON': '{' + marker, 'wrong shape': JSON.stringify({ marker }),
          'too large': marker.repeat(2000) };
        writeFileSync(record, content[kind], { mode: 0o600 });
      }
      const result = await install.run();
      assert.equal((result.stdout + result.stderr).includes(marker), false, 'no raw record text');
      verdict(result, 'NG: unverifiable');
    });
  }

  for (const blocked of ['owner', 'ipc']) {
    it(`enforces the deadline and reaps the inspection child blocked on the ${blocked} FIFO`, async (t) => {
      const install = fixture(t, { traceReader: true });
      const owner = await ownerFor(install);
      if (blocked === 'ipc') writeRecord(join(install.config, 'daemon.json'), owner);
      install.fifo(join(install.config, blocked === 'owner' ? 'daemon.json' : 'daemon-ipc.json'));
      const result = await install.run();
      verdict(result, 'NG: deadline');
      assert.ok(result.elapsed >= 4400 && result.elapsed <= 5500, 'deadline including public entry overhead');
      assert.equal(existsSync(install.ipcRead), blocked === 'ipc', 'reached the intended read boundary');
      reaped(install);
      assert.ok(signalZero(owner.pid), 'recorded owner remains live');
    });
  }

  it('rejects success when a descendant retains the worker output FD', async (t) => {
    const install = fixture(t, { traceReader: true, holdOutput: true });
    const owner = await ownerFor(install);
    const server = await listen(t, install.config, owner);
    try {
      const result = await install.run();
      verdict(result, 'NG: output-held');
      assert.equal(server.count(), 1);
      assert.ok(result.elapsed < 2500, 'retained output detected without waiting for the deadline');
      assert.ok(existsSync(install.holder), 'fixture descendant retained stdout');
      reaped(install);
    } finally {
      writeFileSync(install.release, '');
      if (existsSync(install.holder)) {
        const pid = Number(readFileSync(install.holder, 'utf8'));
        const until = performance.now() + 1500;
        while (!retired(pid) && performance.now() < until) await delay(20);
        assert.equal(retired(pid), true, 'fixture descendant released and exited');
      }
    }
  });

  it('observes the same owner under UTC/C and inherited non-UTC/non-C settings', { skip: process.platform !== 'darwin' }, async (t) => {
    const install = fixture(t);
    const owner = await ownerFor(install);
    const server = await listen(t, install.config, owner);
    const hostile = { TZ: 'JST-9', LC_ALL: 'ja_JP.UTF-8', LANG: 'ja_JP.UTF-8' };
    const baseline = await install.run();
    ready(baseline, owner, server);
    const changedEnv = await install.run(hostile);
    ready(changedEnv, owner, server, 0, { expectedHellos: 2 });
    assert.equal(changedEnv.stdout, baseline.stdout);
  });

  for (const home of [undefined, '']) {
    it(`uses the existing daemon config selection for HOME ${home === undefined ? 'unset' : 'empty'}`, async (t) => {
      const install = fixture(t);
      const owner = await ownerFor(install);
      const expected = configOracle(install, home);
      mkdirSync(expected, { recursive: true });
      const server = await listen(t, expected, owner);
      ready(await install.run(homeEnvironment(install, home), [], home === undefined), owner, server);
    });
  }

  it('escapes controls in the installed path on the one ready line', async (t) => {
    const install = fixture(t);
    const actualEntry = join(dirname(install.entry), 'before\nafter\tescape.js');
    renameSync(install.entry, actualEntry);
    symlinkSync(actualEntry, install.entry);
    const owner = await ownerFor(install);
    const server = await listen(t, install.config, owner);
    ready(await install.run(), owner, server, 0, { controls: true });
  });

  for (const failure of ['path', 'key', 'deployment']) {
    it(`preserves the earlier ${failure} failure while reporting ready`, async (t) => {
      const install = fixture(t);
      const owner = await ownerFor(install);
      const server = await listen(t, install.config, owner);
      const env = {};
      const args = [];
      let expected;
      if (failure === 'path') {
        const other = join(install.work, 'other-bin');
        mkdirSync(other);
        copyFileSync(join(install.root, 'bin/takt'), join(other, 'takt'));
        chmodSync(join(other, 'takt'), 0o700);
        env.PATH = other + ':' + install.env.PATH;
        expected = 'NG: takt on PATH';
      } else if (failure === 'key') {
        args.push('--key', 'fixture_nonexistent_key');
        expected = 'does not accept project key fixture_nonexistent_key';
      } else {
        rmSync(join(install.root, 'DEPLOYED_FROM_COMMIT'));
        expected = 'DEPLOYED_FROM_COMMIT is missing or empty';
      }
      const result = await install.run(env, args);
      assert.ok(result.stdout.includes(expected), 'earlier failure still reported');
      assert.equal(result.status, 1, 'earlier failure kept its exit code');
      ready(result, owner, server, 1);
    });
  }
});
