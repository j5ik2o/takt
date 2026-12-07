// 正例: 読み取りだけの道具も、引数で受け取った承認の登録アダプターで登録する（今の directorGoalRegistration.ts の形）。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export function registerHistoryTool(registerTool: McpServer['registerTool']): void {
  registerTool('takt_list_history', { description: 'List history.' }, async () => ({ content: [] }));
}
