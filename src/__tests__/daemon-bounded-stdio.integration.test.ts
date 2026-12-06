import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const MARKER = '[takt daemon] startup log reached its limit; further output dropped';
const LIMIT = 4096;

const child = `
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
const { limitDaemonStdio } = await import(process.env.BOUNDED_STDIO);
process.stderr.write(process.env.BOOT_OUTPUT);
await limitDaemonStdio(Number(process.env.LIMIT));
process.stdout.write('first stdout line\\n');
console.error('first console line');
const worker = new Worker("for (let i = 0; i < 64; i++) process.stdout.write('w'.repeat(1023) + '\\\\n');", { eval: true });
await once(worker, 'exit');
await new Promise((resolve) => setTimeout(resolve, 100));
for (let i = 0; i < 64; i++) { process.stderr.write('e'.repeat(1023) + '\\n'); console.log('o'.repeat(1023)); }
`;

describe('daemon startup log limit (#220)', () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'takt-bounded-stdio-')); });
  afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

  async function runWithStdioInFile(bootOutput: string): Promise<{ code: number; log: string }> {
    const script = join(directory, 'child.mts');
    writeFileSync(script, child);
    const logPath = join(directory, 'daemon-start.log');
    const descriptor = openSync(logPath, 'wx', 0o600);
    try {
      const code = await new Promise<number>((resolve, reject) => {
        const process_ = spawn(process.execPath, ['--import', 'tsx', script], {
          cwd: process.cwd(), timeout: 30_000, stdio: ['ignore', descriptor, descriptor],
          env: { ...process.env, BOUNDED_STDIO: fileURLToPath(new URL('../infra/daemon/boundedStdio.ts', import.meta.url)),
            BOOT_OUTPUT: bootOutput, LIMIT: String(LIMIT) },
        });
        process_.once('error', reject);
        process_.once('exit', (exitCode) => resolve(exitCode ?? -1));
      });
      return { code, log: readFileSync(logPath, 'utf8') };
    } finally { closeSync(descriptor); }
  }

  it('keeps stdout, stderr, console, and worker output of a file-backed daemon under the limit', async () => {
    const { code, log } = await runWithStdioInFile('boot line\n');
    expect(log).not.toContain('TypeError');
    expect(code).toBe(0);
    expect(Buffer.byteLength(log)).toBeLessThanOrEqual(LIMIT);
    expect(log).toContain('boot line\nfirst stdout line\nfirst console line\n');
    expect(log.split(MARKER)).toHaveLength(2);
    expect(log.trimEnd().endsWith(MARKER)).toBe(true);
  });

  it('drops everything without a marker when the boot output already filled the limit', async () => {
    const boot = `${'b'.repeat(LIMIT)}\n`;
    const { code, log } = await runWithStdioInFile(boot);
    expect(code).toBe(0);
    expect(log).toBe(boot);
  });
});
