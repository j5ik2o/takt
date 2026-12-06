/**
 * #379 model-based test. Traces of specs/quint/parallel-rate-limit-fallback/parallelRateLimitFallback.qnt,
 * generated from a fixed seed, are replayed against the real engine. The model's reply to each
 * reviewer launch becomes that reviewer's provider reply (a gate failure becomes a failing command
 * gate), and the engine's first visit of the parallel step must launch each reviewer on the same
 * providers in the same order and end where the model ends.
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentResponse, WorkflowConfig, WorkflowStep } from '../core/models/index.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import { cleanupWorkflowEngine, createTestTmpDir, makeStep } from './engine-test-helpers.js';
import { makeRule } from './test-helpers.js';
import { generateQuintTraces, type MbtStep } from './helpers/quint-mbt.js';
import { type Call, type Reply, done, drive, engineOptions, limit, observe, select } from './helpers/phase3-rate-limit-harness.js';

vi.mock('../agents/runner.js', () => ({
  runAgent: vi.fn(),
}));

type ModelReply = 'done' | 'limit12' | 'limit3' | 'error' | 'gate' | 'blocked';
type EndReason = 'complete' | 'aggregate_failure' | 'exhausted' | 'phase3_limit';

interface ModelChild {
  readonly effective: string;
  readonly result: string;
  readonly starts: number;
}

interface ModelState {
  readonly x: ModelChild;
  readonly y: ModelChild;
  readonly chain: readonly string[];
  readonly reason: string;
  readonly observed: string;
  readonly notices: number;
}

const REVIEWERS = { x: 'arch-review', y: 'security-review' } as const;
type Side = keyof typeof REVIEWERS;
const SIDES: readonly Side[] = ['x', 'y'];

/** Model provider names, as `provider/model`, map to the engine's: the engine starts on claude/opus. */
const CHAIN_ENTRY = {
  'claude/sonnet': { provider: 'claude' as const, model: 'sonnet' },
  'codex/gpt': { provider: 'codex' as const, model: 'gpt-5' },
} as const;
const ENGINE_LABEL: Record<string, string> = {
  'claude/opus': 'claude/opus',
  'claude/sonnet': 'claude/sonnet',
  'codex/gpt': 'codex/gpt-5',
};

interface Scenario {
  readonly trace: number;
  readonly chain: readonly string[];
  readonly replies: Record<Side, ModelReply[]>;
  readonly launches: Record<Side, string[]>;
  readonly end: EndReason;
  readonly notices: number;
}

function parseChild(raw: unknown): ModelChild {
  const child = raw as Record<string, unknown>;
  return { effective: child.effective as string, result: child.result as string, starts: child.starts as number };
}

function parseState(variables: Record<string, unknown>): ModelState {
  const s = variables.s as Record<string, unknown>;
  return {
    x: parseChild(s.x),
    y: parseChild(s.y),
    chain: [...(s.chain as string[])].sort((left, right) => (left === 'claude/sonnet' ? -1 : right === 'claude/sonnet' ? 1 : 0)),
    reason: s.reason as string,
    observed: s.observed as string,
    notices: s.notices as number,
  };
}

/** The visit ends at the first state whose reason is no longer `running`; a trace cut before that is skipped. */
function toScenario(trace: number, steps: readonly MbtStep<ModelState>[]): Scenario | undefined {
  const first = steps[0]!.state;
  const replies: Record<Side, ModelReply[]> = { x: [], y: [] };
  const launches: Record<Side, string[]> = { x: [ENGINE_LABEL[first.x.effective]!], y: [ENGINE_LABEL[first.y.effective]!] };
  for (let index = 1; index < steps.length; index++) {
    const previous = steps[index - 1]!.state;
    const current = steps[index]!.state;
    for (const side of SIDES) {
      if (previous[side].result === 'pending' && current[side].result !== 'pending') {
        replies[side].push(current[side].result as ModelReply);
      }
      if (current.observed === 'reservation' && current[side].starts > previous[side].starts) {
        launches[side].push(ENGINE_LABEL[current[side].effective]!);
      }
    }
    if (current.reason !== 'running') {
      return { trace, chain: first.chain, replies, launches, end: current.reason as EndReason, notices: current.notices };
    }
  }
  return undefined;
}

function gateMarker(tmpDir: string, side: Side): string {
  return join(tmpDir, `gate-fails-${side}`);
}

function config(tmpDir: string): WorkflowConfig {
  const reviewer = (side: Side): WorkflowStep => makeStep(REVIEWERS[side], {
    qualityGates: [{
      type: 'command',
      name: `${side}-gate`,
      command: `node -e 'process.exit(require("fs").existsSync(${JSON.stringify(gateMarker(tmpDir, side))}) ? 1 : 0)'`,
    }],
    rules: [makeRule('approved', 'COMPLETE'), makeRule('needs_fix', 'COMPLETE')],
  });
  return {
    name: 'parallel-rate-limit-fallback-mbt',
    description: 'two judged reviewers with a command gate each',
    maxSteps: 10,
    initialStep: 'reviewers',
    steps: [
      makeStep('reviewers', {
        concurrency: 1,
        parallel: [reviewer('x'), reviewer('y')],
        rules: [makeRule('all("approved")', 'COMPLETE')],
      }),
    ],
  };
}

function sideOf(call: Call): Side {
  if (call.step === REVIEWERS.x) return 'x';
  if (call.step === REVIEWERS.y) return 'y';
  throw new Error(`unexpected step ${call.step}`);
}

