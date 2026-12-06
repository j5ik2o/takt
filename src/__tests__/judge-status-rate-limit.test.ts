/**
 * #378: a rate limit on any Phase 3 judgment method is not a judgment that found no candidate.
 * The judgment stops at the method that hit the limit, does not call the later methods, and the
 * caller receives the original rate limit response instead of `RuleDetectionExhaustedError`.
 * Model: specs/quint/phase3-rate-limit/ (`limitShortCircuits`, `rateIsNotMismatch`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentResponse, RateLimitInfo } from '../core/models/response.js';
import { runAgent } from '../agents/runner.js';
import { evaluateCondition, judgeStatus, type JudgeStatusOptions } from '../agents/judge-status-usecase.js';
import { RuleDetectionExhaustedError } from '../core/workflow/evaluation/RuleDetectionExhaustedError.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

vi.mock('../infra/resources/schema-loader.js', () => ({
  loadJudgmentSchema: vi.fn(() => ({
    type: 'object',
    required: ['step', 'reason'],
    properties: { step: { type: 'integer' }, reason: { type: 'string' } },
    additionalProperties: false,
  })),
  loadEvaluationSchema: vi.fn(() => ({
    type: 'object',
    required: ['matched_index', 'reason'],
    properties: { matched_index: { type: 'integer' }, reason: { type: 'string' } },
    additionalProperties: false,
  })),
}));

type Method = 'structured_output' | 'phase3_tag' | 'ai_judge';
type Reply = 'limit' | 'limit_error_kind' | 'mismatch' | 'provider_error' | 'select';

const candidates = [
  { index: 0, label: 'needs_fix' },
  { index: 1, label: 'approved' },
];

function rateLimitInfo(provider: 'claude' | 'codex', rateLimitClass: RateLimitInfo['rateLimitClass']): RateLimitInfo {
  return {
    provider,
    detectedAt: new Date('2026-12-04T21:30:49.000Z'),
    source: 'sdk_error',
    resetAtRaw: `weekly-reset-${provider}`,
    rateLimitClass,
  };
}

function methodOf(options: { outputSchema?: Record<string, unknown> }): Method {
  const properties = options.outputSchema?.properties;
  if (properties === null || typeof properties !== 'object') {
    throw new Error('Phase 3 calls on native structured output providers carry an output schema');
  }
  if ('step' in properties) return 'structured_output';
  if ('content' in properties) return 'phase3_tag';
  if ('matched_index' in properties) return 'ai_judge';
  throw new Error(`Unknown Phase 3 schema: ${Object.keys(properties).join(',')}`);
}

function reply(method: Method, kind: Reply, info: RateLimitInfo): AgentResponse {
  const base = { persona: 'conductor', timestamp: new Date('2026-12-04T21:30:49.000Z') };
  switch (kind) {
    case 'limit':
      return { ...base, status: 'rate_limited', content: '', errorKind: 'rate_limit', rateLimitInfo: info };
    case 'limit_error_kind':
      return { ...base, status: 'error', content: '', errorKind: 'rate_limit', rateLimitInfo: info };
    case 'provider_error':
      return { ...base, status: 'error', content: '', error: 'socket hang up' };
    case 'mismatch':
      return {
        ...base,
        status: 'done',
        content: 'no decision',
        structuredOutput: method === 'structured_output'
          ? { step: 99, reason: 'out of range' }
          : method === 'phase3_tag'
            ? { content: 'no status tag' }
            : { matched_index: 99, reason: 'out of range' },
      };
    case 'select':
      return {
        ...base,
        status: 'done',
        content: 'selected 2',
        structuredOutput: method === 'structured_output'
          ? { step: 2, reason: 'approved' }
          : method === 'phase3_tag'
            ? { content: '[REVIEW-ADJUDICATION:2]' }
            : { matched_index: 2, reason: 'approved' },
      };
  }
}

function script(provider: 'claude' | 'codex', replies: Partial<Record<Method, Reply>>, info: RateLimitInfo): Method[] {
  const calls: Method[] = [];
  vi.mocked(runAgent).mockImplementation(async (_persona, _instruction, options) => {
    const method = methodOf(options as { outputSchema?: Record<string, unknown> });
    calls.push(method);
    expect(options.resolvedExecution?.provider).toBe(provider);
    expect(options.executionPhase).toBe(3);
    return reply(method, replies[method] ?? 'select', info);
  });
  return calls;
}

function options(provider: 'claude' | 'codex', overrides: Partial<JudgeStatusOptions> = {}): JudgeStatusOptions {
  return {
    judgmentInput: 'The adjudication found one issue to fix.',
    cwd: '/repo',
    projectCwd: '/repo',
    language: 'en',
    stepName: 'review-adjudication',
    executionPhase: 3,
    provider,
    resolvedProvider: provider,
    resolvedModel: provider === 'claude' ? 'opus' : 'gpt-5',
    ...overrides,
  };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('judgeStatus resolved, but a rejection was expected');
}

function rateLimitInfoCarriedBy(error: unknown): unknown {
  if (typeof error !== 'object' || error === null || !('response' in error)) {
    return undefined;
  }
  const response = (error as { response?: { rateLimitInfo?: unknown } }).response;
  return response?.rateLimitInfo;
}

describe('judgeStatus under a provider rate limit (#378)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe.each(['claude', 'codex'] as const)('provider %s', (provider) => {
    it.each([
      {
        name: 'structured output hits the limit',
        replies: { structured_output: 'limit' },
        calls: ['structured_output'],
      },
      {
        name: 'structured output reports the limit only through errorKind',
        replies: { structured_output: 'limit_error_kind' },
        calls: ['structured_output'],
      },
      {
        name: 'structured output finds no candidate, then the tag method hits the limit',
        replies: { structured_output: 'mismatch', phase3_tag: 'limit' },
        calls: ['structured_output', 'phase3_tag'],
      },
      {
        name: 'the first two methods find no candidate, then the AI judge hits the limit',
        replies: { structured_output: 'mismatch', phase3_tag: 'mismatch', ai_judge: 'limit' },
        calls: ['structured_output', 'phase3_tag', 'ai_judge'],
      },
    ] as const)('stops at the limit when $name', async ({ replies, calls: expectedCalls }) => {
      const info = rateLimitInfo(provider, 'Exhausted');
      const calls = script(provider, replies, info);

      const error = await failureOf(judgeStatus('structured', 'tag', candidates, options(provider)));

      expect(calls).toEqual(expectedCalls);
      expect(error).not.toBeInstanceOf(RuleDetectionExhaustedError);
      expect(rateLimitInfoCarriedBy(error)).toEqual(info);
    });

    it('does not reach a later method that would select a candidate after a transient limit', async () => {
      const info = rateLimitInfo(provider, 'Transient');
      const calls = script(provider, { structured_output: 'limit', phase3_tag: 'select', ai_judge: 'select' }, info);

      const error = await failureOf(judgeStatus('structured', 'tag', candidates, options(provider)));

      expect(calls).toEqual(['structured_output']);
      expect(error).not.toBeInstanceOf(RuleDetectionExhaustedError);
      expect(rateLimitInfoCarriedBy(error)).toEqual(info);
    });

    it('keeps rule_no_match when every method returns an ordinary provider error', async () => {
      const info = rateLimitInfo(provider, 'Exhausted');
      const calls = script(provider, {
        structured_output: 'provider_error',
        phase3_tag: 'provider_error',
        ai_judge: 'provider_error',
      }, info);

      const error = await failureOf(judgeStatus('structured', 'tag', candidates, options(provider)));

      expect(calls).toEqual(['structured_output', 'phase3_tag', 'ai_judge']);
      expect(error).toBeInstanceOf(RuleDetectionExhaustedError);
    });

    it('keeps rule_no_match when every method answers without a valid candidate', async () => {
      const info = rateLimitInfo(provider, 'Exhausted');
      const calls = script(provider, {
        structured_output: 'mismatch',
        phase3_tag: 'mismatch',
        ai_judge: 'mismatch',
      }, info);

      const error = await failureOf(judgeStatus('structured', 'tag', candidates, options(provider)));

      expect(calls).toEqual(['structured_output', 'phase3_tag', 'ai_judge']);
      expect(error).toBeInstanceOf(RuleDetectionExhaustedError);
    });

    it('selects the candidate a method returns', async () => {
      const info = rateLimitInfo(provider, 'Exhausted');
      const calls = script(provider, { structured_output: 'mismatch', phase3_tag: 'select' }, info);

      const result = await judgeStatus('structured', 'tag', candidates, options(provider));

      expect(calls).toEqual(['structured_output', 'phase3_tag']);
      expect(result).toEqual({ candidateIndex: 1, method: 'phase3_tag' });
    });

    it('reports the abort, not the limit, when the run is aborted while the limit arrives', async () => {
      const info = rateLimitInfo(provider, 'Exhausted');
      const controller = new AbortController();
      const calls: Method[] = [];
      vi.mocked(runAgent).mockImplementation(async (_persona, _instruction, runOptions) => {
        const method = methodOf(runOptions as { outputSchema?: Record<string, unknown> });
        calls.push(method);
        controller.abort(new Error('interrupted by the user'));
        return reply(method, 'limit', info);
      });

      const error = await failureOf(judgeStatus(
        'structured',
        'tag',
        candidates,
        options(provider, { abortSignal: controller.signal }),
      ));

      expect(calls).toEqual(['structured_output']);
      expect(error).toEqual(new Error('interrupted by the user'));
    });
  });

  it('keeps the public evaluateCondition contract of -1 for a rate limited response', async () => {
    const info = rateLimitInfo('claude', 'Exhausted');
    script('claude', { ai_judge: 'limit' }, info);

    const index = await evaluateCondition('output', [{ index: 0, text: 'a' }, { index: 1, text: 'b' }], {
      cwd: '/repo',
      projectCwd: '/repo',
      executionPhase: 3,
      provider: 'claude',
      resolvedProvider: 'claude',
      resolvedModel: 'opus',
    });

    expect(index).toBe(-1);
  });
});
