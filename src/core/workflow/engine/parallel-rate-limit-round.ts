import type { RateLimitFallbackProvider } from '../../models/workflow-types.js';
import { pickNextFallbackProvider, sameFallbackProvider } from './fallback-operation.js';

/** How a reviewer's latest run in this parallel visit ended; a limited run names the provider/model it ran on. */
export type ReviewerRoundResult =
  | { readonly name: string; readonly outcome: 'done' | 'failed' }
  | { readonly name: string; readonly outcome: 'rate_limited'; readonly effective: RateLimitFallbackProvider };

export type RateLimitRoundDecision =
  | { readonly kind: 'aggregate' }
  | { readonly kind: 'exhausted'; readonly reviewer: string; readonly tried: readonly RateLimitFallbackProvider[] }
  | {
      readonly kind: 'retry';
      /** Each limited reviewer's provider, its next candidate, and every candidate it has used so far. */
      readonly fallbacks: ReadonlyMap<string, ReviewerFallbackReservation>;
      /** Reviewers to run again, in definition order: the limited ones and the unsuccessful siblings. */
      readonly rerun: readonly string[];
    };

export interface ReviewerFallbackReservation {
  readonly previous: RateLimitFallbackProvider;
  readonly next: RateLimitFallbackProvider;
  readonly tried: readonly RateLimitFallbackProvider[];
}

function withTried(
  tried: readonly RateLimitFallbackProvider[],
  provider: RateLimitFallbackProvider,
): RateLimitFallbackProvider[] {
  return tried.some((entry) => sameFallbackProvider(provider, entry)) ? [...tried] : [...tried, provider];
}

/**
 * Decides one round of a parallel visit from the latest result of each agent reviewer, once the
 * terminal failures that outrank a rate limit were ruled out. Each limited reviewer takes its own
 * next untried candidate; if any has none, the visit stops. A sibling that did not succeed runs
 * again on its last provider, but only in a round that reserved a candidate, so every retry round
 * uses up at least one candidate and the visit ends after finitely many rounds.
 */
export function decideRateLimitRound(
  results: readonly ReviewerRoundResult[],
  triedByReviewer: ReadonlyMap<string, readonly RateLimitFallbackProvider[]>,
  switchChain: readonly RateLimitFallbackProvider[] | undefined,
): RateLimitRoundDecision {
  const limited = results.filter(
    (result): result is Extract<ReviewerRoundResult, { outcome: 'rate_limited' }> => result.outcome === 'rate_limited',
  );
  if (limited.length === 0) {
    return { kind: 'aggregate' };
  }
  const fallbacks = new Map<string, ReviewerFallbackReservation>();
  for (const result of limited) {
    const tried = withTried(triedByReviewer.get(result.name) ?? [], result.effective);
    const next = pickNextFallbackProvider(switchChain, result.effective, tried);
    if (next === undefined) {
      return { kind: 'exhausted', reviewer: result.name, tried };
    }
    fallbacks.set(result.name, { previous: result.effective, next, tried: [...tried, next] });
  }
  return {
    kind: 'retry',
    fallbacks,
    rerun: results
      .filter((result) => result.outcome !== 'done')
      .map((result) => result.name),
  };
}
