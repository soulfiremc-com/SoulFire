import { expect, test } from "bun:test";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { Cause, Config, Console, Context, Effect, Fiber, Layer, Ref, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock, TestConsole } from "effect/testing";

import { effectDescribe, effectTest, rejectionOf, runEffectTest } from "./effect-test.js";

class Greeting extends Context.Service<Greeting, string>()(
  "@soulfiremc/sdk/test/effect-test.test/Greeting",
) {}

class Counter extends Context.Service<Counter, Ref.Ref<number>>()(
  "@soulfiremc/sdk/test/effect-test.test/Counter",
) {}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a factory for the base class.
class Boom extends Schema.TaggedError<Boom, { readonly brand: unique symbol }>()("Boom", {
  message: Schema.String,
}) {}

// The fixture tests pass in a normal run. The second-to-last test runs this file again with
// EFFECT_TEST_FIXTURE=true, where they fail, and checks how Bun reports them.
const fixture = Config.Boolean("EFFECT_TEST_FIXTURE").pipe(Config.withDefault(false));

effectTest("runs finalizers after the test body", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    yield* Effect.promise(() =>
      runEffectTest(() =>
        Effect.acquireRelease(
          Effect.sync(() => events.push("acquire")),
          () => Effect.sync(() => events.push("release")),
        ).pipe(Effect.andThen(Effect.sync(() => events.push("use")))),
      ),
    );
    expect(events).toStrictEqual(["acquire", "use", "release"]);
  }),
);

effectTest("rejects with the original error and its message", () =>
  Effect.gen(function* () {
    const failure = yield* rejectionOf(() =>
      runEffectTest(() => Effect.fail(Boom.make({ message: "the server is offline" }))),
    );
    expect(failure).toBeInstanceOf(Boom);
    expect(failure).toHaveProperty("message", "the server is offline");
  }),
);

effectTest("reports every reason when the cause holds several", () =>
  Effect.gen(function* () {
    const defect = yield* Effect.sync(() => expect.unreachable("second failure")).pipe(
      Effect.sandbox,
      Effect.flip,
    );
    const cause = Cause.fail(Boom.make({ message: "first failure" })).pipe(Cause.combine(defect));
    const failure = yield* rejectionOf(() => runEffectTest(() => Effect.failCause(cause)));
    expect(failure).not.toBeInstanceOf(Boom);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toHaveProperty("message", expect.stringContaining("first failure"));
    expect(failure).toHaveProperty("message", expect.stringContaining("second failure"));
  }),
);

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

effectTest("waits for the interrupted body's finalizers", () =>
  Effect.gen(function* () {
    expect(interrupted).toStrictEqual(["released"]);
    const results = yield* Effect.forEach(ended, (body) => Effect.promise(() => body), {
      concurrency: "unbounded",
    });
    expect(results).toStrictEqual([undefined]);
  }),
);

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

effectTest.skip("skips a test", () =>
  Effect.fail(Boom.make({ message: "a skipped test must not run" })),
);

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
const runFixtures = (env: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        ["test", import.meta.filename, "--test-name-pattern", "fixture"],
        { env: { EFFECT_TEST_FIXTURE: "false", ...env }, extendEnv: true },
      ),
    );
    const [report, status] = yield* Effect.all(
      [child.all.pipe(Stream.decodeText, Stream.mkString), child.exitCode],
      { concurrency: "unbounded" },
    );
    return { status, report };
  });

effectTest(
  "names each case and fails the tests of a layer that cannot build",
  () =>
    Effect.gen(function* () {
      const { status, report } = yield* runFixtures({ EFFECT_TEST_FIXTURE: "true" });
      expect(status).toBe(ChildProcessSpawner.ExitCode(1));
      expect(report).toContain("(fail) fixture case survival");
      expect(report).toContain("(fail) fixture case creative");
      expect(report).toContain("(fail) fixture block > fixture uses the layer");
      expect(report).toContain("error: the database is offline");
      expect(report).toContain("3 fail");
    }),
  { layer: NodeServices.layer },
);

// Bun throws when a module reads `test.only` while CI=true, which GitHub Actions sets.
effectTest(
  "loads in CI",
  () =>
    Effect.gen(function* () {
      const { status, report } = yield* runFixtures({ CI: "true" });
      expect(report).toContain("3 pass");
      expect(status).toBe(ChildProcessSpawner.ExitCode(0));
    }),
  { layer: NodeServices.layer },
);
