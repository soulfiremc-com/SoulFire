import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path, Schema } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "../../typescript/test/effect-test.js";
import { jsonText } from "./fixtures.js";

import { BoundedLog } from "../smoke/bounded-log.js";

const temporaryDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "soulfire-log-" });
});

describe("BoundedLog", () => {
  effectTest("rejects invalid rotation limits before opening the log", () =>
    Effect.gen(function* () {
      for (const options of [
        { maximumBytes: 0, files: 1 },
        { maximumBytes: 1, files: 1.5 },
      ]) {
        const error = yield* Effect.flip(BoundedLog.make("events.ndjson", options));
        expect(error._tag).toBe("BoundedLogOptionsError");
      }
    }),
  );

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
        const lines = yield* Effect.forEach(
          values,
          (value) => jsonText(value).pipe(Effect.map((json) => `${json}\n`)),
          { concurrency: "unbounded" },
        );
        const log = yield* BoundedLog.make(filename, {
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
        const log = yield* BoundedLog.make(filename, {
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
        const log = yield* BoundedLog.make(filename, { maximumBytes: 64, files: 2 });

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

const decodeEntry = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Finite })),
);

function readEntries(filename: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const source = yield* fs.readFileString(filename);
    return yield* Effect.forEach(source.trim().split("\n"), (line) => decodeEntry(line), {
      concurrency: "unbounded",
    });
  });
}
