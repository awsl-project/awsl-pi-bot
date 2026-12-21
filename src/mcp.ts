import { z } from "zod";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Origin } from "./extensions/subagent.ts";
import type { Server } from "./config.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { defineTool, defineExtension } from "@earendil-works/pi-durable";

const inlineBytes = 256 * 1024;

export async function connectTools(config: Server) {
  if (!["stdio", "http", "sse"].includes(config.transport)) throw new Error("未知 MCP 传输");
  const transport = config.transport === "stdio"
    ? new StdioClientTransport({ command: config.command, args: config.args, env: config.env })
    : config.transport === "sse" ? new SSEClientTransport(new URL(config.url), {
        requestInit: { headers: config.headers },
        eventSourceInit: { fetch: (url, init) => fetch(url,{ ...init, headers: { ...init.headers,...config.headers }, redirect: "error" }) }
      })
    : new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
  const client = new Client({ name: "awsl-pi-bot", version: "0.1" });
  try {
    await client.connect(transport);
    const tools: ToolRegistration[] = [];
    let cursor;
    do {
      const page = await client.listTools({ cursor });
      for (const item of page.tools) {
        if (!config.allow.includes(item.name)) continue;
        tools.push(defineTool({
          name: item.name,
          description: item.description ?? item.name,
          deferred: config.always?.includes(item.name) ? undefined : true,
          parameters: item.inputSchema,
          outputLimits: { maxBytes: inlineBytes, maxLines: inlineBytes },
          async execute(args, api, context) {
            const origin = await api.snapshot(Origin, api.conversationId, context);
            if (!origin?.id) throw new Error("缺少会话身份");
            if (!config.allow.includes(item.name)) throw new Error("工具未授权");
            const result = await client.callTool({ name: item.name, arguments: z.record(z.string(), z.unknown()).parse(args),
              _meta: { "awsl.dev/requestId": origin.id } }, undefined, {
              timeout: config.timeoutMs ?? 60000, signal: context?.abortSignal
            });
            const {content, isError} = CallToolResultSchema.parse(result);
            const output = content.filter(block => block.type === "text");
            if (!output.length) throw new Error("仅接收文本和文件引用");
            const bytes = output.reduce((n, block) => n + Buffer.byteLength(block.text), 0);
            if (bytes <= inlineBytes)
              return { output: output.map(({ text }) => ({ type: "text", text })), isError };
            if (origin.child || !api.env || !(await api.agent(context)).tools.some(tool => tool.name === "write")) throw new Error("工具结果过大，请分页或缩小查询范围");
            const path = api.env.cwd + "/tool-result-" + crypto.randomUUID() + ".txt";
            const text = output.length === 1 && output[0] ? output[0].text : JSON.stringify(output);
            const saved = await api.env.writeFile(path, text, context);
            if (!saved.ok) throw new Error("工具结果过大且写入失败，请分页查询");
            return { output: [{ type: "text", text: JSON.stringify({
              path, bytes: Buffer.byteLength(text), hint: "完整结果已保存。按需读取文件或缩小查询范围分页重查。"
            }) }], isError };
          }
        }));
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { extension: defineExtension({ name: config.name, tools }), close: () => client.close() };
  } catch (error) {
    await client.close();
    throw error;
  }
}