const label = (call: Call): string => `${call.provider}${call.model === undefined ? '' : `/${call.model}`}`;

/**
 * Which model launch a Phase 1 call belongs to. Phase 1 retries a provider error once on a fresh
 * session, so a launch the model answers with `error` is two calls.
 */
function launchOf(replies: readonly ModelReply[], phase1CallsBefore: number): { index: number; first: boolean } {
  let consumed = 0;
  for (let index = 0; index < replies.length; index++) {
    const width = replies[index] === 'error' ? 2 : 1;
    if (phase1CallsBefore < consumed + width) return { index, first: phase1CallsBefore === consumed };
    consumed += width;
  }
  return { index: replies.length, first: true };
}

function responderFor(scenario: Scenario, tmpDir: string, launches: Record<Side, string[]>) {
  return (call: Call, previous: readonly Call[]): Reply => {
    const side = sideOf(call);
    const phase1Before = previous.filter((p) => p.step === call.step && p.phase === 1).length;
    const launch = launchOf(scenario.replies[side], call.phase === 1 ? phase1Before : phase1Before - 1);
    if (call.phase === 1 && launch.first) launches[side].push(label(call));
    const reply = scenario.replies[side][launch.index];
    if (reply === undefined) throw new Error(`the model has no reply for launch ${launch.index + 1} of ${call.step}`);
    if (call.phase === 3) return reply === 'limit3' ? limit : select(1);
    if (reply === 'gate') writeFileSync(gateMarker(tmpDir, side), 'fail');
    else rmSync(gateMarker(tmpDir, side), { force: true });
    switch (reply) {
      case 'limit12': return limit;
      case 'error': return { kind: 'provider_error' };
      case 'blocked': return { kind: 'blocked' };
      case 'done':
      case 'limit3':
      case 'gate':
        return done(`${call.step} work on ${label(call)}`);
    }
  };
}

interface Outcome {
  readonly launches: Record<Side, string[]>;
  readonly end: EndReason;
  readonly notices: number;
  readonly resumeStep: string | undefined;
}

function expectedOutcome(scenario: Scenario): Outcome {
  const stopped = scenario.end === 'exhausted' || scenario.end === 'phase3_limit';
  return {
    launches: scenario.launches,
    end: scenario.end,
    notices: scenario.notices,
    resumeStep: stopped ? 'reviewers' : undefined,
  };
}

const SPEC = join(process.cwd(), 'specs/quint/parallel-rate-limit-fallback/parallelRateLimitFallback.qnt');
const TRACE_COUNT = 60;
const SEED = '0x379';
const WITNESSED_ENDS: readonly EndReason[] = ['complete', 'aggregate_failure', 'exhausted', 'phase3_limit'];

describe('parallel rate limit fallback model-based test (#379)', () => {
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

  it('covers every way a visit ends, retries, sibling failures and every chain', () => {
    expect(new Set(scenarios.map((scenario) => scenario.end))).toEqual(new Set(WITNESSED_ENDS));
    expect(new Set(scenarios.map((scenario) => scenario.chain.length))).toEqual(new Set([0, 1, 2]));
    const retried = scenarios.filter((scenario) => scenario.launches.x.length + scenario.launches.y.length > 2);
    expect(retried.length).toBeGreaterThan(0);
    const firstRoundReplies = new Set(scenarios.flatMap((scenario) => [scenario.replies.x[0], scenario.replies.y[0]]));
    expect([...firstRoundReplies].sort()).toEqual(['blocked', 'done', 'error', 'gate', 'limit12', 'limit3']);
    expect(scenarios.some((scenario) => scenario.launches.x.includes('claude/sonnet'))).toBe(true);
    expect(scenarios.length).toBeGreaterThanOrEqual(TRACE_COUNT - 5);
  });

  it('launches and ends every replayed visit where the model does', async () => {
    const mismatches: string[] = [];
    for (const scenario of scenarios) {
      vi.clearAllMocks();
      const launches: Record<Side, string[]> = { x: [], y: [] };
      drive(responderFor(scenario, tmpDir, launches));
      const harness = new AbortController();
      const switchChain = scenario.chain.map((entry) => CHAIN_ENTRY[entry as keyof typeof CHAIN_ENTRY]);
      engine = new WorkflowEngine(config(tmpDir), tmpDir, 'task', {
        ...engineOptions(tmpDir, switchChain.length === 0 ? undefined : switchChain),
        abortSignal: harness.signal,
      });
      const observed = observe(engine);
      let parentResponse: AgentResponse | undefined;
      let firstVisitLaunches: Record<Side, string[]> | undefined;
      engine.on('step:complete', (step: WorkflowStep, response: AgentResponse) => {
        if (step.name !== 'reviewers' || parentResponse !== undefined) return;
        parentResponse = response;
        firstVisitLaunches = { x: [...launches.x], y: [...launches.y] };
        harness.abort();
      });
      await engine.run();
      const stopped = observed.aborts.some((abort) => abort.kind === 'rate_limited');
      const end: EndReason = stopped
        ? parentResponse?.status === 'rate_limited' ? 'exhausted' : 'phase3_limit'
        : parentResponse?.status === 'done' && !parentResponse.content.startsWith('Parallel sub-step quality gate failed')
          ? 'complete'
          : 'aggregate_failure';
      const actual: Outcome = {
        launches: firstVisitLaunches ?? launches,
        end,
        notices: observed.rateLimitedSteps.length,
        resumeStep: stopped ? engine.getResumePoint()?.stack[0]?.step : undefined,
      };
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
  }, 600_000);
});
