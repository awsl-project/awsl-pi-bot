import type { messageFeed } from "./extensions/messages.ts";
import { message, type Task, type Submission, type createInbox } from "./inbox.ts";

export type Client = {
  accepts(name: string): boolean;
  inbox: ReturnType<typeof createInbox>;
  feed: ReturnType<typeof messageFeed>;
  permissions: string[];
};

type Connection = { auth: Client; closed: AbortController; following: Set<string> };
type Frame = { id: string; seq: number } & (
  { type: "message"; text: string } | { type: "final"; status: Task["status"]; answer?: string }
);

function view(task: Task) {
  return { id: task.event.id, status: task.status, answer: task.answer, silent: task.answer === "" || undefined };
}

async function follow(client: Client, task: Task, after: number, signal: AbortSignal, send: (frame: Frame) => void) {
  const id = task.event.id;
  const publish = (items: readonly { text: string }[]) => {
    while (after < items.length && !signal.aborted) {
      const text = items[after]!.text;
      send({ type: "message", id, seq: ++after, text });
    }
  };
  if (task.status === "running" || task.status === "queued") {
    const watch = await client.feed.watch(id, signal);
    if (!watch) throw new Error("Missing message feed");
    try {
      publish(watch.value.messages);
      watch.start(async call => {
        if (call.kind === "value") publish(call.value.messages);
      });
      await Promise.race([task.done.promise, watch.closed]);
    } finally {
      await watch.stop();
    }
    if (signal.aborted) return;
    if (task.status === "running" || task.status === "queued") throw new Error("Message feed closed");
  }
  const messages = await client.feed.read(id);
  publish(messages);
  if (!signal.aborted && after <= messages.length) send({ type: "final", seq: messages.length + 1, ...view(task) });
}

export function startApi(authorize: (token: string) => Client | undefined, {hostname = "127.0.0.1", port = 0} = {}) {
  const submit = (auth: Client, data: unknown): Submission => {
    const {data: event} = message.safeParse(data);
    if (!event) return { code: 400 };
    if (event.isolated && !auth.permissions?.includes("isolated")) return { code: 403 };
    if (!auth.accepts(event.session)) return { code: 403 };
    return auth.inbox.submit(event, auth.permissions);
  };
  return Bun.serve<Connection>({
    hostname, port,
    maxRequestBodySize: 65536,
    fetch: async (req, server) => {
      const auth = authorize(req.headers.get("Authorization") ?? "");
      if (!auth) return new Response(null, { status: 401 });
      const { pathname, searchParams } = new URL(req.url);
      if (pathname === "/v1/ws" && server.upgrade(req, {
        data: { auth, closed: new AbortController(), following: new Set<string>() }
      })) return;
      if (req.method === "POST" && pathname === "/v1/messages") {
        const body = await req.json().catch(() => null);
        const { code, task } = submit(auth, body);
        return Response.json(task ? view(task) : {}, { status: code });
      }
      const match = pathname.match(/^\/v1\/tasks\/([^/]+)$/);
      const task = match?.[1] && auth.inbox.get(decodeURIComponent(match[1]));
      if (task && req.method === "DELETE") {
        if (!auth.permissions?.includes("interrupt")) return new Response(null,{ status: 403 });
        return new Response(null,{ status: auth.inbox.stop(task.event.id) ? 202 : 409 });
      }
      if (!task || req.method !== "GET") return new Response(null, { status: 404 });
      const after = Number(req.headers.get("Last-Event-ID") ?? searchParams.get("after") ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) return new Response(null, { status: 400 });
      if (req.headers.get("accept") !== "text/event-stream") {
        return Response.json({ ...view(task), messages: (await auth.feed.read(task.event.id)).slice(after) });
      }
      if (after && task.status !== "running" && task.status !== "queued" &&
          after > (await auth.feed.read(task.event.id)).length) return new Response(null, { status: 204 });
      server.timeout(req, 0);
      const encoder = new TextEncoder();
      const closed = new AbortController();
      const signal = AbortSignal.any([closed.signal, req.signal]);
      return new Response(new ReadableStream({
        start(controller) {
          void follow(auth, task, after, signal, frame => {
            controller.enqueue(encoder.encode(`id: ${frame.seq}\nevent: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`));
          }).then(() => { if (!signal.aborted) controller.close(); }, error => controller.error(error));
        },
        cancel() { closed.abort(); }
      }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
    },
    websocket: {
      maxPayloadLength: 65536,
      close(ws) { ws.data.closed.abort(); },
      async message(ws, raw) {
        let event: unknown;
        try { event = JSON.parse(raw.toString()); } catch { ws.send('{"code":400}'); return; }
        const { auth, following, closed } = ws.data;
        const { code, task } = submit(auth, event);
        ws.send(JSON.stringify({ type: "ack", code, id: task?.event.id }));
        if (!task || following.has(task.event.id)) return;
        following.add(task.event.id);
        try {
          await follow(auth, task, 0, closed.signal, frame => {
            if (ws.send(JSON.stringify(frame)) === 0) ws.close(1013);
          });
        } catch {
          if (!closed.signal.aborted) ws.close(1011);
        } finally {
          following.delete(task.event.id);
        }
      }
    }
  });
}
