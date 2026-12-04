// 正例: 承認済みの workflow / config reader だけを呼ぶ。
import type { Approved } from '../../../features/mcp/scope/approval.js';
import * as readers from '../../../features/mcp/scope/readers.js';

export function readApprovedWorkflowSummary(
  workflowApproval: Approved<'workflow'>,
  configApproval: Approved<'config'>,
): unknown {
  return {
    workflow: readers.readApprovedWorkflow(workflowApproval, configApproval, { identifier: 'default' }),
    workflows: readers.listApprovedWorkflows(workflowApproval, configApproval, {}),
    runtime: readers.readApprovedRuntimeAssignments(configApproval, { configuredNames: [] }),
    snapshot: readers.readApprovedConfigSnapshot(configApproval),
  };
}
