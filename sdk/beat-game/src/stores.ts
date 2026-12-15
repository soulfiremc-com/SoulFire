import { Effect, Number as EffectNumber, Record as EffectRecord, Result } from "effect";

import { BeatGameCheckpointError } from "./errors.js";
import {
  BEAT_GAME_CHECKPOINT_SCHEMA_VERSION,
  BeatGameDurableSkillKind,
  BeatGameDurableSkillStatus,
  BeatGamePhase,
  BeatGameRunStatus,
  BeatGameTeamRole,
  type BeatGameCheckpoint,
} from "./model.js";

export interface BeatGameCheckpointStore {
  readonly load: (
    runId: string,
  ) => Effect.Effect<BeatGameCheckpoint | undefined, BeatGameCheckpointError>;
  readonly save: (
    checkpoint: BeatGameCheckpoint,
    expectedRevision: number | undefined,
  ) => Effect.Effect<BeatGameCheckpoint, BeatGameCheckpointError>;
  readonly remove: (
    runId: string,
    expectedRevision?: number,
  ) => Effect.Effect<void, BeatGameCheckpointError>;
}

export class InMemoryBeatGameCheckpointStore implements BeatGameCheckpointStore {
  readonly #checkpoints = new Map<string, BeatGameCheckpoint>();

  public readonly load = (
    runId: string,
  ): Effect.Effect<BeatGameCheckpoint | undefined, BeatGameCheckpointError> =>
    Effect.sync(() => {
      const checkpoint = this.#checkpoints.get(runId);
      return checkpoint === undefined ? undefined : clone(checkpoint);
    });

  public readonly save = (
    checkpoint: BeatGameCheckpoint,
    expectedRevision: number | undefined,
  ): Effect.Effect<BeatGameCheckpoint, BeatGameCheckpointError> =>
    Effect.gen({ self: this }, function* () {
      yield* Effect.fromResult(validateCheckpoint(checkpoint)).pipe(
        Effect.mapError((cause) =>
          makeCheckpointError(
            checkpoint,
            checkpoint.runId,
            "Checkpoint validation failed",
            expectedRevision,
            undefined,
            cause,
          ),
        ),
      );
      const current = this.#checkpoints.get(checkpoint.runId);
      yield* validateCheckpointRevision(checkpoint, current, expectedRevision);
      const stored = clone(checkpoint);
      this.#checkpoints.set(checkpoint.runId, stored);
      return clone(stored);
    });

  public readonly remove = (
    runId: string,
    expectedRevision?: number,
  ): Effect.Effect<void, BeatGameCheckpointError> =>
    Effect.gen({ self: this }, function* () {
      const current = this.#checkpoints.get(runId);
      if (expectedRevision !== undefined && current?.revision !== expectedRevision) {
        return yield* makeCheckpointError(
          current,
          runId,
          `Checkpoint revision changed before removal`,
          expectedRevision,
          current?.revision,
        );
      }
      this.#checkpoints.delete(runId);
      return undefined;
    });
}

export function validateCheckpointRevision(
  checkpoint: BeatGameCheckpoint,
  current: BeatGameCheckpoint | undefined,
  expectedRevision: number | undefined,
): Effect.Effect<void, BeatGameCheckpointError> {
  if (current === undefined) {
    if (expectedRevision !== undefined) {
      return Effect.fail(
        makeCheckpointError(
          checkpoint,
          checkpoint.runId,
          "Checkpoint does not exist at the expected revision",
          expectedRevision,
          undefined,
        ),
      );
    }
    if (checkpoint.revision !== 1) {
      return Effect.fail(
        makeCheckpointError(
          checkpoint,
          checkpoint.runId,
          "A new checkpoint must start at revision 1",
          1,
          checkpoint.revision,
        ),
      );
    }
    return Effect.void;
  }
  if (expectedRevision !== current.revision) {
    return Effect.fail(
      makeCheckpointError(
        checkpoint,
        checkpoint.runId,
        "Checkpoint revision conflict",
        expectedRevision,
        current.revision,
      ),
    );
  }
  if (checkpoint.revision !== current.revision + 1) {
    return Effect.fail(
      makeCheckpointError(
        checkpoint,
        checkpoint.runId,
        "Checkpoint revision must increase by one",
        current.revision + 1,
        checkpoint.revision,
      ),
    );
  }
  return Effect.void;
}

