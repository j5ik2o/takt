// A Node preload restricted to the public check's two processes in a fixture.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');

const fault = process.env.FIXTURE_SUPERVISOR_FAULT;
const executable = process.argv[1];
const mode = process.argv[2];
if (fault && executable && path.basename(executable) === 'check-takt-runtime-daemon.mjs'
  && (mode === '--root' || mode === '--inspect')) {
  configure();
}

function configure() {
  const work = fs.realpathSync(process.cwd());
  const root = fs.realpathSync(process.argv[3]);
  if (work !== process.env.FIXTURE_SUPERVISOR_WORK || root !== path.join(work, 'install')) {
    throw new Error('Supervisor fixture escaped its temporary directory');
  }
  const record = (name, data) => fs.writeFileSync(path.join(work, name), JSON.stringify(data));
  if (mode === '--root') {
    const spawn = cp.spawn;
    cp.spawn = (command, args, options) => {
      if (Array.isArray(args) && args[0] === executable && args[1] === '--inspect') {
        if (fault === 'spawn-throw') {
          record('launch-attempt', true);
          throw new Error('private fixture launch failure');
        }
        if (fault === 'spawn-error') {
          record('launch-attempt', true);
          return spawn(path.join(work, 'nonexistent-executable'), args, options);
        }
        if (fault.startsWith('delayed-')) {
          const child = spawn(command, args, options);
          child.stdout.once('end', () => record('eof-before-exit', child.exitCode === null && child.signalCode === null));
          return child;
        }
      }
      if (command === '/bin/ps' && (fault === 'inner' || fault === 'outer')) {
        // Keep the native process handle and the real AsyncCommand termination path.
        const child = spawn('/bin/sleep', ['8'], options);
        const { TZ, LC_ALL, LANG } = options.env;
        record('observation-launch', { pid: child.pid, parent: process.pid, TZ, LC_ALL, LANG });
        child.once('close', (code, signal) => record('observation-close', { code, signal }));
        return child;
      }
      if (command === '/bin/ps' && fault === 'stubborn-observation') {
        // A real helper that ignores the kill: only the supervisor dropping the
        // handle can let the public entry return before this process exits.
        const child = spawn('/bin/sleep', ['30'], options);
        child.kill = () => true;
        record('observation-launch', { pid: child.pid, parent: process.pid });
        return child;
      }
      return spawn(command, args, options);
    };
  } else {
    record('inspection-pid', process.pid);
    const write = fs.writeSync;
    fs.writeSync = (fd, value, ...rest) => {
      if (fd !== 1 || typeof value !== 'string') return write(fd, value, ...rest);
      if (value.startsWith('{"type":"observe"') && fault === 'outer') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3800);
      }
      if (!value.startsWith('{"type":"result","verdict":"absent"')) return write(fd, value, ...rest);

      switch (fault) {
        case 'no-output':
          return 0;
        case 'multiple-lines':
          return write(fd, value + value, ...rest);
        case 'over-limit':
          return write(fd, value.replace(/\n$/, ' '.repeat(4096) + '\n'), ...rest);
        case 'delayed-zero':
        case 'delayed-nonzero': {
          const bytes = write(fd, value, ...rest);
          process.stdout.end(() => {
            // The subprocess stdio handle is a socket. Destroy it to send EOF
            // while the scheduled exit is still pending.
            process.stdout.destroy();
            record('output-closed', true);
          });
          setTimeout(() => {
            record('exit-delay-finished', true);
            process.exitCode = fault === 'delayed-zero' ? 0 : 23;
          }, 350);
          return bytes;
        }
        default:
          return write(fd, value, ...rest);
      }
    };
  }
  syncBuiltinESMExports();
}
