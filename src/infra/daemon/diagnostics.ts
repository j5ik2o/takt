import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';

let errorLog: ((message: string) => Promise<void>) | undefined;

function diagnosticMessage(error: unknown): string {
  if (error instanceof AggregateError) return [error.message, ...error.errors.map(diagnosticMessage)].join('\n');
  return getErrorMessage(error);
}

export function installDaemonErrorLog(write: (message: string) => Promise<void>): () => void {
  const previous = errorLog;
  errorLog = write;
  return () => { errorLog = previous; };
}

export function reportDaemonError(error: unknown): void {
  const message = sanitizeSensitiveText(diagnosticMessage(error));
  process.stderr.write(`${message}\n`);
  const writing = errorLog?.(message);
  if (writing !== undefined) void writing.catch((failure: unknown) => {
    process.stderr.write(`Cannot write daemon diagnostic: ${sanitizeSensitiveText(getErrorMessage(failure))}\n`);
  });
}

/**
 * Reports one already-finished diagnostic line (a self-initiated child warning, #188/#200) without the
 * error wrapping and without a second sanitizing pass. Like `reportDaemonError`, this one call shows
 * the line once on the daemon's stderr and leaves one error record to the installed daemon log; the
 * record is written asynchronously, and a failed write follows the existing diagnostic path. Throws
 * only when the stderr write itself throws, so the caller can catch that for its own branch.
 */
export function reportDaemonMessage(message: string): void {
  process.stderr.write(`${message}\n`);
  const writing = errorLog?.(message);
  if (writing !== undefined) void writing.catch((failure: unknown) => {
    // The line already reached the daemon's stderr once; a failed log write does not throw here.
    void failure;
  });
}
