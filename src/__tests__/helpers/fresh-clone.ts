import type { createSharedClone } from '../../infra/task/clone.js';
import type { WorktreeResult } from '../../infra/task/types.js';

type FreshClone = ReturnType<typeof createSharedClone>;

export function mockFreshClone(result: WorktreeResult): FreshClone {
  return result as FreshClone;
}
