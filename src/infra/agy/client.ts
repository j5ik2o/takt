import { mkdtempSync, writeFileSync } from 'node:fs';
import { platform } from 'node:os';
import { join } from 'node:path';
import type { AgentResponse } from '../../core/models/index.js';
import { AGENT_FAILURE_CATEGORIES } from '../../shared/types/agent-failure.js';
import {
  buildRateLimitedResponseFields,
  classifyRateLimitError,
} from '../rate-limit/detection.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { ensureCurrentTmpDirExists } from '../../shared/utils/index.js';
import { canonicalizeExistingPath, lstatIfExists } from '../../shared/utils/pathBoundary.js';
import { removePrivateDirectory } from '../../shared/utils/private-file.js';
import { firstNonEmptyString } from '../structured-cli-output.js';
import {
  AGY_HOOK_TEMP_PREFIX,
  stageDenyBypassSandboxHook,
  type StagedAgyHookDir,
} from './hooks.js';
import { guardHookBoundary } from './hook-boundary.js';
import { AgyStagingFiles } from './staging-files.js';
import {
  buildAgyInvocation,
  buildAgyStdin,
  isValidAgySessionId,
  needsDenyBypassSandboxHook,
  shouldContinueAgySession,
} from './settings.js';
import { describeDeniedActionDiagnostic } from './denial-diagnostics.js';
import { executeAgyProcess } from './process.js';
import {
  createAgyStreamAccumulator,
  toProviderUsage,
  usageFromRaw,
  type AgyStreamState,
  type UsageTotals,
} from './stream-json.js';
import type { AgyCallOptions } from './types.js';

const AGY_ERROR_DETAIL_MAX_LENGTH = 1_000;
const MAX_SOFT_DENY_RECOVERIES = 1;
const RECOVERABLE_SOFT_DENY_ACTIONS = new Set(['read_file']);
const SOFT_DENY_RECOVERY_PROMPT =
  'A read_file request outside the workspace was denied by sandbox policy. Do not access paths outside the workspace. Continue and complete the task using only files inside the workspace.';

interface AgyErrorPayload {
  readonly raw: string;
  readonly status?: string;
  readonly reason?: string;
}

function trimDetail(value: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    return '';
  }
  return normalized.length > AGY_ERROR_DETAIL_MAX_LENGTH
    ? `${normalized.slice(0, AGY_ERROR_DETAIL_MAX_LENGTH)}...`
    : normalized;
}

function findAgyError(stderr: string): AgyErrorPayload | undefined {
  for (const line of stderr.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('AGY_ERROR:')) {
      continue;
    }
    const raw = trimmed;
    const jsonText = trimmed.slice('AGY_ERROR:'.length).trim();
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      return {
        raw,
        ...(typeof parsed.status === 'string' ? { status: parsed.status } : {}),
        ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
      };
    } catch {
      return { raw };
    }
  }
  return undefined;
}

function readResultString(state: AgyStreamState, key: string): string | undefined {
  return firstNonEmptyString([state.result?.[key]]);
}

function describeDeniedActions(state: AgyStreamState): string {
  return state.deniedActions
    .map((entry) => entry.displayName === undefined
      ? entry.action ?? 'unknown'
      : `${entry.action ?? 'unknown'} (${entry.displayName})`)
    .join(', ');
}

function describeHardDenials(state: AgyStreamState): string {
  return state.hardDenials
    .map((entry) => entry.tool === undefined ? entry.message : `${entry.tool}: ${entry.message}`)
    .join(', ');
}

function extractUsageTotals(state: AgyStreamState, isResumedSession: boolean): UsageTotals {
  return state.usageSeen
    ? state.usage
    : isResumedSession
      ? {}
      : usageFromRaw(state.result?.usage);
}

function addOptionalNumber(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}

function mergeUsageTotals(a: UsageTotals, b: UsageTotals): UsageTotals {
  const inputTokens = addOptionalNumber(a.inputTokens, b.inputTokens);
  const outputTokens = addOptionalNumber(a.outputTokens, b.outputTokens);
  const totalTokens = addOptionalNumber(a.totalTokens, b.totalTokens);
  const cacheReadInputTokens = addOptionalNumber(a.cacheReadInputTokens, b.cacheReadInputTokens);
  const cacheCreationInputTokens = addOptionalNumber(
    a.cacheCreationInputTokens,
    b.cacheCreationInputTokens,
  );
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
  };
}

