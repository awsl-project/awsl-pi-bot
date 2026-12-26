import { z } from "zod";
import { DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";

const names = z.array(z.string());
const headers = z.record(z.string(), z.string());
const count = z.int().positive();
const model = z.object({
  id: z.string(), baseUrl: z.url(), keyEnv: z.string(),
  contextWindow: count.default(500000), maxTokens: count.optional(), imageMaxSide: count.optional()
});
const plugin = z.object({ command: z.string().min(1), args: names.optional(), env: headers.optional() });
const transport = z.discriminatedUnion("transport", [
  plugin.extend({ transport: z.literal("stdio") }),
  z.object({ transport: z.literal("plugin") }),
  z.object({ transport: z.enum(["http", "sse"]), url: z.url() })
]);
const server = z.object({
  name: z.string(), allow: names, always: names.optional(), tokenFile: z.string().optional(),
  headers: headers.optional(), headerEnv: headers.optional(), timeoutMs: count.optional()
}).and(transport);
const workspace = z.object({
  id: z.string(), session: z.string(), tokenEnv: z.string().optional(), tokenFile: z.string().optional(),
  paths: z.object({ agents: z.string(), archive: z.string(), memory: z.string(), state: z.string() }),
  model, fallback: model.optional(), mcp: z.array(server).optional(),
  searchGroups: z.array(z.object({
    tools: names.nonempty(), limit: count.optional(), stopOnError: z.boolean().optional()
  })).optional(),
  idleArchiveMinutes: count.optional(), summaryToolChars: count.optional(),
  compaction: z.strictObject({
    reserveTokens: count, backgroundTokens: z.int().nonnegative(), keepRecentTokens: count.optional()
  }).optional(),
  execution: z.object({ slot: z.int().min(0).max(8), cwd: z.string().startsWith("/"), allow: names.optional() }).optional(),
  permissions: names.optional(), commands: names.optional(), sessions: z.record(z.string(), names).optional(),
  separateRequests: names.optional(), cancelOnRestart: names.optional(), timeoutMs: count.optional(), maxTurns: count.optional(), capacity: count.optional(),
  subagent: z.object({
    tools: names, instructionsFile: z.string(), concurrency: count.optional(), maxTurns: count.optional(), timeoutMs: count.optional()
  }).optional()
}).refine(({ compaction, model, fallback }) => {
  if (!compaction) return true;
  const { reserveTokens, backgroundTokens, keepRecentTokens } = { ...DEFAULT_COMPACTION_POLICY, ...compaction };
  return [model, fallback].every(m => !m || m.contextWindow - reserveTokens - backgroundTokens > keepRecentTokens);
}, "压缩起点必须大于近期保留量，请检查主备上下文窗口");

export const configSchema = z.object({
  listen: z.object({ hostname: z.string().optional(), port: z.int().min(0).max(65535).optional() }).optional(),
  plugins: z.record(z.string(), plugin).optional(),
  workspaces: z.array(workspace).min(1)
});
export type Workspace = z.infer<typeof workspace>;
export type Server = z.infer<typeof server>;
export type Transport = z.infer<typeof transport> & { headers?: Record<string, string> };
