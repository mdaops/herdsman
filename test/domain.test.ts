import assert from "node:assert/strict";
import { test } from "node:test";
import { Schema } from "effect";
import { labelFor } from "../src/binding.ts";
import { CoordinatorId, ReviewMode } from "../src/domain.ts";

test("coordinator IDs validate before acquiring their brand", () => {
  const decode = Schema.decodeUnknownSync(CoordinatorId);
  const acceptId = (id: CoordinatorId) => id;
  assert.equal(acceptId(decode("orion-production")), "orion-production");
  // @ts-expect-error Ordinary strings cannot bypass the validated domain type.
  acceptId("orion-production");
  for (const id of ["", "../escape", "Upper", "-leading", "trailing-", "a".repeat(65)]) {
    assert.throws(() => decode(id), Error, id);
  }
  assert.equal(decode("a".repeat(64)).length, 64);
});

test("labels fit Rex's 64 bytes and separate repositories and roles", () => {
  const longest = labelFor("r".repeat(256), "worker", "a".repeat(64));
  assert.ok(Buffer.byteLength(longest) <= 64);
  const labels = new Set([
    labelFor("org/one", "coordinator", "alpha"),
    labelFor("org/two", "coordinator", "alpha"),
    labelFor("org/one", "worker", "alpha"),
  ]);
  assert.equal(labels.size, 3);
  assert.match(labelFor("org/one", "coordinator", "alpha"), /^hm:[0-9a-f]{10}:alpha$/);
});

test("review mode schema distinguishes its variants", () => {
  for (const mode of ["plan", "approve-plan", "code"]) {
    assert.equal(Schema.is(ReviewMode)(mode), true);
  }
  assert.equal(Schema.is(ReviewMode)("deploy"), false);
});
