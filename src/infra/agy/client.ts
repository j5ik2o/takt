import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentResponse } from '../../core/models/index.js';
import {
  buildRateLimitedResponseFields,
  classifyRateLimitError,
} from '../rate-limit/detection.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { ensureCurrentTmpDirExists } from '../../shared/utils/index.js';
import { lstatIfExists } from '../../shared/utils/pathBoundary.js';
import { removePrivateDirectory } from '../../shared/utils/private-file.js';
import { firstNonEmptyString } from '../structured-cli-output.js';
import {
  buildAgyInvocation,
  buildAgyStdin,
  isValidAgySessionId,
  shouldContinueAgySession,
} from './settings.js';
import { executeAgyProcess } from './process.js';
import {
  createAgyStreamAccumulator,
  toProviderUsage,
  usageFromRaw,
  type AgyStreamState,
} from './stream-json.js';
import type { AgyCallOptions } from './types.js';

const AGY_ERROR_DETAIL_MAX_LENGTH = 1_000;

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

function buildProviderUsage(state: AgyStreamState, isResumedSession: boolean) {
  const totals = state.usageSeen
    ? state.usage
    : isResumedSession
      ? {}
      : usageFromRaw(state.result?.usage);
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
): AgentResponse {
  const content = readResultString(state, 'response') ?? state.assistantText;
  const providerUsage = buildProviderUsage(state, shouldContinueAgySession(options));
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
): AgentResponse | undefined {
  if (processResult.bufferOverflow) {
    return buildErrorResponse(agentType, options, state, 'agy output exceeded the 10 MiB buffer limit', {
      failureCategory: 'provider_error',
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
      failureCategory: 'provider_error',
    });
  }

  const abnormalExit = processResult.exitCode !== 0 || processResult.signal !== null;

  if (state.result === undefined) {
    if (abnormalExit) {
      const detail = trimDetail(processResult.stderr) || trimDetail(processResult.stdout)
        || formatAbnormalExit(processResult.exitCode, processResult.signal);
      return buildErrorResponse(agentType, options, state, detail, {
        failureCategory: 'provider_error',
      });
    }
    return buildErrorResponse(agentType, options, state, 'agy returned no result event', {
      failureCategory: 'provider_error',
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
        failureCategory: 'provider_error',
        ...(resultResponse.trim().length > 0 ? { partialOutput: resultResponse } : {}),
      },
    );
  }

  if (abnormalExit) {
    const detail = trimDetail(processResult.stderr)
      || formatAbnormalExit(processResult.exitCode, processResult.signal);
    return buildErrorResponse(agentType, options, state, detail, {
      failureCategory: 'provider_error',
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

  if (resultResponse.trim().length === 0) {
    if (state.deniedActions.length > 0) {
      return buildErrorResponse(
        agentType,
        options,
        state,
        `agy blocked tool use: denied actions: ${describeDeniedActions(state)}`,
      );
    }
    if (state.hardDenials.length > 0) {
      return buildErrorResponse(
        agentType,
        options,
        state,
        `agy blocked tool use: ${describeHardDenials(state)}`,
      );
    }
    return buildErrorResponse(agentType, options, state, 'agy returned an empty response');
  }

  return undefined;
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

  const accumulator = createAgyStreamAccumulator(options.onStream);
  const state = accumulator.state;
  const tempParent = ensureCurrentTmpDirExists();
  let tempDir: string | undefined;
  let settingsPath: string | undefined;
  let processResult: Awaited<ReturnType<typeof executeAgyProcess>>;

  try {
    tempDir = mkdtempSync(join(tempParent, 'takt-agy-'));
    const invocation = buildAgyInvocation(options, join(tempDir, 'settings.json'));
    if (invocation.settings !== undefined) {
      settingsPath = join(tempDir, 'settings.json');
      writeFileSync(settingsPath, JSON.stringify(invocation.settings), { mode: 0o600 });
    }

    options.onActivity?.({ kind: 'attempt_started' });
    processResult = await executeAgyProcess(
      invocation.args,
      options,
      buildAgyStdin(prompt, options.systemPrompt),
      (line) => accumulator.pushLine(line),
      invocation.sandboxEnabled,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return buildErrorResponse(agentType, options, state, message, {
      ...(error instanceof Error && error.name === 'AbortError' ? {} : { failureCategory: 'provider_error' }),
    });
  } finally {
    if (tempDir !== undefined) {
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

  if (processResult.aborted) {
    const response = buildErrorResponse(agentType, options, state, 'agy execution aborted');
    return response;
  }

  const failure = classifyFailure(agentType, options, state, {
    exitCode: processResult.code,
    signal: processResult.signal,
    stderr: processResult.stderr,
    stdout: processResult.stdout,
    bufferOverflow: processResult.bufferOverflow,
  });
  if (failure !== undefined) {
    return failure;
  }

  return buildDoneResponse(agentType, options, state);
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
