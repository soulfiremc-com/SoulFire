import { ConfigProvider, Effect, Exit } from "effect";
import { expect, test } from "bun:test";
import { effectTest } from "./effect-test.js";
import {
  booleanSetting,
  minecraftContainerLifecycleArguments,
  optionalSetting,
  positiveIntegerSetting,
  requiredSetting,
  SmokeSettingError,
} from "../smoke/environment.js";

function withEnvironment(env: Record<string, string>) {
  return <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))), Effect.exit);
}

effectTest("trims settings and treats empty values as unset", () =>
  Effect.gen(function* () {
    const run = withEnvironment({ PADDED: "  value ", EMPTY: "   " });
    expect(yield* run(optionalSetting("PADDED"))).toStrictEqual(Exit.succeed("value"));
    expect(yield* run(optionalSetting("EMPTY"))).toStrictEqual(Exit.succeed(undefined));
    expect(yield* run(optionalSetting("MISSING"))).toStrictEqual(Exit.succeed(undefined));
    expect(yield* run(positiveIntegerSetting("EMPTY", 7))).toStrictEqual(Exit.succeed(7));
  }),
);

effectTest("rejects invalid booleans, integers and missing required settings", () =>
  Effect.gen(function* () {
    const run = withEnvironment({ FLAG: "TRUE", BAD_FLAG: "yes", COUNT: "0", PORT: "25566" });
    expect(yield* run(booleanSetting("FLAG", false))).toStrictEqual(Exit.succeed(true));
    expect(yield* run(positiveIntegerSetting("PORT", 1))).toStrictEqual(Exit.succeed(25_566));
    expect(yield* run(booleanSetting("BAD_FLAG", false).pipe(Effect.flip))).toStrictEqual(
      Exit.succeed(SmokeSettingError.make({ message: "BAD_FLAG must be true or false" })),
    );
    expect(yield* run(positiveIntegerSetting("COUNT", 1).pipe(Effect.flip))).toStrictEqual(
      Exit.succeed(SmokeSettingError.make({ message: "COUNT must be a positive integer" })),
    );
    expect(yield* run(requiredSetting("MISSING").pipe(Effect.flip))).toStrictEqual(
      Exit.succeed(SmokeSettingError.make({ message: "MISSING is required" })),
    );
  }),
);

test("restarts a kept Minecraft container instead of deleting it when it stops", () => {
  // As in two live probes: a Docker daemon restart stopped the servers, and
  // --rm deleted the containers that held long runs.
  expect(minecraftContainerLifecycleArguments(true)).toStrictEqual(["--restart", "unless-stopped"]);
  expect(minecraftContainerLifecycleArguments(false)).toStrictEqual(["--rm"]);
});
