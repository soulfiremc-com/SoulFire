import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "../../typescript/test/effect-test.js";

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
        // Numeric times are seconds since the epoch.
        yield* fs.utimes(oldDirectory, 1, 1);
        yield* fs.utimes(recentDirectory, 2, 2);

        const removed = yield* pruneArtifactRuns({
          rootDirectory,
          currentDirectory,
          maximumRuns: 2,
        });

        expect(removed).toStrictEqual([oldDirectory]);
        const currentKept = yield* fs.exists(currentDirectory);
        expect(currentKept).toBe(true);
        const recentKept = yield* fs.exists(recentDirectory);
        expect(recentKept).toBe(true);
        const oldKept = yield* fs.exists(oldDirectory);
        expect(oldKept).toBe(false);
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
