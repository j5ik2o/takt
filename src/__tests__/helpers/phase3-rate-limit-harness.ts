/**
 * Engine harness for the Phase 3 rate limit tests (#378): controls `runAgent` per step, phase,
 * judgment method and provider, and records what the engine reported. The test file that imports
 * this module must mock `../agents/runner.js`.
 */
import { vi } from 'vitest';
import type { AgentResponse, WorkflowConfig, WorkflowStep } from '../../core/models/index.js';
import type { JudgeStageEntry, ProviderType } from '../../core/workflow/types.js';
import { parseWorkflowRuleCondition } from '../../core/models/workflow-rule-condition.js';
import type { WorkflowEngine, WorkflowEngineOptions } from '../../core/workflow/index.js';
import { runAgent } from '../../agents/runner.js';
import { makeStep } from '../engine-test-helpers.js';
import { makeRule } from '../test-helpers.js';

export type Method = 'structured_output' | 'phase3_tag' | 'ai_judge';
export type Provider = 'claude' | 'codex' | 'opencode';

export interface Call {
  readonly step: string;
  readonly phase: 1 | 2 | 3;
  readonly method?: Method;
  readonly provider: Provider;
  readonly model: string | undefined;
  readonly instruction: string;
  readonly schemaKeys: readonly string[];
}

export type Reply =
  | { readonly kind: 'done'; readonly content: string }
  | { readonly kind: 'limit' }
  | { readonly kind: 'limit_error_kind' }
  | { readonly kind: 'select'; readonly candidate: number }
  | { readonly kind: 'mismatch' }
  | { readonly kind: 'provider_error' }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'structured'; readonly output: Record<string, unknown> };

export type Responder = (call: Call, previousCalls: readonly Call[]) => Reply;

export const RATE_LIMIT_INFO = {
  detectedAt: new Date('2026-12-04T21:30:49.000Z'),
  source: 'sdk_error' as const,
  resetAtRaw: 'weekly limit resets Monday',
  rateLimitClass: 'Exhausted' as const,
};

export const PHASE1_USAGE = { usageMissing: false, inputTokens: 90, outputTokens: 10, totalTokens: 100 } as const;
export const LIMIT_USAGE = { usageMissing: false, inputTokens: 3, outputTokens: 0, totalTokens: 3 } as const;

export function providerOf(options: {
  resolvedExecution?: { provider?: ProviderType };
  resolvedProvider?: ProviderType;
}): Provider {
  const provider = options.resolvedExecution?.provider ?? options.resolvedProvider;
  if (provider === 'claude' || provider === 'claude-sdk') return 'claude';
  if (provider === 'codex' || provider === 'opencode') return provider;
  throw new Error(`Unexpected provider ${String(provider)}`);
}

export function methodOf(schema: Record<string, unknown> | undefined): Method | undefined {
  const properties = schema?.properties;
  if (properties === null || typeof properties !== 'object') return undefined;
  if ('step' in properties) return 'structured_output';
  if ('content' in properties) return 'phase3_tag';
  if ('matched_index' in properties) return 'ai_judge';
  return undefined;
}

export function toResponse(call: Call, reply: Reply): AgentResponse {
  const base = { persona: call.step, timestamp: new Date() };
  switch (reply.kind) {
    case 'done':
      return {
        ...base,
        status: 'done',
        content: reply.content,
        ...(call.phase === 1 ? { providerUsage: PHASE1_USAGE } : {}),
        ...(call.schemaKeys.includes('content') ? { structuredOutput: { content: reply.content } } : {}),
      };
    case 'limit':
      return {
        ...base,
        status: 'rate_limited',
        content: '',
        errorKind: 'rate_limit',
        providerUsage: LIMIT_USAGE,
        rateLimitInfo: { ...RATE_LIMIT_INFO, provider: call.provider },
      };
    case 'limit_error_kind':
      return {
        ...base,
        status: 'error',
        content: '',
        errorKind: 'rate_limit',
        rateLimitInfo: { ...RATE_LIMIT_INFO, provider: call.provider },
      };
    case 'provider_error':
      return { ...base, status: 'error', content: '', error: 'socket hang up' };
    case 'blocked':
      return { ...base, status: 'blocked', content: 'needs a decision from the user' };
    case 'structured':
      return { ...base, status: 'done', content: JSON.stringify(reply.output), structuredOutput: reply.output };
    case 'select':
    case 'mismatch': {
      const candidate = reply.kind === 'select' ? reply.candidate : 99;
      const structuredOutput = call.method === 'structured_output'
        ? { step: candidate, reason: 'controlled' }
        : call.method === 'phase3_tag'
          ? { content: reply.kind === 'select' ? `[${call.step.toUpperCase()}:${candidate}]` : 'no tag' }
          : { matched_index: candidate, reason: 'controlled' };
      return { ...base, status: 'done', content: `answer ${candidate}`, structuredOutput };
    }
  }
}

