#!/usr/bin/env node
/**
 * toutiao-ops MCP Server —— 统一工具协议的 MCP 适配层
 *
 * 本文件不再定义任何工具能力，只负责：
 *   1. 从 protocol.mjs 读取唯一协议，自动注册全部 tool
 *   2. 把协议的统一返回 { ok, data, error } 转成 MCP 的 content 格式
 *
 * 新增/修改工具请改 protocol.mjs，MCP 与网页工作台会同时生效。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { TOOLS, PROTOCOL_VERSION, schemaShape, invokeTool } from './protocol.mjs';

const server = new McpServer({
  name: 'toutiao-ops',
  version: PROTOCOL_VERSION,
});

// 从协议自动注册全部工具（当前 20 个）
for (const [name, tool] of Object.entries(TOOLS)) {
  server.tool(
    name,
    tool.description,
    schemaShape(name),
    async (params) => {
      const r = await invokeTool(name, params);
      const text = r.ok
        ? (typeof r.data === 'string' ? r.data : JSON.stringify(r.data, null, 2))
        : `调用失败: ${r.error || JSON.stringify(r.data)}`;
      return { content: [{ type: 'text', text }], isError: !r.ok };
    }
  );
}

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('MCP server 启动失败:', err);
  process.exit(1);
});
