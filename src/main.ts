import { configSchema } from "./config.ts";
import type { Client } from "./api.ts";
import { constants } from "node:fs";
import { mkdir, open, readFile, realpath, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { sandboxEnvironment } from "./environment.ts";
import { startApi } from "./api.ts";
import { openAgent } from "./agent.ts";
import { createModel } from "./model.ts";
import { connectClient, connectTools } from "./mcp.ts";

const file = process.argv[2] && resolve(process.argv[2]);
const base = file ? dirname(file) : "/opt/defaults";
const config = configSchema.parse(file ? parse(await readFile(file, "utf8")) : {
  listen: { hostname: "0.0.0.0", port: 8080 },
  workspaces: [{
    id: "default", session: "chat", tokenEnv: "BOT_TOKEN",
    execution: { slot: 0, cwd: "/", allow: ["read", "write", "edit"] },
    model: { id: process.env.MODEL_ID, baseUrl: process.env.MODEL_BASE_URL, keyEnv: "API_KEY" },
    paths: {
      agents: "AGENTS.md", archive: "archive.md",
      memory: "/data/memory", state: "/data/state"
    }
  }]
});
const clients = new Map<string, Client>();
const ids = new Set<string>();
const paths = new Set<string>();
const resources: { close(): void | Promise<void> }[] = [];
const directories = new Set<string>();
async function reserve(path: string) {
  const info = await stat(path, { bigint: true });
  const id = info.dev + "/" + info.ino;
  if (!info.isDirectory() || directories.has(id)) throw new Error("工作区目录重复绑定或无效");
  directories.add(id);
}
const plugins = new Map<string, Awaited<ReturnType<typeof connectClient>>>();
let stopping = false;
for (const [name, plugin] of Object.entries(config.plugins ?? {})) {
  const client = await connectClient({ ...plugin, transport: "stdio" });
  client.onclose = () => {
    if (!stopping) {
      console.error("插件意外退出", name);
      process.exit(1);
    }
  };
  plugins.set(name, client);
  resources.push(client);
}

for (const ws of config.workspaces) {
  const token = ws.tokenFile ? (await readFile(ws.tokenFile, "utf8")).trim() : ws.tokenEnv && process.env[ws.tokenEnv];
  if (!token || !ws.id || !ws.session || ids.has(ws.id) || clients.has("Bearer " + token))
    throw new Error("缺少工作区身份或重复绑定");
  ids.add(ws.id);
  const locations = { memory: "", state: "", agents: "" };
  for (const name of ["memory", "state", "agents"] as const) {
    const configured = resolve(base, ws.paths[name]);
    if (name !== "agents") await mkdir(configured, { recursive: true, mode: 0o700 });
    const path = await realpath(configured);
    for (const prior of paths) {
      if (path === prior || path.startsWith(prior + "/") || prior.startsWith(path + "/"))
        throw new Error("工作区路径重叠");
    }
    if (name !== "agents") await reserve(path);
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
    const mcp = await connectTools({ ...server, headers }, ws.id, plugins);
    resources.push(mcp);
    extensions.push(mcp.extension);
  }
  let environment;
  if (ws.execution) {
    const { slot, cwd } = ws.execution;
    if (!(await stat(`/run/pi/${slot}.sock`)).isSocket()) throw new Error("工作区沙箱缺失");
    if (file) {
      const root = `/jails/${slot}`;
      if (slot === 0) {
        if (cwd !== "/workspace" || !ws.execution.allow || ws.execution.allow.includes("bash"))
          throw new Error("文件沙箱配置无效");
      } else {
        const entries = await readdir(root + "/workspaces");
        if (entries.length !== 1 || cwd !== "/workspaces/" + entries[0])
          throw new Error("沙箱挂载与工作目录不匹配");
      }
      await reserve(root + cwd);
    }
    environment = sandboxEnvironment(slot, cwd);
    resources.push(environment);
  }
  const agent = await openAgent({
    ...createModel(ws.model, ws.fallback), env: environment?.env, executionAllow: ws.execution?.allow, commands: ws.commands, searchGroups: ws.searchGroups, isolated: ws.permissions?.includes("isolated"),
    archiveDir: locations.memory, separateRequests: ws.separateRequests, cancelOnRestart: ws.cancelOnRestart, session: ws.session, sessions: ws.sessions, permissions: ws.permissions, archivePrompt, subagent,
    compaction: ws.compaction, idleArchiveMinutes: ws.idleArchiveMinutes, summaryToolChars: ws.summaryToolChars, timeoutMs: ws.timeoutMs, capacity: ws.capacity, maxTurns: ws.maxTurns,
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
  stopping = true;
  await server.stop(true);
  for (const resource of resources.reverse()) await resource.close();
  process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
