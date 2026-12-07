// 負例: 代入式の分割代入で取り出した生の McpServer.registerTool で道具を登録する。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export function registerGoalTool(server: McpServer): void {
  let raw: McpServer['registerTool'];
  ({ registerTool: raw } = server);
  raw.call(server, 'takt_register_goal', { description: 'Register a goal.' }, async () => ({ content: [] }));
}
