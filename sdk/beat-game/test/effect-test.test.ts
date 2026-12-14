import { expect, test } from "bun:test";

import { Context, Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";

import { effectTest, runEffectTest } from "./effect-test.js";

class Greeting extends Context.Service<Greeting, string>()(
  "@soulfiremc/beat-game/test/effect-test.test/Greeting",
) {}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a factory for the base class.
class Boom extends Schema.TaggedError<Boom, { readonly brand: unique symbol }>()("Boom", {
  message: Schema.String,
}) {}

test("runs finalizers after the test body", async () => {
  const events: string[] = [];
  await runEffectTest(() =>
    Effect.acquireRelease(
      Effect.sync(() => events.push("acquire")),
      () => Effect.sync(() => events.push("release")),
    ).pipe(Effect.andThen(Effect.sync(() => events.push("use")))),
  );
  expect(events).toStrictEqual(["acquire", "use", "release"]);
});

test("rejects with the original error and its message", async () => {
  const failure = await runEffectTest(() =>
    Effect.fail(Boom.make({ message: "the bot is offline" })),
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Boom);
  expect(failure).toHaveProperty("message", "the bot is offline");
});

effectTest(
  "provides the layer and the test clock",
  () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.sleep("1 hour").pipe(Effect.andThen(Greeting)));
      yield* TestClock.adjust("1 hour");
      const greeting = yield* Fiber.join(fiber);
      expect(greeting).toBe("hello");
    }),
  { layer: Layer.succeed(Greeting)("hello"), testServices: true },
);
