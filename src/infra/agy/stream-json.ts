import type { ProviderUsageSnapshot } from '../../core/models/index.js';
import type { StreamEvent } from '../../shared/types/provider.js';
import { extractStructuredText, firstNonEmptyString, toRecord } from '../structured-cli-output.js';
import {
  readDeniedActionDiagnostic, readLatestToolStep, type DeniedActionDiagnostic, type LatestToolStep,
} from './denial-diagnostics.js';
import { isAgyWriteToolName } from './settings.js';

const AGY_TOOL_ERROR_DENY_PATTERNS = [
  /matches user-configured deny rule/i,
  /permission denied for/i,
  /tool call denied by pre-tool hook/i,
  /JSON hook "jsonhook__takt-deny-bypass-sandbox/i,
];

export interface AgyDeniedAction {
  readonly action?: string;
  readonly displayName?: string;
}

export interface AgyHardDenial {
  readonly tool?: string;
  readonly message: string;
}

export interface UsageTotals {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export interface AgyStreamState {
  conversationId?: string;
  model?: string;
  result?: Record<string, unknown>;
  structuredOutput?: Record<string, unknown>;
  deniedActions: AgyDeniedAction[];
  denialDiagnostic: DeniedActionDiagnostic;
  hardDenials: AgyHardDenial[];
  assistantText: string;
  events: StreamEvent[];
  usageSeen: boolean;
  usage: UsageTotals;
}

export interface AgyStreamAccumulator {
  readonly state: AgyStreamState;
  pushLine(line: string): void;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function addUsage(totals: UsageTotals, value: unknown): boolean {
  const usage = toRecord(value);
  if (usage === undefined) {
    return false;
  }
  const input = toNumber(usage.input_tokens);
  const output = toNumber(usage.output_tokens);
  const total = toNumber(usage.total_tokens);
  const cacheRead = toNumber(usage.cache_read_tokens);
  if (input === undefined && output === undefined && total === undefined
    && cacheRead === undefined) {
    return false;
  }
  totals.inputTokens = (totals.inputTokens ?? 0) + (input ?? 0);
  totals.outputTokens = (totals.outputTokens ?? 0) + (output ?? 0);
  totals.totalTokens = (totals.totalTokens ?? 0) + (total ?? 0);
  totals.cacheReadInputTokens = (totals.cacheReadInputTokens ?? 0) + (cacheRead ?? 0);
  return true;
}

function normalizeToolName(toolName: string): string {
  return toolName === 'run_command' || toolName === 'bash' || toolName === 'shell'
    ? 'Bash'
    : toolName;
}

function readToolErrorMessage(error: unknown): string | undefined {
  if (typeof error === 'string') {
    return firstNonEmptyString([error]);
  }
  const record = toRecord(error);
  return firstNonEmptyString([record?.message, record?.error, record?.reason]);
}

function isHardDenialMessage(message: string): boolean {
  return AGY_TOOL_ERROR_DENY_PATTERNS.some((pattern) => pattern.test(message));
}

function readDeniedActions(value: unknown): AgyDeniedAction[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const actions: AgyDeniedAction[] = [];
  for (const entry of value) {
    const record = toRecord(entry);
    if (record === undefined) continue;
    const action = firstNonEmptyString([record.action]);
    const displayName = firstNonEmptyString([record.display_name, record.displayName]);
    if (action === undefined && displayName === undefined) continue;
    actions.push({
      ...(action !== undefined ? { action } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
    });
  }
  return actions;
}

export function toProviderUsage(totals: UsageTotals): ProviderUsageSnapshot {
  const hasUsage = totals.inputTokens !== undefined
    || totals.outputTokens !== undefined
    || totals.totalTokens !== undefined
    || totals.cacheReadInputTokens !== undefined
    || totals.cacheCreationInputTokens !== undefined;
  return {
    ...(totals.inputTokens !== undefined ? { inputTokens: totals.inputTokens } : {}),
    ...(totals.outputTokens !== undefined ? { outputTokens: totals.outputTokens } : {}),
    ...(totals.totalTokens !== undefined ? { totalTokens: totals.totalTokens } : {}),
    ...(totals.cacheReadInputTokens !== undefined
      ? { cacheReadInputTokens: totals.cacheReadInputTokens }
      : {}),
    ...(totals.cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens: totals.cacheCreationInputTokens }
      : {}),
    usageMissing: !hasUsage,
  };
}

export function usageFromRaw(value: unknown): UsageTotals {
  const totals: UsageTotals = {};
  addUsage(totals, value);
  return totals;
}

export function createAgyStreamAccumulator(
  onEvent?: (event: StreamEvent) => void,
  nextToolId?: () => string,
): AgyStreamAccumulator {
  const state: AgyStreamState = {
    deniedActions: [],
    denialDiagnostic: { kind: 'generic' },
    hardDenials: [],
    assistantText: '',
    events: [],
    usageSeen: false,
    usage: {},
  };
  let latestToolStep: LatestToolStep | undefined;
  const activeToolIds = new Map<string, string[]>();
  let toolCounter = 0;
  let initEmitted = false;

  const allocateToolId = nextToolId ?? ((): string => `agy-tool-${++toolCounter}`);

  const emit = (event: StreamEvent): void => {
    state.events.push(event);
    onEvent?.(event);
  };

  const pushToolId = (tool: string, id: string): void => {
    const ids = activeToolIds.get(tool);
    if (ids === undefined) {
      activeToolIds.set(tool, [id]);
      return;
    }
    ids.push(id);
  };

  const popToolId = (tool: string): string => {
    const ids = activeToolIds.get(tool);
    const id = ids?.pop();
    return id ?? allocateToolId();
  };

  const handleInit = (record: Record<string, unknown>): void => {
    const init = toRecord(record.init);
    const conversationId = firstNonEmptyString([record.conversation_id, init?.conversation_id]);
    if (conversationId !== undefined) {
      state.conversationId = conversationId;
    }
    const model = firstNonEmptyString([init?.model]);
    if (model !== undefined) {
      state.model = model;
    }
    if (!initEmitted) {
      initEmitted = true;
      emit({
        type: 'init',
        data: {
          model: state.model ?? '',
          sessionId: state.conversationId ?? '',
        },
      });
    }
  };

  const handleToolStep = (record: Record<string, unknown>): void => {
    const toolInfo = toRecord(record.tool_info);
    const stepState = typeof record.state === 'string' ? record.state.toUpperCase() : '';
    latestToolStep = readLatestToolStep(record.tool_name, toolInfo?.name, stepState);
    const toolName = firstNonEmptyString([record.tool_name, toolInfo?.name]);
    if (toolName === undefined) {
      return;
    }
    if (stepState === 'ACTIVE') {
      const id = allocateToolId();
      pushToolId(toolName, id);
      emit({
        type: 'tool_use',
        data: {
          id,
          tool: normalizeToolName(toolName),
          input: toRecord(toolInfo?.parameters) ?? {},
        },
      });
      return;
    }

    if (stepState === 'DONE') {
      const id = popToolId(toolName);
      const content = extractStructuredText(toolInfo?.output) ?? '';
      emit({
        type: 'tool_result',
        data: {
          id,
          content,
          isError: false,
          ...(isAgyWriteToolName(toolName) ? { fileChangeApplied: true as const } : {}),
        },
      });
      return;
    }

    if (stepState === 'ERROR') {
      const id = popToolId(toolName);
      const message = readToolErrorMessage(toolInfo?.error) ?? 'agy tool call failed';
      emit({
        type: 'tool_result',
        data: { id, content: message, isError: true },
      });
      if (isHardDenialMessage(message)) {
        state.hardDenials.push({ tool: toolName, message });
      }
    }
  };

  const handleStepUpdate = (record: Record<string, unknown>): void => {
    if (addUsage(state.usage, record.usage)) {
      state.usageSeen = true;
    }
    const stepType = firstNonEmptyString([record.step_type]);
    if (stepType === 'agent_response') {
      const delta = typeof record.text_delta === 'string' && record.text_delta.length > 0
        ? record.text_delta
        : undefined;
      if (delta !== undefined) {
        state.assistantText += delta;
        emit({ type: 'text', data: { text: delta } });
      }
      return;
    }
    if (stepType === 'tool') {
      handleToolStep(record);
    }
  };

  const handleResult = (record: Record<string, unknown>): void => {
    const result = toRecord(record.result);
    if (result === undefined) {
      return;
    }
    state.result = result;
    const conversationId = firstNonEmptyString([result.conversation_id]);
    if (conversationId !== undefined) {
      state.conversationId = conversationId;
    }
    const structured = toRecord(result.structured_output);
    if (structured !== undefined) {
      state.structuredOutput = structured;
    }
    state.deniedActions = readDeniedActions(result.denied_actions);
    state.denialDiagnostic = readDeniedActionDiagnostic(result.denied_actions, latestToolStep);
    latestToolStep = undefined;
  };

  return {
    state,
    pushLine(rawLine: string): void {
      const line = rawLine.trim();
      if (line.length === 0) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      const record = toRecord(parsed);
      if (record === undefined) {
        return;
      }
      switch (firstNonEmptyString([record.event])) {
        case 'init':
          handleInit(record);
          return;
        case 'step_update':
          handleStepUpdate(toRecord(record.step_update) ?? record);
          return;
        case 'result':
          handleResult(record);
          return;
        default:
          return;
      }
    },
  };
}
