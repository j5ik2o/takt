// 負例: テンプレートリテラルの計算キーで、生の McpServer.registerTool に届く。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export function registerGoalTool(server: McpServer): void {
  server[`registerTool`]('takt_register_goal', { description: 'Register a goal.' }, async () => ({ content: [] }));
}
