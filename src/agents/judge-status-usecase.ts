import type { AgentResponse, RuleMatchMethod, Language, PermissionMode } from '../core/models/types.js';
import type { StepProviderOptions } from '../core/models/workflow-types.js';
import type { SemanticRuleCandidate } from '../core/models/workflow-rule-condition.js';
import { isRateLimitedResponse, type ProviderUsageSnapshot } from '../core/models/response.js';
import type { ProviderType } from '../core/workflow/types.js';
import type { RunAgentOptions, StreamCallback } from './runner.js';
import { detectJudgeIndex, buildJudgePrompt } from './judge-utils.js';
import { loadJudgmentSchema, loadEvaluationSchema } from '../infra/resources/schema-loader.js';
import { detectCandidateIndex } from '../shared/utils/ruleIndex.js';
import {
  executeStructuredAgent,
  executeStructuredTextAgent,
  requireStructuredAgentProvider,
  StructuredAgentResponseError,
} from './structured-caller/transport.js';
import {
  assertStructuredOutputSchema,
  StructuredOutputValueValidationError,
  validateStructuredOutputAgainstSchema,
} from '../core/workflow/engine/structured-output-schema-validator.js';
import { getErrorMessage } from '../shared/utils/index.js';
import { RuleDetectionExhaustedError } from '../core/workflow/evaluation/RuleDetectionExhaustedError.js';
import { JudgmentRateLimitError, type JudgmentMethod } from '../core/workflow/evaluation/JudgmentRateLimitError.js';
import { loadCustomAgents } from '../infra/config/loaders/agentLoader.js';
import { resolveFacetPath } from '../infra/config/loaders/resource-resolver.js';

function resolveConductorPersonaPath(options: Pick<JudgeStatusOptions, 'cwd' | 'projectCwd' | 'language'>): string | undefined {
  if (loadCustomAgents().has('conductor')) {
    return undefined;
  }

  const projectDir = options.projectCwd ?? options.cwd;
  const lang = options.language ?? 'en';
  const personaPath = resolveFacetPath('conductor', 'personas', { projectDir, lang });
  if (personaPath === undefined) {
    throw new Error(`Persona "conductor" not found in custom agents or persona facets (project: ${projectDir}, language: ${lang})`);
  }
  return personaPath;
}

export interface JudgeStatusOptions {
  judgmentInput: string;
  cwd: string;
  workflowMeta?: RunAgentOptions['workflowMeta'];
  executionPhase?: RunAgentOptions['executionPhase'];
  stepName: string;
  allowDefaultModel?: boolean;
  provider?: ProviderType;
  resolvedProvider?: ProviderType;
  resolvedModel?: string;
  resolvedProviderOptions?: StepProviderOptions;
  permissionMode?: PermissionMode;
  projectCwd?: string;
  language?: Language;
  childProcessEnv?: RunAgentOptions['childProcessEnv'];
  mcpServers?: RunAgentOptions['mcpServers'];
  mcpAssignment?: RunAgentOptions['mcpAssignment'];
  mcpServerIdentity?: RunAgentOptions['mcpServerIdentity'];
  abortSignal?: AbortSignal;
  failureDir?: RunAgentOptions['failureDir'];
  onStream?: StreamCallback;
  onActivity?: () => void;
  onJudgeStage?: (entry: JudgeStageLogEntry) => void;
  onStructuredPromptResolved?: (promptParts: {
    systemPrompt: string;
    userInstruction: string;
  }) => void;
}

export interface JudgeStageLogEntry {
  stage: 1 | 2 | 3;
  method: JudgmentMethod;
  status: 'done' | 'error' | 'skipped';
  /** Set when the provider refused the call with a rate limit, so no judgment answer exists. */
  failureKind?: 'rate_limited';
  instruction: string;
  response: string;
  providerUsage?: ProviderUsageSnapshot;
}

type JudgeResponseEntry = Pick<
  JudgeStageLogEntry,
  'instruction' | 'status' | 'response' | 'providerUsage' | 'failureKind'
>;

function rateLimitedResponseOf(error: unknown): AgentResponse | undefined {
  return error instanceof StructuredAgentResponseError && isRateLimitedResponse(error.response)
    ? error.response
    : undefined;
}

