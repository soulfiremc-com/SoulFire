import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path, Schema } from "effect";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class PublicSdkBoundaryViolation extends Schema.TaggedError<
  PublicSdkBoundaryViolation,
  { readonly brand: unique symbol }
>()("PublicSdkBoundaryViolation", { message: Schema.String }) {}

const forbidden = [
  /@soulfiremc\/sdk\/generated\//u,
  /sdk\/typescript\/src/u,
  /generated\/soulfire/u,
  /automation_pb/u,
  /AutomationService/u,
];

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceRoot = yield* path.fromFileUrl(new URL("../src/", import.meta.url));
  const packageRoot = path.dirname(sourceRoot);
  const files = (yield* fs.readDirectory(sourceRoot, { recursive: true }))
    .filter((file) => path.extname(file) === ".ts")
    .map((file) => path.join(sourceRoot, file));

  const violations: string[] = [];
  for (const file of files) {
    const source = yield* fs.readFileString(file);
    for (const pattern of forbidden) {
      if (pattern.test(source)) {
        violations.push(`${path.relative(packageRoot, file)}: ${pattern}`);
      }
    }
  }

  if (violations.length > 0) {
    return yield* PublicSdkBoundaryViolation.make({
      message: `Beat-game package crossed the public SDK boundary:\n${violations.join("\n")}`,
    });
  }
  return undefined;
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
