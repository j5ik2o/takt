import { dirname } from 'node:path';
import { canonicalizeExistingPath, lstatIfExists } from '../../shared/utils/pathBoundary.js';
import type { StagedAgyHookDir } from './hooks.js';
import type { AgyCallOptions } from './types.js';

const AGY_SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const AGY_DEFAULT_PRINT_TIMEOUT = '0s';
const UNSANDBOXED_PERMISSION_RULE_PATTERN = /^\s*unsandboxed\s*\(/i;

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
]);

export function isUnsandboxedPermissionRule(rule: string): boolean {
  return UNSANDBOXED_PERMISSION_RULE_PATTERN.test(rule);
}

export function needsDenyBypassSandboxHook(options: AgyCallOptions): boolean {
  const isStrictReadonly = options.internalAgentIsolation === 'strict-readonly';
  if (isStrictReadonly) {
    return false;
  }
  const isFull = options.bypassPermissions === true || options.permissionMode === 'full';
  const isEdit = !isFull && options.permissionMode === 'edit';
  if (!isFull && !isEdit) {
    return false;
  }
  const hasUserUnsandboxedDeny = (options.denyRules ?? []).some(isUnsandboxedPermissionRule);
  if (isFull) {
    return options.sandbox === true || hasUserUnsandboxedDeny;
  }
  return options.sandbox !== false || hasUserUnsandboxedDeny;
}

export function isValidAgySessionId(sessionId: string): boolean {
  return AGY_SESSION_ID_PATTERN.test(sessionId);
}