export function drive(responder: Responder): Call[] {
  const calls: Call[] = [];
  vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
    options.onPromptResolved?.({
      systemPrompt: typeof persona === 'string' ? persona : '',
      userInstruction: instruction,
    });
    const method = options.executionPhase === 3 ? methodOf(options.outputSchema) : undefined;
    const call: Call = {
      step: options.workflowMeta?.currentStep ?? '(unknown)',
      phase: options.executionPhase ?? 1,
      ...(method === undefined ? {} : { method }),
      provider: providerOf(options),
      model: options.resolvedExecution?.model ?? options.resolvedModel,
      instruction,
      schemaKeys: Object.keys((options.outputSchema?.properties ?? {}) as Record<string, unknown>),
    };
    const previous = [...calls];
    calls.push(call);
    return toResponse(call, responder(call, previous));
  });
  return calls;
}

export function countOf(calls: readonly Call[], predicate: (call: Call) => boolean): number {
  return calls.filter(predicate).length;
}

export const done = (content: string): Reply => ({ kind: 'done', content });
export const limit: Reply = { kind: 'limit' };
export const select = (candidate: number): Reply => ({ kind: 'select', candidate });
export const mismatch: Reply = { kind: 'mismatch' };

/** Phase 1 completes with `work by <provider>`; Phase 3 follows `judge` per method. */
export function stepResponder(judge: (call: Call, previous: readonly Call[]) => Reply): Responder {
  return (call, previous) => call.phase === 1 ? done(`work of ${call.step} by ${call.provider}`) : judge(call, previous);
}

export interface Observed {
  aborts: Array<{ kind: string; reason: string; step: string | undefined }>;
  rateLimitedSteps: string[];
  phase3Completions: Array<{ step: string; status: string; error: string | undefined }>;
  judgeStages: Array<{ step: string } & JudgeStageEntry>;
  startedSteps: string[];
  completions: Array<{ step: string; response: AgentResponse; instruction: string }>;
}

export function observe(engine: WorkflowEngine): Observed {
  const observed: Observed = {
    aborts: [],
    rateLimitedSteps: [],
    phase3Completions: [],
    judgeStages: [],
    startedSteps: [],
    completions: [],
  };
  engine.on('workflow:abort', (_state, reason, kind, failure) => {
    observed.aborts.push({ kind, reason, step: failure?.step });
  });
  engine.on('step:rate_limited', (step: WorkflowStep) => observed.rateLimitedSteps.push(step.name));
  engine.on('step:start', (step: WorkflowStep) => observed.startedSteps.push(step.name));
  engine.on('step:complete', (step: WorkflowStep, response: AgentResponse, instruction: string) => {
    observed.completions.push({ step: step.name, response, instruction });
  });
  engine.on('phase:complete', (step: WorkflowStep, phase, _name, _content, status, error) => {
    if (phase === 3) observed.phase3Completions.push({ step: step.name, status, error });
  });
  engine.on('phase:judge_stage', (step: WorkflowStep, _phase, _name, entry) => {
    observed.judgeStages.push({ step: step.name, ...entry });
  });
  return observed;
}

