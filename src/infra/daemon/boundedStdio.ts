import { fstat } from 'node:fs';
import { promisify } from 'node:util';

export const DAEMON_STARTUP_LOG_MAX_BYTES = 1_048_576;
const MARKER = '\n[takt daemon] startup log reached its limit; further output dropped\n';

/**
 * Caps the startup log that a background daemon's fd 1 and fd 2 both point at (#220).
 * Every JS write goes through `process.stdout` / `process.stderr`, including `console` and
 * the output Node forwards from worker threads, so wrapping those two streams covers it.
 */
export async function limitDaemonStdio(maxBytes: number): Promise<void> {
  const markerBytes = Buffer.byteLength(MARKER);
  let written = (await promisify(fstat)(1)).size;
  let capped = written + markerBytes > maxBytes;
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
      const encoding = typeof rest[0] === 'string' ? rest[0] as BufferEncoding : undefined;
      const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk.byteLength;
      if (!capped && written + bytes + markerBytes <= maxBytes) {
        written += bytes;
        return Reflect.apply(write, stream, [chunk, ...rest]) as boolean;
      }
      if (!capped) {
        capped = true;
        Reflect.apply(write, stream, [MARKER]);
      }
      const done = rest.find((value) => typeof value === 'function') as (() => void) | undefined;
      if (done !== undefined) process.nextTick(done);
      return true;
    }) as typeof stream.write;
  }
}
