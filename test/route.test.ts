import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { labelFor } from "../src/binding.ts";
import { type Delivery, serve } from "../src/receiver.ts";
import { connectRex } from "../src/rex.ts";
import * as route from "../src/route.ts";
import { fakeRex } from "./fake-rex.ts";

async function plans(root: string, ...coordinators: string[]) {
  await mkdir(join(root, "coordinators"), { recursive: true });
  await mkdir(join(root, "handoffs"), { recursive: true });
  for (const id of coordinators) {
    await writeFile(join(root, "coordinators", `${id}.md`), `# ${id}\n`);
  }
  await writeFile(join(root, "handoffs", "a.md"), "handoff\n");
  return root;
}

// A receiver whose deliveries are recorded, or fail when `fail` is set.
async function receiver(scope: Scope.Closeable, options: { fail?: boolean } = {}) {
  const delivered: Delivery[] = [];
  const r = await Effect.runPromise(
    serve("pi", (delivery) =>
      options.fail
        ? Effect.fail(new Error("adapter down"))
        : Effect.sync(() => {
            delivered.push(delivery);
          }),
    ).pipe(Scope.provide(scope)),
  );
  return { ...r, delivered };
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect));
const failure = async <A, E>(effect: Effect.Effect<A, E>) => {
  const result = await run(effect);
  assert.equal(result._tag, "Failure", "expected the operation to fail");
  return (result as { failure: E & { _tag: string } }).failure;
};
const wake = { sender: "worker-a", source: "handoffs/a.md", revision: "r1" };

test("named routing delivers only to the bound receiver, isolated by repository", async () => {
  const rex = await fakeRex();
  const scope = Scope.makeUnsafe();
  try {
    const root = await plans(rex.dir, "alpha");
    const one = await receiver(scope);
    const two = await receiver(scope);
    await Effect.runPromise(route.bind(one.clientId, "org/one", "coordinator", "alpha", root));
    await Effect.runPromise(route.bind(two.clientId, "org/two", "coordinator", "alpha", root));

    await Effect.runPromise(route.wake("org/one", "coordinator", "alpha", wake));
    assert.equal(one.delivered.length, 1);
    assert.equal(two.delivered.length, 0);
    assert.equal(one.delivered[0].wake.source, join(root, "handoffs/a.md"));
    assert.equal(one.delivered[0].requester.name, "herdsman-cli", "Rex attributes the sender");

    await Effect.runPromise(route.wake("org/two", "coordinator", "alpha", wake));
    assert.equal(two.delivered.length, 1);
    assert.equal(one.delivered.length, 1);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rex.close();
  }
});

test("a label has one holder: a second bind is refused and changes nothing", async () => {
  const rex = await fakeRex();
  const scope = Scope.makeUnsafe();
  try {
    const root = await plans(rex.dir, "alpha", "beta");
    const first = await receiver(scope);
    const second = await receiver(scope);
    await Effect.runPromise(route.bind(first.clientId, "org/one", "coordinator", "alpha", root));

    const taken = await failure(
      route.bind(second.clientId, "org/one", "coordinator", "alpha", root),
    );
    assert.equal(taken._tag, "Rejected");
    assert.equal(second.binding(), undefined);

    const rebound = await failure(
      route.bind(first.clientId, "org/one", "coordinator", "beta", root),
    );
    assert.equal(rebound._tag, "Rejected");
    assert.equal(first.binding()?.id, "alpha");

    await Effect.runPromise(route.wake("org/one", "coordinator", "alpha", wake));
    assert.equal(first.delivered.length, 1);
    assert.equal(second.delivered.length, 0);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rex.close();
  }
});

test("unbound, disconnected and ambiguous receivers deliver nothing", async () => {
  const rex = await fakeRex();
  const scope = Scope.makeUnsafe();
  const session = Scope.makeUnsafe();
  try {
    const root = await plans(rex.dir, "alpha", "beta");
    assert.equal(
      (await failure(route.wake("org/one", "coordinator", "alpha", wake)))._tag,
      "Offline",
    );

    const r = await receiver(session);
    await Effect.runPromise(route.bind(r.clientId, "org/one", "coordinator", "alpha", root));
    await Effect.runPromise(Scope.close(session, Exit.void));
    await r.closed;
    assert.equal(
      (await failure(route.wake("org/one", "coordinator", "alpha", wake)))._tag,
      "Offline",
      "the binding ends with the receiver's session",
    );

    // Rex itself allows duplicate labels; a sender must not pick one.
    const label = labelFor("org/one", "coordinator", "beta");
    for (let i = 0; i < 2; i++) {
      const squatter = await Effect.runPromise(
        connectRex({ name: "herdsman", label }).pipe(Scope.provide(scope)),
      );
      assert.ok(squatter.clientId);
    }
    const ambiguous = await failure(route.wake("org/one", "coordinator", "beta", wake));
    assert.equal(ambiguous._tag, "Ambiguous");
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rex.close();
  }
});

