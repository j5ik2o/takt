// 負例: barrel（src/infra/config/index.ts）経由で生のワークフロー reader を import する。
import { listWorkflows, loadWorkflowByIdentifier } from '../../../infra/config/index.js';

export function readViaBarrel(identifier: string, cwd: string): unknown {
  return { list: listWorkflows(cwd), workflow: loadWorkflowByIdentifier(identifier, cwd) };
}