export function makeCheckpointError(
  checkpoint: BeatGameCheckpoint | undefined,
  runId: string,
  message: string,
  expectedRevision?: number,
  actualRevision?: number,
  cause?: unknown,
): BeatGameCheckpointError {
  return new BeatGameCheckpointError({
    runId,
    instanceId: checkpoint?.instanceId ?? "",
    botId: checkpoint?.botId ?? "",
    phase: checkpoint?.planner.phase ?? BeatGamePhase.PREPARE_OVERWORLD,
    ...(checkpoint?.planner.currentAction === undefined
      ? {}
      : { action: checkpoint.planner.currentAction }),
    retryable: true,
    message,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    ...(actualRevision === undefined ? {} : { actualRevision }),
    ...(cause === undefined ? {} : { cause }),
  });
}

/** Checks every field of a stored or restored checkpoint. */
export function validateCheckpoint(
  value: unknown,
  expectedRunId?: string,
): Result.Result<BeatGameCheckpoint, TypeError> {
  const fields = checkpointFields(value, expectedRunId);
  if (Result.isFailure(fields)) {
    return Result.fail(fields.failure);
  }
  // checkpointFields proved every field, so this record check carries that proof to the type checker.
  return isCheckpointRecord(value)
    ? Result.succeed(value)
    : Result.fail(new TypeError("checkpoint must be an object"));
}

function isCheckpointRecord(value: unknown): value is BeatGameCheckpoint {
  return isRecord(value);
}

function checkpointFields(value: unknown, expectedRunId?: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const checkpoint = yield* record(value, "checkpoint");
    if (checkpoint["schemaVersion"] !== BEAT_GAME_CHECKPOINT_SCHEMA_VERSION) {
      return yield* Result.fail(new TypeError("Unsupported beat-game checkpoint schema version"));
    }
    const runId = yield* nonEmptyString(checkpoint["runId"], "checkpoint.runId");
    if (expectedRunId !== undefined && runId !== expectedRunId) {
      return yield* Result.fail(
        new TypeError(`Checkpoint run ID ${runId} does not match ${expectedRunId}`),
      );
    }
    for (const key of ["teamId", "instanceId", "botId", "connectionEpoch"]) {
      yield* nonEmptyString(checkpoint[key], `checkpoint.${key}`);
    }
    yield* enumValue(checkpoint["role"], EffectRecord.values(BeatGameTeamRole), "checkpoint.role");
    yield* positiveInteger(checkpoint["revision"], "checkpoint.revision");
    yield* timestamp(checkpoint["createdAt"], "checkpoint.createdAt");
    yield* timestamp(checkpoint["updatedAt"], "checkpoint.updatedAt");
    yield* plannerState(checkpoint["planner"]);
    yield* worldMemory(checkpoint["memory"]);
    if (checkpoint["activeSkill"] !== undefined) {
      yield* durableSkill(checkpoint["activeSkill"], "checkpoint.activeSkill");
    }
    if (checkpoint["lastStableAction"] !== undefined) {
      yield* stableActionResult(checkpoint["lastStableAction"]);
    }
    return undefined;
  });
}

function stableActionResult(value: unknown): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const result = yield* record(value, "checkpoint.lastStableAction");
    yield* nonEmptyString(result["action"], "checkpoint.lastStableAction.action");
    yield* enumValue(
      result["phase"],
      EffectRecord.values(BeatGamePhase),
      "checkpoint.lastStableAction.phase",
    );
    yield* timestamp(result["completedAt"], "checkpoint.lastStableAction.completedAt");
    yield* enumValue(
      result["evidence"],
      ["TASK_RESULT", "OBSERVED_STATE", "OBSERVATION_AFTER_UNCERTAIN_RESULT"],
      "checkpoint.lastStableAction.evidence",
    );
    yield* nonEmptyString(result["connectionEpoch"], "checkpoint.lastStableAction.connectionEpoch");
    yield* unsignedIntegerString(
      result["playerRevision"],
      "checkpoint.lastStableAction.playerRevision",
    );
    yield* unsignedIntegerString(
      result["inventoryRevision"],
      "checkpoint.lastStableAction.inventoryRevision",
    );
  });
}

