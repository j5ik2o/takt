// 正例: 承認済みの workflow / config reader だけを呼ぶ。
import type { Approved } from '../../../features/mcp/scope/approval.js';
import * as readers from '../../../features/mcp/scope/readers.js';

export function readApprovedWorkflowSummary(
  workflowApproval: Approved<'workflow'>,
  configApproval: Approved<'config'>,
): unknown {
  const scopeReaders = readers as Record<string, (...args: unknown[]) => unknown>;
  return {
    workflow: scopeReaders.readApprovedWorkflow?.(workflowApproval, configApproval, { identifier: 'default' }),
    workflows: scopeReaders.listApprovedWorkflows?.(workflowApproval, configApproval, {}),
    runtime: scopeReaders.readApprovedRuntimeAssignments?.(configApproval, { configuredNames: [] }),
    snapshot: scopeReaders.readApprovedConfigSnapshot?.(configApproval),
  };
}