export function shouldContinueAgySession(options: AgyCallOptions): boolean {
  return options.sessionId !== undefined && options.internalAgentIsolation !== 'strict-readonly';
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

interface ReadonlyAddDirs {
  readonly dirs: ReadonlyMap<string, readonly AgyAddDirSource[]>;
  readonly writeDenyRules: string[];
}

function collectReadonlyAddDirs(options: AgyCallOptions): ReadonlyAddDirs {
  const dirs = new Map<string, AgyAddDirSource[]>();
  const add = (dir: string, source: AgyAddDirSource): void => {
    const canonical = canonicalizeExistingPath(dir);
    const sources = dirs.get(canonical) ?? [];
    sources.push(source);
    dirs.set(canonical, sources);
  };

  for (const attachment of options.imageAttachments ?? []) {
    add(dirname(attachment.path), { kind: 'image' });
  }
  for (const filePath of options.readonlyFileReadPaths ?? []) {
    add(dirname(filePath), { kind: 'readonly' });
  }

  return {
    dirs,
    writeDenyRules: [...dirs.keys()].flatMap((dir) => [
      `write_file(${dir})`,
      `edit_file(${dir})`,
    ]),
  };
}

function collectExplicitAddDirs(options: AgyCallOptions): string[] {
  const dirs: string[] = [];
  for (const dir of options.addDirs ?? []) {
    const canonical = canonicalizeExistingPath(dir);
    if (lstatIfExists(canonical)?.isDirectory() !== true) {
      continue;
    }
    dirs.push(canonical);
  }
  return dirs;
}

function buildPermissionSettings(
  options: AgyCallOptions,
  readonlyAddDirs: ReadonlyAddDirs,
  canonicalHookDir: string | undefined,
): Record<string, unknown> | undefined {
  const isStrictReadonly = options.internalAgentIsolation === 'strict-readonly';
  const isFull = !isStrictReadonly
    && (options.bypassPermissions === true || options.permissionMode === 'full');
  const isEdit = !isFull && !isStrictReadonly && options.permissionMode === 'edit';
  const filteredUserDeny = (options.denyRules ?? []).filter(
    (rule) => !isUnsandboxedPermissionRule(rule),
  );
  const hookWriteDeny = canonicalHookDir !== undefined
    ? [`write_file(${canonicalHookDir})`]
    : [];

  if (isFull) {
    const fullDeny = dedupe([...filteredUserDeny, ...hookWriteDeny]);
    if (fullDeny.length === 0) {
      return undefined;
    }
    return { permissions: { deny: fullDeny } };
  }

  if (isEdit) {
    const realWorkspace = canonicalizeExistingPath(options.cwd);
    const sandboxEnabled = options.sandbox !== false;

    if (sandboxEnabled) {
      const sandboxDeny = dedupe([
        'mcp(*)',
        ...readonlyAddDirs.writeDenyRules,
        ...filteredUserDeny,
        ...hookWriteDeny,
      ]);
      return {
        toolPermission: 'proceed-in-sandbox',
        enableTerminalSandbox: true,
        allowNonWorkspaceAccess: false,
        permissions: {
          allow: [`write_file(${realWorkspace})`],
          deny: sandboxDeny,
        },
      };
    }

    const unsandboxedDeny = dedupe([
      'mcp(*)',
      ...readonlyAddDirs.writeDenyRules,
      ...filteredUserDeny,
      ...hookWriteDeny,
    ]);

    if (options.allowUnsandboxedCommands === true) {
      return {
        toolPermission: 'request-review',
        enableTerminalSandbox: false,
        allowNonWorkspaceAccess: false,
        permissions: {
          allow: [`write_file(${realWorkspace})`, 'command(*)'],
          deny: unsandboxedDeny,
        },
      };
    }

    return {
      toolPermission: 'request-review',
      enableTerminalSandbox: false,
      allowNonWorkspaceAccess: false,
      permissions: {
        allow: [`write_file(${realWorkspace})`],
        ask: ['command(*)'],
        deny: unsandboxedDeny,
      },
    };
  }

  const deny = dedupe([
    'write_file(*)',
    'edit_file(*)',
    'command(*)',
    'mcp(*)',
    ...(isStrictReadonly ? ['read_url(*)', 'execute_url(*)'] : []),
    ...readonlyAddDirs.writeDenyRules,
    ...filteredUserDeny,
  ]);

  return {
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: { deny },
  };
}

export interface AgyInvocationPlan {
  readonly args: string[];
  readonly addDirs: readonly AgyAddDir[];
  readonly settings: Record<string, unknown> | undefined;
  readonly sandboxEnabled: boolean;
  readonly denyBypassSandboxHook: boolean;
}

type AgyAddDirSource =
  | { readonly kind: 'explicit' | 'image' | 'readonly' }
  | { readonly kind: 'staging'; readonly hook: StagedAgyHookDir };

export interface AgyAddDir {
  readonly path: string;
  readonly sources: readonly AgyAddDirSource[];
}

/**
 * Build the headless NDJSON invocation. Prompts never travel through argv; only
 * policy flags and the temporary `--settings` path do.
 */
export function buildAgyInvocation(
  options: AgyCallOptions,
  settingsPath: string | undefined,
  stagedHook?: StagedAgyHookDir,
): AgyInvocationPlan {
  const readonlyAddDirs = collectReadonlyAddDirs(options);
  const denyBypassSandboxHook = needsDenyBypassSandboxHook(options);
  const canonicalHookDir = denyBypassSandboxHook && stagedHook !== undefined
    ? canonicalizeExistingPath(stagedHook.hookDir)
    : undefined;
  const settings = buildPermissionSettings(options, readonlyAddDirs, canonicalHookDir);
  const args: string[] = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--print-timeout',
    options.printTimeoutMs === undefined
      ? AGY_DEFAULT_PRINT_TIMEOUT
      : `${options.printTimeoutMs}ms`,
  ];

  if (options.model !== undefined) {
    args.push('--model', options.model);
  }
  if (options.effort !== undefined) {
    args.push('--effort', options.effort);
  }
  if (options.agent !== undefined) {
    args.push('--agent', options.agent);
  }
  if (shouldContinueAgySession(options) && options.sessionId !== undefined) {
    args.push('--conversation', options.sessionId);
  }
  if (options.outputSchema !== undefined) {
    args.push('--json-schema', JSON.stringify(options.outputSchema));
  }

  const dirsByPath = new Map<string, AgyAddDirSource[]>();
  const addDir = (path: string, sources: readonly AgyAddDirSource[]): void => {
    const existing = dirsByPath.get(path) ?? [];
    for (const source of sources) existing.push(source);
    dirsByPath.set(path, existing);
  };
  for (const path of collectExplicitAddDirs(options)) {
    addDir(path, [{ kind: 'explicit' }]);
  }
  for (const [path, sources] of readonlyAddDirs.dirs) {
    addDir(path, sources);
  }
  if (canonicalHookDir !== undefined && stagedHook !== undefined) {
    addDir(canonicalHookDir, [{ kind: 'staging', hook: stagedHook }]);
  }
  const addDirs = [...dirsByPath].map(([path, sources]) => ({ path, sources }));
  for (const entry of addDirs) {
    args.push('--add-dir', entry.path);
  }

  const isStrictReadonly = options.internalAgentIsolation === 'strict-readonly';
  const isFull = !isStrictReadonly
    && (options.bypassPermissions === true || options.permissionMode === 'full');
  const sandboxEnabled = isFull
    ? options.sandbox === true
    : !isStrictReadonly && options.permissionMode === 'edit' && options.sandbox !== false;

  if (isFull) {
    args.push('--dangerously-skip-permissions');
  }
  if (sandboxEnabled) {
    args.push('--sandbox');
  }
  if (settings !== undefined && settingsPath !== undefined) {
    args.push('--settings', settingsPath);
  }

  return { args, addDirs, settings, sandboxEnabled, denyBypassSandboxHook };
}

export function buildAgyStdin(prompt: string, systemPrompt?: string): string {
  const content = systemPrompt && systemPrompt.trim().length > 0
    ? `${systemPrompt}\n\n${prompt}`
    : prompt;
  return `${JSON.stringify({ event: 'user', message: { content } })}\n`;
}

export function isAgyWriteToolName(toolName: string | undefined): boolean {
  return toolName !== undefined && WRITE_TOOL_NAMES.has(toolName);
}