function plannerState(value: unknown): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const planner = yield* record(value, "checkpoint.planner");
    yield* enumValue(
      planner["phase"],
      EffectRecord.values(BeatGamePhase),
      "checkpoint.planner.phase",
    );
    yield* enumValue(
      planner["status"],
      EffectRecord.values(BeatGameRunStatus),
      "checkpoint.planner.status",
    );
    yield* nonEmptyString(planner["objective"], "checkpoint.planner.objective");
    yield* nonNegativeInteger(planner["retryCount"], "checkpoint.planner.retryCount");
    yield* stringArray(planner["completedActions"], "checkpoint.planner.completedActions");
    if (planner["currentAction"] !== undefined && typeof planner["currentAction"] !== "string") {
      return yield* Result.fail(new TypeError("checkpoint.planner.currentAction must be a string"));
    }
    if (planner["currentActionId"] !== undefined) {
      yield* nonEmptyString(planner["currentActionId"], "checkpoint.planner.currentActionId");
      if (planner["currentAction"] === undefined) {
        return yield* Result.fail(
          new TypeError("checkpoint.planner.currentActionId requires currentAction"),
        );
      }
    }
    yield* timestamp(planner["startedAt"], "checkpoint.planner.startedAt");
    yield* timestamp(planner["updatedAt"], "checkpoint.planner.updatedAt");
    if (!Array.isArray(planner["requirements"])) {
      return yield* Result.fail(new TypeError("checkpoint.planner.requirements must be an array"));
    }
    for (const [index, requirement] of planner["requirements"].entries()) {
      const item = yield* record(requirement, `checkpoint.planner.requirements[${index}]`);
      const prefix = `checkpoint.planner.requirements[${index}]`;
      yield* nonEmptyString(item["key"], `${prefix}.key`);
      yield* stringArray(item["itemIds"], `${prefix}.itemIds`);
      yield* stringArray(item["tags"], `${prefix}.tags`);
      yield* nonNegativeInteger(item["targetCount"], `${prefix}.targetCount`);
      yield* nonNegativeInteger(item["currentCount"], `${prefix}.currentCount`);
      yield* finiteNumber(item["priority"], `${prefix}.priority`);
      yield* booleanValue(item["satisfied"], `${prefix}.satisfied`);
    }
    return undefined;
  });
}

