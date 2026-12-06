/**
 * #378 model-based test. Traces of specs/quint/phase3-rate-limit/phase3RateLimit.qnt, generated
 * from a fixed seed, are replayed against the real engine: each named action of a trace is one
 * provider reply, and the engine must end where the model's run ends (abort kind, resume point,
 * provider switches, judgment methods called).
 */
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowConfig } from '../core/models/index.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { loopJudgeStepName } from '../core/workflow/loop-judge-step.js';
import { cleanupWorkflowEngine, createTestTmpDir } from './engine-test-helpers.js';
import { generateQuintTraces, type MbtStep } from './helpers/quint-mbt.js';
import {
  type Call,
  type Provider,
  type Reply,
  adjudicationConfig,
  done,
  drive,
  engineOptions,
  limit,
  loopMonitorConfig,
  mismatch,
  observe,
  parallelConfig,
  select,
  teamConfig,
} from './helpers/phase3-rate-limit-harness.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

type Origin = 'normal' | 'parallel' | 'team' | 'monitor';
type JudgeEvent = 'limit' | 'choose' | 'mismatch' | 'providerError' | 'throwAtLast';
type NextEvent = 'nextDone' | 'nextRetry' | 'nextStopped';

interface ModelState {
  readonly origin: Origin;
  readonly owner: string;
  readonly phase: 1 | 3;
  readonly candidates: number;
  readonly state: string;
  readonly reason: string;
  readonly saved: string;
  readonly normalRetries: number;
}

const JUDGE_EVENTS = new Set<string>(['limit', 'choose', 'mismatch', 'providerError', 'throwAtLast']);
const NEXT_EVENTS = new Set<string>(['nextDone', 'nextRetry', 'nextStopped']);
const RUN_OVER = new Set(['selected', 'stopped', 'next_done', 'next_retry', 'next_stopped']);
const PROVIDERS: readonly Provider[] = ['claude', 'codex', 'opencode'];
const CHAIN = [
  { provider: 'codex' as const, model: 'gpt-5' },
  { provider: 'opencode' as const, model: 'opencode/big-pickle' },
];

interface Scenario {
  readonly trace: number;
  readonly origin: Origin;
  readonly phase: 1 | 3;
  readonly candidates: number;
  /** Judgment replies per provider attempt, in method order. */
  readonly attempts: JudgeEvent[][];
  readonly sibling: string;
  readonly next?: NextEvent;
  readonly end: ModelState;
}

function parseState(variables: Record<string, unknown>): ModelState {
  const s = variables.s as Record<string, unknown>;
  return {
    origin: s.origin as Origin,
    owner: s.owner as string,
    phase: s.phase as 1 | 3,
    candidates: s.candidates as number,
    state: s.state as string,
    reason: s.reason as string,
    saved: s.saved as string,
    normalRetries: s.normalRetries as number,
  };
}

/** Cuts a trace at the end of the run; requeue and parent recovery happen after the run. */
function toScenario(trace: number, steps: readonly MbtStep<ModelState>[]): Scenario | undefined {
  const start = steps[0]!.state;
  const attempts: JudgeEvent[][] = [[]];
  let sibling = 'none';
  let next: NextEvent | undefined;
  for (const step of steps.slice(1)) {
    if (JUDGE_EVENTS.has(step.action)) attempts.at(-1)!.push(step.action as JudgeEvent);
    if (step.action === 'limit' && typeof step.picks.sibling === 'string') sibling = step.picks.sibling;
    if (step.action === 'retryStarts') attempts.push([]);
    if (NEXT_EVENTS.has(step.action)) next = step.action as NextEvent;
    if (RUN_OVER.has(step.state.state)) {
      return {
        trace,
        origin: start.origin,
        phase: start.phase,
        candidates: start.candidates,
        attempts,
        sibling,
        ...(next === undefined ? {} : { next }),
        end: step.state,
      };
    }
  }
  return undefined;
}

function judgeReply(event: JudgeEvent | undefined, call: Call): Reply {
  switch (event) {
    case 'limit': return limit;
    case 'choose': return select(1);
    case 'mismatch': return mismatch;
    case 'providerError': return { kind: 'provider_error' };
    case 'throwAtLast': throw new Error('provider process crashed');
    case undefined: throw new Error(`the model has no reply for ${call.step} ${call.method ?? 'phase 1'} on ${call.provider}`);
  }
}

