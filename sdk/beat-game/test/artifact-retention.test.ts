import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "./effect-test.js";

import { pruneArtifactRuns } from "../smoke/artifact-retention.js";

describe("pruneArtifactRuns", () => {
  effectTest(
    "keeps the current run and the newest retained runs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "soulfire-artifacts-",
        });
        const currentDirectory = path.join(rootDirectory, "current");
        const oldDirectory = path.join(rootDirectory, "old");
        const recentDirectory = path.join(rootDirectory, "recent");
        yield* Effect.forEach(
          [currentDirectory, oldDirectory, recentDirectory],
          (directory) => fs.makeDirectory(directory),
          { concurrency: "unbounded" },
        );
        yield* fs.utimes(oldDirectory, new Date(1000), new Date(1000));
        yield* fs.utimes(recentDirectory, new Date(2000), new Date(2000));

        const removed = yield* pruneArtifactRuns({
          rootDirectory,
          currentDirectory,
          maximumRuns: 2,
        });

        expect(removed).toStrictEqual([oldDirectory]);
        expect(yield* fs.exists(currentDirectory)).toBe(true);
        expect(yield* fs.exists(recentDirectory)).toBe(true);
        expect(yield* fs.exists(oldDirectory)).toBe(false);
      }),
    { layer: NodeServices.layer },
  );

  effectTest(
    "refuses to prune around an artifact directory outside its root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "soulfire-artifacts-",
        });

        const error = yield* pruneArtifactRuns({
          rootDirectory,
          currentDirectory: path.join(rootDirectory, "nested", "current"),
          maximumRuns: 2,
        }).pipe(Effect.flip);
        expect(error._tag).toBe("ArtifactRetentionError");
        expect(error.message).toContain("must be a direct child");
      }),
    { layer: NodeServices.layer },
  );
});