function worldMemory(value: unknown): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const memory = yield* record(value, "checkpoint.memory");
    yield* memoryEntries(memory["blocks"], "checkpoint.memory.blocks", blockObservation);
    yield* memoryEntries(memory["entities"], "checkpoint.memory.entities", entityObservation);
    yield* memoryEntries(memory["containers"], "checkpoint.memory.containers", blockObservation);
    yield* memoryEntries(memory["portals"], "checkpoint.memory.portals", blockObservation);
    if (!Array.isArray(memory["portalWorkspaces"])) {
      return yield* Result.fail(
        new TypeError("checkpoint.memory.portalWorkspaces must be an array"),
      );
    }
    for (const [index, workspace] of memory["portalWorkspaces"].entries()) {
      yield* portalWorkspace(workspace, `checkpoint.memory.portalWorkspaces[${index}]`);
    }
    if (!Array.isArray(memory["places"])) {
      return yield* Result.fail(new TypeError("checkpoint.memory.places must be an array"));
    }
    for (const [index, place] of memory["places"].entries()) {
      const name = `checkpoint.memory.places[${index}]`;
      const item = yield* record(place, name);
      yield* nonEmptyString(item["key"], `${name}.key`);
      yield* enumValue(
        item["kind"],
        [
          "FORTRESS",
          "BASTION",
          "BLAZE_SPAWNER",
          "SAFE_CORRIDOR",
          "SHELTER",
          "END_ENTRY",
          "END_FIGHT",
          "WARPED_FOREST",
        ],
        `${name}.kind`,
      );
      yield* position(item["position"], `${name}.position`);
      yield* timestamp(item["observedAt"], `${name}.observedAt`);
      yield* confidence(item["confidence"], `${name}.confidence`);
      if (item["invalidationReason"] !== undefined) {
        yield* nonEmptyString(item["invalidationReason"], `${name}.invalidationReason`);
      }
    }
    if (!Array.isArray(memory["skillHistory"])) {
      return yield* Result.fail(new TypeError("checkpoint.memory.skillHistory must be an array"));
    }
    for (const [index, skill] of memory["skillHistory"].entries()) {
      yield* durableSkill(skill, `checkpoint.memory.skillHistory[${index}]`);
    }
    yield* memoryEntries(memory["unreachable"], "checkpoint.memory.unreachable", position);
    yield* memoryEntries(
      memory["deathPositions"],
      "checkpoint.memory.deathPositions",
      deathPosition,
    );
    if (memory["explorationFrontiers"] !== undefined) {
      const frontiers = yield* record(
        memory["explorationFrontiers"],
        "checkpoint.memory.explorationFrontiers",
      );
      for (const [key, rawFrontier] of EffectRecord.toEntries(frontiers)) {
        yield* nonEmptyString(key, "checkpoint.memory.explorationFrontiers key");
        const frontier = yield* record(
          rawFrontier,
          `checkpoint.memory.explorationFrontiers.${key}`,
        );
        yield* position(frontier["origin"], `checkpoint.memory.explorationFrontiers.${key}.origin`);
        yield* positiveInteger(
          frontier["nextIndex"],
          `checkpoint.memory.explorationFrontiers.${key}.nextIndex`,
        );
        if (frontier["progressVersion"] !== undefined && frontier["progressVersion"] !== 2) {
          return yield* Result.fail(
            new TypeError(
              `checkpoint.memory.explorationFrontiers.${key}.progressVersion must be 2`,
            ),
          );
        }
        if (frontier["target"] !== undefined) {
          yield* position(
            frontier["target"],
            `checkpoint.memory.explorationFrontiers.${key}.target`,
          );
        }
        if (frontier["targetAttempts"] !== undefined) {
          yield* nonNegativeInteger(
            frontier["targetAttempts"],
            `checkpoint.memory.explorationFrontiers.${key}.targetAttempts`,
          );
        }
        if (frontier["lastPosition"] !== undefined) {
          yield* position(
            frontier["lastPosition"],
            `checkpoint.memory.explorationFrontiers.${key}.lastPosition`,
          );
        }
        if (frontier["totalAdvances"] !== undefined) {
          yield* nonNegativeInteger(
            frontier["totalAdvances"],
            `checkpoint.memory.explorationFrontiers.${key}.totalAdvances`,
          );
        }
        if (frontier["originAdvances"] !== undefined) {
          yield* nonNegativeInteger(
            frontier["originAdvances"],
            `checkpoint.memory.explorationFrontiers.${key}.originAdvances`,
          );
        }
      }
    }
    if (memory["latestDeath"] !== undefined) {
      yield* memoryEntry(memory["latestDeath"], "checkpoint.memory.latestDeath", position);
    }
    if (!Array.isArray(memory["eyeSamples"])) {
      return yield* Result.fail(new TypeError("checkpoint.memory.eyeSamples must be an array"));
    }
    for (const [index, sample] of memory["eyeSamples"].entries()) {
      const item = yield* record(sample, `checkpoint.memory.eyeSamples[${index}]`);
      yield* position(item["origin"], `checkpoint.memory.eyeSamples[${index}].origin`);
      const direction = yield* record(
        item["direction"],
        `checkpoint.memory.eyeSamples[${index}].direction`,
      );
      yield* finiteNumber(direction["x"], "eye sample direction.x");
      yield* finiteNumber(direction["z"], "eye sample direction.z");
      yield* timestamp(item["observedAt"], "eye sample observedAt");
      yield* confidence(item["confidence"], "eye sample confidence");
    }
    if (memory["strongholdEstimate"] !== undefined) {
      yield* position(memory["strongholdEstimate"], "checkpoint.memory.strongholdEstimate");
    }
    if (
      memory["emptyPortalFrames"] !== undefined &&
      (typeof memory["emptyPortalFrames"] !== "number" ||
        !Number.isInteger(memory["emptyPortalFrames"]) ||
        memory["emptyPortalFrames"] < 0)
    ) {
      return yield* Result.fail(
        new TypeError("checkpoint.memory.emptyPortalFrames must be a non-negative integer"),
      );
    }
    if (memory["portalRoomCenter"] !== undefined) {
      yield* position(memory["portalRoomCenter"], "checkpoint.memory.portalRoomCenter");
    }
    if (memory["respawnBed"] !== undefined) {
      yield* position(memory["respawnBed"], "checkpoint.memory.respawnBed");
    }
    if (
      memory["keepsInventoryOnDeath"] !== undefined &&
      typeof memory["keepsInventoryOnDeath"] !== "boolean"
    ) {
      return yield* Result.fail(
        new TypeError("checkpoint.memory.keepsInventoryOnDeath must be a boolean"),
      );
    }
    return undefined;
  });
}

