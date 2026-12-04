import { accessSync, constants, existsSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { AgyStagingFiles } from './staging-files.js';

export const AGY_DENY_BYPASS_SANDBOX_HOOK_NAME = 'takt-deny-bypass-sandbox';
export const AGY_DENY_BYPASS_SANDBOX_REASON =
  'takt sandbox policy: BypassSandbox is forbidden when sandbox is enabled';
export const AGY_HOOK_TEMP_PREFIX = 'zzz-takt-agy-';

const HOOK_TIMEOUT_SECONDS = 10;
const HOOK_SCRIPT_FILENAME = 'deny-bypass-sandbox.mjs';

export const DENY_BYPASS_SANDBOX_HOOK_SCRIPT = `import { readFileSync, writeSync } from 'node:fs';

function denyAndExit(reason) {
  try {
    writeSync(1, \`\${JSON.stringify({ decision: 'deny', reason })}\\n\`);
  } catch {
    process.exit(1);
  }
  process.exit(0);
}

process.on('uncaughtException', () => {
  denyAndExit('takt sandbox policy: internal hook error');
});
process.on('unhandledRejection', () => {
  denyAndExit('takt sandbox policy: internal hook error');
});

try {
  const raw = readFileSync(0, 'utf8');
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    denyAndExit('takt sandbox policy: invalid PreToolUse payload');
  }
  const args = payload.toolCall?.args;
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    for (const [key, value] of Object.entries(args)) {
      if (key.toLowerCase() === 'bypasssandbox' && value !== false) {
        denyAndExit(${JSON.stringify(AGY_DENY_BYPASS_SANDBOX_REASON)});
      }
    }
  }
} catch {
  denyAndExit('takt sandbox policy: failed to evaluate PreToolUse payload');
}
`;

const STAGED_HOOK = Symbol('staged Agy hook');

export interface StagedAgyHookDir {
  readonly [STAGED_HOOK]: true;
  readonly hookDir: string;
  readonly identity: BigIntStats;
  readonly scriptPath: string;
  readonly hooksJsonPath: string;
  readonly prepareCleanup: () => void;
}

/** Quote an argv token safely for `sh -c` (POSIX) or `cmd /c` (Windows). */
export function quoteHookShellArg(
  arg: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    return `"${arg.replaceAll('"', '""')}"`;
  }
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** Build `.agents/hooks.json` with `matcher: "*"` and `timeout: 10`. */
export function buildDenyBypassSandboxHooksJson(
  nodeExecPath: string,
  scriptPath: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
  const command = `${quoteHookShellArg(nodeExecPath, platform)} ${quoteHookShellArg(scriptPath, platform)}`;
  return {
    [AGY_DENY_BYPASS_SANDBOX_HOOK_NAME]: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command,
              timeout: HOOK_TIMEOUT_SECONDS,
            },
          ],
        },
      ],
    },
  };
}

function assertNodeExecutable(
  nodeExecPath: string,
  platform: NodeJS.Platform,
): void {
  if (platform === 'win32') {
    if (!existsSync(nodeExecPath)) {
      throw new Error(`agy sandbox hook node binary is not executable: ${nodeExecPath}`);
    }
    return;
  }
  try {
    accessSync(nodeExecPath, constants.X_OK);
  } catch (error) {
    throw new Error(`agy sandbox hook node binary is not executable: ${nodeExecPath}`, {
      cause: error,
    });
  }
}

/**
 * Verify `nodeExecPath` is executable (fail-closed throw if not), then stage
 * `<tempDir>/hook/.agents/hooks.json` and `<tempDir>/hook/deny-bypass-sandbox.mjs`
 * inside the same `write_file`-denied `hookDir` with `0o500`/`0o400` on POSIX.
 */
export function stageDenyBypassSandboxHook(
  tempDir: string | AgyStagingFiles,
  nodeExecPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): StagedAgyHookDir {
  assertNodeExecutable(nodeExecPath, platform);

  const staging = typeof tempDir === 'string' ? new AgyStagingFiles(tempDir) : tempDir;
  try {
    const { path: hookDir, identity } = staging.mkdir(staging.root, 'hook');
    const { path: agentsDir } = staging.mkdir(hookDir, '.agents');
    const scriptPath = join(hookDir, HOOK_SCRIPT_FILENAME);
    const hooksJsonPath = join(agentsDir, 'hooks.json');
    staging.write(scriptPath, DENY_BYPASS_SANDBOX_HOOK_SCRIPT, 0o500);
    const hooksJson = buildDenyBypassSandboxHooksJson(nodeExecPath, scriptPath, platform);
    staging.write(hooksJsonPath, JSON.stringify(hooksJson), 0o400);

    if (platform !== 'win32') {
      staging.chmod(scriptPath, 0o500);
      staging.chmod(hooksJsonPath, 0o400);
      staging.chmod(agentsDir, 0o500);
      staging.chmod(hookDir, 0o500);
    }

    return {
      [STAGED_HOOK]: true,
      hookDir,
      identity,
      scriptPath,
      hooksJsonPath,
      prepareCleanup: (): void => {
        if (platform === 'win32') return;
        for (const dir of [hookDir, agentsDir]) {
          try {
            staging.chmod(dir, 0o700);
          } catch {
            // Best-effort permission restoration for the owned hook directories.
          }
        }
      },
    };
  } catch (error) {
    if (typeof tempDir === 'string') staging.cleanup([], false);
    throw error;
  }
}
