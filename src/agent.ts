import type { Conversation, Extension, SettledSubmissionRecord, ToolRegistration } from "@earendil-works/pi-durable";
import type { RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { Workspace } from "./config.ts";
import type { createModel } from "./model.ts";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { Database } from "bun:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { searchPolicy } from "./extensions/search.ts";
import { sessionRouter } from "./sessions.ts";
import { createArchive } from "./memory.ts";
import { imageHistory } from "./extensions/images.ts";
import { messages, messageFeed } from "./extensions/messages.ts";
import { createInbox } from "./inbox.ts";
import { CodingTools, imageLimits } from "@earendil-works/pi-durable/tools";
import { silence, Origin, textOf, answerText, delegatedAnswer, subagentExtension } from "./extensions/subagent.ts";

type Options = Pick<Workspace, "session" | "sessions" | "searchGroups" | "compaction" | "idleArchiveMinutes" | "summaryToolChars" | "permissions" | "commands" | "maxTurns" |
  "separateRequests" | "cancelOnRestart" | "timeoutMs" | "capacity"> & ReturnType<typeof createModel> & {
  path: string;
  instructions: string;
  archiveDir: string;
  archivePrompt: string;
  memory: () => Promise<string>;
  extensions: Extension[];
  env?: RemoteExecutionEnv;
  executionAllow?: string[];
  isolated?: boolean;
  subagent?: NonNullable<Workspace["subagent"]> & { prompt: string };
};

export async function openAgent({ path, session = "chat", sessions, searchGroups, permissions, models, model, fallback, instructions, extensions = [],
  env, executionAllow, compaction, idleArchiveMinutes = 15, summaryToolChars, maxTurns = 64,
  subagent, memory, archiveDir, archivePrompt, separateRequests = [], cancelOnRestart = [], timeoutMs = 300000, capacity = 20, isolated = false, commands = [] }: Options) {
  const db = new Database(path === ":memory:" ? path : path + ".queue");
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS stats (id TEXT PRIMARY KEY, n INTEGER)");
  async function complete(text: string, signal: AbortSignal, systemPrompt = instructions, selected = model): Promise<string> {
    const target = models.getModel(selected.provider, selected.modelId);
    if (!target) throw new Error("模型不存在");
    const response = await models.complete(target, {
      systemPrompt,
      messages: [{ role: "user", content: text, timestamp: Date.now() }]
    }, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
    if (response.stopReason !== "stop" || !textOf(response).trim()) {
      if (fallback && selected === model && isRetryableAssistantError(response) && !signal.aborted)
        return complete(text,signal,systemPrompt,fallback);
      throw new Error("独立任务失败");
    }
    return textOf(response);
  }
  if ([...Object.values(sessions ?? {}), subagent?.tools].some(names => names?.includes(silence.name)))
    extensions = [...extensions, { name: "app.silence", tools: [silence] }];
  const childTools = new Set(subagent?.tools ?? []);
  function register(tool: ToolRegistration): ToolRegistration {
    return {
      ...tool,
      async execute(args, api, context) {
        const origin = await api.snapshot(Origin, api.conversationId, context);
        if (!origin?.id) throw new Error("缺少会话身份");
        const permitted = origin.child
          ? childTools.has(tool.name) && (origin.tool ? origin.tool === tool.name : delegated.has(tool.name))
          : router.permits(origin, tool);
        if (!permitted) throw new Error("当前会话未授权");
        if (!origin.child && !origin.used) {
          await api.commit(async tx => { (await tx.doc(Origin, api.conversationId)).used = true; }, context);
        }
        return tool.execute(args, api, context);
      }
    };
  }
  const registry = createRegistry();
  const archive = createArchive(db, archiveDir, complete, separateRequests, archivePrompt, summaryToolChars);
  registry.install(archive.extension);
  if (searchGroups?.length) registry.install(searchPolicy(searchGroups));
  const images = await imageHistory(path, imageLimits(models.getModel(model.provider, model.modelId)));
  registry.install(images.extension);
  const names = new Set(["tool_search"]);
  const installed = new Set(["tool-search", images.extension.name]);
  const coding = env ? (CodingTools.tools ?? []).filter(t => !executionAllow || executionAllow.includes(t.name)) : [];
  if (executionAllow && (!Array.isArray(executionAllow) || coding.length !== executionAllow.length))
    throw new Error("原生工具白名单无效");
  if (coding.length) {
    installed.add(CodingTools.name);
    for (const tool of coding) names.add(tool.name);
    registry.install({ ...CodingTools, tools: coding.map(register) });
  }
  if (extensions.length) registry.install(createToolSearchExtension());
  const allowed = extensions.flatMap(ext => ext.tools ?? []).filter(tool => childTools.has(tool.name));
  const delegated = new Set(allowed.map(t => t.name));
  const native = coding.filter(t => childTools.has(t.name));
  if (subagent && (!childTools.size || allowed.length + native.length !== childTools.size))
    throw new Error("子会话工具缺失或未授权");
  const all = subagent ? [...extensions, subagentExtension({ ...subagent, instructions: instructions + "\n" + subagent.prompt }, allowed, native)] : extensions;
  for (const extension of [messages, ...all]) {
    if (installed.has(extension.name)) throw new Error("扩展重名");
    installed.add(extension.name);
    for (const tool of extension.tools ?? []) {
      if (names.has(tool.name)) throw new Error("工具重名");
      names.add(tool.name);
    }
    registry.install({ ...extension, tools: extension.tools?.map(register) });
  }
  const storage = await openNodeSqliteStorage(path);
  await images.migrate();
  const harness = await Harness.open(storage, {
    models, registry, env: env ? () => env : undefined, settings: { compaction, contextRetentionMs: 60000, documentRetentionMs: 60000 }
  }, ctx);
  const router = sessionRouter({ session, sessions, permissions }, extensions, delegated);
  if (cancelOnRestart.length) {
    const { tasks, submissions } = await harness.inspect(ctx);
    for (const item of submissions) {
      if (item.status !== "queued") continue;
      const origin = await harness.snapshot(Origin, item.conversationId, ctx);
      if (origin?.session && cancelOnRestart.includes(origin.session)) await harness.abortSubmission(item.id, ctx);
    }
    for (const { record } of tasks) {
      const origin = await harness.snapshot(Origin, record.conversationId, ctx);
      if (origin?.session && cancelOnRestart.includes(origin.session)) await harness.abortTask(record.id, ctx);
    }
  }
  await archive.importActivity(harness, router);
  async function resolve(root: Conversation, result: SettledSubmissionRecord, id: string, signal: AbortSignal) {
    const pending = await delegatedAnswer(harness, id, signal);
    if (pending) return pending;
    if (result.status !== "done" || result.answer === undefined) throw new Error("请求未完成");
    return answerText(await root.commit(tx => tx.entry(AssistantEntry, result.answer), ctx));
  }
  const inbox = createInbox(async (event, signal, recovering) => {
    const { id, text } = event;
    if (event.isolated) {
      if (recovering || !isolated) throw new Error("未授权独立请求");
      return complete(text, signal);
    }
    const { conversation: root, tools } = await router.open(harness, event.session, separateRequests.includes(event.session) ? id : undefined);
    const counter = event.session === session ? "turns" : event.session + ":turns";
    const turns = () => db.query<{n: number}, [string]>("SELECT n FROM stats WHERE id=?").get(counter)?.n ?? 0;
    if (recovering) {
      const record = await root.commit(tx => tx.submissionByRequest(root.id, id), ctx);
      if (!record) throw new Error("请求已中断");
      if (record.status === "done" || record.status === "unanswered") return resolve(root, record, id, signal);
    }
    if (commands.includes(text)) {
      if (recovering) throw new Error("命令已中断");
      if (text === "/help") return commands.join(" ");
      if (text === "/status") return "会话累计轮次 " + turns();
      if (text === "/model") return model.modelId;
      if (text === "/new" || text === "/compact") {
        await archive.compact(root, signal, text === "/new");
        db.query("DELETE FROM stats WHERE id=?").run(counter);
        return text === "/new" ? "已开始新对话" : "已检查并压缩上下文";
      }
    }
    archive.touch(root, event.session);
    if (!recovering) {
      const prompt = memory ? instructions + "\n" + await memory() : instructions;
      await root.configure({ model, instructions: prompt, maxTurns, ...tools }, ctx);
      db.query("INSERT INTO stats VALUES(?,1) ON CONFLICT(id) DO UPDATE SET n=n+1").run(counter);
      await root.commit(async tx => {
        const origin = await tx.doc(Origin, root.id);
        origin.id = id;
        origin.session = event.session;
        origin.used = false;
      }, ctx);
    }
    let cancelling: Promise<void> | undefined;
    const stop = () => { cancelling = root.abort(ctx); };
    const timer = setTimeout(stop,timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    try {
      async function submit(requestId: string) {
        signal.throwIfAborted();
        const input = await root.submit({ type: "input", content: text, requestId }, ctx);
        if (signal.aborted) await root.abort(ctx);
        return input.wait(ctx);
      }
      let result = await submit(id);
      if (result.status === "unanswered" && result.reason === "model_error" && fallback &&
          !signal.aborted && !(await harness.snapshot(Origin, root.id, ctx))?.used) {
        const last = (await root.entries({}, 1, undefined, ctx)).items[0]?.model?.at(-1);
        if (last?.role === "assistant" && isRetryableAssistantError(last)) {
          await root.configure({ model: fallback }, ctx);
          result = await submit(id + "-fallback");
        }
      }
      if (cancelling && !signal.aborted) throw new Error("请求超时");
      return await resolve(root, result, id, signal);
    } finally {
      archive.touch(root, event.session);
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      await cancelling;
      await root.configure({ model, modelTools: tools.modelTools }, ctx);
    }
  }, capacity, db, cancelOnRestart);
  function sweep() {
    for (const [name, rows] of Map.groupBy(archive.expired(idleArchiveMinutes), row => row.session)) {
      inbox.maintain(name, async signal => {
        for (const row of rows) {
          signal.throwIfAborted();
          const root = await harness.conversation(row.conversation, ctx);
          if (root) await archive.compact(root, signal);
        }
      });
    }
  }
  const clean = () => void images.sweep().catch(error => console.error("图片缓存清理失败", error));
  const cleanup = setInterval(clean, 86400000);
  clean();
  const timer = setInterval(sweep, 60000);
  sweep();
  return { inbox, feed: messageFeed(harness), accepts: router.accepts, async close() {
    clearInterval(timer);
    clearInterval(cleanup);
    await inbox.idle();
    await harness.close(ctx);
    await images.close();
    db.close();
  } };
}