function durableSkill(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const skill = yield* record(value, name);
    yield* nonEmptyString(skill["skillId"], `${name}.skillId`);
    yield* enumValue(skill["kind"], EffectRecord.values(BeatGameDurableSkillKind), `${name}.kind`);
    yield* enumValue(skill["phase"], EffectRecord.values(BeatGamePhase), `${name}.phase`);
    yield* nonEmptyString(skill["action"], `${name}.action`);
    yield* enumValue(
      skill["status"],
      EffectRecord.values(BeatGameDurableSkillStatus),
      `${name}.status`,
    );
    yield* nonEmptyString(skill["substep"], `${name}.substep`);
    yield* positionArray(skill["targets"], `${name}.targets`);
    yield* positionArray(skill["protectedBlocks"], `${name}.protectedBlocks`);
    yield* stringArray(skill["protectedItemIds"], `${name}.protectedItemIds`);
    yield* positionArray(skill["completedWorldChanges"], `${name}.completedWorldChanges`);
    yield* nonNegativeIntegerRecord(skill["requiredResources"], `${name}.requiredResources`);
    yield* nonNegativeIntegerRecord(skill["retries"], `${name}.retries`);
    if (skill["completionEvidence"] !== undefined) {
      yield* nonEmptyString(skill["completionEvidence"], `${name}.completionEvidence`);
    }
    if (skill["portalWorkspace"] !== undefined) {
      yield* portalWorkspace(skill["portalWorkspace"], `${name}.portalWorkspace`);
    }
    yield* timestamp(skill["startedAt"], `${name}.startedAt`);
    yield* timestamp(skill["updatedAt"], `${name}.updatedAt`);
  });
}

function portalWorkspace(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const workspace = yield* record(value, name);
    yield* nonEmptyString(workspace["workspaceId"], `${name}.workspaceId`);
    yield* position(workspace["origin"], `${name}.origin`);
    yield* enumValue(workspace["axis"], ["x", "z"], `${name}.axis`);
    yield* enumValue(workspace["method"], ["OBSIDIAN", "CAST"], `${name}.method`);
    yield* enumValue(
      workspace["status"],
      ["RESERVED", "BUILDING", "IGNITED", "ENTERING", "ENTERED", "ABANDONED"],
      `${name}.status`,
    );
    yield* positionArray(workspace["targetFrame"], `${name}.targetFrame`);
    yield* positionArray(workspace["observedFrame"], `${name}.observedFrame`);
    yield* positionArray(workspace["interior"], `${name}.interior`);
    yield* positionArray(workspace["protectedBlocks"], `${name}.protectedBlocks`);
    yield* positionArray(workspace["candidateLavaSources"], `${name}.candidateLavaSources`);
    yield* positionArray(workspace["rejectedLavaSources"], `${name}.rejectedLavaSources`);
    if (workspace["waterSource"] !== undefined) {
      yield* position(workspace["waterSource"], `${name}.waterSource`);
    }
    yield* positionArray(workspace["waterFlow"], `${name}.waterFlow`);
    yield* enumValue(
      workspace["bucketState"],
      ["UNKNOWN", "EMPTY", "WATER", "LAVA"],
      `${name}.bucketState`,
    );
    yield* enumValue(
      workspace["ignitionState"],
      ["NOT_ATTEMPTED", "IGNITED"],
      `${name}.ignitionState`,
    );
    yield* enumValue(
      workspace["interiorState"],
      ["UNKNOWN", "CLEAR", "PORTAL"],
      `${name}.interiorState`,
    );
    yield* nonNegativeInteger(workspace["entryAttempts"], `${name}.entryAttempts`);
    yield* timestamp(workspace["observedAt"], `${name}.observedAt`);
    yield* timestamp(workspace["updatedAt"], `${name}.updatedAt`);
    if (workspace["abandonedReason"] !== undefined) {
      yield* nonEmptyString(workspace["abandonedReason"], `${name}.abandonedReason`);
    }
  });
}

