import { z } from "zod";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Origin } from "./extensions/subagent.ts";
import type { Server, Transport } from "./config.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { defineTool, defineExtension } from "@earendil-works/pi-durable";

const inlineBytes = 256 * 1024;

export async function connectClient(config: Exclude<Transport, { transport: "plugin" }>) {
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
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

export async function connectTools(config: Server, workspace: string, plugins: Map<string, Client>) {
  const shared = config.transport === "plugin";
  const client = shared ? plugins.get(config.name) : await connectClient(config);
  if (!client) throw new Error("插件未配置 " + config.name);
  const meta = shared ? { "awsl.dev/workspace": workspace } : undefined;
  const close = () => shared ? undefined : client.close();
  try {
    const tools: ToolRegistration[] = [];
    let cursor;
    do {
      const page = await client.listTools({ cursor, _meta: meta });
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
              _meta: { ...meta, "awsl.dev/requestId": origin.id } }, undefined, {
              timeout: config.timeoutMs ?? 60000, signal: context?.abortSignal
            });
            const {content, isError} = CallToolResultSchema.parse(result);
            const output: (TextContent | ImageContent)[] = [];
            let bytes = 0;
            const ref = content.some(block => block.type === "image") ? (await api.agent(context)).model : undefined;
            const model = ref && api.models.getModel(ref.provider, ref.modelId);
            const limits = imageLimits(model);
            for (const block of content) {
              if (block.type === "text") {
                bytes += Buffer.byteLength(block.text);
                output.push({ type: "text", text: block.text });
              } else if (block.type === "image" && model?.input.includes("image")) {
                const { data, mimeType } = block;
                if (data.length > limits.maxBytes) throw new Error("MCP 图片超过模型大小限制");
                const { format, width, height } = await new Bun.Image(Buffer.from(data, "base64")).metadata();
                if (!["png", "jpeg", "gif", "webp"].includes(format) || mimeType !== "image/" + format)
                  throw new Error("MCP 图片格式不支持或与声明不符");
                if (width > limits.maxWidth || height > limits.maxHeight) throw new Error("MCP 图片超过模型尺寸限制");
                output.push({ type: "image", data, mimeType });
              }
            }
            if (!output.length) throw new Error("没有可用的 MCP 内容，图片需要启用视觉模型和 imageMaxSide");
            if (bytes <= inlineBytes) return { output, isError };
            if (origin.child || !api.env || !(await api.agent(context)).tools.some(tool => tool.name === "write")) throw new Error("工具结果过大，请分页或缩小查询范围");
            const path = api.env.cwd + "/tool-result-" + crypto.randomUUID() + ".txt";
            const texts = output.filter(block => block.type === "text");
            const text = texts.length === 1 && texts[0] ? texts[0].text : JSON.stringify(texts);
            const saved = await api.env.writeFile(path, text, context);
            if (!saved.ok) throw new Error("工具结果过大且写入失败，请分页查询");
            const file: TextContent = { type: "text", text: JSON.stringify({
              path, bytes: Buffer.byteLength(text), hint: "完整结果已保存。按需读取文件或缩小查询范围分页重查。"
            }) };
            return { output: output.filter(block => block.type === "image" || block === texts[0])
              .map(block => block.type === "text" ? file : block), isError };
          }
        }));
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { extension: defineExtension({ name: config.name, tools }), close };
  } catch (error) {
    await close();
    throw error;
  }
}
