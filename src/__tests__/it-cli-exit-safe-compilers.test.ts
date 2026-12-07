import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../../dist/app/cli/index.js', import.meta.url));

// Maglev may still compile at exit; process.exit() then waits forever for it (nodejs/node#67596).
const probe = `data:text/javascript,${encodeURIComponent(`
  import { writeSync } from 'node:fs';
  process.on('exit', () => {
    function probe(x) { return x * 2 + 1; }
    %PrepareFunctionForOptimization(probe); probe(1); probe(2);
    %OptimizeMaglevOnNextCall(probe); probe(3);
    writeSync(2, 'maglev=' + %ActiveTierIsMaglev(probe) + '\\n');
  });
`)}`;

describe('CLI exit and V8 compilers', () => {
  it('leaves no Maglev compilation for process.exit() to wait on', async () => {
    const { stderr } = await execute(process.execPath, ['--allow-natives-syntax', '--import', probe, cli, '--version'], {
      env: { ...process.env, NO_UPDATE_NOTIFIER: '1' }, timeout: 20000, killSignal: 'SIGKILL',
    });

    expect(stderr).toContain('maglev=false');
  });
});