function judgmentRateLimit(
  stepName: string,
  method: JudgmentMethod,
  response: AgentResponse,
  options: Pick<JudgeStatusOptions, 'provider' | 'resolvedProvider' | 'resolvedModel'>,
): JudgmentRateLimitError {
  return new JudgmentRateLimitError(
    stepName,
    { phase: 3, method },
    response,
    options.resolvedProvider ?? options.provider,
    options.resolvedModel,
  );
}

export interface TagJudgeRunOptions {
  cwd: string;
  workflowMeta?: RunAgentOptions['workflowMeta'];
  executionPhase?: RunAgentOptions['executionPhase'];
  allowDefaultModel?: boolean;
  provider?: ProviderType;
  resolvedProvider?: ProviderType;
  resolvedModel?: string;
  resolvedProviderOptions?: StepProviderOptions;
  permissionMode?: PermissionMode;
  projectCwd?: string;
  language?: Language;
  onStream?: StreamCallback;
  onActivity?: () => void;
  childProcessEnv?: RunAgentOptions['childProcessEnv'];
  mcpServers?: RunAgentOptions['mcpServers'];
  mcpAssignment?: RunAgentOptions['mcpAssignment'];
  mcpServerIdentity?: RunAgentOptions['mcpServerIdentity'];
  abortSignal?: AbortSignal;
  failureDir?: RunAgentOptions['failureDir'];
  stepName: string;
  onPromptResolved?: JudgeStatusOptions['onStructuredPromptResolved'];
}

export async function runTagJudgeStage(
  tagInstruction: string,
  candidates: SemanticRuleCandidate[],
  runOptions: TagJudgeRunOptions,
  onJudgeStage?: JudgeStatusOptions['onJudgeStage'],
): Promise<JudgeStatusResult | undefined> {
  runOptions.abortSignal?.throwIfAborted();
  const personaPath = resolveConductorPersonaPath(runOptions);
  let tagResponse: AgentResponse;
  try {
    tagResponse = await executeStructuredTextAgent(tagInstruction, {
      name: 'conductor',
      persona: 'conductor',
      personaPath,
      cwd: runOptions.cwd,
      projectCwd: runOptions.projectCwd,
      resolution: {
        provider: requireStructuredAgentProvider(runOptions.resolvedProvider ?? runOptions.provider, 'conductor'),
        model: runOptions.resolvedModel,
        allowDefaultModel: runOptions.allowDefaultModel,
        providerOptions: runOptions.resolvedProviderOptions,
        permissionMode: runOptions.permissionMode,
      },
      language: runOptions.language,
      onStream: runOptions.onStream,
      onActivity: runOptions.onActivity,
      childProcessEnv: runOptions.childProcessEnv,
      allowedTools: [],
      executionPhase: runOptions.executionPhase,
      workflowMeta: runOptions.workflowMeta,
      abortSignal: runOptions.abortSignal,
      failureDir: runOptions.failureDir,
      onPromptResolved: runOptions.onPromptResolved,
    });
  } catch (error) {
    const rateLimited = rateLimitedResponseOf(error);
    onJudgeStage?.({
      stage: 2,
      method: 'phase3_tag',
      status: 'error',
      ...(rateLimited === undefined ? {} : { failureKind: 'rate_limited' as const, providerUsage: rateLimited.providerUsage }),
      instruction: tagInstruction,
      response: getErrorMessage(error),
    });
    runOptions.abortSignal?.throwIfAborted();
    if (rateLimited !== undefined) {
      throw judgmentRateLimit(runOptions.stepName, 'phase3_tag', rateLimited, runOptions);
    }
    return undefined;
  }

  onJudgeStage?.({
    stage: 2,
    method: 'phase3_tag',
    status: runOptions.abortSignal?.aborted === true
      ? 'error'
      : tagResponse.status === 'done' ? 'done' : 'error',
    instruction: tagInstruction,
    response: tagResponse.content,
    providerUsage: tagResponse.providerUsage,
  });

  runOptions.abortSignal?.throwIfAborted();

  if (tagResponse.status === 'done') {
    const tagCandidateIndex = detectCandidateIndex(tagResponse.content, runOptions.stepName);
    if (isValidCandidateIndex(tagCandidateIndex, candidates)) {
      return { candidateIndex: tagCandidateIndex, method: 'phase3_tag' };
    }
  }

  return undefined;
}

