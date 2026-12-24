import type { Database } from "bun:sqlite";
import { z } from "zod";

const text = z.string().refine(value => value.trim().length > 0);
export const message = z.object({
  id: text, session: text.max(128), text, mode: z.enum(["queue", "reject", "interrupt"]).optional(),
  target: z.string().optional(), isolated: z.boolean().optional()
});
type Message = z.infer<typeof message>;
type Run = (event: Message, signal: AbortSignal, recovering: boolean) => Promise<string | { completion(): Promise<string> }>;
type Row = {
  event: string; fingerprint: string; status: "queued" | "running" | "completed" | "cancelled" | "failed"; answer: string;
};
export type Task = Pick<Row, "fingerprint" | "status"> & {
  event: Message; answer?: string; controller: AbortController; done: PromiseWithResolvers<void>; detached?: boolean;
};
export type Submission = { code: number; task?: Task };
type Lane = {
  session: string | null; waiting: Task[]; active?: Task | null; maintenance?: AbortController; drain?: Promise<void>;
};

export function createInbox(run: Run, capacity = 20, db: Database, cancelOnRestart: string[] = []) {
  const lanes = new Map<string | null, Lane>();
  const tasks = new Map<string, Task>();

  let closing = false;
  db.exec(`CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, event TEXT, fingerprint TEXT, status TEXT,
    answer TEXT, created INTEGER);
    UPDATE inbox SET status='failed' WHERE status NOT IN ('queued','running','completed','failed','cancelled');
    DELETE FROM inbox WHERE status IN ('failed','cancelled','completed') AND created < unixepoch()-2592000`);
  const save = (task: Task) => db.query(`INSERT INTO inbox(id,event,fingerprint,status,answer,created) VALUES(?,?,?,?,?,unixepoch())
    ON CONFLICT(id) DO UPDATE SET status=excluded.status,answer=excluded.answer`)
    .run(task.event.id,JSON.stringify(task.event),task.fingerprint,task.status,
      JSON.stringify(task.answer ?? null));
  function restore(row: Row): Task {
    return { event: message.parse(JSON.parse(row.event)), fingerprint: row.fingerprint, status: row.status, answer: JSON.parse(row.answer) ?? undefined,
      controller: new AbortController(), done: Promise.withResolvers<void>() };
  }
  function get(id: string) {
    if (tasks.has(id)) return tasks.get(id);
    const row = db.query<Row, [string]>("SELECT * FROM inbox WHERE id=?").get(id);
    if (!row) return;
    const task = restore(row);
    task.done.resolve();
    return task;
  }
  function finish(task: Task, status: Task["status"], answer?: string) {
    if (closing && task.detached) return;
    task.status = task.controller.signal.aborted ? "cancelled" : status;
    if (task.status === "completed") task.answer = answer;
    save(task);
    task.done.resolve();
    tasks.delete(task.event.id);
  }

  async function drain(lane: Lane) {
    for (let task = lane.waiting.shift(); task; task = lane.waiting.shift()) {
      lane.active = task;
      if (task.controller.signal.aborted) {
        finish(task,"cancelled");
        lane.active = null;
        continue;
      }
      const recovering = task.status === "running";
      task.status = "running";
      save(task);
      try {
        const result = await run(task.event, task.controller.signal, recovering);
        if (typeof result !== "string") {
          const pending = task;
          task.detached = true;
          result.completion().then(answer => finish(pending, "completed", answer), () => finish(pending, "failed"));
        } else {
          finish(task, "completed", result);
        }
      } catch {
        finish(task, "failed");
      } finally {
        lane.active = null;
      }
    }
    lanes.delete(lane.session);
  }

  function submit(event: Message, permissions: string[] = []): Submission {
    const { id, session, text, mode = "queue", target } = event;
    if (mode === "interrupt" && !permissions.includes("interrupt")) return { code: 403 };
    const fingerprint = JSON.stringify(event.isolated ? [session, text, mode, target, true] : [session, text, mode, target]);
    const previous = get(id);
    if (previous) return previous.fingerprint === fingerprint ? { code: 200, task: previous } : { code: 409 };
    const channel = event.isolated ? null : session;
    const lane: Lane = lanes.get(channel) ?? { session: channel, waiting: [] };
    if (lane.active && mode === "reject") return { code: 409 };
    if (mode === "interrupt" && (!lane.active || lane.active.controller.signal.aborted ||
        lane.active.event.id !== target)) return { code: 409 };
    if (lane.waiting.length >= capacity && mode !== "interrupt") return { code: 429 };
    const task: Task = { event, fingerprint, status: "queued", controller: new AbortController(), done: Promise.withResolvers<void>() };
    save(task);
    tasks.set(id, task);
    lanes.set(channel, lane);
    lane.maintenance?.abort();
    if (mode === "interrupt") {
      lane.waiting.unshift(task);
      lane.active?.controller.abort();
    } else {
      lane.waiting.push(task);
    }
    lane.drain ??= drain(lane);
    return { code: 202, task };
  }

  for (const row of db.query<Row, []>("SELECT * FROM inbox WHERE status IN ('queued','running') ORDER BY status='running' DESC, json_extract(event,'$.mode') IS 'interrupt' DESC,rowid").all()) {
    const task = restore(row);
    if (cancelOnRestart.includes(task.event.session)) {
      finish(task, "cancelled");
      continue;
    }
    tasks.set(task.event.id,task);
    const session = task.event.isolated ? null : task.event.session;
    const lane: Lane = lanes.get(session) ?? { session, waiting: [] };
    lanes.set(lane.session,lane);
    lane.waiting.push(task);
  }
  for (const lane of lanes.values()) lane.drain = drain(lane);
  return { submit, get,
    maintain(session: string, run: (signal: AbortSignal) => Promise<void>) {
      if (closing || lanes.has(session) || [...tasks.values()].some(t => t.event.session === session)) return;
      const maintenance = new AbortController();
      const lane: Lane = { session, maintenance, waiting: [] };
      lanes.set(session, lane);
      lane.drain = run(maintenance.signal).catch(error => {
        if (!maintenance.signal.aborted) console.error("归档失败", error.code ?? error.name);
      }).then(() => drain(lane));
    },
    stop(id: string) {
      const task = tasks.get(id);
      if (!task || !["queued","running"].includes(task.status)) return false;
      task.controller.abort();
      save({ ...task, status: "cancelled" });
      return true;
    },
    async idle() {
      closing = true;
      for (const lane of lanes.values()) lane.maintenance?.abort();
      await Promise.all([...lanes.values()].map(lane => lane.drain));
    }
  };
}
