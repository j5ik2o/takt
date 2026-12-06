import type { AgentResponse } from '../../models/response.js';
import type { ProviderType } from '../../../shared/types/provider.js';

export type JudgmentMethod = 'structured_output' | 'phase3_tag' | 'ai_judge';

/** Where the limit stopped the judgment: a Phase 3 method, or the Phase 1 turn of a loop monitor judge. */
export type JudgmentRateLimitSource =
  | { readonly phase: 3; readonly method: JudgmentMethod }
  | { readonly phase: 1 };

function describeSource(source: JudgmentRateLimitSource): string {
  return source.phase === 3 ? `Phase 3 (${source.method})` : 'Phase 1';
}

/**
 * A provider rate limit stopped a judgment before it chose a rule. Unlike
 * `RuleDetectionExhaustedError`, no judgment answer was received.
 */
export class JudgmentRateLimitError extends Error {
  constructor(
    readonly stepName: string,
    readonly source: JudgmentRateLimitSource,
    readonly response: AgentResponse,
    readonly provider: ProviderType | undefined,
    readonly model: string | undefined,
  ) {
    super(`Step "${stepName}" hit a provider rate limit during ${describeSource(source)}`);
    this.name = 'JudgmentRateLimitError';
  }
}
