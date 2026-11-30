import { createServer } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";

// The slice of the Rex control protocol Herdsman uses: hello, client.list,
// client.set_label, and client.perform answered by client.reply. Verified against
// Rex 0.1.0-preview.25 (API revision 24).
type Client = { id: string; ws: WebSocket; kind?: string; name?: string; label?: string };

export async function fakeRex() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "herdsman-rex-")));
  const socket = join(dir, "rex.sock");
  const clients = new Map<string, Client>();
  const calls = new Map<string, { caller: Client; requestId: string; target: string }>();
  let nextClient = 0;
  let nextCall = 0;

  const server = createServer();
  const wss = new WebSocketServer({ server, path: "/api/control" });
  wss.on("connection", (ws) => {
    let self: Client | undefined;
    const respond = (id: string, body: object) =>
      ws.send(JSON.stringify({ type: "response", id, seq: 0, ...body }));
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === "hello") {
        const hello: Client = { id: `client:${++nextClient}`, ws, ...m.client };
        self = hello;
        clients.set(hello.id, hello);
        ws.send(
          JSON.stringify({
            type: "welcome",
            protocol: "rex.control.v1",
            client: { id: hello.id },
            api_revision: m.api_revision,
          }),
        );
        return;
      }
      if (m.type !== "request" || !self) {
        return;
      }
      const payload = m.payload ?? {};
      switch (m.method) {
        case "client.list":
          return respond(m.id, {
            payload: {
              clients: [...clients.values()].map((c) => ({
                client_id: c.id,
                info: { kind: c.kind, name: c.name, label: c.label },
              })),
            },
          });
        case "client.set_label":
          self.label = payload.label === "" ? undefined : payload.label;
          return respond(m.id, { payload: {} });
        case "client.perform": {
          const target = clients.get(payload.client_id);
          if (!target) {
            return respond(m.id, { error: { code: "not_found", message: "no such client" } });
          }
          const callId = String(++nextCall);
          calls.set(callId, { caller: self, requestId: m.id, target: target.id });
          target.ws.send(
            JSON.stringify({
              type: "event",
              seq: 1,
              payload: {
                type: "client_perform_requested",
                payload: {
                  call_id: callId,
                  action: payload.action,
                  args: payload.args ?? {},
                  requester: {
                    client_id: self.id,
                    info: { kind: self.kind, name: self.name, label: self.label },
                    principal: { pid: 4242 },
                  },
                },
              },
            }),
          );
          return;
        }
        case "client.reply": {
          const call = calls.get(payload.call_id);
          if (call && call.target === self.id) {
            calls.delete(payload.call_id);
            call.caller.ws.send(
              JSON.stringify({
                type: "response",
                id: call.requestId,
                seq: 0,
                ...(payload.error
                  ? { error: payload.error }
                  : { payload: { result: payload.result, performed_by: self.id } }),
              }),
            );
          }
          return respond(m.id, { payload: {} });
        }
        default:
          return respond(m.id, { error: { code: "not_supported", message: m.method } });
      }
    });
    ws.on("close", () => {
      if (!self) {
        return;
      }
      clients.delete(self.id);
      for (const [id, call] of calls) {
        if (call.target === self.id) {
          calls.delete(id);
          call.caller.ws.send(
            JSON.stringify({
              type: "response",
              id: call.requestId,
              seq: 0,
              error: { code: "client_unavailable", message: "disconnected" },
            }),
          );
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));

  const previous = process.env.REX_SERVER;
  process.env.REX_SERVER = `unix://${socket}`;
  return {
    dir,
    socket,
    clients,
    close: async () => {
      if (previous === undefined) {
        delete process.env.REX_SERVER;
      } else {
        process.env.REX_SERVER = previous;
      }
      for (const client of clients.values()) {
        client.ws.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
