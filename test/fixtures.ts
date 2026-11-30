import { Effect, Layer } from "effect";
import {
  Review,
  ReviewError,
  ReviewOwner,
  ReviewPlatform,
  type Launcher,
  type ReviewInput,
} from "../src/review.ts";
export type { ReviewMode } from "../src/domain.ts";

export type ReviewHooks = {
  launch: Launcher;
  notify: (title: string, body: string) => Promise<void>;
  wake: (source: string, revision: string) => Promise<unknown>;
};

// Runs a review whose owner lives at plansRoot. `owner` replaces the hook-based
// owner, for tests that route the completion wake through Rex.
export const review = (
  input: ReviewInput & { plansRoot: string },
  hooks: ReviewHooks,
  owner?: Layer.Layer<ReviewOwner>,
) => {
  const root = input.plansRoot;
  const owners =
    owner ??
    Layer.succeed(ReviewOwner, {
      load: (_repository, coordinator) => Effect.succeed({ coordinator, plansRoot: root }),
      wake: (_repository, _coordinator, wake) =>
        Effect.tryPromise(() => hooks.wake(wake.source, wake.revision)),
    });
  const platform = Layer.succeed(ReviewPlatform, {
    launch: (args, cwd, ready) =>
      Effect.tryPromise({
        try: () => hooks.launch(args, cwd, ready),
        catch: (cause) => new ReviewError({ operation: "test launch", cause }),
      }),
    notify: (title, body) =>
      Effect.tryPromise({
        try: () => hooks.notify(title, body),
        catch: (cause) => new ReviewError({ operation: "test notify", cause }),
      }),
  });
  return Effect.flatMap(Review, (service) => service.run(input)).pipe(
    Effect.provide(Review.layer.pipe(Layer.provide(Layer.merge(owners, platform)))),
  );
};