function buildProviderUsageFromTotals(totals: UsageTotals) {
  const snapshot = toProviderUsage(totals);
  return snapshot.usageMissing ? undefined : snapshot;
}

function emitResultEvent(
  options: AgyCallOptions,
  response: AgentResponse,
  success: boolean,
): void {
  try {
    options.onStream?.({
      type: 'result',
      data: {
        result: response.content,
        success,
        sessionId: response.sessionId ?? '',
        ...(response.error === undefined ? {} : { error: response.error }),
        ...(response.failureCategory === undefined
          ? {}
          : { failureCategory: response.failureCategory }),
      },
    });
  } catch {
    // Stream callback errors must not escape after the response is built.
  }
}

function buildErrorResponse(
  agentType: string,
  options: AgyCallOptions,
  state: AgyStreamState,
  message: string,
  extras: Partial<AgentResponse> = {},
): AgentResponse {
  const sanitized = sanitizeSensitiveText(trimDetail(message));
  const response: AgentResponse = {
    persona: agentType,
    status: 'error',
    content: sanitized,
    error: sanitized,
    timestamp: new Date(),
    ...(state.conversationId ?? options.sessionId
      ? { sessionId: state.conversationId ?? options.sessionId }
      : {}),
    ...(state.structuredOutput !== undefined ? { structuredOutput: state.structuredOutput } : {}),
    ...extras,
  };
  emitResultEvent(options, response, false);
  return response;
}

function buildDoneResponse(
  agentType: string,
  options: AgyCallOptions,
  state: AgyStreamState,
  usageTotals: UsageTotals,
): AgentResponse {
  const content = readResultString(state, 'response') ?? state.assistantText;
  const providerUsage = buildProviderUsageFromTotals(usageTotals);
  const response: AgentResponse = {
    persona: agentType,
    status: 'done',
    content,
    timestamp: new Date(),
    ...(state.conversationId ?? options.sessionId
      ? { sessionId: state.conversationId ?? options.sessionId }
      : {}),
    ...(state.structuredOutput !== undefined ? { structuredOutput: state.structuredOutput } : {}),
    ...(providerUsage !== undefined ? { providerUsage } : {}),
  };
  emitResultEvent(options, response, true);
  return response;
}

function formatAbnormalExit(exitCode: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) {
    return `agy terminated by signal ${signal}`;
  }
  return `agy exited with code ${String(exitCode)}`;
}

