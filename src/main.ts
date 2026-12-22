import { configSchema } from "./config.ts";
import type { Client } from "./api.ts";
import { constants } from "node:fs";
import { mkdir, open, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { remoteEnvironment } from "./environment.ts";
import { startApi } from "./api.ts";
import { openAgent } from "./agent.ts";
import { createModel } from "./model.ts";
import { connectTools } from "./mcp.ts";

const file = process.argv[2] && resolve(process.argv[2]);
const base = file ? dirname(file) : "/opt/defaults";
const config = configSchema.parse(file ? parse(await readFile(file, "utf8")) : {
  listen: { hostname: "0.0.0.0", port: 8080 },
  workspaces: [{
    id: "default", session: "chat", tokenEnv: "BOT_TOKEN",
    model: { id: process.env.MODEL_ID, baseUrl: process.env.MODEL_BASE_URL, keyEnv: "API_KEY" },
    paths: {
      agents: "AGENTS.md", archive: "archive.md",
      workspace: "/data/workspace", memory: "/data/memory", state: "/data/state"
    }
  }]
});
const clients = new Map<string, Client>();
const ids = new Set<string>();
const paths = new Set<string>();
const resources: { close(): void | Promise<void> }[] = [];
const sockets = new Set<string>();

for (const ws of config.workspaces) {
  const token = ws.tokenFile ? (await readFile(ws.tokenFile, "utf8")).trim() : ws.tokenEnv && process.env[ws.tokenEnv];
  if (!token || !ws.id || !ws.session || ids.has(ws.id) || clients.has("Bearer " + token))
    throw new Error("缺少工作区身份或重复绑定");
  ids.add(ws.id);
  const locations = { workspace: "", memory: "", state: "", agents: "" };
  for (const name of ["workspace", "memory", "state", "agents"] as const) {
    const configured = resolve(base, ws.paths[name]);
    if (name !== "agents") await mkdir(configured, { recursive: true, mode: 0o700 });
    const path = await realpath(configured);
    for (const prior of paths) {
      if (name === "agents" && prior === locations.workspace) continue;
      if (path === prior || path.startsWith(prior + "/") || prior.startsWith(path + "/"))
        throw new Error("工作区路径重叠");
    }
    paths.add(path);
    locations[name] = path;
  }
  const instructions = await readFile(locations.agents, "utf8");
  const prompt = (path: string) => readFile(resolve(base, path), "utf8");
  const archivePrompt = await prompt(ws.paths.archive);
  const subagent = ws.subagent && { ...ws.subagent, prompt: await prompt(ws.subagent.instructionsFile) };
  const extensions = [];
  for (const server of ws.mcp ?? []) {
    const headers = { ...server.headers };
    if (server.tokenFile) headers.Authorization = "Bearer " + (await readFile(server.tokenFile, "utf8")).trim();
    for (const [key, env] of Object.entries(server.headerEnv ?? {})) {
      const value = process.env[env];
      if (!value) throw new Error("缺少 MCP 凭据");
      headers[key] = value;
    }
    const mcp = await connectTools({ ...server, headers });
    resources.push(mcp);
    extensions.push(mcp.extension);
  }
  let environment;
  if (ws.execution) {
    const socket = await realpath(resolve(base, ws.execution.socket));
    if (sockets.has(socket)) throw new Error("工作区执行器重复绑定");
    sockets.add(socket);
    environment = remoteEnvironment(socket, ws.execution.cwd);
    resources.push(environment);
  }
  const agent = await openAgent({
    ...createModel(ws.model, ws.fallback), env: environment?.env, executionAllow: ws.execution?.allow, commands: ws.commands, isolated: ws.permissions?.includes("isolated"),
    archiveDir: locations.memory, separateRequests: ws.separateRequests, session: ws.session, sessions: ws.sessions, permissions: ws.permissions, archivePrompt, subagent,
    timeoutMs: ws.timeoutMs, capacity: ws.capacity, maxTurns: ws.maxTurns,
    memory: async () => {
      const name = join(locations.memory,"MEMORY.md");
      try {
        const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.nlink !== 1) throw new Error("记忆文件无效");
          const { buffer, bytesRead } = await file.read(Buffer.alloc(64000));
          const text = buffer.toString("utf8", 0, bytesRead);
          return text.length <= 16000 ? text : text.slice(0, 16000) + "\n[余下记忆请按需读取 memory/MEMORY.md]";
        } finally {
          await file.close();
        }
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
        throw error;
      }
    }, path: join(locations.state, "session.sqlite"), instructions, extensions
  });
  resources.push(agent);
  clients.set("Bearer " + token, { accepts: agent.accepts, inbox: agent.inbox, feed: agent.feed, permissions: ws.permissions ?? [] });
}
const server = startApi(token => clients.get(token), config.listen);
console.log("Agent API", server.url.origin, "工作区", clients.size);
async function shutdown() {
  await server.stop(true);
  for (const resource of resources.reverse()) await resource.close();
  process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
