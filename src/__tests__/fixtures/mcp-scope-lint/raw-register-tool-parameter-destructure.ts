// 負例: McpServer そのものを渡し、引数の分割代入で取り出した生の registerTool で道具を登録する。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export function registerGoalTool(server: McpServer): void {
  const register = ({ registerTool }: McpServer) =>
    registerTool.call(server, 'takt_register_goal', { description: 'Register a goal.' }, async () => ({ content: [] }));
  register(server);
}