function classifyFailure(
  agentType: string,
  options: AgyCallOptions,
  state: AgyStreamState,
  processResult: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
    stdout: string;
    bufferOverflow: boolean;
  },
  isRecoveryAttempt = false,
): AgentResponse | undefined {
  const defaultFailureCategory = isRecoveryAttempt
    ? AGENT_FAILURE_CATEGORIES.TOOL_PERMISSION_DENIED
    : AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR;

  if (processResult.bufferOverflow) {
    return buildErrorResponse(agentType, options, state, 'agy output exceeded the 10 MiB buffer limit', {
      failureCategory: defaultFailureCategory,
    });
  }

  const agyError = findAgyError(processResult.stderr);
  if (agyError !== undefined) {
    const raw = sanitizeSensitiveText(agyError.raw);
    const rateLimitClass = classifyRateLimitError(raw);
    if (agyError.status === 'RESOURCE_EXHAUSTED' || rateLimitClass === 'Exhausted') {
      const fields = buildRateLimitedResponseFields('agy', 'error_text', raw);
      const response: AgentResponse = {
        persona: agentType,
        timestamp: new Date(),
        sessionId: state.conversationId ?? options.sessionId,
        ...fields,
      };
      emitResultEvent(options, response, false);
      return response;
    }
    return buildErrorResponse(agentType, options, state, `agy reported an error: ${raw}`, {
      failureCategory: defaultFailureCategory,
    });
  }

  const abnormalExit = processResult.exitCode !== 0 || processResult.signal !== null;

  if (state.result === undefined) {
    if (abnormalExit) {
      const detail = trimDetail(processResult.stderr) || trimDetail(processResult.stdout)
        || formatAbnormalExit(processResult.exitCode, processResult.signal);
      return buildErrorResponse(agentType, options, state, detail, {
        failureCategory: defaultFailureCategory,
      });
    }
    return buildErrorResponse(agentType, options, state, 'agy returned no result event', {
      failureCategory: defaultFailureCategory,
    });
  }

  const resultStatus = readResultString(state, 'status');
  const resultResponse = readResultString(state, 'response') ?? state.assistantText;

  if (resultStatus !== 'SUCCESS') {
    const detail = readResultString(state, 'error')
      ?? readResultString(state, 'finished_reason');
    return buildErrorResponse(
      agentType,
      options,
      state,
      `agy returned status ${resultStatus ?? 'UNKNOWN'}${detail === undefined ? '' : `: ${detail}`}`,
      {
        failureCategory: defaultFailureCategory,
        ...(resultResponse.trim().length > 0 ? { partialOutput: resultResponse } : {}),
      },
    );
  }

  if (abnormalExit) {
    const detail = trimDetail(processResult.stderr)
      || formatAbnormalExit(processResult.exitCode, processResult.signal);
    return buildErrorResponse(agentType, options, state, detail, {
      failureCategory: defaultFailureCategory,
      ...(resultResponse.trim().length > 0 ? { partialOutput: resultResponse } : {}),
    });
  }

  if (shouldContinueAgySession(options) && state.conversationId !== options.sessionId) {
    return buildErrorResponse(
      agentType,
      options,
      state,
      `agy did not continue the requested session ${options.sessionId}`,
      { failureCategory: 'session_continuation_unsupported' },
    );
  }

  if (state.deniedActions.length > 0) {
    return buildErrorResponse(
      agentType,
      options,
      state,
      describeDeniedActionDiagnostic(state.denialDiagnostic)
        ?? `agy blocked tool use: denied actions: ${describeDeniedActions(state)}`,
      {
        failureCategory: AGENT_FAILURE_CATEGORIES.TOOL_PERMISSION_DENIED,
        ...(resultResponse.trim().length > 0 ? { partialOutput: resultResponse } : {}),
      },
    );
  }

  if (isRecoveryAttempt && state.hardDenials.length > 0) {
    return buildErrorResponse(
      agentType,
      options,
      state,
      `agy blocked tool use: ${describeHardDenials(state)}`,
      {
        failureCategory: AGENT_FAILURE_CATEGORIES.TOOL_PERMISSION_DENIED,
        ...(resultResponse.trim().length > 0 ? { partialOutput: resultResponse } : {}),
      },
    );
  }

  if (resultResponse.trim().length === 0) {
    if (state.hardDenials.length > 0) {
      return buildErrorResponse(
        agentType,
        options,
        state,
        `agy blocked tool use: ${describeHardDenials(state)}`,
        { failureCategory: AGENT_FAILURE_CATEGORIES.TOOL_PERMISSION_DENIED },
      );
    }
    return buildErrorResponse(
      agentType,
      options,
      state,
      'agy returned an empty response',
      isRecoveryAttempt ? { failureCategory: AGENT_FAILURE_CATEGORIES.TOOL_PERMISSION_DENIED } : {},
    );
  }

  return undefined;
}

function isRecoverableSoftDeny(
  options: AgyCallOptions,
  state: AgyStreamState,
  processResult: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
    bufferOverflow: boolean;
    aborted: boolean;
  },
): boolean {
  if (
    processResult.bufferOverflow
    || processResult.aborted
    || processResult.exitCode !== 0
    || processResult.signal !== null
    || findAgyError(processResult.stderr) !== undefined
  ) {
    return false;
  }
  if (state.result === undefined || readResultString(state, 'status') !== 'SUCCESS') {
    return false;
  }
  if (shouldContinueAgySession(options) && state.conversationId !== options.sessionId) {
    return false;
  }
  if (options.internalAgentIsolation === 'strict-readonly') {
    return false;
  }
  if (state.conversationId === undefined || !isValidAgySessionId(state.conversationId)) {
    return false;
  }
  if (state.hardDenials.length > 0 || state.deniedActions.length === 0) {
    return false;
  }
  return state.deniedActions.every(
    (entry) =>
      entry.action !== undefined
      && RECOVERABLE_SOFT_DENY_ACTIONS.has(entry.action.trim().toLowerCase()),
  );
}

