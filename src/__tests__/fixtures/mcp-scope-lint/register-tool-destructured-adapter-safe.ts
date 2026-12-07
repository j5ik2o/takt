// 正例: 承認の登録アダプターを持つ依存を引数で受け取り、分割代入で取り出したアダプターで登録する。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

type ToolDependencies = { registerTool: McpServer['registerTool'] };

export function registerHistoryTool({ registerTool }: ToolDependencies): void {
  registerTool('takt_list_history', { description: 'List history.' }, async () => ({ content: [] }));
}
