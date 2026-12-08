// Runs the end-to-end tests: starts the Minecraft server and SoulFire, then each test in turn.
//
//   bun run test                      every test in tests/
//   bun run test walk-straight        only those named
//   bun run test --fresh              a new Minecraft server (and world) instead of the running one
//   bun run test --stop               remove the Minecraft server at the end
//
// SOULFIRE_E2E_JAR runs another SoulFire jar (e.g. one built from upstream, to compare).
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { Schema, Cause, Console, DateTime, Effect, Result } from "effect";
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

const tests: E2ETest[] = [];
for (const file of readdirSync(path.join(E2E_DIR, "tests"))
  .filter((f) => f.endsWith(".ts"))
  .toSorted()) {
  const module: unknown = await import(path.join(E2E_DIR, "tests", file));
  if (typeof module !== "object" || module === null || !("default" in module)) {
    throw new Error(`tests/${file} has no default export`);
  }
  if (!isE2ETest(module.default)) throw new Error(`tests/${file} does not export an E2E test`);
  tests.push(module.default);
}
if (tests.length === 0) throw new Error("no tests in tests/");
const selected = names.length > 0 ? tests.filter((t) => names.includes(t.name)) : tests;
const unknown = names.filter((n) => !tests.some((t) => t.name === n));
if (unknown.length > 0)
  throw new Error(
    `no such test: ${unknown.join(", ")} (have: ${tests.map((t) => t.name).join(", ")})`,
  );

const jar = soulfireJar();
if (!existsSync(jar))
  throw new Error(
    `no SoulFire jar at ${jar}: run ./gradlew :dedicated-launcher:uberJar, or set SOULFIRE_E2E_JAR`,
  );

const program = Effect.gen(function* () {
  const startedAt = yield* DateTime.now;
  const runDir = path.join(
    E2E_DIR,
    "runs",
    DateTime.formatIso(startedAt).replaceAll(/[:.]/gu, "-"),
  );
  mkdirSync(runDir, { recursive: true });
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
    const [took, result] = yield* test.run(context).pipe(Effect.result, Effect.timed);
    if (Result.isSuccess(result)) {
      yield* Console.log(`  ok    ${test.name} (${seconds(took)})`);
    } else {
      failed++;
      const message =
        "message" in result.failure
          ? result.failure.message
          : Cause.pretty(Cause.fail(result.failure));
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

NodeRuntime.runMain(Effect.scoped(program));
