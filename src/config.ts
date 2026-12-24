import { z } from "zod";

const names = z.array(z.string());
const headers = z.record(z.string(), z.string());
const count = z.int().positive();
const model = z.object({
  id: z.string(), baseUrl: z.url(), keyEnv: z.string(),
  contextWindow: count.optional(), maxTokens: count.optional(), imageMaxSide: count.optional()
});
const server = z.object({
  name: z.string(), allow: names, always: names.optional(), tokenFile: z.string().optional(),
  headers: headers.optional(), headerEnv: headers.optional(), timeoutMs: count.optional()
}).and(z.discriminatedUnion("transport", [
  z.object({ transport: z.literal("stdio"), command: z.string(), args: names.optional(), env: headers.optional() }),
  z.object({ transport: z.enum(["http", "sse"]), url: z.url() })
]));
const workspace = z.object({
  id: z.string(), session: z.string(), tokenEnv: z.string().optional(), tokenFile: z.string().optional(),
  paths: z.object({ agents: z.string(), archive: z.string(), memory: z.string(), state: z.string() }),
  model, fallback: model.optional(), mcp: z.array(server).optional(),
  execution: z.object({ socket: z.string(), cwd: z.string(), allow: names.optional() }).optional(),
  permissions: names.optional(), commands: names.optional(), sessions: z.record(z.string(), names).optional(),
  separateRequests: names.optional(), cancelOnRestart: names.optional(), timeoutMs: count.optional(), maxTurns: count.optional(), capacity: count.optional(),
  subagent: z.object({
    tools: names, instructionsFile: z.string(), concurrency: count.optional(), maxTurns: count.optional(), timeoutMs: count.optional()
  }).optional()
});

export const configSchema = z.object({
  listen: z.object({ hostname: z.string().optional(), port: z.int().min(0).max(65535).optional() }).optional(),
  workspaces: z.array(workspace).min(1)
});
export type Workspace = z.infer<typeof workspace>;
export type Server = z.infer<typeof server>;
