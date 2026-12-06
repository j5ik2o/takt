import { z } from 'zod/v4';

export const ManagerLifecycleErrorCodeSchema = z.enum(['MANAGER_LIFECYCLE_BUSY', 'MANAGER_LIFECYCLE_CLEANUP_FAILED']);
export type ManagerLifecycleErrorCode = z.infer<typeof ManagerLifecycleErrorCodeSchema>;

export const ManagerLifecycleFailureSchema = z.object({
  codes: z.array(ManagerLifecycleErrorCodeSchema).min(1),
  saved: z.boolean(),
  correlationId: z.uuid(),
}).strict();
export type ManagerLifecycleFailure = z.infer<typeof ManagerLifecycleFailureSchema>;

export function managerLifecycleFailureMessage(failure: Pick<ManagerLifecycleFailure, 'codes' | 'saved'>): string {
  const busy = failure.codes.includes('MANAGER_LIFECYCLE_BUSY');
  const cleanup = failure.codes.includes('MANAGER_LIFECYCLE_CLEANUP_FAILED');
  const prefix = `${failure.codes.join(', ')}: `;
  if (busy && !cleanup) {
    return `${prefix}The manager lifecycle lock is busy. Retry firing the manager once in a separate request after the competing operation completes.`;
  }
  const what = busy ? 'The manager lifecycle lock was busy and releasing an acquired lock failed.' : 'Releasing a manager lifecycle lock failed.';
  return failure.saved
    ? `${prefix}${what} The manager was already fired.`
    : `${prefix}${what} Check whether the manager is fired before retrying.`;
}

/** A fire that failed on its lifecycle locks; codes come from the acquisition and release boundaries. */
export class ManagerLifecycleError extends Error {
  constructor(
    readonly codes: readonly ManagerLifecycleErrorCode[],
    readonly saved: boolean,
    readonly correlationId: string | undefined,
    options?: ErrorOptions,
  ) {
    super(managerLifecycleFailureMessage({ codes: [...codes], saved }), options);
  }
}
