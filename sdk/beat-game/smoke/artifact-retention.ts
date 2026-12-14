import { Effect, FileSystem, Option, Path, Schema } from "effect";

export interface PruneArtifactRunsOptions {
  readonly currentDirectory: string;
  readonly maximumRuns: number;
  readonly rootDirectory: string;
}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class ArtifactRetentionError extends Schema.TaggedError<
  ArtifactRetentionError,
  { readonly brand: unique symbol }
>()("ArtifactRetentionError", { message: Schema.String }) {}

export const pruneArtifactRuns = Effect.fn("pruneArtifactRuns")(function* (
  options: PruneArtifactRunsOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootDirectory = path.resolve(options.rootDirectory);
  const currentDirectory = path.resolve(options.currentDirectory);
  if (path.dirname(currentDirectory) !== rootDirectory) {
    return yield* ArtifactRetentionError.make({
      message: `Artifact directory ${currentDirectory} must be a direct child of ${rootDirectory}`,
    });
  }
  if (!Number.isSafeInteger(options.maximumRuns) || options.maximumRuns < 1) {
    return yield* ArtifactRetentionError.make({
      message: "maximumRuns must be a positive integer",
    });
  }

  yield* fs.makeDirectory(rootDirectory, { recursive: true });
  const entries = yield* fs.readDirectoryEntries(rootDirectory);
  const candidates = yield* Effect.forEach(
    entries.flatMap((entry) => {
      if (entry.type !== "Directory") {
        return [];
      }
      const directory = path.join(rootDirectory, entry.name);
      return directory === currentDirectory ? [] : [directory];
    }),
    (directory) =>
      fs.lstat(directory).pipe(
        Effect.map((info) => ({
          directory,
          modifiedAt: Option.match(info.mtime, {
            onNone: () => 0,
            onSome: (mtime) => mtime.getTime(),
          }),
        })),
      ),
    { concurrency: "unbounded" },
  );

  const remove = candidates
    .toSorted((left, right) => right.modifiedAt - left.modifiedAt)
    .slice(Math.max(0, options.maximumRuns - 1));
  yield* Effect.forEach(
    remove,
    ({ directory }) => fs.remove(directory, { recursive: true, force: true }),
    { concurrency: "unbounded", discard: true },
  );
  return remove.map(({ directory }) => directory);
});
