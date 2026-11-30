import '../environment.js';
import { BuiltinProjectRuntime } from '../../features/workerPool/builtinProjectRuntime.js';
import { ProjectRequestSchema, type ProjectReply } from '../../core/worker-pool/projectProtocol.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { createLogger } from '../../shared/utils/debug.js';

const log = createLogger('builtin-worker-project');

/**
 * `fatal` drops the usual reply. A warning that cannot be sent has already reached the child's
 * stderr through the existing notice, so it must not turn the project into a failure either.
 */
const send = (reply: ProjectReply, fatal = true): void => {
  if (process.connected) process.send!(reply, (error: Error | null) => { if (error !== null && fatal) void stop(); });
};

/**
 * Sends one aggregated warning once (#188/#200). A synchronous send failure or an error callback
 * after the send started is confined to this function: it neither stops the host nor the usual
 * replies, and the warning is not sent a second time.
 */
function emitWarning(message: string): void {
  try {
    send({ kind: 'warning', message }, false);
  } catch (error) {
    try {
      log.error('Builtin worker warning could not be sent', { error: sanitizeSensitiveText(getErrorMessage(error)) });
    } catch {
      // A failed diagnostic must not reach the runtime that reported the warning.
    }
  }
}

/**
 * The pending hooks of the runtime, sent as a self-initiated notification. Its own send failure stays
 * with this notification: the runtime keeps the registration and still waits for the hooks on close;
 * a callback error must not stop the project for the next inspect.
 */
function sendHookRegistration(taskNames: readonly string[]): void {
  try {
    if (process.connected) process.send!({ kind: 'hooks', taskNames: [...taskNames] }, () => {});
  } catch (error) {
    try {
      log.error('Builtin worker hook registration could not be sent', { error: sanitizeSensitiveText(getErrorMessage(error)) });
    } catch {
      // A failed notification must not reach the runtime.
    }
  }
}

/**
 * Delivers an aggregated warning of the worker pool to the daemon's existing diagnostic (#188/#200).
 * The runtime's `warn()` outlet is the child's stdout, which the host discards, so it becomes the one
 * self-initiated IPC warning; the child's stderr is not written twice.
 */
function warnToDaemonDiagnostic(message: string): void {
  emitWarning(message);
}

const runtime = new BuiltinProjectRuntime(process.cwd(), (taskName) => send({ kind: 'finished', taskName }),
  () => { process.exitCode = 1; void stop(); }, process.env.TAKT_REMOTE_WORKER_POOL === '1',
  sendHookRegistration, warnToDaemonDiagnostic);
let closing: Promise<void> | undefined;
const stop = (): Promise<void> => closing ??= runtime.close().catch((error: unknown) => {
  process.stderr.write(`${sanitizeSensitiveText(getErrorMessage(error))}\n`);
  process.exitCode = 1;
}).finally(() => { if (process.connected) process.disconnect(); });
process.on('message', (value: unknown) => {
  void (async () => {
    const request = ProjectRequestSchema.parse(value);
    try {
      switch (request.kind) {
        case 'remote': send({ kind: 'remote', id: request.id, result: await runtime.remote(request.request) }); break;
        case 'inspect': {
          const result = await runtime.inspect();
          send('kind' in result ? { ...result, id: request.id } : { kind: 'snapshot', id: request.id, work: result });
          break;
        }
        case 'waiting': send({ ...await runtime.setWaitingReasons(request.reasons), id: request.id }); break;
        case 'start': send({ kind: 'started', id: request.id, result: await runtime.start(request.taskName, request.workerName) }); break;
        case 'shutdown': await stop(); break;
      }
    } catch (error) { send({ kind: 'error', id: request.id, message: sanitizeSensitiveText(getErrorMessage(error)) }); }
  })().catch(() => { process.exitCode = 1; void stop(); });
});
process.on('disconnect', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
process.on('SIGINT', () => { void stop(); });
