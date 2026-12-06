/**
 * #378: a provider rate limit during Phase 3 is reported as a rate limit, not as `rule_no_match`.
 * The engine runs the real Phase 3 (`judgeStatus` through the structured transport) and the real
 * run loop; only `runAgent` is controlled. Steps carry no output contracts, so Phase 3 judges the
 * Phase 1 response. Design: issue378 design r5, acceptance table (a)–(k).
 * Model: specs/quint/phase3-rate-limit/.
 */
import { existsSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderType } from '../core/workflow/types.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { loopJudgeStepName } from '../core/workflow/loop-judge-step.js';
import { cleanupWorkflowEngine, createTestTmpDir } from './engine-test-helpers.js';
import { createParentWorkflow, createWorkflowCallOptions, writeWorkflow } from './helpers/engine-workflow-call-shared.js';
import {
  CODEX_CHAIN,
  type Call,
  type Reply,
  type Responder,
  adjudicationConfig,
  countOf,
  done,
  drive,
  engineOptions,
  limit,
  loopMonitorConfig,
  mismatch,
  observe,
  PHASE1_USAGE,
  parallelConfig,
  select,
  stepResponder,
  teamConfig,
} from './helpers/phase3-rate-limit-harness.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

describe('Phase 3 rate limit (#378)', () => {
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

  describe('normal agent step', () => {
    it('(a) stops at the second method that hits the limit and never calls the third', async () => {
      const calls = drive(stepResponder((call) => call.method === 'structured_output' ? mismatch : limit));
      engine = new WorkflowEngine(adjudicationConfig(), tmpDir, 'task', engineOptions(tmpDir, undefined));
      const observed = observe(engine);

      const state = await engine.run();

      expect(state.status).toBe('aborted');
      expect(calls.filter((call) => call.phase === 3).map((call) => call.method)).toEqual([
        'structured_output',
        'phase3_tag',
      ]);
      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'review-adjudication' })]);
      expect(observed.judgeStages.map(({ method, status, failureKind, provider, model }) => ({ method, status, failureKind, provider, model })))
        .toEqual([
          { method: 'structured_output', status: 'done', failureKind: undefined, provider: undefined, model: undefined },
          { method: 'phase3_tag', status: 'error', failureKind: 'rate_limited', provider: 'claude', model: 'opus' },
        ]);
    });

    it.each(['claude', 'codex'] as const)(
      '(b) %s: with no fallback provider, records rate_limited at the adjudication step instead of rule_no_match',
      async (provider) => {
        const calls = drive(stepResponder(() => limit));
        engine = new WorkflowEngine(adjudicationConfig(), tmpDir, 'task', {
          ...engineOptions(tmpDir, undefined),
          provider,
          model: provider === 'claude' ? 'opus' : 'gpt-5',
        });
        const observed = observe(engine);

        const state = await engine.run();

        expect(state.status).toBe('aborted');
        expect(countOf(calls, (call) => call.phase === 3)).toBe(1);
        expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'review-adjudication' })]);
        expect(observed.rateLimitedSteps).toEqual(['review-adjudication']);
        expect(observed.phase3Completions).toEqual([
          expect.objectContaining({ step: 'review-adjudication', status: 'rate_limited' }),
        ]);
        expect(observed.phase3Completions[0]?.error).toContain('structured_output');
        const completion = observed.completions.find((entry) => entry.step === 'review-adjudication');
        expect(completion?.response.status).toBe('rate_limited');
        expect(completion?.response.providerUsage).toEqual(PHASE1_USAGE);
        expect(completion?.instruction).toBe(calls.find((call) => call.phase === 1)?.instruction);
      },
    );

    it('(b) the limit reported only through errorKind is a limit as well', async () => {
      drive(stepResponder(() => ({ kind: 'limit_error_kind' })));
      engine = new WorkflowEngine(adjudicationConfig(), tmpDir, 'task', engineOptions(tmpDir, undefined));
      const observed = observe(engine);

      await engine.run();

      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'review-adjudication' })]);
    });

    it('(b) after the fallback chain is used up, stops with rate_limited', async () => {
      const calls = drive(stepResponder(() => limit));
      engine = new WorkflowEngine(adjudicationConfig(), tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));
      const observed = observe(engine);

      await engine.run();

      expect(calls.filter((call) => call.phase === 3).map((call) => call.provider)).toEqual(['claude', 'codex']);
      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'review-adjudication' })]);
      expect(observed.rateLimitedSteps).toEqual(['review-adjudication', 'review-adjudication']);
    });

    it('(c) a selected candidate transitions normally', async () => {
      drive(stepResponder(() => select(1)));
      engine = new WorkflowEngine(adjudicationConfig(), tmpDir, 'task', engineOptions(tmpDir, undefined));
      const observed = observe(engine);

      const state = await engine.run();

      expect(state.status).toBe('completed');
      expect(observed.startedSteps).toEqual(['review-adjudication', 'remediation']);
      expect(observed.phase3Completions[0]).toEqual(expect.objectContaining({ status: 'done' }));
    });

    it('(d) a judgment that answers without a valid candidate stays rule_no_match', async () => {
      drive(stepResponder(() => mismatch));
      engine = new WorkflowEngine(adjudicationConfig(), tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));
      const observed = observe(engine);

      await engine.run();

      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rule_no_match', step: 'review-adjudication' })]);
      expect(observed.rateLimitedSteps).toEqual([]);
    });

    it('(e) switches to the untried fallback provider, reruns the same step from Phase 1, and judges the new response', async () => {
      const calls = drive(stepResponder((call) => call.provider === 'claude' ? limit : select(1)));
      engine = new WorkflowEngine(adjudicationConfig(), tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));
      const observed = observe(engine);

      const limited = await engine.runSingleIteration();

      expect(limited.nextStep).toBe('review-adjudication');
      expect(limited.isComplete).toBe(false);
      expect(engine.getState().previousResponseSourcePath).toBeUndefined();
      expect(engine.getState().lastOutput?.status).toBe('rate_limited');
      expect(engine.getState().stepOutputs.get('review-adjudication')?.status).toBe('rate_limited');

      const retried = await engine.runSingleIteration();

      expect(retried.nextStep).toBe('remediation');
      expect(engine.getState().stepIterations.get('review-adjudication')).toBe(1);
      expect(engine.getState().iteration).toBe(1);
      expect(calls.filter((call) => call.step === 'review-adjudication').map((call) => `${call.phase}:${call.provider}`))
        .toEqual(['1:claude', '3:claude', '1:codex', '3:codex']);
      const codexJudgment = calls.find((call) => call.phase === 3 && call.provider === 'codex');
      expect(codexJudgment?.instruction).toContain('work of review-adjudication by codex');
      expect(codexJudgment?.instruction).not.toContain('work of review-adjudication by claude');
      expect(observed.rateLimitedSteps).toEqual(['review-adjudication']);
    });

    it.each([
      { phase2OnRetry: 'writes its own report', judged: 'REPORT codex' },
      { phase2OnRetry: 'fails', judged: 'P1 codex' },
    ] as const)('(e) on the retry whose Phase 2 $phase2OnRetry, judges $judged and never the first provider report', async ({
      phase2OnRetry,
      judged,
    }) => {
      const calls = drive((call) => {
        if (call.phase === 1) return done(`P1 ${call.provider}`);
        if (call.phase === 2) {
          return call.provider === 'codex' && phase2OnRetry === 'fails' ? { kind: 'provider_error' } : done(`REPORT ${call.provider}`);
        }
        return call.provider === 'claude' ? limit : select(2);
      });
      const config = adjudicationConfig({ outputContracts: [{ name: 'review-resolution.md', format: 'markdown' }] });
      engine = new WorkflowEngine(config, tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));

      const state = await engine.run();

      expect(state.status).toBe('completed');
      const retriedJudgment = calls.find((call) => call.phase === 3 && call.provider === 'codex');
      expect(retriedJudgment?.instruction).toContain(judged);
      expect(retriedJudgment?.instruction).not.toContain('REPORT claude');
    });

    it('(e) keeps judging only the reports of the retry when the next fallback provider hits a Phase 1 limit', async () => {
      const calls = drive((call) => {
        if (call.provider === 'codex') return limit;
        if (call.phase === 1) return done(`P1 ${call.provider}`);
        if (call.phase === 2) return call.provider === 'claude' ? done('REPORT claude') : { kind: 'provider_error' };
        return call.provider === 'claude' ? limit : select(2);
      });
      const config = adjudicationConfig({ outputContracts: [{ name: 'review-resolution.md', format: 'markdown' }] });
      engine = new WorkflowEngine(config, tmpDir, 'task', engineOptions(tmpDir, [
        { provider: 'codex', model: 'gpt-5' },
        { provider: 'opencode', model: 'opencode/big-pickle' },
      ]));

      const state = await engine.run();

      expect(state.status).toBe('completed');
      const retriedJudgment = calls.find((call) => call.phase === 3 && call.provider === 'opencode');
      expect(retriedJudgment?.instruction).toContain('P1 opencode');
      expect(retriedJudgment?.instruction).not.toContain('REPORT claude');
    });

    it('(f) an ordinary provider error on every method stays rule_no_match without a rate limit notice', async () => {
      const calls = drive(stepResponder(() => ({ kind: 'provider_error' })));
      engine = new WorkflowEngine(adjudicationConfig(), tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));
      const observed = observe(engine);

      await engine.run();

      expect(countOf(calls, (call) => call.phase === 3)).toBe(3);
      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rule_no_match', step: 'review-adjudication' })]);
      expect(observed.rateLimitedSteps).toEqual([]);
      expect(countOf(calls, (call) => call.provider === 'codex')).toBe(0);
    });

    it('(i) a transient limit does not reach a later method that would select a candidate', async () => {
      const calls = drive(stepResponder((call) => call.method === 'structured_output' ? limit : select(1)));
      engine = new WorkflowEngine(adjudicationConfig(), tmpDir, 'task', engineOptions(tmpDir, undefined));
      const observed = observe(engine);

      await engine.run();

      expect(calls.filter((call) => call.phase === 3).map((call) => call.method)).toEqual(['structured_output']);
      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited' })]);
    });
  });

  describe('parallel sub-steps', () => {
    it('(g) one child at the limit stops the parallel parent without switching providers', async () => {
      const calls = drive(stepResponder((call) => call.step === 'arch-review' ? limit : select(1)));
      engine = new WorkflowEngine(parallelConfig(), tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));
      const observed = observe(engine);

      await engine.run();

      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'reviewers' })]);
      expect(observed.aborts[0]?.reason).toContain('arch-review');
      expect(countOf(calls, (call) => call.provider === 'codex')).toBe(0);
      expect(observed.phase3Completions).toEqual(expect.arrayContaining([
        expect.objectContaining({ step: 'arch-review', status: 'rate_limited' }),
      ]));
    });

    it('(g2) two children on the same provider at the limit stop once, in definition order', async () => {
      const calls = drive(stepResponder(() => limit));
      engine = new WorkflowEngine(parallelConfig(), tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));
      const observed = observe(engine);

      await engine.run();

      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'reviewers' })]);
      expect(observed.aborts[0]?.reason).toContain('arch-review');
      expect(observed.rateLimitedSteps).toEqual(['reviewers']);
      expect(countOf(calls, (call) => call.phase === 3)).toBe(2);
      expect(countOf(calls, (call) => call.provider === 'codex')).toBe(0);
      expect(observed.phase3Completions.filter((entry) => entry.status === 'rate_limited').map((entry) => entry.step).sort())
        .toEqual(['arch-review', 'security-review']);
    });

    it('(g3) a sibling without a valid candidate does not hide the limit', async () => {
      drive(stepResponder((call) => call.step === 'security-review' ? limit : mismatch));
      engine = new WorkflowEngine(parallelConfig(), tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));
      const observed = observe(engine);

      await engine.run();

      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'reviewers' })]);
      expect(observed.aborts[0]?.reason).toContain('security-review');
    });

    it('(g4) a Phase 3 limit wins over a sibling Phase 1 limit and reserves no fallback', async () => {
      const calls = drive((call) => {
        if (call.step === 'arch-review') return limit;
        return call.phase === 1 ? done('security work') : limit;
      });
      engine = new WorkflowEngine(parallelConfig(), tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));
      const observed = observe(engine);

      await engine.run();

      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'reviewers' })]);
      expect(observed.aborts[0]?.reason).toContain('security-review');
      expect(countOf(calls, (call) => call.provider === 'codex')).toBe(0);
      expect(engine.getState().pendingFallback).toBeUndefined();
    });
  });

  describe('team_leader representative step', () => {

    it('(h) stops with rate_limited at the representative step without rolling back or rerunning the parts', async () => {
      const parts = [{ id: 'part-1', title: 'API', instruction: 'Implement API' }];
      const calls = drive((call) => {
        if (call.schemaKeys.includes('done')) {
          return { kind: 'structured', output: { done: true, reasoning: 'enough', parts: [] } };
        }
        if (call.schemaKeys.includes('parts')) return { kind: 'structured', output: { parts } };
        return call.phase === 3 ? limit : done('part work');
      });
      engine = new WorkflowEngine(teamConfig(), tmpDir, 'task', engineOptions(tmpDir, CODEX_CHAIN));
      const observed = observe(engine);

      const state = await engine.run();

      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'implement' })]);
      expect(state.previousResponseSourcePath).toBeUndefined();
      expect(countOf(calls, (call) => call.provider === 'codex')).toBe(0);
      expect(countOf(calls, (call) => call.schemaKeys.includes('parts') && !call.schemaKeys.includes('done'))).toBe(1);
      expect(countOf(calls, (call) => call.phase === 3)).toBe(1);
    });
  });

  describe('workflow_call parent', () => {
    function parentEngine(onChildAbort: 'replan' | 'ABORT'): WorkflowEngine {
      writeWorkflow(tmpDir, 'child.yaml', `name: child
subworkflow:
  callable: true
initial_step: adjudicate
steps:
  - name: adjudicate
    persona: reviewer
    instruction: "Adjudicate the review"
    rules:
      - condition: needs_fix
        next: COMPLETE
      - condition: approved
        next: COMPLETE
`);
      const config = createParentWorkflow(tmpDir, {
        name: 'parent',
        initial_step: 'delegate',
        max_steps: 5,
        steps: [
          {
            name: 'delegate',
            kind: 'workflow_call',
            call: 'child',
            rules: [
              { condition: 'COMPLETE', next: 'COMPLETE' },
              { condition: 'ABORT', next: onChildAbort },
            ],
          },
          {
            name: 'replan',
            persona: 'planner',
            instruction: 'Replan',
            rules: [{ condition: 'replanned', next: 'COMPLETE' }],
          },
        ],
      });
      return new WorkflowEngine(config, tmpDir, 'task', createWorkflowCallOptions(tmpDir, { provider: 'claude', model: 'opus' }));
    }

    const childLimited = stepResponder((call) => call.step === 'adjudicate' ? limit : select(1));

    it('(j) a parent ABORT rule that points at a normal step takes that transition', async () => {
      const calls = drive(childLimited);
      engine = parentEngine('replan');
      const observed = observe(engine);

      const state = await engine.run();

      expect(state.status).toBe('completed');
      expect(observed.startedSteps).toContain('replan');
      expect(countOf(calls, (call) => call.step === 'adjudicate' && call.phase === 3)).toBe(1);
      expect(observed.aborts.map((abort) => abort.kind)).not.toContain('rule_no_match');
    });

    it('(j) a parent that stops as well keeps the child rate limit as the abort kind', async () => {
      drive(childLimited);
      engine = parentEngine('ABORT');
      const observed = observe(engine);

      const state = await engine.run();

      expect(state.status).toBe('aborted');
      expect(observed.startedSteps).not.toContain('replan');
      expect(observed.aborts.at(-1)?.kind).toBe('rate_limited');
    });
  });

  describe('loop monitor judge', () => {
    const judgeName = loopJudgeStepName(['ai_review', 'ai_fix']);

    function monitorResponder(judgeReply: (call: Call) => Reply, aiReviewSecondVisit: (call: Call) => Reply): Responder {
      return (call, previous) => {
        if (call.step === judgeName) return judgeReply(call);
        if (call.phase === 1) {
          if (call.step === 'ai_review' && previous.some((p) => p.step === judgeName)) return aiReviewSecondVisit(call);
          return done(`${call.step} by ${call.provider}`);
        }
        if (call.step === 'ai_review') return select(previous.some((p) => p.step === judgeName) ? 1 : 2);
        if (call.step === 'ai_fix') return select(1);
        return select(1);
      };
    }

    function monitorEngine(switchChain: Array<{ provider: ProviderType; model?: string }> | undefined): WorkflowEngine {
      return new WorkflowEngine(loopMonitorConfig(), tmpDir, 'task', {
        ...engineOptions(tmpDir, switchChain),
        internalAgentSeats: { loopJudge: { provider: 'claude', model: 'opus' } },
      });
    }

    it.each([
      { phase: 1, reply: limit },
      { phase: 1, reply: { kind: 'limit_error_kind' } as Reply },
      { phase: 3, reply: limit },
    ])('(k) phase $phase with no untried candidate stops with rate_limited at the triggering step', async ({ phase, reply }) => {
      const calls = drive(monitorResponder(
        (call) => call.phase === phase ? reply : call.phase === 1 ? done('judge evidence') : select(1),
        (call) => done(`ai_review by ${call.provider}`),
      ));
      engine = monitorEngine(undefined);
      const observed = observe(engine);

      await engine.run();

      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'ai_fix' })]);
      expect(observed.aborts[0]?.reason).toContain(judgeName);
      expect(observed.startedSteps.filter((name) => name === judgeName)).toHaveLength(1);
      expect(observed.startedSteps.at(-1)).toBe(judgeName);
      expect(countOf(calls, (call) => call.step === judgeName && call.phase === 1)).toBe(1);
      expect(observed.rateLimitedSteps).toHaveLength(1);
      expect(observed.completions.filter((entry) => entry.step === judgeName)).toHaveLength(1);
    });

    it('(k) phase 3 with only the current provider in the chain has no untried candidate and stops', async () => {
      drive(monitorResponder(
        (call) => call.phase === 3 ? limit : done('judge evidence'),
        (call) => done(`ai_review by ${call.provider}`),
      ));
      engine = monitorEngine([{ provider: 'claude', model: 'opus' }]);
      const observed = observe(engine);

      await engine.run();

      expect(observed.aborts).toEqual([expect.objectContaining({ kind: 'rate_limited', step: 'ai_fix' })]);
    });

    it.each([1, 3] as const)(
      '(k) phase %s with an untried candidate takes the natural transition, and the next step falls back on its own limit',
      async (phase) => {
        let aiReviewLimited = false;
        const calls = drive(monitorResponder(
          (call) => call.phase === phase ? limit : call.phase === 1 ? done('judge evidence') : select(1),
          (call) => {
            if (call.provider === 'claude' && !aiReviewLimited) {
              aiReviewLimited = true;
              return limit;
            }
            return done(`ai_review by ${call.provider}`);
          },
        ));
        engine = monitorEngine(CODEX_CHAIN);
        const observed = observe(engine);

        const state = await engine.run();

        expect(state.status).toBe('completed');
        expect(observed.startedSteps.filter((name) => name === judgeName)).toHaveLength(1);
        const afterJudge = observed.startedSteps.slice(observed.startedSteps.indexOf(judgeName) + 1);
        expect(afterJudge[0]).toBe('ai_review');
        expect(calls.filter((call) => call.step === 'ai_review' && call.phase === 1).map((call) => call.provider))
          .toEqual(['claude', 'claude', 'codex']);
        expect(countOf(calls, (call) => call.step === judgeName && call.provider === 'codex')).toBe(0);
        expect(observed.rateLimitedSteps).toEqual([judgeName, 'ai_review']);
        expect(observed.completions.filter((entry) => entry.step === judgeName).map((entry) => entry.response.status))
          .toEqual(['rate_limited']);
      },
    );
  });
});
