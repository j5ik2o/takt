/**
 * #379: parallel reviewers that hit a rate limit on the same provider each move through their own
 * fallback candidates within one parallel visit, keep a sibling's success, and stop with
 * `rate_limited` once a limited reviewer has no candidate left. The engine runs for real; only
 * `runAgent` answers, by reviewer and effective provider/model rather than by call order.
 * Design: issue379 design r2, "RED と受入条件". Model: specs/quint/parallel-rate-limit-fallback/.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowConfig } from '../core/models/index.js';
import type { ProviderType } from '../core/workflow/types.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { runAgent } from '../agents/runner.js';
import { buildScopedStepIterationIdentity } from '../core/workflow/step-iteration-identity.js';
import { cleanupWorkflowEngine, createTestTmpDir, makeStep } from './engine-test-helpers.js';
import { makeRule } from './test-helpers.js';
import {
  type Call,
  type Reply,
  done,
  drive,
  engineOptions,
  limit,
  observe,
  providerOf,
  RATE_LIMIT_INFO,
  select,
} from './helpers/phase3-rate-limit-harness.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

const X = 'arch-review';
const Y = 'security-review';
const CODEX = { provider: 'codex' as const, model: 'gpt-5' };
/** The harness fires the run's abort signal here; a converging run never gets this far. */
const HARNESS_ABORT_AT = 12;
const HARNESS_FAIL_AT = 20;

function reviewersConfig(options: { judged?: boolean; reenterOnError?: boolean; reports?: boolean } = {}): WorkflowConfig {
  const childRules = options.judged === true
    ? [makeRule('approved', 'COMPLETE'), makeRule('needs_fix', 'COMPLETE')]
    : [makeRule('done', 'COMPLETE')];
  const child = (name: string) => makeStep(name, {
    rules: childRules,
    ...(options.reports === true ? { outputContracts: [{ name: `${name}.md`, format: 'markdown' }] } : {}),
  });
  return {
    name: 'parallel-rate-limit-convergence',
    description: 'two reviewers on the same provider',
    maxSteps: 10,
    initialStep: 'reviewers',
    steps: [
      makeStep('reviewers', {
        concurrency: 1,
        parallel: [child(X), child(Y)],
        rules: [
          ...(options.reenterOnError === true ? [makeRule('any("error")', 'reviewers')] : []),
          makeRule(options.judged === true ? 'all("approved")' : 'all("done")', 'COMPLETE'),
        ],
      }),
    ],
  };
}

type Answer = (call: Call, previous: readonly Call[]) => Reply;

interface Run {
  readonly calls: readonly string[];
  readonly status: string;
  readonly aborts: ReadonlyArray<{ kind: string }>;
  readonly rateLimitedSteps: readonly string[];
  readonly resumeStep: string | undefined;
  readonly harnessAborted: boolean;
  readonly engine: WorkflowEngine;
}

const label = (call: Call): string => `${call.step}:${call.provider}${call.model === undefined ? '' : `/${call.model}`}`;

