import { readFile } from "node:fs/promises";
import { Effect, Match } from "effect";
import type { Role } from "./binding.ts";
import type { RexUnavailable } from "./rex.ts";
import * as route from "./route.ts";

const usage = `Usage: npm run coordinator -- <command>
  bind <rex-client> <repository-id> <coordinator-id> <absolute-plans-root>
  bind-worker <rex-client> <repository-id> <worker-id> <absolute-plans-root>
  list [repository-id]
  show <repository-id> <coordinator-id>
  label <repository-id> <coordinator-id>
  wake <repository-id> <coordinator-id> <sender> <repo-relative-source> <revision>
  wake-worker <repository-id> <worker-id> <sender> <repo-relative-source> <revision>
  unbind <repository-id> <coordinator-id> <expected-rex-client>
  unbind-worker <repository-id> <worker-id> <expected-rex-client>
`;

const describe = Match.type<route.RouteError | RexUnavailable>().pipe(
  Match.tagsExhaustive({
    Offline: (error) =>
      `No receiver holds ${error.label}: unbound or offline (no request delivered)`,
    Ambiguous: (error) =>
      `${error.label} is held by several clients (${error.clients.join(", ")}); nothing delivered`,
    Rejected: (error) => `Receiver refused (${error.code}): ${error.message}`,
    Uncertain: (error) =>
      `Delivery outcome uncertain: ${error.message}. Reconcile before resending; do not retry blindly`,
    RexUnavailable: (error) => `Rex is not reachable at ${error.endpoint}: ${error.message}`,
  }),
);

const bound = (d: route.Description) =>
  d.binding
    ? `Bound ${d.binding.repository} ${d.binding.role} ${d.binding.id} to ${d.client_id} as ${d.binding.label}\n`
    : `${d.client_id} is not bound\n`;

const [command, ...args] = process.argv.slice(2);
const role = (name: string): Role => (name.endsWith("-worker") ? "worker" : "coordinator");
const arity: Record<string, [number, number]> = {
  bind: [4, 4],
  "bind-worker": [4, 4],
  list: [0, 1],
  show: [2, 2],
  label: [2, 2],
  wake: [5, 5],
  "wake-worker": [5, 5],
  unbind: [3, 3],
  "unbind-worker": [3, 3],
};

const run = Effect.gen(function* () {
  switch (command) {
    case "bind":
    case "bind-worker": {
      const [client, repository, id, plansRoot] = args;
      return bound(yield* route.bind(client, repository, role(command), id, plansRoot));
    }
    case "list": {
      const lines = ["repository\trole\tid\trex client\tharness\tprofile"];
      for (const entry of yield* route.list(args[0])) {
        if (entry._tag === "Unreachable") {
          lines.push(`${entry.label}\t-\t-\t${entry.clientId}\tunreachable (${entry.reason})\t-`);
          continue;
        }
        const { binding, client_id, harness } = entry.description;
        if (binding) {
          lines.push(
            [
              binding.repository,
              binding.role,
              binding.id,
              client_id,
              harness,
              binding.profile ?? "-",
            ].join("\t"),
          );
        }
      }
      return lines.join("\n") + "\n";
    }
    case "show": {
      const d = yield* route.describe(args[0], "coordinator", args[1]);
      const b = d.binding;
      if (!b?.profile) {
        return bound(d);
      }
      const profile = yield* Effect.promise(() => readFile(b.profile!, "utf8"));
      return [
        `repository: ${b.repository}`,
        `coordinator: ${b.id}`,
        `rex client: ${d.client_id} (${d.harness})`,
        `label: ${b.label}`,
        `plans root: ${b.plansRoot}`,
        `profile: ${b.profile}`,
        `bound at: ${b.boundAt}`,
        "",
        profile,
      ].join("\n");
    }
    case "label":
      return (yield* route.label(args[0], "coordinator", args[1])) + "\n";
    case "wake":
    case "wake-worker": {
      const [repository, id, sender, source, revision] = args;
      const result = yield* route.wake(repository, role(command), id, { sender, source, revision });
      return `${(result as { message?: string })?.message ?? "accepted"}\n`;
    }
    case "unbind":
    case "unbind-worker": {
      const [repository, id, expected] = args;
      yield* route.unbind(repository, role(command), id, expected);
      return `Unbound ${repository} ${role(command)} ${id} from ${expected}\n`;
    }
  }
  return "";
});

const bounds = arity[command];
if (!bounds || args.length < bounds[0] || args.length > bounds[1]) {
  process.stderr.write(usage);
  process.exitCode = 2;
} else {
  Effect.runPromise(
    run.pipe(Effect.catch((error) => Effect.fail(new Error(describe(error))))),
  ).then(
    (output) => process.stdout.write(output),
    (error) => {
      process.stderr.write(`herdsman: ${error instanceof Error ? error.message : error}\n`);
      process.exitCode = 1;
    },
  );
}
