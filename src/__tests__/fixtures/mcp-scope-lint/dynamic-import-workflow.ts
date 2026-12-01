// 負例: 動的 import で生のワークフロー reader を読み込む。
export async function loadDynamically(identifier: string, cwd: string): Promise<unknown> {
  const mod = await import('../../../infra/config/loaders/workflowResolver.js');
  return mod.loadWorkflowByIdentifier(identifier, cwd);
}