export interface JudgeStatusResult {
  candidateIndex: number;
  method: RuleMatchMethod;
}

export function isValidCandidateIndex(index: number, candidates: SemanticRuleCandidate[]): boolean {
  return Number.isInteger(index) && index >= 0 && index < candidates.length;
}

export interface EvaluateConditionOptions {
  language?: Language;
  cwd: string;
  workflowMeta?: RunAgentOptions['workflowMeta'];
  executionPhase?: RunAgentOptions['executionPhase'];
  allowDefaultModel?: boolean;
  provider?: ProviderType;
  resolvedProvider?: ProviderType;
  resolvedModel?: string;
  resolvedProviderOptions?: StepProviderOptions;
  permissionMode?: PermissionMode;
  projectCwd?: string;
  childProcessEnv?: RunAgentOptions['childProcessEnv'];
  mcpServers?: RunAgentOptions['mcpServers'];
  mcpAssignment?: RunAgentOptions['mcpAssignment'];
  mcpServerIdentity?: RunAgentOptions['mcpServerIdentity'];
  abortSignal?: AbortSignal;
  failureDir?: RunAgentOptions['failureDir'];
  onStream?: RunAgentOptions['onStream'];
  onActivity?: RunAgentOptions['onActivity'];
  onJudgeResponse?: (entry: {
    instruction: string;
    status: 'done' | 'error';
    response: string;
    providerUsage?: ProviderUsageSnapshot;
    /** The provider response when it refused the call with a rate limit. */
    rateLimitedResponse?: AgentResponse;
  }) => void;
}

function isValidJudgeStructuredOutput(
  structuredOutput: Record<string, unknown> | undefined,
  schema: Record<string, unknown>,
): structuredOutput is Record<string, unknown> {
  if (structuredOutput === undefined) {
    return false;
  }

  try {
    validateStructuredOutputAgainstSchema(structuredOutput, schema);
    return true;
  } catch (error) {
    if (error instanceof StructuredOutputValueValidationError) {
      return false;
    }
    throw error;
  }
}

export async function evaluateCondition(
  agentOutput: string,
  conditions: Array<{ index: number; text: string }>,
  options: EvaluateConditionOptions,
): Promise<number> {
  options.abortSignal?.throwIfAborted();
  const prompt = buildJudgePrompt(agentOutput, conditions, options.language ?? 'en', options.workflowMeta?.context?.assignment);
  const evaluationSchema = loadEvaluationSchema();
  assertStructuredOutputSchema(evaluationSchema);
  let response: AgentResponse;
  try {
    response = await executeStructuredAgent<Record<string, unknown>>(prompt, evaluationSchema, {
      name: 'condition-evaluator',
      cwd: options.cwd,
      projectCwd: options.projectCwd,
      resolution: {
        provider: requireStructuredAgentProvider(
          options.resolvedProvider ?? options.provider,
          'condition-evaluator',
        ),
        model: options.resolvedModel,
        allowDefaultModel: options.allowDefaultModel,
        providerOptions: options.resolvedProviderOptions,
        permissionMode: options.permissionMode,
      },
      language: options.language,
      childProcessEnv: options.childProcessEnv,
      allowedTools: [],
      executionPhase: options.executionPhase,
      workflowMeta: options.workflowMeta,
      abortSignal: options.abortSignal,
      failureDir: options.failureDir,
      onStream: options.onStream,
      onActivity: options.onActivity,
    });
  } catch (error) {
    if (!(error instanceof StructuredAgentResponseError)) {
      throw error;
    }
    response = error.response;
  }

  options.onJudgeResponse?.({
    instruction: prompt,
    status: options.abortSignal?.aborted === true
      ? 'error'
      : response.status === 'done' ? 'done' : 'error',
    response: response.content,
    providerUsage: response.providerUsage,
    ...(response.status !== 'done' && isRateLimitedResponse(response) ? { rateLimitedResponse: response } : {}),
  });

  options.abortSignal?.throwIfAborted();

  if (response.status !== 'done') {
    return -1;
  }

  const matchedIndex = isValidJudgeStructuredOutput(response.structuredOutput, evaluationSchema)
    ? response.structuredOutput.matched_index
    : undefined;
  if (typeof matchedIndex === 'number' && Number.isInteger(matchedIndex)) {
    const zeroBased = matchedIndex - 1;
    if (zeroBased >= 0 && zeroBased < conditions.length) {
      return zeroBased;
    }
  }

  return detectJudgeIndex(response.content);
}

