// 負例: 補間の無いテンプレートリテラルで台帳の生の reader を動的に import する。
export async function listAll(globalConfigDirectory: string): Promise<number> {
  const registry = await import(`../../../infra/config/global/workspaceRegistry.js`);
  return (await registry.readWorkspaceRegistry(globalConfigDirectory)).length;
}
