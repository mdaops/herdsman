import { Data, Effect } from "effect";
import type { Wake } from "./bridge.ts";
import { type Binding, type Role, checkIds, labelFor } from "./binding.ts";
import { type RexConnection, RexFailed, RexLost, RexUnavailable, connectRex } from "./rex.ts";

// Sender-side operations. Each opens a short-lived Rex connection, finds the one
// receiver holding a label, and asks it to act. Outcomes stay distinguishable.

// No receiver holds the label, or it disconnected: nothing was delivered.
export class Offline extends Data.TaggedError("Offline")<{ label: string }> {}
// Several clients hold the label: nothing was delivered.
export class Ambiguous extends Data.TaggedError("Ambiguous")<{
  label: string;
  clients: string[];
}> {}
// The receiver or Rex refused: nothing was delivered.
export class Rejected extends Data.TaggedError("Rejected")<{ code: string; message: string }> {}
// The request may have run. Reconcile before resending; never retry blindly.
export class Uncertain extends Data.TaggedError("Uncertain")<{ message: string }> {}

export type RouteError = Offline | Ambiguous | Rejected | Uncertain | RexUnavailable;

type Client = { client_id: string; info?: { name?: string; label?: string } };

const clients = (rex: RexConnection) =>
  rex
    .request("client.list")
    .pipe(Effect.map((payload) => (payload as { clients?: Client[] }).clients ?? []));

const translate = (label: string) => (error: RexFailed | RexLost) => {
  if (error._tag === "RexLost") {
    return new Uncertain({ message: `Connection to Rex lost during ${error.method}` });
  }
  switch (error.code) {
    case "not_found":
    case "client_unavailable":
      return new Offline({ label });
    case "refused":
    case "bad_request":
    case "not_supported":
      return new Rejected({ code: error.code, message: error.message });
    default:
      // timeout, internal and anything new: the receiver may have acted.
      return new Uncertain({ message: `${error.code}: ${error.message}` });
  }
};

const holder = Effect.fn("Route.holder")(function* (rex: RexConnection, label: string) {
  const ids = (yield* clients(rex).pipe(Effect.mapError(translate(label))))
    .filter((client) => client.info?.label === label)
    .map((client) => client.client_id);
  if (ids.length === 0) {
    return yield* Effect.fail(new Offline({ label }));
  }
  if (ids.length > 1) {
    return yield* Effect.fail(new Ambiguous({ label, clients: ids }));
  }
  return ids[0];
});

const perform = (
  rex: RexConnection,
  clientId: string,
  label: string,
  action: string,
  args: Record<string, unknown> = {},
) =>
  rex.request("client.perform", { client_id: clientId, action, args, timeout_ms: 10000 }).pipe(
    Effect.map((payload) => (payload as { result?: unknown }).result),
    Effect.mapError(translate(label)),
  );

const withRex = <A, E>(use: (rex: RexConnection) => Effect.Effect<A, E>) =>
  Effect.scoped(Effect.flatMap(connectRex({ name: "herdsman-cli" }), use));

const target = Effect.fn("Route.target")(function* (repository: string, role: Role, id: string) {
  const checked = yield* checkIds(repository, id).pipe(
    Effect.mapError((error) => new Rejected({ code: "bad_request", message: error.message })),
  );
  return labelFor(repository, role, checked);
});

export type Description = { client_id: string; harness: string; binding: Binding | null };

export const label = target;

export const wake = Effect.fn("Route.wake")(function* (
  repository: string,
  role: Role,
  id: string,
  input: Wake,
) {
  const name = yield* target(repository, role, id);
  return yield* withRex((rex) =>
    Effect.flatMap(holder(rex, name), (client) =>
      perform(rex, client, name, "herdsman.wake", input),
    ),
  );
});

export const describe = Effect.fn("Route.describe")(function* (
  repository: string,
  role: Role,
  id: string,
) {
  const name = yield* target(repository, role, id);
  return yield* withRex((rex) =>
    Effect.flatMap(holder(rex, name), (client) =>
      perform(rex, client, name, "herdsman.describe").pipe(Effect.map((r) => r as Description)),
    ),
  );
});

// Binding goes to one receiver by its Rex client ID, from its own session context.
export const bind = Effect.fn("Route.bind")(function* (
  clientId: string,
  repository: string,
  role: Role,
  id: string,
  plansRoot: string,
) {
  return yield* withRex((rex) =>
    perform(rex, clientId, clientId, "herdsman.bind", {
      repository,
      [role]: id,
      plans_root: plansRoot,
    }).pipe(Effect.map((r) => r as Description)),
  );
});

// Removes the binding only while the expected receiver still holds it.
export const unbind = Effect.fn("Route.unbind")(function* (
  repository: string,
  role: Role,
  id: string,
  expected: string,
) {
  const name = yield* target(repository, role, id);
  return yield* withRex((rex) =>
    Effect.gen(function* () {
      const client = yield* holder(rex, name);
      if (client !== expected) {
        return yield* Effect.fail(
          new Rejected({
            code: "refused",
            message: `${name} is held by ${client}; nothing removed`,
          }),
        );
      }
      return yield* perform(rex, client, name, "herdsman.unbind");
    }),
  );
});

export type Listing =
  | { _tag: "Bound"; description: Description }
  | { _tag: "Unreachable"; clientId: string; label: string; reason: string };

// Every connected receiver holding a Herdsman label, described by itself.
export const list = Effect.fn("Route.list")(function* (repository?: string) {
  return yield* withRex((rex) =>
    Effect.gen(function* () {
      const found: Listing[] = [];
      for (const client of yield* clients(rex).pipe(Effect.mapError(translate("client.list")))) {
        const name = client.info?.label;
        if (client.info?.name !== "herdsman" || !name?.startsWith("hm:")) {
          continue;
        }
        const entry = yield* perform(rex, client.client_id, name, "herdsman.describe").pipe(
          Effect.match({
            onSuccess: (r): Listing => ({ _tag: "Bound", description: r as Description }),
            onFailure: (error): Listing => ({
              _tag: "Unreachable",
              clientId: client.client_id,
              label: name,
              reason: error._tag,
            }),
          }),
        );
        if (
          repository === undefined ||
          entry._tag === "Unreachable" ||
          entry.description.binding?.repository === repository
        ) {
          found.push(entry);
        }
      }
      return found;
    }),
  );
});
