import { NodeRuntime } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class BrowserBundleError extends Schema.TaggedError<
  BrowserBundleError,
  { readonly brand: unique symbol }
>()("BrowserBundleError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

const entries = [new URL("../src/index.ts", import.meta.url)];

const program = Effect.forEach(
  entries,
  Effect.fnUntraced(function* (entry) {
    const result = yield* Effect.tryPromise({
      try: () =>
        build({
          bundle: true,
          entryPoints: [fileURLToPath(entry)],
          format: "esm",
          platform: "browser",
          sourcemap: false,
          treeShaking: true,
          write: false,
        }),
      catch: (cause) =>
        BrowserBundleError.make({
          message: `The browser beat-game bundle for ${entry.pathname} failed`,
          cause,
        }),
    });
    const output = result.outputFiles.at(0);
    if (result.outputFiles.length !== 1 || output === undefined || output.contents.length === 0) {
      return yield* BrowserBundleError.make({
        message: `The browser beat-game bundle for ${entry.pathname} was empty`,
      });
    }
    return undefined;
  }),
  { discard: true, concurrency: 1 },
);

NodeRuntime.runMain(program);
