import { z } from 'zod/v4';

export const PrCiFailureSchema = z.object({
  number: z.number().int().positive(),
  headSha: z.string().regex(/^[0-9a-f]{40}$/i),
  complete: z.boolean(),
  checks: z.array(z.object({
    name: z.string(),
    run: z.object({
      id: z.number().int().positive(), attempt: z.number().int().positive(),
      headSha: z.string().regex(/^[0-9a-f]{40}$/i), url: z.string().url(),
    }),
    jobs: z.array(z.object({
      id: z.number().int().positive(), name: z.string(), url: z.string().url(), log: z.string().optional(),
      // Cancelled mid-execution after a sibling job in the same run failed (e.g. fail-fast): --log-failed has no log.
      cancelledBySibling: z.boolean().optional(),
    })),
  })),
  // Failed checks with no Actions log reference (commit statuses, third-party checks).
  // They stay failed; they are listed apart from evidence that should exist but could not be read.
  external: z.array(z.object({ name: z.string(), url: z.string().nullable().optional() })).optional(),
  unavailable: z.array(z.object({ name: z.string(), url: z.string().nullable().optional(), reason: z.string() })),
  // #292 common verdict, recorded from the same saved input so `refresh_ci` routes on it instead of the raw
  // complete/logCount fields. `logged`: at least one usable log; `rerun-only`: resolved with no insufficiency and
  // no log; `insufficient`: any missing, unknown or conflicting evidence. An old workflow copy ignores it.
  evidenceVerdict: z.enum(['logged', 'rerun-only', 'insufficient']).optional(),
});

export const PrCiRerunSchema = z.object({
  number: z.number().int().positive(),
  headSha: z.string().regex(/^[0-9a-f]{40}$/i),
  runs: z.array(z.object({
    id: z.number().int().positive(), attempt: z.number().int().positive(), url: z.string().url().optional(),
  })).min(1),
});

export type PrCiFailure = z.infer<typeof PrCiFailureSchema>;
export type PrCiRerun = z.infer<typeof PrCiRerunSchema>;

export function ciFailureRunKey(run: PrCiFailure['checks'][number]['run']): string {
  const url = new URL(run.url);
  return JSON.stringify([url.origin, url.pathname.split('/').slice(0, 3), run.id, run.attempt]);
}

export function ciFailureRunsWithLogs(failure: Pick<PrCiFailure, 'checks'>): Set<string> {
  return new Set(
    failure.checks
      .filter(({ jobs }) => jobs.some((job) => job.log !== undefined && job.log.trim().length > 0))
      .map(({ run }) => ciFailureRunKey(run)),
  );
}

export interface PrCiCheck {
  kind: 'CheckRun' | 'StatusContext';
  name: string;
  url: string | null;
  finished: boolean;
  passed: boolean;
}

export interface PrCiRerunResult extends PrCiRerun {
  success: boolean;
  failed: boolean;
  headChanged?: boolean;
  error?: string;
  /**
   * #292 per-target outcome (design "作用結果と試行枠"): each run's request is `delivered` when GitHub
   * accepted its rerun, `notSent` when the send never happened, and `unknown` when a send was attempted but its
   * result is not known. A partial send keeps the delivered prefix and stops the rest, so the caller can record
   * which runs were already applied and which were never sent.
   */
  runOutcomes?: Array<{ id: number; attempt: number; status: 'delivered' | 'notSent' | 'unknown' }>;
}

export function invalidateRestoredCiFailure(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const number = record.number;
  const headSha = record.headSha;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return undefined;
  if (typeof headSha !== 'string' || headSha.length === 0) return undefined;
  const fixRounds = typeof record.fixRounds === 'number' ? record.fixRounds : 0;
  const rerunCount = typeof record.rerunCount === 'number' ? record.rerunCount : 0;
  const recoveryError = record.recoveryError;
  const unavailable = [{ name: 'CI', reason: 'CI evidence saved before the resume is not reused' }];
  return {
    number,
    headSha,
    complete: false,
    checks: [],
    logCount: 0,
    unavailable,
    fixRounds,
    rerunCount,
    recoveryError,
    promptEvidence: `CI evidence saved before the resume is not reused for PR #${number}, HEAD ${headSha}. Return insufficient_evidence; do not rerun CI.`,
    details: JSON.stringify({ unavailable, recoveryError }),
  };
}