function createJudgeStageRecorder(): {
  capture(entry: JudgeResponseEntry): void;
  stage(entry: Pick<JudgeStageLogEntry, 'stage' | 'method'>): JudgeStageLogEntry;
} {
  let latest: JudgeResponseEntry = {
    status: 'skipped',
    instruction: '',
    response: '',
  };
  return {
    capture(entry): void {
      latest = entry;
    },
    stage(entry): JudgeStageLogEntry {
      return {
        ...entry,
        ...latest,
      };
    },
  };
}

type JudgeConditionEvaluator = (
  agentOutput: string,
  conditions: Array<{ index: number; text: string }>,
  options: EvaluateConditionOptions,
) => Promise<number>;

async function runAiJudgeStage(
  candidates: SemanticRuleCandidate[],
  options: JudgeStatusOptions,
  evaluate: JudgeConditionEvaluator,
): Promise<JudgeStatusResult | undefined> {
  const conditions = candidates.map((candidate, index) => ({ index, text: candidate.label }));
  const stage3 = createJudgeStageRecorder();
  let rateLimited: AgentResponse | undefined;
  let candidateIndex: number;
  try {
    candidateIndex = await evaluate(options.judgmentInput, conditions, {
      cwd: options.cwd,
      executionPhase: options.executionPhase,
      workflowMeta: options.workflowMeta,
      provider: options.provider,
      resolvedProvider: options.resolvedProvider,
      resolvedModel: options.resolvedModel,
      allowDefaultModel: options.allowDefaultModel,
      resolvedProviderOptions: options.resolvedProviderOptions,
      permissionMode: options.permissionMode,
      projectCwd: options.projectCwd,
      language: options.language,
      childProcessEnv: options.childProcessEnv,
      abortSignal: options.abortSignal,
      failureDir: options.failureDir,
      onStream: options.onStream,
      onActivity: options.onActivity,
      onJudgeResponse: ({ rateLimitedResponse, ...entry }) => {
        rateLimited = rateLimitedResponse;
        stage3.capture(rateLimitedResponse === undefined ? entry : { ...entry, failureKind: 'rate_limited' });
      },
    });
  } catch (error) {
    const entry = stage3.stage({ stage: 3, method: 'ai_judge' });
    options.onJudgeStage?.(entry.status === 'skipped'
      ? {
          stage: 3,
          method: 'ai_judge',
          status: 'error',
          instruction: buildJudgePrompt(options.judgmentInput, conditions, options.language ?? 'en', options.workflowMeta?.context?.assignment),
          response: getErrorMessage(error),
        }
      : entry);
    throw error;
  }

  options.onJudgeStage?.(stage3.stage({ stage: 3, method: 'ai_judge' }));
  if (rateLimited !== undefined) {
    throw judgmentRateLimit(options.stepName, 'ai_judge', rateLimited, options);
  }
  return isValidCandidateIndex(candidateIndex, candidates)
    ? { candidateIndex, method: 'ai_judge' }
    : undefined;
}

export async function runJudgeFallbackStages(
  tagInstruction: string,
  candidates: SemanticRuleCandidate[],
  options: JudgeStatusOptions,
  evaluate: JudgeConditionEvaluator,
  detectionFailureDetail?: string,
): Promise<JudgeStatusResult> {
  const tagResult = await runTagJudgeStage(
    tagInstruction,
    candidates,
    {
      cwd: options.cwd,
      executionPhase: options.executionPhase,
      workflowMeta: options.workflowMeta,
      allowDefaultModel: options.allowDefaultModel,
      provider: options.provider,
      resolvedProvider: options.resolvedProvider,
      resolvedModel: options.resolvedModel,
      resolvedProviderOptions: options.resolvedProviderOptions,
      permissionMode: options.permissionMode,
      projectCwd: options.projectCwd,
      language: options.language,
      onStream: options.onStream,
      onActivity: options.onActivity,
      childProcessEnv: options.childProcessEnv,
      abortSignal: options.abortSignal,
      failureDir: options.failureDir,
      stepName: options.stepName,
      onPromptResolved: options.onStructuredPromptResolved,
    },
    options.onJudgeStage,
  );
  if (tagResult !== undefined) {
    return tagResult;
  }

  const aiJudgeResult = await runAiJudgeStage(
    candidates,
    options,
    evaluate,
  );
  if (aiJudgeResult !== undefined) {
    return aiJudgeResult;
  }

  throw new RuleDetectionExhaustedError(options.stepName, detectionFailureDetail);
}

