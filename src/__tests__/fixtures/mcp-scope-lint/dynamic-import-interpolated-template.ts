// 負例: 補間のあるテンプレートリテラルで、台帳の生の reader のモジュールを動的に import する。
export async function listAll(globalConfigDirectory: string, name: string): Promise<number> {
  const registry = await import(`../../../infra/config/global/${name}.js`) as typeof import('../../../infra/config/global/workspaceRegistry.js');
  return (await registry.readWorkspaceRegistry(globalConfigDirectory)).length;
}
