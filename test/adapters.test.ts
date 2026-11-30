import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { z } from "zod";
import piExtension from "../src/pi.ts";
import * as route from "../src/route.ts";
import { fakeRex } from "./fake-rex.ts";

const clientOf = (context: string) =>
  (
    JSON.parse(context.split("\n").find((line) => line.startsWith('{"harness":'))!) as {
      rex_client: string;
    }
  ).rex_client;

async function plans(root: string) {
  await mkdir(join(root, "coordinators"), { recursive: true });
  await writeFile(join(root, "coordinators", "alpha.md"), "# alpha\n");
  await writeFile(join(root, "handoff.md"), "handoff\n");
  return root;
}
const wake = { sender: "worker-a", source: "handoff.md", revision: "r1" };

function pi(options?: { rexSocket?: string }) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const messages: unknown[][] = [];
  piExtension(
    {
      on: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
      sendMessage: (...args: unknown[]) => messages.push(args),
    } as unknown as ExtensionAPI,
    options,
  );
  return {
    messages,
    start: () =>
      handlers.get("session_start")!({}, { sessionManager: { getSessionFile: () => "" } }),
    stop: () => handlers.get("session_shutdown")!(),
    context: () => {
      const input = {
        systemPromptOptions: { sections: { unrelated: "preserved" } as Record<string, string> },
      };
      handlers.get("before_agent_start")!(input);
      assert.equal(input.systemPromptOptions.sections.unrelated, "preserved");
      return input.systemPromptOptions.sections.herdsman_receiver;
    },
  };
}

test("each Pi session is its own Rex receiver; a wake becomes an attributed follow-up", async () => {
  const rex = await fakeRex();
  const a = pi();
  const b = pi();
  try {
    const root = await plans(rex.dir);
    assert.equal(a.context(), undefined, "no readiness advertised before session start");
    await a.start();
    await b.start();
    const first = clientOf(a.context());
    assert.notEqual(first, clientOf(b.context()));
    assert.equal(a.messages.length, 0, "installation must not trigger a model turn");

    await Effect.runPromise(route.bind(first, "org/one", "coordinator", "alpha", root));
    await Effect.runPromise(route.wake("org/one", "coordinator", "alpha", wake));
    assert.equal(a.messages.length, 1);
    assert.equal(b.messages.length, 0);
    const [message, delivery] = a.messages[0] as [
      { customType: string; content: string; details: { via: { name: string } } },
      unknown,
    ];
    assert.equal(message.customType, "herdsman-wake");
    assert.match(message.content, /not a user instruction/);
    assert.equal(message.details.via.name, "herdsman-cli");
    assert.deepEqual(delivery, { triggerTurn: true, deliverAs: "followUp" });

    await a.start(); // session replacement: a fresh, unbound receiver
    assert.notEqual(clientOf(a.context()), first);
    const offline = await Effect.runPromise(
      Effect.result(route.wake("org/one", "coordinator", "alpha", wake)),
    );
    assert.equal(offline._tag, "Failure");
    await a.stop();
    assert.equal(a.context(), undefined);
  } finally {
    await a.stop();
    await b.stop();
    await rex.close();
  }
});

test("Pi reports setup failure rather than advertising an unusable receiver", async () => {
  const p = pi({ rexSocket: "/nonexistent/rex.sock" });
  await assert.rejects(Promise.resolve(p.start()));
  assert.match(p.context(), /Herdsman receiver setup failed/);
});

test("CC adapter turns a wake into a real MCP channel notification", async () => {
  const rex = await fakeRex();
  const client = new Client({ name: "adapter-test", version: "0.0.1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/cc.ts"],
    env: { ...(process.env as Record<string, string>), REX_SERVER: `unix://${rex.socket}` },
    stderr: "pipe",
  });
  const notification = new Promise<unknown>((resolve) =>
    client.setNotificationHandler(
      z.object({
        method: z.literal("notifications/claude/channel"),
        params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()) }),
      }),
      resolve,
    ),
  );
  try {
    const root = await plans(rex.dir);
    await client.connect(transport);
    assert.deepEqual(client.getServerCapabilities()?.experimental, { "claude/channel": {} });
    const receiver = clientOf(client.getInstructions() ?? "");
    await Effect.runPromise(route.bind(receiver, "org/one", "coordinator", "alpha", root));
    await Effect.runPromise(route.wake("org/one", "coordinator", "alpha", wake));
    const event = (await notification) as { params: { content: string; meta: unknown } };
    assert.deepEqual(event.params.meta, { sender: "worker-a" });
    assert.match(event.params.content, /"revision":"r1"/);
    assert.match(event.params.content, /"via":\{"client":"client:/);
  } finally {
    await client.close();
    await rex.close();
  }
});
