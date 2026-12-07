// 負例: 承認の登録アダプターを受け取らず、生の McpServer.registerTool で道具を登録する（#394 で入りかけた形）。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export function registerGoalTool(server: McpServer): void {
  server.registerTool('takt_register_goal', { description: 'Register a goal.' }, async () => ({ content: [] }));
}
