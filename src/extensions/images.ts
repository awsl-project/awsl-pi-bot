import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";
import type { ImageLimits } from "@earendil-works/pi-durable/tools";
import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, rename, unlink, mkdir, mkdtemp, open, opendir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

type Block = ImageContent | TextContent;
type Reference = TextContent & { imageRef: string; mimeType: string; bytes: number };
const key = /^[a-f0-9]{64}$/;
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

let gifQueue = Promise.resolve();
function preview(data: Buffer, limits: ImageLimits) {
  const result = gifQueue.then(async () => {
    const entry = import.meta.dir.startsWith("/$bunfs/") ? "/opt/gif.js" : join(import.meta.dir, "gif.ts");
    const child = Bun.spawn(["bun", entry, JSON.stringify(limits)], {
      stdin: data, stdout: "pipe", stderr: "ignore", env: { PATH: process.env.PATH }, timeout: 15000
    });
    const blocks: Block[] = await new Response(child.stdout).json();
    if (await child.exited) throw new Error("GIF preview failed");
    return blocks;
  });
  gifQueue = result.then(() => {}, () => {});
  return result;
}

function isReference(block: Block): block is Reference {
  return block.type === "text" && "imageRef" in block && typeof block.imageRef === "string" && key.test(block.imageRef)
    && "mimeType" in block && typeof block.mimeType === "string"
    && "bytes" in block && typeof block.bytes === "number" && Number.isSafeInteger(block.bytes) && block.bytes > 0;
}

export async function imageHistory(path: string, limits = DEFAULT_IMAGE_LIMITS) {
  const ephemeral = path === ":memory:";
  const dir = ephemeral ? await mkdtemp(join(await realpath(tmpdir()), "pi-images-")) : resolve(dirname(path), "images");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (await realpath(dir) !== dir) throw new Error("图片目录不能包含链接");

  async function store(content: Block[]) {
    const blocks = content.slice();
    for (const [i, block] of content.entries()) {
      if (block.type !== "image") continue;
      const data = Buffer.from(block.data, "base64");
      const imageRef = digest(data);
      const temp = join(dir, randomUUID() + ".tmp");
      try {
        await writeFile(temp, data, { mode: 0o600, flag: "wx", flush: true });
        await rename(temp, join(dir, imageRef));
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
      const ref: Reference = { type: "text", text: "", imageRef, mimeType: block.mimeType, bytes: block.data.length };
      blocks[i] = ref;
    }
    return blocks;
  }

  async function restore(ref: Reference): Promise<Block[]> {
    try {
      const file = await open(join(dir, ref.imageRef), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (info.isFile() && info.nlink === 1 && 4 * Math.ceil(info.size / 3) === ref.bytes) {
          const data = await file.readFile();
          if (digest(data) === ref.imageRef) {
            if (ref.mimeType !== "image/gif") return [{ type: "image", mimeType: ref.mimeType, data: data.toString("base64") }];
            try {
              return await preview(data, limits);
            } catch {
              return [{ type: "text", text: "[GIF preview unavailable. Extract a smaller PNG from the original if needed.]" }];
            }
          }
        }
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return [{ type: "text", text: "[Image unavailable. Reopen the source if needed.]" }];
  }

  const extension = defineExtension({
    name: "image-history",
    hooks: [
      hook(ToolTask, {
        async afterTool(call, result) {
          if (call.parent || !result.output?.some(b => b.type === "image")) return;
          return { ...result, output: await store(result.output) };
        }
      }),
      hook(GenerationTask, {
        async beforeRequest({ messages }) {
          const turn = messages.findLastIndex(m => m.role === "user");
          const batch = messages.findLastIndex(m => m.role === "assistant");
          let remaining = limits.maxBytes;
          let projected: Message[] | undefined;
          for (let i = messages.length - 1; i >= 0; i--) {
            const m = messages[i]!;
            if (m.role !== "toolResult" && m.role !== "user") continue;
            if (typeof m.content === "string") continue;
            const bytes = m.content.reduce((n, b) => isReference(b) ? n + b.bytes : n, 0);
            if (!bytes) continue;
            const current = turn >= 0 && (i > batch || i === turn) && i >= turn;
            const content: Block[] = [];
            let show = turn >= 0 && i >= turn && (current || remaining >= bytes);
            for (const block of m.content) {
              if (!isReference(block)) {
                content.push(block);
                continue;
              }
              const restored = show ? await restore(block) : [];
              for (const item of restored) if (item.type === "image") remaining -= item.data.length;
              if (!current && remaining < 0) show = false;
              if (show) content.push(...restored);
              else {
                remaining = 0;
                content.push({ type: "text", text: "[Earlier image omitted. Reopen the source if needed.]" });
              }
            }
            projected ??= messages.slice();
            projected[i] = { ...m, content };
          }
          return projected && { messages: projected };
        }
      })
    ]
  });

  async function migrate() {
    if (ephemeral) return;
    const db = new Database(path);
    try {
      const next = db.query<{ id: number; record: string }, [number]>(
        `SELECT id, record FROM entries WHERE id > ? AND instr(record, '"image"') ORDER BY id LIMIT 1`);
      const update = db.query("UPDATE entries SET record=? WHERE id=? AND record=?");
      let cursor = -1;
      for (;;) {
        const row = next.get(cursor);
        if (!row) break;
        cursor = row.id;
        const entry = JSON.parse(row.record) as { model?: Message[] };
        let changed = false;
        for (const m of entry.model ?? []) {
          if (m.role !== "toolResult" && m.role !== "user") continue;
          if (typeof m.content === "string" || !m.content.some(b => b.type === "image")) continue;
          m.content = await store(m.content);
          changed = true;
        }
        if (changed && !update.run(JSON.stringify(entry), row.id, row.record).changes) throw new Error("图片迁移时会话已变化");
      }
    } finally {
      db.close();
    }
  }

  async function sweep() {
    const cutoff = Date.now() - 7 * 86400000;
    for await (const { name } of await opendir(dir)) {
      if (!key.test(name) && !/^[0-9a-f-]{36}\.tmp$/.test(name)) continue;
      const file = join(dir, name);
      const info = await lstat(file).catch(() => undefined);
      if (info?.isFile() && info.mtimeMs < cutoff) await unlink(file);
    }
  }

  async function close() {
    if (ephemeral) await rm(dir, { recursive: true, force: true });
  }

  return { extension, migrate, sweep, close };
}
