import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { defineDocFamily, defineExtension, defineTool, type Harness, type TaskId } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { Origin } from "./subagent.ts";

type OutputDoc = { messages: { call: TaskId; text: string }[] };
const Output = defineDocFamily<OutputDoc, null>({
  kind: "app.messages", version: 1, scope: "session", family: true,
  initial: () => ({ messages: [] }), checkpointWhen: () => true
});

export const messages = defineExtension({
  name: "app.messages",
  tools: [defineTool({
    name: "emit_message", callers: ["model"], replay: "safe", executionMode: "sequential",
    description: "Publish one complete user-facing message when separate messages were requested or a useful intermediate result is ready. Never send reasoning, tool logs or placeholders. Give the last part as your normal final answer without repeating earlier messages.",
    parameters: obj({ text: str({ minLength: 1, maxLength: 8192 }) }),
    async execute({ text }, api, context) {
      const content = text.trim();
      if (!content || /<\/?think\b/i.test(content)) throw new Error("Expected a user-facing message");
      await api.commit(async tx => {
        const origin = await tx.doc(Origin, api.conversationId);
        if (!origin.id || origin.child) throw new Error("Missing request identity");
        const { messages } = await tx.doc(Output, origin.id, null);
        if (messages.some(item => item.call === api.taskId)) return;
        if (messages.length >= 32) throw new Error("Message limit reached");
        messages.push({ call: api.taskId, text: content });
      }, context);
      return { output: [{ type: "text", text: "Published" }] };
    }
  })]
});

export function messageFeed(harness: Harness) {
  return {
    async read(id: string) {
      const doc = await harness.snapshot(Output, id, ctx);
      return doc?.messages.map(({ text }, i) => ({ seq: i + 1, text })) ?? [];
    },
    async watch(id: string, signal: AbortSignal) {
      const context = withAbortSignal(signal, ctx);
      await harness.commit(async tx => { await tx.doc(Output, id, null); }, context);
      return harness.watchDoc(Output, id, context);
    }
  };
}
