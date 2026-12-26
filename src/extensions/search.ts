import { defineExtension, hook, LiveDoc, ToolTask, ToolResultEntry, type Cursor } from "@earendil-works/pi-durable";
import { isDeepStrictEqual } from "node:util";
import type { Workspace } from "../config.ts";

export function searchPolicy(groups: NonNullable<Workspace["searchGroups"]>) {
  return defineExtension({
    name: "app.search",
    hooks: [hook(ToolTask, {
      async beforeTool(call, api, context) {
        const group = groups.find(g => g.tools.includes(call.name));
        if (!group) return;
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        const first = live?.run?.first;
        if (!first) return;
        const leader = live.tools?.find(slot => group.tools.includes(slot.name));
        if (leader && leader.callId !== call.id)
          return { block: "同一来源每轮只执行第一项搜索。先使用已有结果，不要换词重试。" };

        let cursor: Cursor | undefined;
        let count = 0;
        const succeeded = new Set<string>();
        do {
          const page = await api.entries({ minEntryId: first }, 16, cursor, context);
          for (const entry of page.items) {
            if (ToolResultEntry.is(entry) && entry.data?.diagnostics.some(d => d.code === "blocked" || d.code === "invalid_arguments")) continue;
            for (const m of entry.model ?? []) {
              if (m.role === "toolResult" && group.tools.includes(m.toolName)) {
                if (m.isError && group.stopOnError)
                  return { block: "本次请求中该来源已失败，停止检索，说明证据限制。" };
                if (!m.isError) succeeded.add(m.toolCallId);
              }
              if (m.role !== "assistant") continue;
              for (const part of m.content) {
                if (part.type !== "toolCall" || !succeeded.has(part.id)) continue;
                if (part.name === call.name && isDeepStrictEqual(part.arguments, call.arguments))
                  return { block: "本次请求已查过相同参数，复用结果。" };
                if (group.limit && ++count >= group.limit)
                  return { block: "本次请求已达到该来源的搜索上限，依据现有材料作答。" };
              }
            }
          }
          cursor = page.next;
        } while (cursor);
        return undefined;
      }
    })]
  });
}
