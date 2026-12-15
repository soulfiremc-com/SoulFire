import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "./effect-test.js";

import { BoundedLog } from "../smoke/bounded-log.js";

const temporaryDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "soulfire-log-" });
});

describe("BoundedLog", () => {
  effectTest(
    "serializes writes and retains only the configured generations",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const directory = yield* temporaryDirectory;
        const filename = path.join(directory, "events.ndjson");
        const values = Array.from({ length: 8 }, (_, index) => ({
          id: index + 1,
          payload: "fixed-width",
        }));
        const lines = values.map((value) => `${JSON.stringify(value)}\n`);
        const log = new BoundedLog(filename, {
          maximumBytes: Buffer.byteLength(lines[0] ?? "") * 2,
          files: 3,
        });

        yield* Effect.forEach(lines, (line) => log.append(line), {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.andThen(log.flush));

        const retained = yield* Effect.all(
          [readEntries(`${filename}.2`), readEntries(`${filename}.1`), readEntries(filename)],
          { concurrency: "unbounded" },
        );
        expect(retained.flat().map(({ id }) => id)).toStrictEqual([3, 4, 5, 6, 7, 8]);
      }),
    { layer: NodeServices.layer },
  );

  effectTest(
    "bounds a single append larger than one generation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* temporaryDirectory;
        const filename = path.join(directory, "minecraft.log");
        const log = new BoundedLog(filename, {
          maximumBytes: 4,
          files: 2,
        });

        yield* log.append("abcdefghijkl").pipe(Effect.andThen(log.flush));

        const rotated = yield* fs.readFileString(`${filename}.1`);
        expect(rotated).toBe("efgh");
        const current = yield* fs.readFileString(filename);
        expect(current).toBe("ijkl");
        const secondRotationExists = yield* fs.exists(`${filename}.2`);
        expect(secondRotationExists).toBe(false);
      }),
    { layer: NodeServices.layer },
  );
});

describe("BoundedLog failures", () => {
  effectTest(
    "keeps appending after a failed append",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* temporaryDirectory;
        const blocked = path.join(directory, "blocked");
        const filename = path.join(blocked, "events.ndjson");
        yield* fs.writeFileString(blocked, "not a directory");
        const log = new BoundedLog(filename, { maximumBytes: 64, files: 2 });

        const failed = yield* log.append("lost\n").pipe(Effect.flip);
        expect(failed._tag).toBe("PlatformError");

        yield* fs.remove(blocked);
        yield* log.append("kept\n").pipe(Effect.andThen(log.flush));
        const kept = yield* fs.readFileString(filename);
        expect(kept).toBe("kept\n");
      }),
    { layer: NodeServices.layer },
  );
});

function readEntries(filename: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const source = yield* fs.readFileString(filename);
    return source
      .trim()
      .split("\n")
      .map((line): { id: number } => {
        const entry: unknown = JSON.parse(line);
        if (typeof entry !== "object" || entry === null || !("id" in entry)) {
          throw new Error(`Unexpected log line: ${line}`);
        }
        const { id } = entry;
        if (typeof id !== "number") {
          throw new TypeError(`Unexpected log id: ${line}`);
        }
        return { id };
      });
  });
}
