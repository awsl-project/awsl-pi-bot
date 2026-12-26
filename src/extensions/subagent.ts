import type { ConversationId, EntryRecord, Harness, TaskId, ToolRegistration } from "@earendil-works/pi-durable";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Workspace } from "../config.ts";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { AssistantEntry, configure, defineDoc, defineDocFamily, defineExtension, defineTask, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";

export const Origin = defineDoc<{ id?: string; session?: string; used?: boolean; child?: boolean; tool?: string | null }>({
  kind: "app.origin", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({}), checkpointWhen: () => true
});

type Call = { id: TaskId<string | null>; deadline: number };
type Input = { origin: string; text: string; tool: string | null };
type Phase = { phase: "open" } | { phase: "run"; child: ConversationId };
const Delegations = defineDocFamily<{ calls: Record<string, Call> }, null>({
  kind: "app.delegations", version: 1, scope: "session", family: true,
  initial: () => ({ calls: {} }), checkpointWhen: () => true
});

export const silence = defineTool({
  name: "stay_silent", replay: "safe",
  description: "End without a public reply. Call alone without text when instructed to remain silent.",
  parameters: obj({}),
  async execute() { return { control: { terminate: true } }; }
});

export function answerText(entry?: EntryRecord) {
  if (!entry?.model) throw new Error("缺少回复");
  if (entry.model.some(m => m.role === "assistant" && m.content.some(b => b.type === "toolCall" && b.name === silence.name))) return "";
  const text = entry.model.flatMap(m => m.role === "assistant" ? [textOf(m)] : []).join("\n");
  if (!text.trim()) throw new Error("缺少回复");
  return text;
}

export function textOf(message: AssistantMessage) {
  return message.content.filter(b => b.type === "text").map(b => b.text).join("\n");
}

export function subagentExtension({ instructions, maxTurns = 44, timeoutMs = 540000, concurrency = 4 }: NonNullable<Workspace["subagent"]> & { instructions: string }, tools: ToolRegistration[], native: ToolRegistration[]) {
  if (!instructions || ![maxTurns, timeoutMs, concurrency].every(n => Number.isSafeInteger(n) && n > 0))
    throw new Error("子会话配置无效");
  const work = defineTask<Input, Phase, string | null>({
    name: "app.delegate", version: 1, initial: () => ({ phase: "open" }),
    phases: {
      open: (task, runtime, context) => runtime.commit(async tx => {
        const selected = task.input.tool ? native.filter(t => t.name === task.input.tool) : tools;
        if (!selected.length) throw new Error("未授权后台工具");
        const child = await tx.createConversation({ ownership: { kind: "task", taskId: task.id } });
        await configure(tx, child.id, { tools: selected, modelTools: selected, instructions, maxTurns });
        const origin = await tx.doc(Origin, child.id);
        origin.id = task.input.origin;
        origin.child = true;
        origin.tool = task.input.tool ?? null;
        return { status: "running", checkpoint: { phase: "run", child: child.id } };
      }, context),
      async run(task, runtime, context) {
        const child = await runtime.conversation(task.state.checkpoint.child, context);
        if (!child) throw new Error("子会话不存在");
        const submission = await child.submit({
          type: "input", content: task.input.text, requestId: "delegate-" + task.id
        }, context);
        const result = await submission.wait(context);
        await runtime.commit(async tx => {
          const text = result.status === "done" && result.answer !== undefined ? answerText(await tx.entry(AssistantEntry, result.answer)) : null;
          return { status: "terminal", outcome: { status: "completed", result: text } };
        }, context);
      }
    },
    abort: (_, runtime, context) => runtime.commit(() => ({
      status: "terminal", outcome: { status: "aborted" }
    }), context)
  });

  const delegate = defineTool({
    name: "delegate", replay: "safe",
    description: "委派独立后台任务，完整传入要求和参数。默认工具 " + tools.map(t => t.name).join(", ")
      + (native.length ? "。指定 tool 时只启用该原生工具，可选 " + native.map(t => t.name).join(", ") : ""),
    parameters: obj({ task: str(), ...(native.length ? { tool: opt(str()) } : {}) }),
    async execute({ task, tool }, api, context) {
      if (tool !== undefined && typeof tool !== "string") throw new Error("无效工具名");
      const origin = (await api.snapshot(Origin, api.conversationId, context))?.id;
      if (!origin) throw new Error("缺少会话身份");
      if (tool ? !native.some(t => t.name === tool) : !tools.length) throw new Error("未授权后台工具");
      if (!task.trim()) throw new Error("缺少任务内容");
      await api.commit(async tx => {
        const doc = await tx.doc(Delegations, origin, null);
        if (doc.calls[api.taskId]) return;
        let available = concurrency;
        for (const status of ["pending", "running"] as const) {
          const page = await tx.scanTasks({ kind: work.definition.name, status }, available);
          available -= page.items.length;
          if (!available) throw new Error("后台任务并发已满");
        }
        const id = await tx.createTask(work, { origin, text: task, tool: tool ?? null }, {
          ownership: { kind: "conversation" }, background: true
        });
        doc.calls[api.taskId] = { id, deadline: api.now() + timeoutMs };
      }, context);
      return { output: [{ type: "text", text: "已委派" }], control: { terminate: true } };
    }
  });
  return defineExtension({ name: "subagent", tools: [delegate], tasks: [work] });
}

export async function delegatedAnswer(harness: Harness, origin: string, signal: AbortSignal) {
  const doc = await harness.snapshot(Delegations, origin, ctx);
  if (!doc) return;
  const calls = Object.values(doc.calls);
  if (!calls.length) return;
  async function wait({ id, deadline }: Call) {
    const stop = () => { void harness.abortTask(id, ctx).catch(() => {}); };
    const timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    try {
      const { outcome } = (await harness.waitForTask(id, ctx)).state;
      if (outcome.status !== "completed" || outcome.result == null) throw new Error("子会话未完成");
      return outcome.result;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
  return { async completion() {
    const results = await Promise.allSettled(calls.map(wait));
    const error = results.find(r => r.status === "rejected");
    if (error) throw error.reason;
    return results.flatMap(r => r.status === "fulfilled" && r.value ? [r.value] : []).join("\n");
  } };
}
