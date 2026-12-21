import { message, type Task, type Submission, type createInbox } from "./inbox.ts";

export type Client = {
  accepts(name: string): boolean;
  inbox: ReturnType<typeof createInbox>;
  permissions: string[];
};

export function startApi(authorize: (token: string) => Client | undefined, {hostname = "127.0.0.1", port = 0} = {}) {
  const submit = (auth: Client, data: unknown): Submission => {
    const {data: event} = message.safeParse(data);
    if (!event) return { code: 400 };
    if (event?.isolated && !auth.permissions?.includes("isolated")) return { code: 403 };
    if (!auth.accepts(event.session)) return { code: 403 };
    return auth.inbox.submit(event, auth.permissions);
  };
  const view = (task: Task) => ({ id: task.event.id, status: task.status, answer: task.answer });
  return Bun.serve<Client>({
    hostname, port,
    maxRequestBodySize: 65536,
    fetch: async (req, server) => {
      const auth = authorize(req.headers.get("Authorization") ?? "");
      if (!auth) return new Response(null, { status: 401 });
      const { pathname } = new URL(req.url);
      if (pathname === "/v1/ws" && server.upgrade(req, { data: auth })) return;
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
      if (req.headers.get("accept") !== "text/event-stream") return Response.json(view(task));
      return new Response(new ReadableStream({
        async start(controller) {
          await task.done.promise;
          if (controller.desiredSize === null) return;
          controller.enqueue(new TextEncoder().encode("id: 1\nevent: final\ndata: " + JSON.stringify(view(task)) + "\n\n"));
          controller.close();
        }
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
    websocket: {
      maxPayloadLength: 65536,
      async message(ws, raw) {
        let event: unknown;
        try { event = JSON.parse(raw.toString()); } catch { ws.send('{"code":400}'); return; }
        const { code, task } = submit(ws.data, event);
        ws.send(JSON.stringify({ code, id: task?.event.id }));
        if (!task) return;
        await task.done.promise;
        if (ws.readyState === 1) ws.send(JSON.stringify(view(task)));
      }
    }
  });
}
