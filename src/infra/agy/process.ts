import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createLogger, crossSpawn, getErrorMessage } from '../../shared/utils/index.js';
import { pickNestedObservabilityEnv } from '../../shared/telemetry/index.js';
import type { AgyCallOptions } from './types.js';

const log = createLogger('agy-process');

const AGY_COMMAND = 'agy';
const AGY_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const AGY_FORCE_KILL_DELAY_MS = 1_000;
const DARWIN_STANDARD_BIN_DIR = '/bin';
const DARWIN_STANDARD_SHELL_LIST = ['/bin/zsh', '/bin/sh', '/bin/bash'] as const;
const DARWIN_STANDARD_SHELLS = new Set<string>(DARWIN_STANDARD_SHELL_LIST);

const AGY_ENV_ALLOWLIST = [
  'ALL_PROXY',
  'APPDATA',
  'CI',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'LANG',
  'LC_ALL',
  'LOCALAPPDATA',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'PATH',
  'Path',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SystemRoot',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'all_proxy',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

export interface AgyProcessResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly bufferOverflow: boolean;
  readonly aborted: boolean;
}

export function normalizeDarwinSandboxEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  pathExists: (path: string) => boolean = existsSync,
): void {
  if (platform !== 'darwin') {
    return;
  }
  const fallbackShell = DARWIN_STANDARD_SHELL_LIST.find((shellPath) => pathExists(shellPath));
  if (fallbackShell === undefined) {
    log.debug('no standard darwin shell found; skipping SHELL/PATH normalization');
    return;
  }

  const rawPath = env.PATH ?? '';
  const filtered = rawPath
    .split(':')
    .filter((entry) => entry.length > 0 && entry !== DARWIN_STANDARD_BIN_DIR && entry !== `${DARWIN_STANDARD_BIN_DIR}/`);
  env.PATH = filtered.length > 0
    ? `${DARWIN_STANDARD_BIN_DIR}:${filtered.join(':')}`
    : DARWIN_STANDARD_BIN_DIR;

  if (env.SHELL === undefined || !DARWIN_STANDARD_SHELLS.has(env.SHELL) || !pathExists(env.SHELL)) {
    env.SHELL = fallbackShell;
  }
}

export function buildAgyEnv(
  childProcessEnv: Readonly<Record<string, string>> | undefined,
  platform: NodeJS.Platform = process.platform,
  pathExists: (path: string) => boolean = existsSync,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of AGY_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  Object.assign(env, pickNestedObservabilityEnv(childProcessEnv));
  normalizeDarwinSandboxEnv(env, platform, pathExists);
  return env;
}

function createAbortError(): Error {
  const error = new Error('agy execution aborted');
  error.name = 'AbortError';
  return error;
}

