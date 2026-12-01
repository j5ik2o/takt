import { assertCwdAllowedByMcpRoot, errorResult, type McpOperationDependencies } from './operations.js';
import { pagedResult } from './response.js';
import { approvalInvalidError } from './scope/publicDiagnostics.js';
import { readApprovedWorkflow } from './scope/readers.js';
import type { GetWorkflowInput } from './schemas.js';

export function getTaktWorkflow(input: GetWorkflowInput, deps: McpOperationDependencies) {
  try {
    assertCwdAllowedByMcpRoot(input.cwd, deps.allowedProjectRoot);
    if (deps.workflowApproval === undefined || deps.configApproval === undefined) {
      throw approvalInvalidError();
    }
    const workflow = readApprovedWorkflow(deps.workflowApproval, deps.configApproval, {
      identifier: input.workflow,
      callPath: input.callPath,
    });
    const offset = input.offset ?? 0;
    const selected = workflow.steps.slice(offset, offset + (input.limit ?? 50));
    return pagedResult('steps', selected, workflow.steps.length, offset, false, {
      name: workflow.name,
      path: workflow.path,
      description: workflow.description,
      initialStep: workflow.initialStep,
    });
  } catch (error) {
    return errorResult('Workflow read failed', error);
  }
}
