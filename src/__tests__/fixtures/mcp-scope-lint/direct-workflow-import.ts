// 負例: ワークフローの生の reader を直接 import する。
import { loadWorkflowByIdentifier } from '../../../infra/config/loaders/workflowResolver.js';

export function readRawWorkflow(identifier: string, cwd: string): unknown {
  return loadWorkflowByIdentifier(identifier, cwd);
}