interface AgyAttemptOutcome {
  readonly state: AgyStreamState;
  readonly processResult?: Awaited<ReturnType<typeof executeAgyProcess>>;
  readonly thrownError?: unknown;
}

async function runSingleAgyAttempt(
  prompt: string,
  options: AgyCallOptions,
  tempParent: string,
  nextToolId: () => string,
): Promise<AgyAttemptOutcome> {
  const accumulator = createAgyStreamAccumulator(options.onStream, nextToolId);
  const state = accumulator.state;
  let tempDir: string | undefined;
  let staging: AgyStagingFiles | undefined;
  let needsHook = false;
  let preserveStaging = false;
  let protectedDirs = [options.cwd];

  try {
    needsHook = needsDenyBypassSandboxHook(options);
    tempDir = mkdtempSync(join(tempParent, AGY_HOOK_TEMP_PREFIX));
    if (needsHook) staging = new AgyStagingFiles(tempDir);
    const canonicalCwd = canonicalizeExistingPath(options.cwd);
    let stagedHook: StagedAgyHookDir | undefined;
    if (staging !== undefined) {
      stagedHook = stageDenyBypassSandboxHook(staging);
      if (stagedHook.hookDir <= canonicalCwd) {
        const tempVariable = platform() === 'win32' ? 'TEMP' : 'TMPDIR';
        throw new Error(
          `agy sandbox hook directory ${stagedHook.hookDir} sorts before workspace ${canonicalCwd}, `
          + 'which would override run_command cwd in agy 1.5.21; '
          + `set ${tempVariable} to a directory that sorts lexicographically after ${canonicalCwd}`,
        );
      }
    }

    const invocation = buildAgyInvocation(
      options,
      join(tempDir, 'settings.json'),
      stagedHook,
    );
    protectedDirs = [
      canonicalCwd,
      ...invocation.addDirs
        .filter((entry) => entry.sources.some((source) => source.kind !== 'staging'))
        .map((entry) => entry.path),
    ];
    let beforeSpawn: (() => void) | undefined;
    if (stagedHook !== undefined && staging !== undefined) {
      const hook = stagedHook;
      const ownedStaging = staging;
      const recheck = guardHookBoundary(canonicalCwd, invocation.addDirs, hook);
      beforeSpawn = () => {
        // A rejected recheck leaves ownership or separation from protected roots uncertain.
        preserveStaging = true;
        recheck();
        ownedStaging.assertReadyForSpawn(hook, invocation.settings !== undefined);
        preserveStaging = false;
      };
    }
    if (invocation.settings !== undefined) {
      const content = JSON.stringify(invocation.settings);
      if (staging === undefined) {
        writeFileSync(join(tempDir, 'settings.json'), content, { mode: 0o600 });
      } else {
        staging.write(join(staging.root, 'settings.json'), content, 0o600);
      }
    }

    options.onActivity?.({ kind: 'attempt_started' });
    const processResult = await executeAgyProcess(
      invocation.args,
      { ...options, cwd: canonicalCwd },
      buildAgyStdin(prompt, options.systemPrompt),
      (line) => accumulator.pushLine(line),
      beforeSpawn,
    );
    return { state, processResult };
  } catch (error) {
    return { state, thrownError: error };
  } finally {
    if (staging !== undefined && !preserveStaging) {
      staging.cleanup(protectedDirs, true);
    } else if (tempDir !== undefined && !needsHook) {
      try {
        const parentStat = lstatIfExists(tempParent);
        const stagingStat = lstatIfExists(tempDir);
        if (parentStat !== null && stagingStat !== null) {
          removePrivateDirectory(tempParent, tempDir, parentStat, stagingStat);
        }
      } catch {
        // Temp settings cleanup is best-effort; the OS owns the private temp root.
      }
    }
  }
}

