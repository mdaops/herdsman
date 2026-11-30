import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Schema } from "effect";
import { Wake } from "./bridge.ts";
import { type Binding, type Role, makeBinding, resolveInside } from "./binding.ts";
import { type Perform, type Reply, type Requester, type RexConnection, connectRex } from "./rex.ts";

export type Harness = "pi" | "claude-code";
export type Delivery = { wake: Wake; requester: Requester };

export type Receiver = {
  clientId: string;
  binding: () => Binding | undefined;
  closed: Promise<void>;
};

const refused = (message: string): Reply => ({ error: { code: "refused", message } });
const badRequest = (message: string): Reply => ({ error: { code: "bad_request", message } });

// Client IDs currently holding a label, by exact match. Rex allows duplicate
// labels, so uniqueness is this receiver's check, not the server's.
const holders = (rex: RexConnection, label: string) =>
  rex
    .request("client.list")
    .pipe(
      Effect.map((payload) =>
        (
          (payload as { clients?: { client_id: string; info?: { label?: string } }[] }).clients ??
          []
        )
          .filter((client) => client.info?.label === label)
          .map((client) => client.client_id),
      ),
    );

// Connects this agent session to Rex as an unbound receiver. The caller owns the
// scope: closing it disconnects, which also ends any binding.
export const serve = Effect.fn("Receiver.serve")(function* (
  harness: Harness,
  deliver: (delivery: Delivery) => Effect.Effect<void, unknown>,
  socket?: string,
) {
  let rex: RexConnection | undefined;
  let binding: Binding | undefined;
  // When each sender's last wake was delivered, in epoch seconds. The stop observer asks for
  // this so it wakes the coordinator only for workers that stopped without reporting.
  const wakes: Record<string, number> = {};

  const describe = () => ({ client_id: rex?.clientId, harness, binding: binding ?? null, wakes });

  const bind = Effect.fn("Receiver.bind")(function* (self: RexConnection, args: Perform["args"]) {
    const coordinator = typeof args.coordinator === "string" ? args.coordinator : undefined;
    const worker = typeof args.worker === "string" ? args.worker : undefined;
    const repository = args.repository;
    const plansRoot = args.plans_root;
    if (
      typeof repository !== "string" ||
      typeof plansRoot !== "string" ||
      (coordinator === undefined) === (worker === undefined)
    ) {
      return badRequest("Expected repository, plans_root and exactly one of coordinator or worker");
    }
    if (binding) {
      return refused(`Already bound as ${binding.label}; unbind first`);
    }
    const role: Role = worker === undefined ? "coordinator" : "worker";
    const next = yield* makeBinding({
      role,
      repository,
      id: (worker ?? coordinator)!,
      plansRoot,
    }).pipe(Effect.result);
    if (next._tag === "Failure") {
      return badRequest(next.failure.message);
    }
    const label = next.success.label;
    const others = (ids: string[]) => ids.filter((id) => id !== self.clientId);
    const taken = others(yield* holders(self, label));
    if (taken.length > 0) {
      return refused(`${label} is already bound to client ${taken[0]}; nothing changed`);
    }
    yield* self.request("client.set_label", { label });
    // Two receivers can pass the check together; both back off rather than share.
    if (others(yield* holders(self, label)).length > 0) {
      yield* self.request("client.set_label", { label: "" });
      return refused(`Another receiver bound ${label} at the same time; nothing bound`);
    }
    binding = next.success;
    return { result: describe() };
  });

  const wake = Effect.fn("Receiver.wake")(function* (args: Perform["args"], requester: Requester) {
    if (!binding) {
      return refused("This receiver is not bound; nothing delivered");
    }
    const decoded = yield* Schema.decodeUnknownEffect(Wake)(args).pipe(Effect.result);
    if (decoded._tag === "Failure") {
      return badRequest("Expected sender, source, revision strings of 1-2048 characters");
    }
    const source = yield* resolveInside(binding.plansRoot, decoded.success.source, "Source").pipe(
      Effect.result,
    );
    if (source._tag === "Failure") {
      return badRequest(source.failure.message);
    }
    const delivered = yield* deliver({
      wake: { ...decoded.success, source: source.success },
      requester,
    }).pipe(Effect.result);
    if (delivered._tag === "Failure") {
      console.error("Herdsman adapter delivery failed:", delivered.failure);
      return {
        error: { code: "internal", message: "Adapter delivery failed; outcome may be uncertain" },
      } satisfies Reply;
    }
    wakes[decoded.success.sender] = Math.floor(Date.now() / 1000);
    return { result: { status: "accepted", message: "accepted by adapter; not yet reconciled" } };
  });

  const handle = (perform: Perform): Effect.Effect<Reply> => {
    const self = rex;
    if (!self) {
      return Effect.succeed(refused("Receiver is still connecting"));
    }
    const run: Effect.Effect<Reply, unknown> = (() => {
      switch (perform.action) {
        case "herdsman.bind":
          return bind(self, perform.args);
        case "herdsman.unbind":
          if (!binding) {
            return Effect.succeed(refused("This receiver is not bound"));
          }
          return self.request("client.set_label", { label: "" }).pipe(
            Effect.map(() => {
              const label = binding!.label;
              binding = undefined;
              return { result: { unbound: label } };
            }),
          );
        case "herdsman.describe":
          return Effect.succeed({ result: describe() });
        case "herdsman.wake":
          return wake(perform.args, perform.requester);
        default:
          return Effect.succeed({
            error: { code: "not_supported", message: `Unknown action ${perform.action}` },
          } satisfies Reply);
      }
    })();
    return run.pipe(
      Effect.catch((cause) =>
        Effect.succeed({
          error: { code: "internal", message: `Receiver failed: ${String(cause)}` },
        } satisfies Reply),
      ),
    );
  };

  rex = yield* connectRex({ name: "herdsman", socket, onPerform: handle });
  return { clientId: rex.clientId, binding: () => binding, closed: rex.closed } satisfies Receiver;
});

export function receiverContext(harness: Harness, receiver: Receiver) {
  const checkout = fileURLToPath(new URL("../", import.meta.url));
  return [
    "Herdsman receiver for THIS session (machine-local runtime, not role or authority):",
    JSON.stringify({ harness, rex_client: receiver.clientId, checkout }),
    `Operating skill: ${join(checkout, "skills", "herdsman", "SKILL.md")}`,
    "It is connected to Rex and unbound. For Claude Code, channel opt-in must also be verified.",
    "When authorized to coordinate, bind your assigned plans-repository/coordinator ID to this rex_client:",
    `npm --prefix ${checkout} run coordinator -- bind ${receiver.clientId} <repository-id> <coordinator-id> <plans-root>`,
    "Installed but unbound is a setup step, not missing software. Do not silently skip authorized setup.",
    "Never infer ownership from a pane, take another receiver's binding, or treat installation as assignment permission.",
    "Workers can send named wakes without a receiver of their own. Save/publish the source before notification.",
    "The binding ends with this session. A new session binds afresh after verification.",
  ].join("\n");
}
