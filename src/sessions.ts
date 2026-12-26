import type { ConversationId, Extension, Harness, ToolRegistration } from "@earendil-works/pi-durable";
import type { Workspace } from "./config.ts";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { silence } from "./extensions/subagent.ts";
import { defineDocFamily } from "@earendil-works/pi-durable";

const Sessions = defineDocFamily<{ id?: ConversationId }, null>({
  kind: "app.sessions", version: 1, scope: "session", family: true, initial: () => ({}), checkpointWhen: () => true
});

const Requests = defineDocFamily<{ id?: ConversationId }, null>({
  kind: "app.requestSessions", version: 1, scope: "session", family: true, initial: () => ({}), checkpointWhen: () => true
});

export function sessionRouter({ session, sessions = {}, permissions = [] }: Pick<Workspace, "session" | "sessions" | "permissions">, extensions: Extension[], delegated: Set<string>) {
  const available = extensions.flatMap(ext => ext.tools ?? []);
  const scopes = new Map<string, ToolRegistration[]>();
  for (const [name, list] of Object.entries(sessions)) {
    if (!name.trim() || !Array.isArray(list)) throw new Error("会话配置无效");
    const tools = available.filter(t => list.includes(t.name));
    if (tools.length !== list.length) throw new Error("会话工具缺失或重复");
    scopes.set(name, tools);
  }
  const main = scopes.get(session) ?? available.filter(t => t !== silence);
  const remove = available.filter(t => delegated.has(t.name) || !main.includes(t));
  const accepts = (name: string) => name === session || scopes.has(name) || permissions.includes("create_session");

  return {
    accepts,
    permits(origin: {session?: string}, tool: ToolRegistration) {
      if (!origin.session || !accepts(origin.session)) return false;
      const scope = scopes.get(origin.session);
      if (origin.session !== session && scope) return scope.some(t => t.name === tool.name);
      return !remove.some(t => t.name === tool.name);
    },
    async open(harness: Harness, name: string, requestId?: string) {
      if (!accepts(name)) throw new Error("会话未授权");
      const scope = name !== session && scopes.get(name);
      const tools = scope ? { tools: scope, modelTools: scope } : { tools: { remove }, modelTools: null };
      if (name === session) return { conversation: await harness.root(ctx), tools };
      const id = await harness.commit(async tx => {
        const doc = await tx.doc(requestId ? Requests : Sessions, requestId ?? name, null);
        doc.id ??= (await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
        return doc.id;
      }, ctx);
      const conversation = await harness.conversation(id, ctx);
      if (!conversation) throw new Error("会话不存在");
      return { conversation, tools };
    }
  };
}