function configOf(origin: Origin): WorkflowConfig {
  switch (origin) {
    case 'normal': return adjudicationConfig();
    case 'parallel': return parallelConfig();
    case 'team': return teamConfig();
    case 'monitor': return loopMonitorConfig();
  }
}

const JUDGED_STEP: Record<Origin, string> = {
  normal: 'review-adjudication',
  parallel: 'arch-review',
  team: 'implement',
  monitor: loopJudgeStepName(['ai_review', 'ai_fix']),
};

const METHOD_INDEX = { structured_output: 0, phase3_tag: 1, ai_judge: 2 } as const;

function siblingReply(sibling: string, call: Call): Reply {
  if (call.phase === 1) return sibling === 'phase1_limit' ? limit : done('security work');
  if (sibling === 'limit') return limit;
  if (sibling === 'mismatch') return mismatch;
  return select(1);
}

function monitorNextReply(next: NextEvent | undefined, call: Call, previous: readonly Call[]): Reply {
  const judgeRan = previous.some((p) => p.step === JUDGED_STEP.monitor);
  if (call.phase === 3) {
    if (call.step === 'ai_review') return select(judgeRan ? 1 : 2);
    return select(1);
  }
  if (call.step !== 'ai_review' || !judgeRan) return done(`${call.step} work`);
  if (next === 'nextStopped') return limit;
  if (next === 'nextRetry' && call.provider === 'claude') return limit;
  return done('ai_review work');
}

function responderFor(scenario: Scenario): (call: Call, previous: readonly Call[]) => Reply {
  const judged = JUDGED_STEP[scenario.origin];
  return (call, previous) => {
    if (call.schemaKeys.includes('done')) return { kind: 'structured', output: { done: true, reasoning: 'enough', parts: [] } };
    if (call.schemaKeys.includes('parts')) {
      return { kind: 'structured', output: { parts: [{ id: 'part-1', title: 'API', instruction: 'Implement API' }] } };
    }
    if (call.step === judged) {
      if (scenario.phase === 1) return call.phase === 1 ? judgeReply(scenario.attempts[0]?.[0], call) : select(1);
      if (call.phase === 1) return done(`work of ${call.step} by ${call.provider}`);
      const attempt = scenario.attempts[PROVIDERS.indexOf(call.provider)];
      return judgeReply(attempt?.[METHOD_INDEX[call.method!]], call);
    }
    if (scenario.origin === 'parallel' && call.step === 'security-review') return siblingReply(scenario.sibling, call);
    if (scenario.origin === 'monitor') return monitorNextReply(scenario.next, call, previous);
    return call.phase === 1 ? done(`${call.step} work`) : select(1);
  };
}

interface Outcome {
  readonly abortKind: string;
  readonly savedStep: string | undefined;
  readonly judgedProviders: readonly Provider[];
  readonly judgmentCalls: readonly number[];
  /** Calls to a fallback provider by a step that must not switch (parallel children, team_leader). */
  readonly forbiddenSwitches: number;
  /** Runs of the loop monitor judge; the judge never runs again after a limit. */
  readonly judgeRuns: number;
}

function expectedOutcome(scenario: Scenario): Outcome {
  const { end } = scenario;
  const abortKind = end.state === 'next_stopped'
    ? 'rate_limited'
    : end.state === 'stopped' ? end.reason : 'none';
  const savedStep = end.state === 'next_stopped' ? 'ai_review' : end.state === 'stopped' ? end.owner : undefined;
  const attempts = scenario.phase === 1 ? [] : scenario.attempts;
  return {
    abortKind,
    savedStep,
    judgedProviders: attempts.map((_, index) => PROVIDERS[index]!),
    judgmentCalls: attempts.map((events) => events.length),
    forbiddenSwitches: 0,
    judgeRuns: scenario.origin === 'monitor' ? 1 : 0,
  };
}