export async function judgeStatus(
  structuredInstruction: string,
  tagInstruction: string,
  candidates: SemanticRuleCandidate[],
  options: JudgeStatusOptions,
): Promise<JudgeStatusResult> {
  options.abortSignal?.throwIfAborted();
  if (candidates.length < 2) {
    throw new Error('judgeStatus requires at least two semantic candidates');
  }

  const judgmentSchema = loadJudgmentSchema();
  assertStructuredOutputSchema(judgmentSchema);
  const personaPath = resolveConductorPersonaPath(options);

  let structuredResponse: AgentResponse;
  try {
    structuredResponse = await executeStructuredAgent<Record<string, unknown>>(
      structuredInstruction,
      judgmentSchema,
      {
        name: 'conductor',
        persona: 'conductor',
        personaPath,
        cwd: options.cwd,
        projectCwd: options.projectCwd,
        resolution: {
          provider: requireStructuredAgentProvider(
            options.resolvedProvider ?? options.provider,
            'conductor',
          ),
          model: options.resolvedModel,
          allowDefaultModel: options.allowDefaultModel,
          providerOptions: options.resolvedProviderOptions,
          permissionMode: options.permissionMode,
        },
        language: options.language,
        onStream: options.onStream,
        onActivity: options.onActivity,
        childProcessEnv: options.childProcessEnv,
        allowedTools: [],
        executionPhase: options.executionPhase,
        workflowMeta: options.workflowMeta,
        abortSignal: options.abortSignal,
        failureDir: options.failureDir,
        onPromptResolved: options.onStructuredPromptResolved,
      },
    );
  } catch (error) {
    const failedResponse = error instanceof StructuredAgentResponseError
      ? error.response
      : undefined;
    const rateLimited = rateLimitedResponseOf(error);
    options.onJudgeStage?.({
      stage: 1,
      method: 'structured_output',
      status: options.abortSignal?.aborted === true
        ? 'error'
        : failedResponse?.status === 'done' ? 'done' : 'error',
      ...(rateLimited === undefined ? {} : { failureKind: 'rate_limited' as const }),
      instruction: structuredInstruction,
      response: rateLimited === undefined ? failedResponse?.content ?? getErrorMessage(error) : getErrorMessage(error),
      providerUsage: failedResponse?.providerUsage,
    });
    if (rateLimited !== undefined) {
      options.abortSignal?.throwIfAborted();
      throw judgmentRateLimit(options.stepName, 'structured_output', rateLimited, options);
    }
    return runJudgeFallbackStages(
      tagInstruction,
      candidates,
      options,
      evaluateCondition,
      getErrorMessage(error),
    );
  }

  options.onJudgeStage?.({
    stage: 1,
    method: 'structured_output',
    status: options.abortSignal?.aborted === true
      ? 'error'
      : structuredResponse.status === 'done' ? 'done' : 'error',
    instruction: structuredInstruction,
    response: structuredResponse.content,
    providerUsage: structuredResponse.providerUsage,
  });

  options.abortSignal?.throwIfAborted();

  if (structuredResponse.status === 'done' && isValidJudgeStructuredOutput(structuredResponse.structuredOutput, judgmentSchema)) {
    const stepNumber = structuredResponse.structuredOutput.step;
    if (typeof stepNumber === 'number' && Number.isInteger(stepNumber)) {
      const candidateIndex = stepNumber - 1;
      if (isValidCandidateIndex(candidateIndex, candidates)) {
        return { candidateIndex, method: 'structured_output' };
      }
    }
  }

  return runJudgeFallbackStages(
    tagInstruction,
    candidates,
    options,
    evaluateCondition,
  );
}
