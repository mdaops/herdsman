import { connect } from "node:net";
import { homedir, platform } from "node:os";
import { isAbsolute, join } from "node:path";
import { Data, Effect } from "effect";
import { WebSocket } from "ws";

// The Rex control protocol this client speaks: one WebSocket carrying requests,
// responses and events. Rex routes client.perform between connected clients, so
// a receiver is a labelled client and a sender is any client that knows the label.
export const apiRevision = 24;

// Nothing was sent: the server is not running or refused the handshake.
export class RexUnavailable extends Data.TaggedError("RexUnavailable")<{
  endpoint: string;
  message: string;
}> {}
// The server answered the request with an error code.
export class RexFailed extends Data.TaggedError("RexFailed")<{
  method: string;
  code: string;
  message: string;
}> {}
// The connection ended with the request in flight: it may have run.
export class RexLost extends Data.TaggedError("RexLost")<{ method: string }> {}

export type RexError = RexFailed | RexLost;

// Who asked, as the server reports it. A client cannot claim another's identity.
export type Requester = {
  clientId: string;
  kind?: string;
  name?: string;
  label?: string;
  pid?: number;
};

export type Perform = {
  action: string;
  args: Record<string, unknown>;
  requester: Requester;
};

export type Reply =
  | { result: unknown }
  | { error: { code: "bad_request" | "refused" | "not_supported" | "internal"; message: string } };

export type RexConnection = {
  clientId: string;
  request: (method: string, payload?: unknown) => Effect.Effect<unknown, RexError>;
  // Settles when the server or this process closes the connection.
  closed: Promise<void>;
};

// REX_SERVER may name a unix:// socket; otherwise the platform's personal server.
export function serverSocket(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.REX_SERVER;
  if (configured) {
    const url = new URL(configured);
    if (url.protocol !== "unix:") {
      throw new Error(`REX_SERVER must be a unix:// socket for Herdsman, not ${configured}`);
    }
    return decodeURIComponent(url.pathname);
  }
  if (platform() === "darwin") {
    return join(homedir(), "Library", "Application Support", "rex", "server.sock");
  }
  const runtime = env.XDG_RUNTIME_DIR;
  return runtime && isAbsolute(runtime)
    ? join(runtime, "rex", "server.sock")
    : join(homedir(), ".local", "state", "rex", "run", "server.sock");
}

type Message = {
  type?: string;
  id?: string;
  payload?: Record<string, unknown>;
  error?: { code?: string; message?: string };
  client?: { id?: string };
  api_revision?: number;
};

const requesterOf = (raw: unknown): Requester => {
  const r = (raw ?? {}) as {
    client_id?: string;
    info?: { kind?: string; name?: string; label?: string };
    principal?: { pid?: number };
  };
  return {
    clientId: r.client_id ?? "unknown",
    kind: r.info?.kind,
    name: r.info?.name,
    label: r.info?.label,
    pid: r.principal?.pid,
  };
};

// Opens a connection owned by the caller's scope. With onPerform, this client
// answers perform requests; the server sends them one at a time per client.
export const connectRex = Effect.fn("Rex.connect")(function* (options: {
  name: string;
  label?: string;
  socket?: string;
  onPerform?: (perform: Perform) => Effect.Effect<Reply>;
}) {
  const endpoint = options.socket ?? serverSocket();
  const pending = new Map<
    string,
    { method: string; resolve: (m: Message) => void; reject: (e: RexLost) => void }
  >();
  let next = 0;
  let ws: WebSocket | undefined;
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });

  const send = (method: string, payload?: unknown) =>
    new Promise<Message>((resolve, reject) => {
      const id = `h${++next}`;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reject(new RexLost({ method }));
        return;
      }
      pending.set(id, { method, resolve, reject });
      ws.send(JSON.stringify({ type: "request", id, method, payload }));
    });

  const request = (method: string, payload?: unknown) =>
    Effect.tryPromise({
      try: () => send(method, payload),
      catch: (cause) => (cause instanceof RexLost ? cause : new RexLost({ method })),
    }).pipe(
      Effect.flatMap((m) =>
        m.error
          ? Effect.fail(
              new RexFailed({
                method,
                code: m.error.code ?? "unknown",
                message: m.error.message ?? "",
              }),
            )
          : Effect.succeed(m.payload as unknown),
      ),
    );

  const answer = (event: Record<string, unknown>) => {
    const callId = event.call_id;
    if (typeof callId !== "string" || !options.onPerform) {
      return;
    }
    const perform: Perform = {
      action: String(event.action ?? ""),
      args: (event.args ?? {}) as Record<string, unknown>,
      requester: requesterOf(event.requester),
    };
    void Effect.runPromise(options.onPerform(perform))
      .then((reply) => send("client.reply", { call_id: callId, ...reply }))
      .catch((cause) => console.error("Herdsman could not answer a Rex request:", cause));
  };

  const clientId = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<string>((resolve, reject) => {
          const socket = new WebSocket("ws://localhost/api/control", ["rex.control.v1"], {
            createConnection: () => connect({ path: endpoint }),
          });
          ws = socket;
          socket.once("open", () =>
            socket.send(
              JSON.stringify({
                type: "hello",
                api_revision: apiRevision,
                api_min_revision: apiRevision,
                client: {
                  kind: "agent",
                  name: options.name,
                  ...(options.label ? { label: options.label } : {}),
                },
              }),
            ),
          );
          socket.on("message", (raw) => {
            const m = JSON.parse(String(raw)) as Message;
            if (m.type === "welcome") {
              if (m.api_revision !== apiRevision || !m.client?.id) {
                reject(new Error(`server speaks API revision ${m.api_revision}`));
                socket.close();
              } else {
                resolve(m.client.id);
              }
            } else if (m.type === "response" && m.id !== undefined) {
              pending.get(m.id)?.resolve(m);
              pending.delete(m.id);
            } else if (m.type === "event" && m.payload?.type === "client_perform_requested") {
              answer((m.payload.payload ?? {}) as Record<string, unknown>);
            }
          });
          socket.once("error", reject);
          socket.once("close", () => {
            for (const [, p] of pending) {
              p.reject(new RexLost({ method: p.method }));
            }
            pending.clear();
            reject(new Error("closed before the handshake finished"));
            markClosed();
          });
        }),
      catch: (cause) =>
        new RexUnavailable({ endpoint, message: (cause as Error).message ?? String(cause) }),
    }),
    () => Effect.sync(() => ws?.close()),
  );

  return { clientId, request, closed } satisfies RexConnection;
});