export type EngineOptions = WorkflowEngineOptions & {
  rateLimitFallback?: { switchChain: Array<{ provider: ProviderType; model?: string }> };
};

export function engineOptions(tmpDir: string, switchChain: Array<{ provider: ProviderType; model?: string }> | undefined): EngineOptions {
  return {
    projectCwd: tmpDir,
    provider: 'claude',
    model: 'opus',
    ...(switchChain === undefined ? {} : { rateLimitFallback: { switchChain } }),
  };
}

export const CODEX_CHAIN = [{ provider: 'codex' as const, model: 'gpt-5' }];

export function adjudicationConfig(adjudication: Partial<WorkflowStep> = {}): WorkflowConfig {
  return {
    name: 'phase3-rate-limit-normal',
    description: 'review-adjudication judges its own Phase 1 response',
    maxSteps: 10,
    initialStep: 'review-adjudication',
    steps: [
      makeStep('review-adjudication', {
        rules: [makeRule('needs_fix', 'remediation'), makeRule('approved', 'COMPLETE')],
        ...adjudication,
      }),
      makeStep('remediation', { rules: [makeRule('done', 'COMPLETE')] }),
    ],
  };
}

export function parallelConfig(): WorkflowConfig {
  return {
    name: 'phase3-rate-limit-parallel',
    description: 'parallel reviewers each judge their own Phase 1 response',
    maxSteps: 10,
    initialStep: 'reviewers',
    steps: [
      makeStep('reviewers', {
        parallel: [
          makeStep('arch-review', { rules: [makeRule('approved', 'COMPLETE'), makeRule('needs_fix', 'fix')] }),
          makeStep('security-review', { rules: [makeRule('approved', 'COMPLETE'), makeRule('needs_fix', 'fix')] }),
        ],
        rules: [makeRule('all("approved")', 'COMPLETE'), makeRule('any("needs_fix")', 'fix')],
      }),
      makeStep('fix', { rules: [makeRule('done', 'COMPLETE')] }),
    ],
  };
}

export function loopMonitorConfig(): WorkflowConfig {
  return {
    name: 'phase3-rate-limit-loop-monitor',
    description: 'a loop monitor judge on the ai_review / ai_fix cycle',
    maxSteps: 20,
    initialStep: 'implement',
    loopMonitors: [{
      cycle: ['ai_review', 'ai_fix'],
      threshold: 1,
      judge: {
        persona: 'supervisor',
        rules: [
          { condition: parseWorkflowRuleCondition('Healthy'), next: 'ai_review' },
          { condition: parseWorkflowRuleCondition('Unproductive'), next: 'reviewers' },
        ],
      },
    }],
    steps: [
      makeStep('implement', { rules: [makeRule('done', 'ai_review')] }),
      makeStep('ai_review', { rules: [makeRule('No issues', 'reviewers'), makeRule('Issues found', 'ai_fix')] }),
      makeStep('ai_fix', { rules: [makeRule('Fixed', 'ai_review'), makeRule('No fix needed', 'reviewers')] }),
      makeStep('reviewers', { rules: [makeRule('All approved', 'COMPLETE'), makeRule('Rejected', 'ai_fix')] }),
    ],
  };
}

export function teamConfig(): WorkflowConfig {
  return {
    name: 'phase3-rate-limit-team-leader',
    description: 'a team leader whose representative step judges the aggregated parts',
    maxSteps: 10,
    initialStep: 'implement',
    steps: [
      makeStep('implement', {
        instruction: 'Implement feature',
        teamLeader: {
          persona: '../personas/team-leader.md',
          maxConcurrency: 1,
          timeoutMs: 10000,
          partPersona: '../personas/coder.md',
          partAllowedTools: ['Read', 'Edit'],
          partEdit: true,
          partPermissionMode: 'edit',
        },
        rules: [makeRule('needs_fix', 'fix'), makeRule('approved', 'COMPLETE')],
      }),
      makeStep('fix', { rules: [makeRule('done', 'COMPLETE')] }),
    ],
  };
}
