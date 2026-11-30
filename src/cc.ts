import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Effect, Exit, Scope } from "effect";
import { content, instructions } from "./bridge.ts";
import { receiverContext, serve } from "./receiver.ts";

const scope = Scope.makeUnsafe();
let mcp: Server | undefined;
let ready = false;
const stop = () => {
  ready = false;
  return Effect.runPromise(Scope.close(scope, Exit.void));
};

try {
  const receiver = await Effect.runPromise(
    serve("claude-code", ({ wake, requester }) => {
      if (!mcp || !ready) {
        return Effect.fail(new Error("MCP channel is not initialized"));
      }
      const server = mcp;
      return Effect.tryPromise(() =>
        server.notification({
          method: "notifications/claude/channel",
          params: { content: content(wake, requester), meta: { sender: wake.sender } },
        }),
      );
    }).pipe(Scope.provide(scope)),
  );
  // Rex ending the connection ends the binding; this session cannot receive wakes after it.
  void receiver.closed.then(() => console.error("Herdsman receiver disconnected from Rex"));
  mcp = new Server(
    { name: "herdsman", version: "0.0.1" },
    {
      capabilities: { experimental: { "claude/channel": {} } },
      instructions: instructions + "\n\n" + receiverContext("claude-code", receiver),
    },
  );
  mcp.oninitialized = () => {
    ready = true;
  };
  mcp.onclose = () => {
    void stop().catch(console.error);
  };
  await mcp.connect(new StdioServerTransport());
} catch (error) {
  await stop();
  await mcp?.close();
  throw error;
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void stop()
      .then(() => mcp?.close())
      .catch(console.error);
  });
}
