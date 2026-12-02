import { accessSync, chmodSync, constants, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalizeExistingPath } from '../../shared/utils/pathBoundary.js';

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

export interface StagedAgyHookDir {
  readonly hookDir: string;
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
  tempDir: string,
  nodeExecPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): StagedAgyHookDir {
  assertNodeExecutable(nodeExecPath, platform);

  const rawHookDir = join(tempDir, 'hook');
  const agentsDir = join(rawHookDir, '.agents');
  mkdirSync(agentsDir, { recursive: true, mode: 0o700 });

  const hookDir = canonicalizeExistingPath(rawHookDir);
  const canonicalAgentsDir = join(hookDir, '.agents');
  const scriptPath = join(hookDir, HOOK_SCRIPT_FILENAME);
  const hooksJsonPath = join(canonicalAgentsDir, 'hooks.json');

  writeFileSync(scriptPath, DENY_BYPASS_SANDBOX_HOOK_SCRIPT, { mode: 0o500 });
  const hooksJson = buildDenyBypassSandboxHooksJson(nodeExecPath, scriptPath, platform);
  writeFileSync(hooksJsonPath, JSON.stringify(hooksJson), { mode: 0o400 });

  if (platform !== 'win32') {
    chmodSync(scriptPath, 0o500);
    chmodSync(hooksJsonPath, 0o400);
    chmodSync(canonicalAgentsDir, 0o500);
    chmodSync(hookDir, 0o500);
  }

  return {
    hookDir,
    scriptPath,
    hooksJsonPath,
    prepareCleanup: (): void => {
      if (platform === 'win32') {
        return;
      }
      for (const dir of [hookDir, canonicalAgentsDir]) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          // Best-effort permission restoration before temp directory removal.
        }
      }
    },
  };
}
