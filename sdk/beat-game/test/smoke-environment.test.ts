import { ConfigProvider, Effect, Exit } from "effect";
import { expect, test } from "vitest";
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
    Effect.runPromiseExit(
      effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
    );
}

test("trims settings and treats empty values as unset", async () => {
  const run = withEnvironment({ PADDED: "  value ", EMPTY: "   " });
  await expect(run(optionalSetting("PADDED"))).resolves.toStrictEqual(Exit.succeed("value"));
  await expect(run(optionalSetting("EMPTY"))).resolves.toStrictEqual(Exit.succeed(undefined));
  await expect(run(optionalSetting("MISSING"))).resolves.toStrictEqual(Exit.succeed(undefined));
  await expect(run(positiveIntegerSetting("EMPTY", 7))).resolves.toStrictEqual(Exit.succeed(7));
});

test("rejects invalid booleans, integers and missing required settings", async () => {
  const run = withEnvironment({ FLAG: "TRUE", BAD_FLAG: "yes", COUNT: "0", PORT: "25566" });
  await expect(run(booleanSetting("FLAG", false))).resolves.toStrictEqual(Exit.succeed(true));
  await expect(run(positiveIntegerSetting("PORT", 1))).resolves.toStrictEqual(Exit.succeed(25_566));
  await expect(run(Effect.flip(booleanSetting("BAD_FLAG", false)))).resolves.toStrictEqual(
    Exit.succeed(SmokeSettingError.make({ message: "BAD_FLAG must be true or false" })),
  );
  await expect(run(Effect.flip(positiveIntegerSetting("COUNT", 1)))).resolves.toStrictEqual(
    Exit.succeed(SmokeSettingError.make({ message: "COUNT must be a positive integer" })),
  );
  await expect(run(Effect.flip(requiredSetting("MISSING")))).resolves.toStrictEqual(
    Exit.succeed(SmokeSettingError.make({ message: "MISSING is required" })),
  );
});

test("restarts a kept Minecraft container instead of deleting it when it stops", () => {
  // As in two live probes: a Docker daemon restart stopped the servers, and
  // --rm deleted the containers that held long runs.
  expect(minecraftContainerLifecycleArguments(true)).toStrictEqual(["--restart", "unless-stopped"]);
  expect(minecraftContainerLifecycleArguments(false)).toStrictEqual(["--rm"]);
});
