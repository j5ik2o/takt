import { existsSync, writeFileSync } from 'node:fs';
import { TaskRunner } from '../../infra/task/runner.js';

const [projectDir, workerId, readyFile, releaseFile] = process.argv.slice(2);
if (!projectDir || !workerId || !readyFile || !releaseFile) {
  throw new Error('Expected projectDir, workerId, readyFile, and releaseFile');
}

writeFileSync(readyFile, workerId, 'utf-8');
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(releaseFile)) {
  Atomics.wait(waitBuffer, 0, 0, 5);
}

const claimed = new TaskRunner(projectDir).claimNextTasks(1).map((task) => task.name);
process.stdout.write(JSON.stringify(claimed));