describe('parallel rate limit fallback convergence (#379)', () => {
  let tmpDir: string;
  let engine: WorkflowEngine | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = createTestTmpDir();
  });

  afterEach(() => {
    if (engine !== undefined) {
      cleanupWorkflowEngine(engine);
      engine = undefined;
    }
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  });

  async function run(
    answer: Answer,
    switchChain: Array<{ provider: ProviderType; model?: string }> | undefined,
    config: WorkflowConfig = reviewersConfig(),
    abortAt = HARNESS_ABORT_AT,
  ): Promise<Run> {
    const harness = new AbortController();
    let harnessAborted = false;
    const calls = drive((call, previous) => {
      const count = previous.length + 1;
      if (count >= HARNESS_FAIL_AT) throw new Error(`harness: call ${count} after the abort at ${HARNESS_ABORT_AT}`);
      if (count === abortAt) {
        harnessAborted = true;
        harness.abort();
      }
      return answer(call, previous);
    });
    engine = new WorkflowEngine(config, tmpDir, 'task', {
      ...engineOptions(tmpDir, switchChain),
      abortSignal: harness.signal,
    });
    const observed = observe(engine);
    const state = await engine.run();
    return {
      calls: calls.filter((call) => call.phase === 1).map(label),
      status: state.status,
      aborts: observed.aborts,
      rateLimitedSteps: observed.rateLimitedSteps,
      resumeStep: engine.getResumePoint()?.stack[0]?.step,
      harnessAborted,
      engine,
    };
  }

  /** Claude limits both reviewers; Codex answers X and limits Y. */
  const codexHelpsOnlyX: Answer = (call) => {
    if (call.provider === 'codex' && call.step === X) return done('X on codex');
    return limit;
  };

  it('stops after each limited reviewer used its one candidate, keeping the sibling success', async () => {
    const result = await run(codexHelpsOnlyX, [CODEX]);

    expect(result.harnessAborted).toBe(false);
    expect(result.calls).toEqual([
      `${X}:claude/opus`,
      `${Y}:claude/opus`,
      `${X}:codex/gpt-5`,
      `${Y}:codex/gpt-5`,
    ]);
    expect(result.status).toBe('aborted');
    expect(result.aborts).toEqual([expect.objectContaining({
      kind: 'rate_limited',
      reason: expect.stringContaining(`"${Y}" of step "reviewers" hit a rate limit and has no fallback provider left (tried: claude/opus, codex/gpt-5)`),
    })]);
    expect(result.rateLimitedSteps).toEqual(['reviewers']);
    expect(result.resumeStep).toBe('reviewers');
  });

  it('runs both reviewers on their fallback at once and aggregates when both succeed there', async () => {
    const result = await run((call) => call.provider === 'codex' ? done(`${call.step} on codex`) : limit, [CODEX]);

    expect(result.harnessAborted).toBe(false);
    expect(result.calls).toEqual([
      `${X}:claude/opus`,
      `${Y}:claude/opus`,
      `${X}:codex/gpt-5`,
      `${Y}:codex/gpt-5`,
    ]);
    expect(result.status).toBe('completed');
    expect(result.rateLimitedSteps).toEqual([]);
    const state = result.engine.getState();
    expect(state.iteration).toBe(1);
    expect(state.stepIterations.get('reviewers')).toBe(1);
    expect(state.stepIterations.get(buildScopedStepIterationIdentity(X, ['reviewers']))).toBe(1);
    expect(state.stepIterations.get(buildScopedStepIterationIdentity(Y, ['reviewers']))).toBe(1);
  });

  it('does not call a sibling that already succeeded again', async () => {
    const result = await run(
      (call) => call.step === X && call.provider === 'claude' ? limit : done(`${call.step} work`),
      [CODEX],
    );

    expect(result.calls).toEqual([`${X}:claude/opus`, `${Y}:claude/opus`, `${X}:codex/gpt-5`]);
    expect(result.status).toBe('completed');
    expect(result.rateLimitedSteps).toEqual([]);
  });

  it('stops at the first round when no fallback provider is configured', async () => {
    const result = await run(() => limit, undefined);

    expect(result.calls).toEqual([`${X}:claude/opus`, `${Y}:claude/opus`]);
    expect(result.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited' })]);
    expect(result.rateLimitedSteps).toEqual(['reviewers']);
    expect(result.resumeStep).toBe('reviewers');
  });

  // Phase 1 already retries a provider error once on a fresh session, so each failed run of Y is two calls.
  it('reruns a sibling that ended in an ordinary error on its own provider in a reserving round', async () => {
    const result = await run((call, previous) => {
      if (call.step === X) return call.provider === 'claude' ? limit : done('X on codex');
      return previous.filter((p) => p.step === Y).length >= 2 ? done('Y retried') : { kind: 'provider_error' };
    }, [CODEX]);

    expect(result.calls).toEqual([
      `${X}:claude/opus`,
      `${Y}:claude/opus`,
      `${Y}:claude/opus`,
      `${X}:codex/gpt-5`,
      `${Y}:claude/opus`,
    ]);
    expect(result.status).toBe('completed');
  });

  it('makes no further call once a limited reviewer runs out, even with a failing sibling', async () => {
    const result = await run((call) => call.step === X ? limit : { kind: 'provider_error' }, [CODEX]);

    expect(result.calls).toEqual([
      `${X}:claude/opus`,
      `${Y}:claude/opus`,
      `${Y}:claude/opus`,
      `${X}:codex/gpt-5`,
      `${Y}:claude/opus`,
      `${Y}:claude/opus`,
    ]);
    expect(result.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited' })]);
    expect(result.rateLimitedSteps).toEqual(['reviewers']);
  });

  it('tries another model of the same provider once per reviewer when the limit covers the account', async () => {
    const result = await run(
      (call) => call.provider === 'codex' && call.step === X ? done('X on codex') : limit,
      [{ provider: 'claude', model: 'sonnet' }, CODEX],
    );

    expect(result.harnessAborted).toBe(false);
    expect(result.calls).toEqual([
      `${X}:claude/opus`,
      `${Y}:claude/opus`,
      `${X}:claude/sonnet`,
      `${Y}:claude/sonnet`,
      `${X}:codex/gpt-5`,
      `${Y}:codex/gpt-5`,
    ]);
    expect(result.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited' })]);
    expect(result.rateLimitedSteps).toEqual(['reviewers']);
  });

  it('makes no call of the next round once the run is aborted during a round', async () => {
    const result = await run(codexHelpsOnlyX, [CODEX], reviewersConfig(), 2);

    expect(result.calls).toEqual([`${X}:claude/opus`, `${Y}:claude/opus`]);
    expect(result.aborts).toEqual([expect.objectContaining({ kind: 'interrupt' })]);
    expect(result.rateLimitedSteps).toEqual([]);
  });

  it('starts a visit that a rule re-enters on the configured provider again', async () => {
    const result = await run((call, previous) => {
      if (call.step === Y) return done('Y work');
      if (call.provider === 'claude') return limit;
      const codexRuns = previous.filter((p) => p.step === X && p.provider === 'codex').length;
      return codexRuns < 2 ? { kind: 'provider_error' } : done('X on codex');
    }, [CODEX], reviewersConfig({ reenterOnError: true }));

    expect(result.calls).toEqual([
      `${X}:claude/opus`,
      `${Y}:claude/opus`,
      `${X}:codex/gpt-5`,
      `${X}:codex/gpt-5`,
      `${X}:claude/opus`,
      `${Y}:claude/opus`,
      `${X}:codex/gpt-5`,
    ]);
    expect(result.status).toBe('completed');
  });

  it('stops on a Phase 3 limit in a retry round without reserving another candidate', async () => {
    const result = await run((call) => {
      if (call.phase === 3) return call.step === X && call.provider === 'codex' ? limit : select(1);
      return call.step === X && call.provider === 'claude' ? limit : done(`${call.step} work`);
    }, [CODEX, { provider: 'opencode', model: 'opencode/big-pickle' }], reviewersConfig({ judged: true }));

    expect(result.calls).toEqual([`${X}:claude/opus`, `${Y}:claude/opus`, `${X}:codex/gpt-5`]);
    expect(result.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited' })]);
    expect(result.rateLimitedSteps).toEqual(['reviewers']);
    expect(result.resumeStep).toBe('reviewers');
  });

  it('reruns only the reviewer whose report phase hit the limit, on a session of its new provider', async () => {
    const calls: Array<{ step: string; phase: number; provider: string; sessionId: string | undefined }> = [];
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: typeof persona === 'string' ? persona : '', userInstruction: instruction });
      const step = options.workflowMeta?.currentStep ?? '(unknown)';
      const phase = options.executionPhase ?? 1;
      const provider = providerOf(options);
      calls.push({ step, phase, provider, sessionId: options.sessionId });
      const base = { persona: step, timestamp: new Date() };
      if (phase === 2 && step === X && provider === 'claude') {
        return { ...base, status: 'rate_limited', content: '', errorKind: 'rate_limit', rateLimitInfo: { ...RATE_LIMIT_INFO, provider } };
      }
      if (phase === 2) return { ...base, status: 'done', content: `# ${step} report by ${provider}`, sessionId: options.sessionId };
      return { ...base, status: 'done', content: `${step} work by ${provider}`, sessionId: `${step}-${provider}-session` };
    });
    engine = new WorkflowEngine(reviewersConfig({ reports: true }), tmpDir, 'task', engineOptions(tmpDir, [CODEX]));

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(calls.map(({ step, phase, provider, sessionId }) => `${step}:${phase}:${provider}:${sessionId ?? '-'}`)).toEqual([
      `${X}:1:claude:-`,
      `${X}:2:claude:${X}-claude-session`,
      `${Y}:1:claude:-`,
      `${Y}:2:claude:${Y}-claude-session`,
      `${X}:1:codex:-`,
      `${X}:2:codex:${X}-codex-session`,
    ]);
    const reportsDir = join(tmpDir, '.takt', 'runs');
    const reports = readdirSync(reportsDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('-review.md'))
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
    expect([...new Set(reports)].sort()).toEqual([`# ${X} report by codex`, `# ${Y} report by claude`]);
  });

  it('gives a sibling rerun after an ordinary error no failed response of this visit as its previous response', async () => {
    const prompts: Array<{ step: string; provider: string; instruction: string }> = [];
    const runs = { [Y]: 0 };
    vi.mocked(runAgent).mockImplementation(async (persona, instruction, options) => {
      options.onPromptResolved?.({ systemPrompt: typeof persona === 'string' ? persona : '', userInstruction: instruction });
      const step = options.workflowMeta?.currentStep ?? '(unknown)';
      const provider = providerOf(options);
      prompts.push({ step, provider, instruction });
      const base = { persona: step, timestamp: new Date() };
      if (step === X && provider === 'claude') {
        return { ...base, status: 'rate_limited', content: 'X-LIMITED-RESPONSE', errorKind: 'rate_limit', rateLimitInfo: { ...RATE_LIMIT_INFO, provider } };
      }
      if (step === Y && runs[Y]++ < 2) return { ...base, status: 'error', content: 'Y-FAILED-RESPONSE', error: 'socket hang up' };
      return { ...base, status: 'done', content: `${step} work by ${provider}` };
    });
    engine = new WorkflowEngine(reviewersConfig(), tmpDir, 'task', engineOptions(tmpDir, [CODEX]));

    const state = await engine.run();

    expect(state.status).toBe('completed');
    expect(prompts.map(({ step, provider }) => `${step}:${provider}`)).toEqual([
      `${X}:claude`,
      `${Y}:claude`,
      `${Y}:claude`,
      `${X}:codex`,
      `${Y}:claude`,
    ]);
    const reruns = prompts.slice(3);
    expect(reruns.filter(({ instruction }) => instruction.includes('X-LIMITED-RESPONSE') || instruction.includes('Y-FAILED-RESPONSE')))
      .toEqual([]);
  });
});
