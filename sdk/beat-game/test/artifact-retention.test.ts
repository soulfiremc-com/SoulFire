import { mkdir, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { pruneArtifactRuns } from "../smoke/artifact-retention.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("pruneArtifactRuns", () => {
  it("keeps the current run and the newest retained runs", async () => {
    const rootDirectory = await mkdtemp(path.join(os.tmpdir(), "soulfire-artifacts-"));
    temporaryDirectories.push(rootDirectory);
    const currentDirectory = path.join(rootDirectory, "current");
    const oldDirectory = path.join(rootDirectory, "old");
    const recentDirectory = path.join(rootDirectory, "recent");
    await Promise.all([mkdir(currentDirectory), mkdir(oldDirectory), mkdir(recentDirectory)]);
    await utimes(oldDirectory, new Date(1000), new Date(1000));
    await utimes(recentDirectory, new Date(2000), new Date(2000));

    const removed = await Effect.runPromise(
      pruneArtifactRuns({
        rootDirectory,
        currentDirectory,
        maximumRuns: 2,
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    expect(removed).toStrictEqual([oldDirectory]);
    await expect(stat(currentDirectory)).resolves.toBeDefined();
    await expect(stat(recentDirectory)).resolves.toBeDefined();
    await expect(stat(oldDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to prune around an artifact directory outside its root", async () => {
    const rootDirectory = await mkdtemp(path.join(os.tmpdir(), "soulfire-artifacts-"));
    temporaryDirectories.push(rootDirectory);

    const error = await Effect.runPromise(
      pruneArtifactRuns({
        rootDirectory,
        currentDirectory: path.join(rootDirectory, "nested", "current"),
        maximumRuns: 2,
      }).pipe(Effect.flip, Effect.provide(NodeServices.layer)),
    );
    expect(error._tag).toBe("ArtifactRetentionError");
    expect(error.message).toContain("must be a direct child");
  });
});
