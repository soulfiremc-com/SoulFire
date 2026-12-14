import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path } from "effect";

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dist = yield* path.fromFileUrl(new URL("../dist", import.meta.url));
  yield* fs.remove(dist, { force: true, recursive: true });
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
