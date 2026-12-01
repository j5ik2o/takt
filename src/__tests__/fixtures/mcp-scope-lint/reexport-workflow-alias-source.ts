// 別名の再 export。呼ぶ側の reexport-workflow-alias-call.ts だけに規則を適用する。
export { loadWorkflowByIdentifier as readAnyWorkflow } from '../../../infra/config/loaders/workflowResolver.js';
