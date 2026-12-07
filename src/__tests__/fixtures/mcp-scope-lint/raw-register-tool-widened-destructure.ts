// 負例: McpServer を registerTool だけの依存の型へ広げてから、分割代入で取り出した生の registerTool で道具を登録する。
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

type ToolDependencies = { registerTool: McpServer['registerTool'] };

export function registerGoalTool(server: McpServer): void {
  const dependencies: ToolDependencies = server;
  const { registerTool } = dependencies;
  registerTool.call(server, 'takt_register_goal', { description: 'Register a goal.' }, async () => ({ content: [] }));
}
