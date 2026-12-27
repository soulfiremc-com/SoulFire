import { describe, expect } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { effectTest } from "../../typescript/test/effect-test.js";
import {
  BeatGamePhase,
  BeatGameRunStatus,
  InMemoryBeatGameCheckpointStore,
  InMemoryBeatGameCoordinator,
  beatGameWithDriver,
} from "../src/index.js";
import { checkpoint, FakeBeatGameDriver } from "./fixtures.js";

describe("checkpoint startup", () => {
  effectTest("adopts a durable checkpoint on a replacement SoulFire instance", () =>
    Effect.gen(function* () {
      const driver = new FakeBeatGameDriver("replacement-instance", "bot-1");
      const store = new InMemoryBeatGameCheckpointStore();
      yield* store.save(
        checkpoint(BeatGamePhase.COMPLETE, {
          runId: "replacement-run",
          teamId: "replacement-team",
          instanceId: "previous-instance",
        }),
        undefined,
      );

      const result = yield* Effect.scoped(
        beatGameWithDriver(driver, {
          runId: "replacement-run",
          team: { teamId: "replacement-team" },
          checkpointStore: store,
        }).pipe(Effect.flatMap(({ awaitCompletion }) => awaitCompletion)),
      );

      expect(result.finalCheckpoint).toMatchObject({
        instanceId: "replacement-instance",
        botId: "bot-1",
        teamId: "replacement-team",
        planner: { status: BeatGameRunStatus.COMPLETED },
      });
      expect(result.finalCheckpoint.revision).toBeGreaterThan(1);
    }),
  );

  effectTest("refuses a checkpoint returned for another run before writing it", () =>
    Effect.gen(function* () {
      const store = new InMemoryBeatGameCheckpointStore();
      const saved = checkpoint(BeatGamePhase.COMPLETE);
      yield* store.save(saved, undefined);
      const coordinator = new InMemoryBeatGameCoordinator();
      const failure = yield* Effect.flip(
        beatGameWithDriver(new FakeBeatGameDriver(), {
          runId: "another-run",
          team: { teamId: saved.teamId },
          coordinator,
          checkpointStore: {
            load: () => Effect.succeed(saved),
            save: store.save,
            remove: store.remove,
          },
        }),
      );
      expect(failure).toMatchObject({
        _tag: "BeatGameProtocolError",
        action: "restore-checkpoint",
        retryable: false,
      });
      const original = yield* store.load(saved.runId);
      expect(original).toStrictEqual(saved);
      // No team should have been created for a foreign checkpoint.
      const missing = yield* Effect.flip(coordinator.snapshot(saved.teamId));
      expect(missing.action).toBe("snapshot");
    }),
  );

  effectTest("releases a team slot when a concurrent writer wins the first save", () =>
    Effect.gen(function* () {
      const store = new InMemoryBeatGameCheckpointStore();
      const saved = checkpoint(BeatGamePhase.COMPLETE);
      yield* store.save(saved, undefined);
      const coordinator = new InMemoryBeatGameCoordinator();
      const plan = { runId: saved.runId, team: { teamId: saved.teamId }, coordinator };
      const failed = yield* Effect.flip(
        beatGameWithDriver(new FakeBeatGameDriver(), {
          ...plan,
          checkpointStore: {
            load: () => Effect.undefined,
            save: store.save,
            remove: store.remove,
          },
        }),
      );
      expect(failed).toMatchObject({
        _tag: "BeatGameCheckpointError",
        actualRevision: saved.revision,
      });
      expect((yield* coordinator.snapshot(saved.teamId)).members).toHaveLength(0);
      const original = yield* store.load(saved.runId);
      expect(original).toStrictEqual(saved);

      const next = yield* beatGameWithDriver(new FakeBeatGameDriver(), {
        ...plan,
        checkpointStore: store,
      });
      const result = yield* next.awaitCompletion;
      expect(result.finalCheckpoint.planner.status).toBe(BeatGameRunStatus.COMPLETED);
      expect((yield* coordinator.snapshot(saved.teamId)).members).toHaveLength(0);
    }),
  );

  effectTest("releases membership when interrupted during the initial write", () =>
    Effect.gen(function* () {
      const coordinator = new InMemoryBeatGameCoordinator();
      const store = new InMemoryBeatGameCheckpointStore();
      const saving = yield* Deferred.make<undefined>();
      const run = yield* Effect.forkChild(
        beatGameWithDriver(new FakeBeatGameDriver(), {
          runId: "early-stop",
          coordinator,
          checkpointStore: {
            load: store.load,
            save: () => Deferred.succeed(saving, undefined).pipe(Effect.andThen(Effect.never)),
            remove: store.remove,
          },
        }),
      );
      yield* Deferred.await(saving);
      expect((yield* coordinator.snapshot("early-stop")).members).toHaveLength(1);
      yield* Fiber.interrupt(run);
      expect((yield* coordinator.snapshot("early-stop")).members).toHaveLength(0);
    }),
  );

  effectTest("closing a completed run's scope leaves its replacement registered", () =>
    Effect.gen(function* () {
      const coordinator = new InMemoryBeatGameCoordinator();
      const store = new InMemoryBeatGameCheckpointStore();
      const saved = checkpoint(BeatGamePhase.COMPLETE);
      yield* store.save(saved, undefined);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const run = yield* beatGameWithDriver(new FakeBeatGameDriver(), {
            runId: saved.runId,
            team: { teamId: saved.teamId },
            coordinator,
            checkpointStore: store,
          });
          yield* run.awaitCompletion;
          expect((yield* coordinator.snapshot(saved.teamId)).members).toHaveLength(0);
          yield* coordinator.register({
            teamId: saved.teamId,
            botId: saved.botId,
            instanceId: "next",
          });
        }),
      );
      expect((yield* coordinator.snapshot(saved.teamId)).members).toMatchObject([
        { instanceId: "next" },
      ]);
    }),
  );
});
