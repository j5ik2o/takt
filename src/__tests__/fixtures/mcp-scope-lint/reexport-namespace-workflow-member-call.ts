// 負例: barrel の名前空間 import 経由で、ネストした名前空間再 export の reader を呼ぶ。
import * as barrel from './reexport-namespace-workflow-source.js';

export function readViaNestedNamespace(cwd: string): unknown {
  return barrel.ns.loadWorkflowByIdentifier('default', cwd);
}
