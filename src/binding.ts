import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Data, Effect, Schema } from "effect";
import { CoordinatorId } from "./domain.ts";

// A binding names a receiver by plans repository, role and durable ID. It lives
// only in the receiver's Rex connection: it ends when that session ends.
export type Role = "coordinator" | "worker";

export type Binding = {
  role: Role;
  repository: string;
  id: CoordinatorId;
  plansRoot: string;
  // The durable coordinator profile; workers have none.
  profile: string | null;
  label: string;
  boundAt: string;
};

export class Invalid extends Data.TaggedError("Invalid")<{ message: string }> {}

const invalid = (message: string) => Effect.fail(new Invalid({ message }));
const io = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new Invalid({ message: `${what}: ${(cause as Error).message}` }),
  });

export const checkIds = Effect.fn("Binding.checkIds")(function* (repository: string, id: string) {
  // Repository labels may contain punctuation, but never terminal control characters.
  // oxlint-disable-next-line no-control-regex
  if (repository.length === 0 || repository.length > 256 || /[\0-\x1f\x7f]/.test(repository)) {
    return yield* invalid("Repository id must be 1-256 printable characters");
  }
  return yield* Schema.decodeUnknownEffect(CoordinatorId)(id).pipe(
    Effect.mapError(
      () => new Invalid({ message: "Id must be a lowercase slug (a-z, 0-9, inner -)" }),
    ),
  );
});

// Rex labels hold at most 64 bytes. The hash keeps repositories and roles apart;
// the readable tail is for people scanning `rex client ls`.
export function labelFor(repository: string, role: Role, id: string) {
  const hash = createHash("sha256")
    .update(JSON.stringify([repository, role, id]))
    .digest("hex")
    .slice(0, 10);
  return `hm:${hash}:${role === "worker" ? "w:" : ""}${id}`.slice(0, 64);
}

// Resolves a root-relative path to a real regular file that stays inside root,
// rejecting absolute paths, traversal and symlink escapes.
export const resolveInside = Effect.fn("Binding.resolveInside")(function* (
  root: string,
  path: string,
  what: string,
) {
  const inside = (base: string, target: string) => {
    const rel = relative(base, target);
    return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  };
  if (path.length === 0 || isAbsolute(path)) {
    return yield* invalid(`${what} must be a relative path`);
  }
  if (!inside(root, resolve(root, path))) {
    return yield* invalid(`${what} escapes ${root}`);
  }
  const real = yield* io(what, () => realpath(resolve(root, path))).pipe(
    Effect.mapError(
      (error) => new Invalid({ message: `${what} does not exist in ${root}: ${error.message}` }),
    ),
  );
  if (!inside(root, real)) {
    return yield* invalid(`${what} resolves outside ${root} through a symlink`);
  }
  if (!(yield* io(what, () => stat(real))).isFile()) {
    return yield* invalid(`${what} is not a regular file`);
  }
  return real;
});

export const makeBinding = Effect.fn("Binding.make")(function* (input: {
  role: Role;
  repository: string;
  id: string;
  plansRoot: string;
}) {
  const id = yield* checkIds(input.repository, input.id);
  if (!isAbsolute(input.plansRoot)) {
    return yield* invalid("Plans root must be an absolute path");
  }
  const plansRoot = yield* io("Plans root", () => realpath(input.plansRoot));
  const profile =
    input.role === "coordinator"
      ? yield* resolveInside(plansRoot, `coordinators/${id}.md`, "Coordinator profile")
      : null;
  return {
    role: input.role,
    repository: input.repository,
    id,
    plansRoot,
    profile,
    label: labelFor(input.repository, input.role, id),
    boundAt: new Date().toISOString(),
  } satisfies Binding;
});
