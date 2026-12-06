import type { AgentResponse } from '../../models/response.js';
import { JudgmentRateLimitError } from '../evaluation/JudgmentRateLimitError.js';
import type { StepProviderInfo } from '../types.js';

/** The Phase 1 attempt whose own Phase 3 judgment hit the limit. */
export interface JudgedStepAttempt {
  readonly response: AgentResponse;
  readonly instruction: string;
  readonly providerInfo: StepProviderInfo;
}

/**
 * A normal step's Phase 3 rate limit, raised after its Phase 1 completed. Callers record the
 * step from the attempt (its response, usage, instruction and runtime provider) and take the
 * limit from the judgment.
 */
export class StepJudgmentRateLimitError extends JudgmentRateLimitError {
  constructor(error: JudgmentRateLimitError, readonly attempt: JudgedStepAttempt) {
    super(error.stepName, error.source, error.response, error.provider, error.model);
  }

  /** The attempt's response, marked rate limited with the judgment's limit and without content. */
  limitedResponse(): AgentResponse {
    return {
      ...this.attempt.response,
      status: 'rate_limited',
      content: '',
      error: this.response.error ?? this.message,
      errorKind: 'rate_limit',
      ...(this.response.rateLimitInfo === undefined ? {} : { rateLimitInfo: this.response.rateLimitInfo }),
    };
  }
}
