import { ConfigProvider, Effect, Exit } from "effect";
import { expect, test } from "bun:test";
import { effectTest } from "../../typescript/test/effect-test.js";
import {
  booleanSetting,
  minecraftContainerLifecycleArguments,
  optionalSetting,
  positiveIntegerSetting,
  requiredSetting,
  SmokeSettingError,
} from "../smoke/environment.js";

const environment = (env: Record<string, string>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env }));

effectTest(
  "trims settings and treats empty values as unset",
  () =>
    Effect.gen(function* () {
      const padded = yield* optionalSetting("PADDED").pipe(Effect.exit);
      expect(padded).toStrictEqual(Exit.succeed("value"));
      const empty = yield* optionalSetting("EMPTY").pipe(Effect.exit);
      expect(empty).toStrictEqual(Exit.succeed(undefined));
      const missing = yield* optionalSetting("MISSING").pipe(Effect.exit);
      expect(missing).toStrictEqual(Exit.succeed(undefined));
      const emptyInteger = yield* positiveIntegerSetting("EMPTY", 7).pipe(Effect.exit);
      expect(emptyInteger).toStrictEqual(Exit.succeed(7));
    }),
  { layer: environment({ PADDED: "  value ", EMPTY: "   " }) },
);

effectTest(
  "rejects invalid booleans, integers and missing required settings",
  () =>
    Effect.gen(function* () {
      const flag = yield* booleanSetting("FLAG", false).pipe(Effect.exit);
      expect(flag).toStrictEqual(Exit.succeed(true));
      const port = yield* positiveIntegerSetting("PORT", 1).pipe(Effect.exit);
      expect(port).toStrictEqual(Exit.succeed(25_566));
      const badFlag = yield* booleanSetting("BAD_FLAG", false).pipe(Effect.flip, Effect.exit);
      expect(badFlag).toStrictEqual(
        Exit.succeed(SmokeSettingError.make({ message: "BAD_FLAG must be true or false" })),
      );
      const badCount = yield* positiveIntegerSetting("COUNT", 1).pipe(Effect.flip, Effect.exit);
      expect(badCount).toStrictEqual(
        Exit.succeed(SmokeSettingError.make({ message: "COUNT must be a positive integer" })),
      );
      const missingRequired = yield* requiredSetting("MISSING").pipe(Effect.flip, Effect.exit);
      expect(missingRequired).toStrictEqual(
        Exit.succeed(SmokeSettingError.make({ message: "MISSING is required" })),
      );
    }),
  { layer: environment({ FLAG: "TRUE", BAD_FLAG: "yes", COUNT: "0", PORT: "25566" }) },
);

test("restarts a kept Minecraft container instead of deleting it when it stops", () => {
  // As in two live probes: a Docker daemon restart stopped the servers, and
  // --rm deleted the containers that held long runs.
  expect(minecraftContainerLifecycleArguments(true)).toStrictEqual(["--restart", "unless-stopped"]);
  expect(minecraftContainerLifecycleArguments(false)).toStrictEqual(["--rm"]);
});
