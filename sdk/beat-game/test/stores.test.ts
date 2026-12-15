import assert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path, Result, Schema } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "../../typescript/test/effect-test.js";

import {
  BeatGameCheckpointError,
  BeatGamePhase,
  InMemoryBeatGameCheckpointStore,
} from "../src/index.js";
import { JsonFileBeatGameCheckpointStore } from "../src/node.js";
import { checkpoint } from "./fixtures.js";

const temporaryDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "soulfire-beat-game-" });
});

describe("beat-game checkpoint stores", () => {
  effectTest("rejects invalid lock durations before opening the store", () =>
    Effect.gen(function* () {
      for (const options of [
        { lockTimeoutMs: 0 },
        { staleLockMs: 1.5 },
        { lockTimeoutMs: Infinity },
      ]) {
        const error = yield* Effect.flip(JsonFileBeatGameCheckpointStore.make("unused", options));
        expect(error._tag).toBe("CheckpointOptionsError");
        expect(error.option).toBe("staleLockMs" in options ? "staleLockMs" : "lockTimeoutMs");
      }
    }),
  );

  effectTest("enforces compare-and-set revisions and returns defensive copies", () =>
    Effect.gen(function* () {
      const store = new InMemoryBeatGameCheckpointStore();
      const initial = checkpoint(BeatGamePhase.PREPARE_OVERWORLD);
      yield* store.save(initial, undefined);

      const loaded = yield* store.load(initial.runId);
      expect(loaded).toStrictEqual(initial);
      expect(loaded).not.toBe(initial);

      const conflict = yield* store.save({ ...initial, revision: 2 }, 0).pipe(Effect.result);
      assert.ok(Result.isFailure(conflict));
      expect(conflict.failure).toBeInstanceOf(BeatGameCheckpointError);
      expect(conflict.failure.actualRevision).toBe(1);
    }),
  );

  effectTest(
    "writes restart-safe JSON and removes only the expected revision",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* temporaryDirectory;
        const store = yield* JsonFileBeatGameCheckpointStore.make(directory);
        const initial = checkpoint(BeatGamePhase.LOCATE_STRONGHOLD);

        yield* store.save(initial, undefined);
        const files = yield* fs.readDirectory(directory);
        const checkpointFile = files.find((file) => file.endsWith(".json"));
        expect(checkpointFile).toBeDefined();
        const source = yield* fs.readFileString(path.join(directory, checkpointFile ?? ""));
        const saved = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(source);
        expect(saved).toMatchObject({
          runId: "run-1",
          revision: 1,
        });

        const next = { ...initial, revision: 2 };
        yield* store.save(next, 1);
        yield* store.remove(initial.runId, 2);
        const deleted = yield* store.load(initial.runId);
        expect(deleted).toBeUndefined();
      }),
    { layer: NodeServices.layer },
  );

  effectTest(
    "waits for a held lock and releases its own lock after saving",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* temporaryDirectory;
        const store = yield* JsonFileBeatGameCheckpointStore.make(directory, {
          lockTimeoutMs: 100,
        });
        const initial = checkpoint(BeatGamePhase.LOCATE_STRONGHOLD);
        yield* store.save(initial, undefined);
        const checkpointFile = (yield* fs.readDirectory(directory)).find((file) =>
          file.endsWith(".json"),
        );
        const files = yield* fs.readDirectory(directory);
        expect(files).toStrictEqual<(string | undefined)[]>([checkpointFile]);

        yield* fs.writeFileString(path.join(directory, `${checkpointFile ?? ""}.lock`), "1\n");
        const blocked = yield* store.save({ ...initial, revision: 2 }, 1).pipe(Effect.flip);
        expect(blocked.message).toBe("Could not save checkpoint run-1");
        expect(blocked.cause).toBeInstanceOf(Error);
        expect(String(blocked.cause)).toContain("Timed out waiting for checkpoint lock");

        const staleStore = yield* JsonFileBeatGameCheckpointStore.make(directory, {
          staleLockMs: 1,
        });
        const recovered = yield* Effect.sleep("10 millis").pipe(
          Effect.andThen(staleStore.save({ ...initial, revision: 2 }, 1)),
        );
        expect(recovered).toMatchObject({ revision: 2 });
        const filesAfterRecovery = yield* fs.readDirectory(directory);
        expect(filesAfterRecovery).toStrictEqual<(string | undefined)[]>([checkpointFile]);
      }),
    { layer: NodeServices.layer },
  );

  effectTest(
    "rejects structurally corrupt durable checkpoints",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* temporaryDirectory;
        const store = yield* JsonFileBeatGameCheckpointStore.make(directory);
        const initial = checkpoint(BeatGamePhase.LOCATE_STRONGHOLD);
        yield* store.save(initial, undefined);
        const file = (yield* fs.readDirectory(directory)).find((entry) => entry.endsWith(".json"));
        expect(file).toBeDefined();
        const corrupt = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))({
          ...initial,
          planner: {
            ...initial.planner,
            phase: "NOT_A_REAL_PHASE",
          },
        });
        yield* fs.writeFileString(path.join(directory, file ?? ""), corrupt);

        const loaded = yield* store.load(initial.runId).pipe(Effect.result);
        assert.ok(Result.isFailure(loaded));
        expect(loaded.failure).toBeInstanceOf(BeatGameCheckpointError);
      }),
    { layer: NodeServices.layer },
  );

  effectTest("rejects corrupt durable exploration progress", () =>
    Effect.gen(function* () {
      const store = new InMemoryBeatGameCheckpointStore();
      const initial = checkpoint(BeatGamePhase.PREPARE_OVERWORLD);
      const result = yield* store
        .save(
          {
            ...initial,
            memory: {
              ...initial.memory,
              explorationFrontiers: {
                "minecraft:overworld:find-logs": {
                  origin: {
                    x: 0,
                    y: 64,
                    z: 0,
                    dimension: "minecraft:overworld",
                  },
                  nextIndex: 0,
                },
              },
            },
          },
          undefined,
        )
        .pipe(Effect.result);

      assert.ok(Result.isFailure(result));
      expect(result.failure).toBeInstanceOf(BeatGameCheckpointError);
    }),
  );

  effectTest("rejects corrupt pending exploration attempt state", () =>
    Effect.gen(function* () {
      const store = new InMemoryBeatGameCheckpointStore();
      const initial = checkpoint(BeatGamePhase.PREPARE_OVERWORLD);
      const result = yield* store
        .save(
          {
            ...initial,
            memory: {
              ...initial.memory,
              explorationFrontiers: {
                "minecraft:overworld:find-logs": {
                  progressVersion: 2,
                  origin: {
                    x: 0,
                    y: 64,
                    z: 0,
                    dimension: "minecraft:overworld",
                  },
                  nextIndex: 1,
                  targetAttempts: -1,
                },
              },
            },
          },
          undefined,
        )
        .pipe(Effect.result);

      assert.ok(Result.isFailure(result));
      expect(result.failure).toBeInstanceOf(BeatGameCheckpointError);
    }),
  );
});
