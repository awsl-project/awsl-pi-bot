import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { CompactionTask, defineExtension, hook, ResetEntry, CompactionEntry } from "@earendil-works/pi-durable";
import type { Database } from "bun:sqlite";
import type { FileHandle } from "node:fs/promises";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId, Conversation, EntryRecord, Harness } from "@earendil-works/pi-durable";
import type { sessionRouter } from "./sessions.ts";

type Complete = (text: string, signal: AbortSignal, prompt: string) => Promise<string>;
type Activity = { conversation: ConversationId; session: string };

function transcript(messages: readonly Message[], toolChars?: number) {
  return messages.map(m => {
    const text = typeof m.content === "string" ? m.content : m.content.map(block => {
      if (block.type === "text") return block.text;
      if (block.type === "toolCall") return block.name;
      return "";
    }).join("\n");
    if (toolChars && m.role === "toolResult" && text.length > toolChars)
      return m.role + ": " + text.slice(0, toolChars).toWellFormed() + "… [truncated]";
    return m.role + ": " + text;
  }).join("\n").replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
}

export function createArchive(db: Database, directory: string, complete: Complete, separateRequests: string[], prompt: string, summaryToolChars?: number) {
  db.exec(`CREATE TABLE IF NOT EXISTS activity (conversation INTEGER PRIMARY KEY, session TEXT, updated INTEGER);
    CREATE TABLE IF NOT EXISTS checkpoints (conversation INTEGER PRIMARY KEY, boundary TEXT, summary TEXT)`);
  const lookup = (id: ConversationId) => db.query<{session: string}, [number]>("SELECT session FROM activity WHERE conversation=?").get(id)?.session;
  let writer = Promise.resolve();
  async function lastCursor(file: FileHandle, size: number): Promise<[number, string]> {
    if (!size) return [0, ""];
    const buffer = Buffer.alloc(Math.min(size, 262144));
    await file.read(buffer, 0, buffer.length, size - buffer.length);
    const last = buffer.toString("utf8").trimEnd().split("\n").at(-1);
    const separator = buffer.at(-1) === 10 ? "" : "\n";
    if (last) {
      const cursor: unknown = JSON.parse(last).cursor;
      if (typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0) return [cursor, separator];
    }
    let count = separator ? 1 : 0;
    for await (const part of file.createReadStream({ start: 0, autoClose: false })) {
      for (const byte of part) if (byte === 10) count++;
    }
    return [count, separator];
  }
  async function append(id: ConversationId, boundary: string, records: string[], summary: string) {
    const file = await open(join(directory, "history.jsonl"), constants.O_CREAT | constants.O_APPEND |
      constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o660);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("记忆归档文件无效");
      let [cursor, separator] = await lastCursor(file, stat.size);
      const timestamp = new Date().toLocaleString("sv-SE", { timeZone: process.env.TZ }).slice(0, 16);
      const session = lookup(id);
      const session_key = session && separateRequests.includes(session) ? session + ":" + id : session ?? String(id);
      const lines = records.map(content => JSON.stringify({cursor: ++cursor, timestamp, content, session_key}));
      await file.appendFile(separator + lines.join("\n") + "\n");
      await file.sync();
      db.query("INSERT OR REPLACE INTO checkpoints VALUES(?,?,?)").run(id, boundary, summary);
    } finally {
      await file.close();
    }
  }
  async function summarize(id: ConversationId, entries: readonly EntryRecord[], messages: readonly Message[], signal: AbortSignal) {
    const last = entries.at(-1);
    if (!last) throw new Error("没有可归档的记录");
    const boundary = String(last.id);
    const previous = db.query<{boundary: string; summary: string}, [number]>("SELECT * FROM checkpoints WHERE conversation=?").get(id);
    if (previous?.boundary === boundary) return previous.summary;
    const first = entries[0];
    const prior = ResetEntry.is(first) || CompactionEntry.is(first) ? first.model?.length ?? 0 : 0;
    const history = messages.filter(m => m.role !== "system");
    const checkpoint = transcript(history.slice(0, prior));
    const recent = history.slice(prior);
    const raw = transcript(recent, summaryToolChars);
    if (!raw) return checkpoint || "(nothing)";
    const records: string[] = [];
    let summary: string;
    try {
      summary = (await complete(checkpoint ? checkpoint + "\n\n" + raw : raw, signal, prompt))
        .replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
      if (!summary || summary.length > 64000) throw new Error("记忆摘要无效");
      if (summary === "(nothing)") return summary;
      records.push(summary);
    } catch {
      signal.throwIfAborted();
      const parts = transcript(recent).match(/[\s\S]{1,16000}/gu) ?? [""];
      for (const [i, part] of parts.entries()) records.push(`[RAW] ${messages.length} messages (part ${i+1}/${parts.length})\n${part}`);
      const tail = records.at(-1) ?? raw;
      summary = checkpoint ? checkpoint.slice(0, 8000) + "\n" + tail.slice(-8000) : tail;
    }
    signal.throwIfAborted();
    writer = writer.catch(() => {}).then(() => append(id, boundary, records, summary));
    await writer;
    return summary;
  }
  return {
    extension: defineExtension({ name: "archive", hooks: [hook(CompactionTask, {
      async beforeCompact({entries, messages}, api, context) {
        if (!lookup(api.conversationId)) return;
        const summary = await summarize(api.conversationId, entries, messages, context.abortSignal ?? new AbortController().signal);
        return {kind: "summary", summary};
      }
    })] }),
    async importActivity(harness: Harness, router: ReturnType<typeof sessionRouter>) {
      if (db.query<{user_version: number}, []>("PRAGMA user_version").get()?.user_version) return;
      if (db.query("SELECT 1 FROM sqlite_master WHERE name='inbox'").get()) {
        const rows = db.query<{name: string; updated: number}, []>(`SELECT json_extract(event,'$.session') AS name, max(created) AS updated
          FROM inbox WHERE status='completed' AND NOT coalesce(json_extract(event,'$.isolated'),0)
          GROUP BY name`).all();
        for (const {name, updated} of rows) {
          if (!name || !router.accepts(name)) continue;
          const {conversation} = await router.open(harness, name);
          db.query("INSERT OR IGNORE INTO activity VALUES(?,?,?)").run(conversation.id, name, updated);
        }
      }
      db.exec("PRAGMA user_version = 1");
    },
    touch(root: Conversation, name: string) {
      db.query("INSERT OR REPLACE INTO activity VALUES(?,?,unixepoch())").run(root.id, name);
    },
    expired(idleMinutes: number) {
      return db.query<Activity, [number]>("SELECT * FROM activity WHERE updated <= unixepoch() - ? * 60 ORDER BY updated LIMIT 16").all(idleMinutes);
    },
    async compact(root: Conversation, signal: AbortSignal, blank = false) {
      const { entries, messages, head } = await root.context(ctx);
      const checkpoint = head && (ResetEntry.is(head) || CompactionEntry.is(head));
      if (entries.some(entry => (!checkpoint || entry.id !== head.id) && entry.model?.some(m => m.role !== "system"))) {
        const summary = await summarize(root.id, entries, messages, signal);
        await root.reset(blank || summary === "(nothing)" ? undefined : "[Archived Context Summary]\n" + summary, ctx);
      } else if (blank) await root.reset(undefined, ctx);
      db.query("DELETE FROM activity WHERE conversation=?").run(root.id);
      db.query("DELETE FROM checkpoints WHERE conversation=?").run(root.id);
    }
  };
}
