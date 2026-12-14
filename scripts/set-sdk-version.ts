import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Schema } from "effect";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class SdkVersionError extends Schema.TaggedError<
  SdkVersionError,
  { readonly brand: unique symbol }
>()("SdkVersionError", { message: Schema.String }) {}

const replaceVersion = Effect.fn("replaceVersion")(function* (
  path: string,
  pattern: RegExp,
  replacement: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(path);
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const matches = contents.match(new RegExp(pattern.source, flags));

  if (matches?.length !== 1) {
    return yield* SdkVersionError.make({
      message: `Expected exactly one SDK version in ${path}, found ${matches?.length ?? 0}`,
    });
  }

  yield* fs.writeFileString(
    path,
    contents.replace(pattern, () => replacement),
  );
  return undefined;
});

const program = Effect.gen(function* () {
  const version = process.argv[2];

  if (!version) {
    return yield* SdkVersionError.make({
      message: "Usage: bun scripts/set-sdk-version.ts <version>",
    });
  }

  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(version)) {
    return yield* SdkVersionError.make({ message: `Invalid SDK version: ${version}` });
  }

  const updateJsonVersion = (path: string) =>
    replaceVersion(path, /^ {2}"version": "[^"]+",$/mu, `  "version": "${version}",`);

  yield* updateJsonVersion("sdk/typescript/package.json");
  yield* updateJsonVersion("sdk/beat-game/package.json");
  yield* updateJsonVersion("sdk/typescript/jsr.json");
  yield* replaceVersion(
    "bun.lock",
    /^ {4}"sdk\/beat-game": \{\n {6}"name": "@soulfiremc\/beat-game",\n {6}"version": "[^"]+",$/mu,
    `    "sdk/beat-game": {\n      "name": "@soulfiremc/beat-game",\n      "version": "${version}",`,
  );
  yield* replaceVersion(
    "bun.lock",
    /^ {4}"sdk\/typescript": \{\n {6}"name": "@soulfiremc\/sdk",\n {6}"version": "[^"]+",$/mu,
    `    "sdk/typescript": {\n      "name": "@soulfiremc/sdk",\n      "version": "${version}",`,
  );
  yield* replaceVersion(
    "sdk/typescript/src/connection.ts",
    /^export const SDK_VERSION = "[^"]+";$/mu,
    `export const SDK_VERSION = "${version}";`,
  );
  yield* replaceVersion(
    "sdk/python/pyproject.toml",
    /^version = "[^"]+"$/mu,
    `version = "${version}"`,
  );
  yield* replaceVersion(
    "sdk/python/src/soulfire/connection.py",
    /^SDK_VERSION: Final = "[^"]+"$/mu,
    `SDK_VERSION: Final = "${version}"`,
  );
  return undefined;
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
