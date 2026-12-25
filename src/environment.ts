import { createConnection } from "node:net";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";

export function sandboxEnvironment(slot: number, cwd: string) {
  const socketPath = `/run/pi/${slot}.sock`;
  const connection = new Connection({
    async transport(token, events, signal) {
      const socket = createConnection({ path: socketPath, signal });
      socket.on("data", bytes => events.data(typeof bytes === "string" ? Buffer.from(bytes) : bytes));
      socket.on("error", () => socket.destroy());
      socket.once("close", () => events.end("execution environment disconnected"));
      socket.write(token + "\n");
      return { write: data => socket.write(data), close: () => { socket.destroy(); } };
    }
  });
  const env = new RemoteExecutionEnv({ connection, id: socketPath, cwd });
  return { env, close: () => connection.close() };
}
