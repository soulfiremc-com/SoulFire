// Runs the end-to-end tests: starts the Minecraft server and SoulFire, then each test in turn.
//
//   bun run test                      every test in tests/
//   bun run test walk-straight        only those named
//   bun run test --fresh              a new Minecraft server (and world) instead of the running one
//   bun run test --stop               remove the Minecraft server at the end
//
// SOULFIRE_E2E_JAR runs another SoulFire jar (e.g. one built from upstream, to compare).
import { SoulFire } from "@soulfiremc/sdk";
import { parseArgs } from "node:util";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Schema, Cause, Console, DateTime, Effect, Exit, FileSystem, Path } from "effect";
import {
  E2E_DIR,
  type E2ETest,
  saveMinecraftLog,
  seconds,
  soulfireJar,
  startMinecraft,
  startSoulFire,
  stopMinecraft,
} from "./harness.ts";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class TestsFailed extends Schema.TaggedError<TestsFailed, { readonly brand: unique symbol }>()(
  "TestsFailed",
  {
    message: Schema.String,
  },
) {}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class SetupFailed extends Schema.TaggedError<SetupFailed, { readonly brand: unique symbol }>()(
  "SetupFailed",
  {
    message: Schema.String,
  },
) {}

const { values: flags, positionals: names } = parseArgs({
  allowPositionals: true,
  options: {
    fresh: { type: "boolean", default: false },
    stop: { type: "boolean", default: false },
  },
});

const isE2ETest = (value: unknown): value is E2ETest =>
  typeof value === "object" &&
  value !== null &&
  "name" in value &&
  typeof value.name === "string" &&
  "run" in value &&
  typeof value.run === "function";

const loadTests = Effect.fn("loadTests")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tests: E2ETest[] = [];
  const files = (yield* fs.readDirectory(path.join(E2E_DIR, "tests")))
    .filter((f) => f.endsWith(".ts"))
    .toSorted();
  for (const file of files) {
    const module: unknown = yield* Effect.tryPromise({
      try: () => import(path.join(E2E_DIR, "tests", file)),
      catch: (cause) =>
        SetupFailed.make({ message: `tests/${file} could not be loaded: ${String(cause)}` }),
    });
    if (typeof module !== "object" || module === null || !("default" in module)) {
      return yield* SetupFailed.make({ message: `tests/${file} has no default export` });
    }
    if (!isE2ETest(module.default)) {
      return yield* SetupFailed.make({ message: `tests/${file} does not export an E2E test` });
    }
    tests.push(module.default);
  }
  return tests;
});

/** The first error's message, or the whole cause when there is none to show. */
const failureMessage = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  return typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message !== ""
    ? error.message
    : Cause.pretty(cause);
};

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tests = yield* loadTests();
  if (tests.length === 0) return yield* SetupFailed.make({ message: "no tests in tests/" });
  const selected = names.length > 0 ? tests.filter((t) => names.includes(t.name)) : tests;
  const unknown = names.filter((n) => !tests.some((t) => t.name === n));
  if (unknown.length > 0)
    return yield* SetupFailed.make({
      message: `no such test: ${unknown.join(", ")} (have: ${tests.map((t) => t.name).join(", ")})`,
    });

  const jar = yield* soulfireJar();
  if (!(yield* fs.exists(jar)))
    return yield* SetupFailed.make({
      message: `no SoulFire jar at ${jar}: run ./gradlew :dedicated-launcher:uberJar, or set SOULFIRE_E2E_JAR`,
    });

  const startedAt = yield* DateTime.now;
  const runDir = path.join(
    E2E_DIR,
    "runs",
    DateTime.formatIso(startedAt).replaceAll(/[:.]/gu, "-"),
  );
  yield* fs.makeDirectory(runDir, { recursive: true });
  yield* Console.log(`[e2e] logs in ${path.relative(process.cwd(), runDir)}`);
  // Added first, so it runs last: after the bot and SoulFire have stopped.
  yield* Effect.addFinalizer(() =>
    saveMinecraftLog(path.join(runDir, "minecraft.log")).pipe(
      Effect.andThen(flags.stop ? stopMinecraft : Effect.void),
    ),
  );

  const [setUp, context] = yield* Effect.timed(
    Effect.gen(function* () {
      const minecraft = yield* startMinecraft({ fresh: flags.fresh });
      return yield* startSoulFire(jar, minecraft, path.join(runDir, "soulfire.log"));
    }),
  );
  yield* Console.log(`[e2e] set up in ${seconds(setUp)}\n`);

  let failed = 0;
  for (const test of selected) {
    // A cleanup that dies (e.g. an RCON command in a finalizer) fails only this test.
    const [took, exit] = yield* test.run(context).pipe(Effect.exit, Effect.timed);
    if (Exit.isSuccess(exit)) {
      yield* Console.log(`  ok    ${test.name} (${seconds(took)})`);
    } else {
      failed++;
      const message = failureMessage(exit.cause);
      yield* Console.log(
        `  FAIL  ${test.name} (${seconds(took)})\n        ${message.replaceAll("\n", "\n        ")}`,
      );
    }
  }
  yield* Console.log(`\n${selected.length - failed}/${selected.length} passed`);
  if (failed)
    return yield* TestsFailed.make({ message: `${failed} of ${selected.length} tests failed` });
  return undefined;
});

NodeRuntime.runMain(program.pipe(SoulFire.scoped, Effect.provide(NodeServices.layer)));