test("wake sources must stay inside the receiver's plans root", async () => {
  const rex = await fakeRex();
  const scope = Scope.makeUnsafe();
  try {
    const root = await plans(join(rex.dir, "plans"), "alpha");
    await writeFile(join(rex.dir, "outside.md"), "secret\n");
    await symlink(join(rex.dir, "outside.md"), join(root, "handoffs", "escape.md"));
    const r = await receiver(scope);
    await Effect.runPromise(route.bind(r.clientId, "org/one", "coordinator", "alpha", root));
    for (const source of [
      join(root, "handoffs/a.md"),
      "../outside.md",
      "handoffs/escape.md",
      "handoffs/missing.md",
      "handoffs",
    ]) {
      const error = await failure(
        route.wake("org/one", "coordinator", "alpha", { ...wake, source }),
      );
      assert.equal(error._tag, "Rejected", source);
    }
    assert.equal(r.delivered.length, 0);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rex.close();
  }
});

test("unbind removes only the expected receiver's binding", async () => {
  const rex = await fakeRex();
  const scope = Scope.makeUnsafe();
  try {
    const root = await plans(rex.dir, "alpha");
    const r = await receiver(scope);
    await Effect.runPromise(route.bind(r.clientId, "org/one", "coordinator", "alpha", root));
    const wrong = await failure(route.unbind("org/one", "coordinator", "alpha", "client:other"));
    assert.equal(wrong._tag, "Rejected");
    assert.equal(r.binding()?.id, "alpha");

    await Effect.runPromise(route.unbind("org/one", "coordinator", "alpha", r.clientId));
    assert.equal(r.binding(), undefined);
    assert.equal(
      (await failure(route.wake("org/one", "coordinator", "alpha", wake)))._tag,
      "Offline",
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rex.close();
  }
});

test("adapter failure is uncertain, never reported as accepted", async () => {
  const rex = await fakeRex();
  const scope = Scope.makeUnsafe();
  try {
    const root = await plans(rex.dir, "alpha");
    const r = await receiver(scope, { fail: true });
    await Effect.runPromise(route.bind(r.clientId, "org/one", "coordinator", "alpha", root));
    const error = await failure(route.wake("org/one", "coordinator", "alpha", wake));
    assert.equal(error._tag, "Uncertain");
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rex.close();
  }
});

test("coordinators need a durable profile; workers bind without one", async () => {
  const rex = await fakeRex();
  const scope = Scope.makeUnsafe();
  try {
    const root = await plans(rex.dir);
    const r = await receiver(scope);
    const missing = await failure(route.bind(r.clientId, "org/one", "coordinator", "ghost", root));
    assert.equal(missing._tag, "Rejected");
    assert.equal(r.binding(), undefined);

    const bound = await Effect.runPromise(route.bind(r.clientId, "org/one", "worker", "w1", root));
    assert.equal(bound.binding?.profile, null);
    await Effect.runPromise(route.wake("org/one", "worker", "w1", wake));
    assert.equal(r.delivered.length, 1);
    assert.equal(
      (await failure(route.wake("org/one", "coordinator", "w1", wake)))._tag,
      "Offline",
      "worker and coordinator names never collide",
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rex.close();
  }
});

test("list and describe read bindings from the receivers themselves", async () => {
  const rex = await fakeRex();
  const scope = Scope.makeUnsafe();
  try {
    const root = await plans(rex.dir, "alpha", "beta");
    const a = await receiver(scope);
    const b = await receiver(scope);
    await receiver(scope); // unbound receivers are not listed
    await Effect.runPromise(route.bind(a.clientId, "org/one", "coordinator", "alpha", root));
    await Effect.runPromise(route.bind(b.clientId, "org/two", "coordinator", "beta", root));

    const all = await Effect.runPromise(route.list());
    assert.deepEqual(
      all.map((e) => (e._tag === "Bound" ? e.description.binding?.id : e._tag)).sort(),
      ["alpha", "beta"],
    );
    const one = await Effect.runPromise(route.list("org/one"));
    assert.equal(one.length, 1);

    const before = await Effect.runPromise(route.describe("org/one", "coordinator", "alpha"));
    assert.equal((before as { wakes?: object }).wakes?.["worker-a" as never], undefined);
    await Effect.runPromise(route.wake("org/one", "coordinator", "alpha", wake));
    const d = await Effect.runPromise(route.describe("org/one", "coordinator", "alpha"));
    const at = (d as { wakes?: Record<string, number> }).wakes?.["worker-a"];
    assert.ok(
      at && Math.abs(at - Date.now() / 1000) < 5,
      "describe reports when each sender last woke it",
    );
    assert.equal(d.client_id, a.clientId);
    assert.equal(d.binding?.profile, join(root, "coordinators", "alpha.md"));
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rex.close();
  }
});