function positionArray(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    if (!Array.isArray(value)) {
      return yield* Result.fail(new TypeError(`${name} must be an array`));
    }
    for (const [index, item] of value.entries()) {
      yield* position(item, `${name}[${index}]`);
    }
    return undefined;
  });
}

function nonNegativeIntegerRecord(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const values = yield* record(value, name);
    for (const [key, count] of EffectRecord.toEntries(values)) {
      yield* nonEmptyString(key, `${name} key`);
      yield* nonNegativeInteger(count, `${name}.${key}`);
    }
  });
}

function deathPosition(value: unknown, path: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    yield* position(value, path);
    const item = yield* record(value, path);
    if (item["inventoryCounts"] !== undefined) {
      const counts = yield* record(item["inventoryCounts"], `${path}.inventoryCounts`);
      for (const [itemId, count] of EffectRecord.toEntries(counts)) {
        yield* nonEmptyString(itemId, `${path}.inventoryCounts item ID`);
        yield* nonNegativeInteger(count, `${path}.inventoryCounts.${itemId}`);
      }
    }
    if (item["itemExpiresAt"] !== undefined) {
      yield* timestamp(item["itemExpiresAt"], `${path}.itemExpiresAt`);
    }
  });
}

function memoryEntries(
  value: unknown,
  name: string,
  validateValue: (value: unknown, name: string) => Result.Result<void, TypeError>,
): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    if (!Array.isArray(value)) {
      return yield* Result.fail(new TypeError(`${name} must be an array`));
    }
    for (const [index, entry] of value.entries()) {
      yield* memoryEntry(entry, `${name}[${index}]`, validateValue);
    }
    return undefined;
  });
}

function memoryEntry(
  value: unknown,
  name: string,
  validateValue: (value: unknown, name: string) => Result.Result<void, TypeError>,
): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const item = yield* record(value, name);
    yield* nonEmptyString(item["key"], `${name}.key`);
    yield* validateValue(item["value"], `${name}.value`);
    yield* timestamp(item["observedAt"], `${name}.observedAt`);
    if (item["expiresAt"] !== undefined) {
      yield* timestamp(item["expiresAt"], `${name}.expiresAt`);
    }
    yield* confidence(item["confidence"], `${name}.confidence`);
  });
}

function blockObservation(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const block = yield* record(value, name);
    yield* nonEmptyString(block["blockId"], `${name}.blockId`);
    yield* position(block["position"], `${name}.position`);
    const properties = yield* record(block["properties"], `${name}.properties`);
    for (const [key, property] of EffectRecord.toEntries(properties)) {
      if (typeof property !== "string") {
        return yield* Result.fail(new TypeError(`${name}.properties.${key} must be a string`));
      }
    }
    yield* booleanValue(block["diggable"], `${name}.diggable`);
    yield* booleanValue(block["replaceable"], `${name}.replaceable`);
    if (block["solid"] !== undefined) {
      yield* booleanValue(block["solid"], `${name}.solid`);
    }
    yield* booleanValue(block["interactive"], `${name}.interactive`);
    yield* timestamp(block["observedAt"], `${name}.observedAt`);
    return undefined;
  });
}