export function executeAgyProcess(
  args: readonly string[],
  options: AgyCallOptions,
  stdinInput: string,
  onStdoutLine: (line: string) => void,
  beforeSpawn?: () => void,
): Promise<AgyProcessResult> {
  return new Promise<AgyProcessResult>((resolve, reject) => {
    if (options.abortSignal?.aborted) {
      reject(createAbortError());
      return;
    }

    let child: ChildProcess;
    try {
      const command = options.agyCliPath ?? AGY_COMMAND;
      const spawnOptions: SpawnOptions = {
        cwd: options.cwd,
        env: buildAgyEnv(options.childProcessEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
      };
      beforeSpawn?.();
      child = crossSpawn(command, args, spawnOptions);
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let bufferOverflow = false;
    let settled = false;
    let closed = false;
    let spawned = typeof child.pid === 'number';
    let terminating = false;
    let forceKillAttempted = false;
    let hasKillError = false;
    let killError: unknown;
    let hasStreamCallbackError = false;
    let streamCallbackError: unknown;
    let stdinFinished = child.stdin === undefined || child.stdin === null;
    let stdoutLineBuffer = '';
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    const clearForceKillTimer = (): void => {
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
    };

    const cleanup = (): void => {
      clearForceKillTimer();
      options.abortSignal?.removeEventListener('abort', abortHandler);
    };

    const terminate = (): void => {
      if (closed) return;
      terminating = true;
      try {
        child.kill('SIGTERM');
      } catch (error) {
        hasKillError = true;
        killError = error;
        log.debug('agy SIGTERM failed', { error: getErrorMessage(error) });
      }
      if (forceKillTimer === undefined) {
        forceKillTimer = setTimeout(() => {
          forceKillTimer = undefined;
          if (closed || settled) return;
          forceKillAttempted = true;
          try {
            child.kill('SIGKILL');
          } catch (error) {
            log.debug('agy SIGKILL failed', { error: getErrorMessage(error) });
            settled = true;
            cleanup();
            reject(new Error(`Failed to terminate agy process: ${getErrorMessage(error)}`));
          }
        }, AGY_FORCE_KILL_DELAY_MS);
        forceKillTimer.unref?.();
      }
    };

    const abortHandler = (): void => {
      terminate();
    };

    const invokeOnStdoutLine = (line: string): void => {
      if (hasStreamCallbackError) {
        return;
      }
      try {
        onStdoutLine(line);
      } catch (error) {
        hasStreamCallbackError = true;
        streamCallbackError = error;
        terminate();
      }
    };

    const appendStdoutText = (text: string): void => {
      stdout += text;
      stdoutLineBuffer += text;
      while (true) {
        const newlineIndex = stdoutLineBuffer.indexOf('\n');
        if (newlineIndex < 0) break;
        const line = stdoutLineBuffer.slice(0, newlineIndex).replace(/\r$/u, '');
        stdoutLineBuffer = stdoutLineBuffer.slice(newlineIndex + 1);
        invokeOnStdoutLine(line);
      }
    };

    const flushDecoders = (): void => {
      if (bufferOverflow) {
        return;
      }
      const remainingStdout = stdoutDecoder.end();
      if (remainingStdout.length > 0) {
        appendStdoutText(remainingStdout);
      }
      const remainingStderr = stderrDecoder.end();
      if (remainingStderr.length > 0) {
        stderr += remainingStderr;
      }
    };

    const flushStdoutLine = (): void => {
      if (stdoutLineBuffer.length > 0) {
        const line = stdoutLineBuffer.replace(/\r$/u, '');
        stdoutLineBuffer = '';
        invokeOnStdoutLine(line);
      }
    };

    const handleStdoutChunk = (chunk: Buffer | string): void => {
      if (bufferOverflow) return;
      const chunkBytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      stdoutBytes += chunkBytes;
      if (stdoutBytes > AGY_MAX_BUFFER_BYTES) {
        bufferOverflow = true;
        terminate();
        return;
      }
      const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
      if (text.length > 0) {
        appendStdoutText(text);
      }
    };

    const handleStderrChunk = (chunk: Buffer | string): void => {
      if (bufferOverflow) return;
      const chunkBytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      stderrBytes += chunkBytes;
      if (stderrBytes > AGY_MAX_BUFFER_BYTES) {
        bufferOverflow = true;
        terminate();
        return;
      }
      const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      if (text.length > 0) {
        stderr += text;
      }
    };

    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    const maybeResolve = (): void => {
      if (!closed || !stdinFinished || settled) return;
      settled = true;
      cleanup();
      flushDecoders();
      flushStdoutLine();
      if (hasStreamCallbackError) {
        reject(streamCallbackError);
        return;
      }
      if (hasKillError && !options.abortSignal?.aborted && !bufferOverflow) {
        reject(killError);
        return;
      }
      resolve({
        code: exitCode,
        signal: exitSignal,
        stdout,
        stderr,
        bufferOverflow,
        aborted: options.abortSignal?.aborted === true,
      });
    };

    child.once('spawn', () => {
      spawned = true;
    });

    child.stdin?.once('finish', () => {
      stdinFinished = true;
      maybeResolve();
    });
    child.stdin?.once('error', () => {
      stdinFinished = true;
      maybeResolve();
    });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      handleStdoutChunk(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      handleStderrChunk(chunk);
    });

    child.on('error', (error: unknown) => {
      if (settled) return;
      if (!spawned && !terminating) {
        settled = true;
        cleanup();
        reject(error);
        return;
      }
      hasKillError = true;
      killError = error;
      log.debug('agy child error while running', { error: getErrorMessage(error) });
      if (forceKillAttempted && !closed) {
        settled = true;
        cleanup();
        reject(new Error(`Failed to terminate agy process: ${getErrorMessage(error)}`));
      }
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      closed = true;
      exitCode = code;
      exitSignal = signal;
      maybeResolve();
    });

    if (options.abortSignal) {
      options.abortSignal.addEventListener('abort', abortHandler, { once: true });
    }

    try {
      child.stdin?.write(stdinInput);
      child.stdin?.end();
    } catch (error) {
      log.debug('agy stdin write failed', { error: getErrorMessage(error) });
    }
  });
}
