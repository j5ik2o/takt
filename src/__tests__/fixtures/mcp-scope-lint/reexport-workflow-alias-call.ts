// 負例: 別名の再 export を経て、生のワークフロー reader を呼ぶ。
import { readAnyWorkflow } from './reexport-workflow-alias-source.js';

export function readAliasedWorkflow(identifier: string, cwd: string): unknown {
  return readAnyWorkflow(identifier, cwd);
}
