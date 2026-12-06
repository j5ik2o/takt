import { describe, expect, it } from 'vitest';
import type { RateLimitFallbackProvider } from '../core/models/workflow-types.js';
import {
  decideRateLimitRound,
  type ReviewerRoundResult,
} from '../core/workflow/engine/parallel-rate-limit-round.js';

const OPUS = { provider: 'claude' as const, model: 'opus' };
const SONNET = { provider: 'claude' as const, model: 'sonnet' };
const CODEX = { provider: 'codex' as const, model: 'gpt-5' };

const result = (name: string, outcome: ReviewerRoundResult['outcome'], effective: RateLimitFallbackProvider = OPUS): ReviewerRoundResult => (
  outcome === 'rate_limited' ? { name, outcome, effective } : { name, outcome }
);

describe('decideRateLimitRound (#379)', () => {
  it('aggregates when no reviewer hit a rate limit, whatever else failed', () => {
    expect(decideRateLimitRound([result('x', 'failed'), result('y', 'done')], new Map(), [CODEX]))
      .toEqual({ kind: 'aggregate' });
  });

  it('reserves its own next candidate for each limited reviewer and reruns every unsuccessful one', () => {
    const decision = decideRateLimitRound(
      [result('x', 'rate_limited'), result('y', 'rate_limited'), result('z', 'failed'), result('w', 'done')],
      new Map(),
      [SONNET, CODEX],
    );

    expect(decision).toEqual({
      kind: 'retry',
      fallbacks: new Map([
        ['x', { previous: OPUS, next: SONNET, tried: [OPUS, SONNET] }],
        ['y', { previous: OPUS, next: SONNET, tried: [OPUS, SONNET] }],
      ]),
      rerun: ['x', 'y', 'z'],
    });
  });

  it('moves a reviewer past every candidate it already used, keeping a sibling that succeeded on a fallback', () => {
    const decision = decideRateLimitRound(
      [result('x', 'done', CODEX), result('y', 'rate_limited', SONNET)],
      new Map([['x', [OPUS, CODEX]], ['y', [OPUS, SONNET]]]),
      [SONNET, CODEX],
    );

    expect(decision).toEqual({
      kind: 'retry',
      fallbacks: new Map([['y', { previous: SONNET, next: CODEX, tried: [OPUS, SONNET, CODEX] }]]),
      rerun: ['y'],
    });
  });

  it('stops when one limited reviewer has no candidate left, although another still has one', () => {
    const decision = decideRateLimitRound(
      [result('x', 'rate_limited', CODEX), result('y', 'rate_limited')],
      new Map([['x', [OPUS, CODEX]]]),
      [CODEX],
    );

    expect(decision).toEqual({ kind: 'exhausted', reviewer: 'x', tried: [OPUS, CODEX] });
  });

  it('stops at once without a chain', () => {
    expect(decideRateLimitRound([result('x', 'rate_limited')], new Map(), undefined))
      .toEqual({ kind: 'exhausted', reviewer: 'x', tried: [OPUS] });
  });

  it('treats a provider alias and a model-less candidate as the provider already used', () => {
    const decision = decideRateLimitRound(
      [result('x', 'rate_limited', { provider: 'claude-sdk', model: 'opus' })],
      new Map(),
      [{ provider: 'claude' }, CODEX],
    );

    expect(decision).toMatchObject({ kind: 'retry', fallbacks: new Map([['x', { previous: { provider: 'claude-sdk', model: 'opus' }, next: CODEX, tried: [{ provider: 'claude-sdk', model: 'opus' }, CODEX] }]]) });
  });
});
