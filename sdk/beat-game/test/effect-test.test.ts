import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

import { Cause, Config, Console, Context, Effect, Fiber, Layer, Ref, Schema } from "effect";
import { TestClock, TestConsole } from "effect/testing";

import { effectDescribe, effectTest, runEffectTest } from "./effect-test.js";

class Greeting extends Context.Service<Greeting, string>()(
  "@soulfiremc/beat-game/test/effect-test.test/Greeting",
) {}

class Counter extends Context.Service<Counter, Ref.Ref<number>>()(
  "@soulfiremc/beat-game/test/effect-test.test/Counter",
) {}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a factory for the base class.
class Boom extends Schema.TaggedError<Boom, { readonly brand: unique symbol }>()("Boom", {
  message: Schema.String,
}) {}

// The fixture tests pass in a normal run. The second-to-last test runs this file again with
// EFFECT_TEST_FIXTURE=true, where they fail, and checks how Bun reports them.
const fixture = Config.Boolean("EFFECT_TEST_FIXTURE").pipe(Config.withDefault(false));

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
    Effect.fail(Boom.make({ message: "the server is offline" })),
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Boom);
  expect(failure).toHaveProperty("message", "the server is offline");
});

test("reports every reason when the cause holds several", async () => {
  const cause = Cause.fail(Boom.make({ message: "first failure" })).pipe(
    Cause.combine(Cause.die(new Error("second failure"))),
  );
  const failure = await runEffectTest(() => Effect.failCause(cause)).catch(
    (error: unknown) => error,
  );
  expect(failure).not.toBeInstanceOf(Boom);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).toHaveProperty("message", expect.stringContaining("first failure"));
  expect(failure).toHaveProperty("message", expect.stringContaining("second failure"));
});

const interrupted: string[] = [];
const ended: Promise<void>[] = [];

test("interrupts the body when the test ends before it", () => {
  // Bun ends a timed-out test the same way: the test finishes while the Effect still runs.
  ended.push(
    runEffectTest(() =>
      Effect.addFinalizer(() => Effect.sync(() => interrupted.push("released"))).pipe(
        Effect.andThen(Effect.never),
      ),
    ),
  );
});

test("waits for the interrupted body's finalizers", async () => {
  expect(interrupted).toStrictEqual(["released"]);
  expect(await Promise.all(ended)).toStrictEqual([undefined]);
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

effectTest(
  "captures console output with the test console",
  () =>
    Effect.gen(function* () {
      yield* Console.log("server connected");
      const lines = yield* TestConsole.logLines;
      expect(lines).toStrictEqual(["server connected"]);
    }),
  { testServices: true },
);

effectTest.skip("skips a test", () => Effect.die(new Error("a skipped test must not run")));

const eachCases: string[] = [];

effectTest.each([
  { name: "lobby", players: 2 },
  { name: "survival", players: 5 },
])("passes an object case to the body", ({ name, players }) =>
  Effect.sync(() => eachCases.push(`${name}:${players}`)),
);

effectTest.each([
  ["lobby", 2],
  ["survival", 5],
] as const)(
  "spreads an array case like test.each",
  (name, players) =>
    Effect.gen(function* () {
      const greeting = yield* Greeting;
      eachCases.push(`${greeting} ${name}:${players}`);
    }),
  { layer: Layer.succeed(Greeting)("hi") },
);

test("runs every case of each", () => {
  expect(eachCases).toStrictEqual(["lobby:2", "survival:5", "hi lobby:2", "hi survival:5"]);
});

const sharedEvents: string[] = [];

const counterLayer = Layer.effect(Counter)(
  Effect.acquireRelease(
    Effect.sync(() => sharedEvents.push("build")).pipe(Effect.andThen(Ref.make(0))),
    () => Effect.sync(() => sharedEvents.push("release")),
  ),
);

effectDescribe("a shared layer", counterLayer, (it) => {
  it("keeps state for later tests", () =>
    Effect.gen(function* () {
      const counter = yield* Counter;
      yield* Ref.set(counter, 1);
    }));

  it.each([1, 2])("is built once, case %p", (step) =>
    Effect.gen(function* () {
      const counter = yield* Counter;
      const previous = yield* Ref.getAndSet(counter, step + 1);
      expect(previous).toBe(step);
      expect(sharedEvents).toStrictEqual(["build"]);
    }),
  );

  it(
    "builds a per-test layer from the shared services",
    () =>
      Effect.gen(function* () {
        const greeting = yield* Greeting;
        expect(greeting).toBe("count 3");
      }),
    {
      layer: Layer.effect(Greeting)(
        Effect.gen(function* () {
          const counter = yield* Counter;
          const count = yield* Ref.get(counter);
          return `count ${count}`;
        }),
      ),
    },
  );

  it(
    "lets a per-test layer replace a shared service",
    () =>
      Effect.gen(function* () {
        const counter = yield* Counter;
        const count = yield* Ref.get(counter);
        expect(count).toBe(10);
      }),
    { layer: Ref.make(10).pipe(Layer.effect(Counter)) },
  );
});

test("releases the shared layer after its block", () => {
  expect(sharedEvents).toStrictEqual(["build", "release"]);
});

effectTest.each([{ mode: "survival" }, { mode: "creative" }])("fixture case $mode", ({ mode }) =>
  Effect.gen(function* () {
    const failing = yield* fixture;
    if (failing) return yield* Boom.make({ message: `the ${mode} case failed` });
    return mode;
  }),
);

const database = Effect.gen(function* () {
  const failing = yield* fixture;
  if (failing) return yield* Boom.make({ message: "the database is offline" });
  return "connected";
}).pipe(Layer.effect(Greeting));

effectDescribe("fixture block", database, (it) => {
  it("fixture uses the layer", () => Effect.void);
});

// Runs the fixture tests of this file in a child `bun test` with extra environment variables.
function runFixtures(env: Readonly<Record<string, string>>) {
  const child = spawnSync(
    process.execPath,
    ["test", import.meta.filename, "--test-name-pattern", "fixture"],
    { encoding: "utf8", env: { ...process.env, EFFECT_TEST_FIXTURE: "false", ...env } },
  );
  return { status: child.status, report: `${child.stdout}${child.stderr}` };
}

test("names each case and fails the tests of a layer that cannot build", () => {
  const { status, report } = runFixtures({ EFFECT_TEST_FIXTURE: "true" });
  expect(status).toBe(1);
  expect(report).toContain("(fail) fixture case survival");
  expect(report).toContain("(fail) fixture case creative");
  expect(report).toContain("(fail) fixture block > fixture uses the layer");
  expect(report).toContain("error: the database is offline");
  expect(report).toContain("3 fail");
});

// Bun throws when a module reads `test.only` while CI=true, which GitHub Actions sets.
test("loads in CI", () => {
  const { status, report } = runFixtures({ CI: "true" });
  expect(report).toContain("3 pass");
  expect(status).toBe(0);
});