/** The resume point is the top-level step that was active, never a child or the synthetic judge. */
function actualOutcome(
  scenario: Scenario,
  calls: readonly Call[],
  aborts: ReadonlyArray<{ kind: string }>,
  startedSteps: readonly string[],
  topLevelSteps: ReadonlySet<string>,
): Outcome {
  const judged = JUDGED_STEP[scenario.origin];
  const phase3 = calls.filter((call) => call.step === judged && call.phase === 3);
  const providers = [...new Set(phase3.map((call) => call.provider))];
  const abort = aborts[0];
  return {
    abortKind: abort === undefined ? 'none' : abort.kind === 'step_error' || abort.kind === 'runtime_error' ? 'error' : abort.kind,
    savedStep: abort === undefined ? undefined : startedSteps.filter((name) => topLevelSteps.has(name)).at(-1),
    judgedProviders: scenario.phase === 1 ? [] : providers,
    judgmentCalls: scenario.phase === 1 ? [] : providers.map((provider) => phase3.filter((call) => call.provider === provider).length),
    forbiddenSwitches: scenario.origin === 'parallel' || scenario.origin === 'team'
      ? calls.filter((call) => call.provider !== 'claude').length
      : 0,
    judgeRuns: startedSteps.filter((name) => name === JUDGED_STEP.monitor).length,
  };
}

const SPEC = join(process.cwd(), 'specs/quint/phase3-rate-limit/phase3RateLimit.qnt');
const TRACE_COUNT = 40;
/** Chosen so the 40 traces reach every judging step kind, a normal-step retry, a limit at the second and third method, and each sibling variant. Exhausting two fallbacks is too rare here; the engine test covers it. */
const SEED = '0x37e';

describe('Phase 3 rate limit model-based test (#378)', () => {
  let scenarios: Scenario[] = [];
  let tmpDir: string;
  let engine: WorkflowEngine | undefined;

  beforeAll(() => {
    const traces = generateQuintTraces(
      { spec: SPEC, seed: SEED, traces: TRACE_COUNT, maxSteps: 16, invariant: 'correct' },
      parseState,
    );
    scenarios = traces.flatMap((steps, index) => toScenario(index, steps) ?? []);
  }, 120_000);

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

  it('covers every judging step kind and the limit paths', () => {
    const kinds = new Set(scenarios.map((scenario) => `${scenario.origin}:${scenario.phase}`));
    expect([...kinds].sort()).toEqual(['monitor:1', 'monitor:3', 'normal:3', 'parallel:3', 'team:3']);
    const ends = new Set(scenarios.map((scenario) => `${scenario.origin}:${scenario.end.state}:${scenario.end.reason}`));
    for (const expected of [
      'normal:stopped:rate_limited',
      'normal:selected:none',
      'parallel:stopped:rate_limited',
      'team:stopped:rate_limited',
      'monitor:stopped:rate_limited',
    ]) {
      expect(ends).toContain(expected);
    }
    expect(scenarios.some((scenario) => scenario.end.normalRetries > 0)).toBe(true);
    expect(scenarios.some((scenario) => scenario.next === 'nextRetry')).toBe(true);
    const limitMethods = new Set(scenarios.flatMap((scenario) => scenario.attempts.map((events) => events.indexOf('limit') + 1)));
    expect([...limitMethods]).toEqual(expect.arrayContaining([1, 2, 3]));
    const siblings = new Set(scenarios
      .filter((scenario) => scenario.origin === 'parallel' && scenario.end.reason === 'rate_limited')
      .map((scenario) => scenario.sibling));
    expect(siblings.size).toBeGreaterThanOrEqual(3);
    expect(scenarios.length).toBeGreaterThanOrEqual(TRACE_COUNT - 2);
  });

  it('ends every replayed trace where the model ends', async () => {
    const mismatches: string[] = [];
    for (const scenario of scenarios) {
      vi.clearAllMocks();
      const calls = drive(responderFor(scenario));
      engine = new WorkflowEngine(configOf(scenario.origin), tmpDir, 'task', {
        ...engineOptions(tmpDir, scenario.candidates === 0 ? undefined : CHAIN.slice(0, scenario.candidates)),
        internalAgentSeats: { loopJudge: { provider: 'claude', model: 'opus' } },
      });
      const observed = observe(engine);
      await engine.run();
      const topLevel = new Set(configOf(scenario.origin).steps.map((step) => step.name));
      const actual = actualOutcome(scenario, calls, observed.aborts, observed.startedSteps, topLevel);
      const expected = expectedOutcome(scenario);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        mismatches.push(`trace ${scenario.trace} ${JSON.stringify(scenario)}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
      }
      cleanupWorkflowEngine(engine);
      engine = undefined;
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = createTestTmpDir();
    }
    expect(mismatches, `${mismatches.length} of ${scenarios.length} traces differ`).toEqual([]);
  }, 300_000);
});
