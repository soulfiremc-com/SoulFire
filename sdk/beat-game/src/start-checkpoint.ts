import { DateTime, Effect, Result } from "effect";
import type { BeatGameCoordinator } from "./coordinator.js";
import type { BeatGameDriver } from "./driver.js";
import { BeatGameProtocolError } from "./errors.js";
import {
  BEAT_GAME_CHECKPOINT_SCHEMA_VERSION,
  BeatGamePhase,
  BeatGameRunStatus,
  emptyBeatGameWorldMemory,
  type BeatGameCheckpoint,
  type BeatGameObservation,
  type BeatGameStrategy,
  type BeatGameTeamRole,
} from "./model.js";
import { objectiveForPhase, plannerWithObservation } from "./planner.js";
import { attemptRecovery } from "./recovery.js";
import { validateCheckpoint, type BeatGameCheckpointStore } from "./stores.js";

interface CheckpointStart {
  readonly runId: string;
  readonly teamId: string;
  readonly driver: BeatGameDriver;
  readonly store: BeatGameCheckpointStore;
  readonly coordinator: BeatGameCoordinator;
  readonly observation: BeatGameObservation;
  readonly strategy: BeatGameStrategy;
  readonly requestedRole?: BeatGameTeamRole;
}

/** Validate the run, bot and team before resuming on the current instance. */
export const startCheckpoint = Effect.fn("BeatGame.startCheckpoint")(function* ({
  runId,
  teamId,
  driver,
  store,
  coordinator,
  observation,
  strategy,
  requestedRole,
}: CheckpointStart) {
  const identity = { runId, instanceId: driver.instanceId, botId: driver.botId };
  const restored = yield* store.load(runId);
  yield* checkedPlan(
    validateRestoredCheckpoint(restored, driver, teamId, runId),
    identity,
    BeatGamePhase.PREPARE_OVERWORLD,
    "restore-checkpoint",
  );

  // A run can finish before its caller's scope closes. Never unregister the
  // next run for this bot when the earlier scope eventually closes.
  const leaveTeam = yield* Effect.cached(
    Effect.suspend(() => coordinator.unregister(teamId, driver.botId)).pipe(
      attemptRecovery("Leave team failed"),
    ),
  );
  const member = yield* Effect.acquireRelease(
    coordinator.register({
      teamId,
      instanceId: driver.instanceId,
      botId: driver.botId,
      ...(requestedRole === undefined ? {} : { requestedRole }),
    }),
    () => leaveTeam,
  );

  const initializedAt = yield* DateTime.now;
  const now = DateTime.formatIso(initializedAt);
  const initial =
    restored === undefined
      ? createInitialCheckpoint(runId, teamId, driver, member.role, observation, strategy, now)
      : Result.succeed(adoptRestoredCheckpoint(restored, driver, member.role, observation, now));
  const stored = yield* checkedPlan(initial, identity, BeatGamePhase.PREPARE_OVERWORLD).pipe(
    Effect.flatMap((next) => store.save(next, restored?.revision)),
    Effect.onError(() => leaveTeam),
  );
  return { stored, resumed: restored !== undefined, initializedAt, leaveTeam };
});

function createInitialCheckpoint(
  runId: string,
  teamId: string,
  driver: BeatGameDriver,
  role: BeatGameTeamRole,
  observation: BeatGameObservation,
  strategy: BeatGameStrategy,
  now: string,
): Result.Result<BeatGameCheckpoint, TypeError> {
  return Result.map(
    plannerWithObservation(
      {
        phase: BeatGamePhase.PREPARE_OVERWORLD,
        status: BeatGameRunStatus.CREATED,
        objective: objectiveForPhase(BeatGamePhase.PREPARE_OVERWORLD),
        requirements: [],
        retryCount: 0,
        completedActions: [],
        startedAt: now,
        updatedAt: now,
      },
      observation,
      strategy,
      undefined,
      now,
    ),
    (planner) => ({
      schemaVersion: BEAT_GAME_CHECKPOINT_SCHEMA_VERSION,
      runId,
      teamId,
      instanceId: driver.instanceId,
      botId: driver.botId,
      role,
      revision: 1,
      connectionEpoch: observation.player.connectionEpoch,
      planner: { ...planner, updatedAt: now },
      memory: emptyBeatGameWorldMemory(),
      createdAt: now,
      updatedAt: now,
    }),
  );
}

function validateRestoredCheckpoint(
  checkpoint: BeatGameCheckpoint | undefined,
  driver: BeatGameDriver,
  teamId: string,
  runId: string,
): Result.Result<void, TypeError> {
  if (checkpoint === undefined) {
    return Result.void;
  }
  return Result.flatMap(validateCheckpoint(checkpoint), () => {
    if (checkpoint.runId !== runId) {
      return Result.fail(new TypeError("The restored checkpoint belongs to another run"));
    }
    if (checkpoint.botId !== driver.botId || checkpoint.teamId !== teamId) {
      return Result.fail(new TypeError("The restored checkpoint belongs to another bot or team"));
    }
    return Result.void;
  });
}

function adoptRestoredCheckpoint(
  checkpoint: BeatGameCheckpoint,
  driver: BeatGameDriver,
  role: BeatGameTeamRole,
  observation: BeatGameObservation,
  now: string,
): BeatGameCheckpoint {
  return {
    ...checkpoint,
    instanceId: driver.instanceId,
    botId: driver.botId,
    role,
    connectionEpoch: observation.player.connectionEpoch,
    revision: checkpoint.revision + 1,
    updatedAt: now,
    planner: {
      ...checkpoint.planner,
      updatedAt: now,
    },
  };
}

export function checkedPlan<A>(
  result: Result.Result<A, TypeError>,
  context: Pick<BeatGameCheckpoint, "runId" | "instanceId" | "botId">,
  phase: BeatGamePhase,
  action: "plan" | "restore-checkpoint" = "plan",
) {
  return Effect.fromResult(result).pipe(
    Effect.mapError(
      (cause) =>
        new BeatGameProtocolError({
          runId: context.runId,
          instanceId: context.instanceId,
          botId: context.botId,
          phase,
          action,
          retryable: false,
          message: cause.message,
          cause,
        }),
    ),
  );
}