function entityObservation(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const entity = yield* record(value, name);
    yield* nonEmptyString(entity["connectionEpoch"], `${name}.connectionEpoch`);
    yield* nonNegativeInteger(entity["networkId"], `${name}.networkId`);
    yield* nonEmptyString(entity["entityType"], `${name}.entityType`);
    yield* position(entity["position"], `${name}.position`);
    yield* vector(entity["velocity"], `${name}.velocity`);
    yield* booleanValue(entity["alive"], `${name}.alive`);
    if (entity["uuid"] !== undefined) {
      yield* nonEmptyString(entity["uuid"], `${name}.uuid`);
    }
    if (entity["itemId"] !== undefined) {
      yield* nonEmptyString(entity["itemId"], `${name}.itemId`);
    }
    if (entity["health"] !== undefined) {
      yield* finiteNumber(entity["health"], `${name}.health`);
    }
    yield* timestamp(entity["observedAt"], `${name}.observedAt`);
  });
}

function position(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const point = yield* record(value, name);
    yield* vector(point, name);
    yield* nonEmptyString(point["dimension"], `${name}.dimension`);
  });
}

function vector(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const point = yield* record(value, name);
    yield* finiteNumber(point["x"], `${name}.x`);
    yield* finiteNumber(point["y"], `${name}.y`);
    yield* finiteNumber(point["z"], `${name}.z`);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, name: string): Result.Result<Record<string, unknown>, TypeError> {
  return Result.gen(function* () {
    if (!isRecord(value)) {
      return yield* Result.fail(new TypeError(`${name} must be an object`));
    }
    return value;
  });
}

function nonEmptyString(value: unknown, name: string): Result.Result<string, TypeError> {
  return Result.gen(function* () {
    if (typeof value !== "string" || value.length === 0) {
      return yield* Result.fail(new TypeError(`${name} must be a non-empty string`));
    }
    return value;
  });
}

function unsignedIntegerString(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const source = yield* nonEmptyString(value, name);
    if (!/^(?:0|[1-9][0-9]*)$/u.test(source)) {
      return yield* Result.fail(new TypeError(`${name} must be an unsigned integer string`));
    }
    return undefined;
  });
}

function stringArray(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      return yield* Result.fail(new TypeError(`${name} must be an array of strings`));
    }
    return undefined;
  });
}

function booleanValue(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    if (typeof value !== "boolean") {
      return yield* Result.fail(new TypeError(`${name} must be a boolean`));
    }
    return undefined;
  });
}

function finiteNumber(value: unknown, name: string): Result.Result<number, TypeError> {
  return Result.gen(function* () {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return yield* Result.fail(new TypeError(`${name} must be a finite number`));
    }
    return value;
  });
}

function positiveInteger(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      return yield* Result.fail(new TypeError(`${name} must be a positive safe integer`));
    }
    return undefined;
  });
}

function nonNegativeInteger(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      return yield* Result.fail(new TypeError(`${name} must be a non-negative safe integer`));
    }
    return undefined;
  });
}

function timestamp(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const source = yield* nonEmptyString(value, name);
    if (!Number.isFinite(Date.parse(source))) {
      return yield* Result.fail(new TypeError(`${name} must be an ISO-8601 timestamp`));
    }
    return undefined;
  });
}

function confidence(value: unknown, name: string): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    const score = yield* finiteNumber(value, name);
    if (!EffectNumber.between(score, { minimum: 0, maximum: 1 })) {
      return yield* Result.fail(new TypeError(`${name} must be between 0 and 1`));
    }
    return undefined;
  });
}

function enumValue(
  value: unknown,
  values: readonly unknown[],
  name: string,
): Result.Result<void, TypeError> {
  return Result.gen(function* () {
    if (!values.includes(value)) {
      return yield* Result.fail(new TypeError(`${name} is not a supported value`));
    }
    return undefined;
  });
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
