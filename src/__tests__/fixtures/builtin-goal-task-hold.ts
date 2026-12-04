import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { BuiltinProjectRuntime } from '../../features/workerPool/builtinProjectRuntime.js';

const [, , cwd, taskName, ready, mockCalls] = process.argv;
if (!cwd || !taskName || !ready || !mockCalls) throw new Error('Missing test fixture arguments');

const runtime = new BuiltinProjectRuntime(cwd, () => process.exit(2), () => process.exit(3));
const started = await runtime.start(taskName, 'builtin');
if (started.kind !== 'started') throw new Error(`Builtin start returned ${started.kind}`);
const deadline = Date.now() + 20_000;
while (!existsSync(mockCalls)) {
  if (Date.now() >= deadline) throw new Error('Mock provider was not reached');
  await setTimeout(25);
}
const temporary = `${ready}.tmp`;
writeFileSync(temporary, JSON.stringify({ kind: started.kind, pid: process.pid }));
renameSync(temporary, ready);