export async function callAgy(
  agentType: string,
  prompt: string,
  options: AgyCallOptions,
): Promise<AgentResponse> {
  if (options.sessionId !== undefined && !isValidAgySessionId(options.sessionId)) {
    return {
      persona: agentType,
      status: 'error',
      content: 'Invalid agy session ID. Only letters, numbers, dot, underscore, colon, and hyphen are allowed.',
      error: 'Invalid agy session ID. Only letters, numbers, dot, underscore, colon, and hyphen are allowed.',
      timestamp: new Date(),
    };
  }

  options.abortSignal?.throwIfAborted();

  const tempParent = ensureCurrentTmpDirExists();
  const callStartedAt = Date.now();
  let toolCounter = 0;
  const nextToolId = (): string => `agy-tool-${++toolCounter}`;
  let currentPrompt = prompt;
  let currentOptions = options;
  let accumulatedUsage: UsageTotals = {};

  for (let recoveryCount = 0; ; recoveryCount++) {
    const attempt = await runSingleAgyAttempt(currentPrompt, currentOptions, tempParent, nextToolId);
    const { state } = attempt;

    if (attempt.thrownError !== undefined) {
      const error = attempt.thrownError;
      const message = error instanceof Error ? error.message : String(error);
      return buildErrorResponse(agentType, currentOptions, state, message, {
        ...(error instanceof Error && error.name === 'AbortError'
          ? {}
          : {
              failureCategory: recoveryCount > 0
                ? AGENT_FAILURE_CATEGORIES.TOOL_PERMISSION_DENIED
                : AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
            }),
      });
    }

    const processResult = attempt.processResult!;
    if (processResult.aborted) {
      return buildErrorResponse(agentType, currentOptions, state, 'agy execution aborted');
    }

    accumulatedUsage = mergeUsageTotals(
      accumulatedUsage,
      extractUsageTotals(state, shouldContinueAgySession(currentOptions)),
    );

    if (
      recoveryCount < MAX_SOFT_DENY_RECOVERIES
      && isRecoverableSoftDeny(currentOptions, state, {
        exitCode: processResult.code,
        signal: processResult.signal,
        stderr: processResult.stderr,
        bufferOverflow: processResult.bufferOverflow,
        aborted: processResult.aborted,
      })
    ) {
      if (options.abortSignal?.aborted) {
        return buildErrorResponse(agentType, currentOptions, state, 'agy execution aborted');
      }

      let remainingTimeoutMs: number | undefined;
      if (options.printTimeoutMs !== undefined) {
        remainingTimeoutMs = options.printTimeoutMs - (Date.now() - callStartedAt);
      }

      if (remainingTimeoutMs === undefined || remainingTimeoutMs > 0) {
        currentPrompt = SOFT_DENY_RECOVERY_PROMPT;
        currentOptions = {
          ...options,
          sessionId: state.conversationId,
          systemPrompt: undefined,
          ...(remainingTimeoutMs !== undefined ? { printTimeoutMs: remainingTimeoutMs } : {}),
        };
        continue;
      }
    }

    const failure = classifyFailure(
      agentType,
      currentOptions,
      state,
      {
        exitCode: processResult.code,
        signal: processResult.signal,
        stderr: processResult.stderr,
        stdout: processResult.stdout,
        bufferOverflow: processResult.bufferOverflow,
      },
      recoveryCount > 0,
    );
    if (failure !== undefined) {
      return failure;
    }

    return buildDoneResponse(agentType, currentOptions, state, accumulatedUsage);
  }
}

export class AgyClient {
  call(agentType: string, prompt: string, options: AgyCallOptions): Promise<AgentResponse> {
    return callAgy(agentType, prompt, options);
  }
}

const defaultClient = new AgyClient();

export function callAgyDefault(
  agentType: string,
  prompt: string,
  options: AgyCallOptions,
): Promise<AgentResponse> {
  return defaultClient.call(agentType, prompt, options);
}
