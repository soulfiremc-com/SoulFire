import type { MessageInitShape } from "@bufbuild/protobuf";
import { Effect, Number as EffectNumber, Record as EffectRecord } from "effect";

import type { PathfindGoal_EntityGoalSchema } from "./generated/soulfire/bot_live_pb.js";
import type { EntityReference, EntityReferenceSchema } from "./generated/soulfire/domain_pb.js";
import type { ItemSelectorSchema } from "./generated/soulfire/inventory_pb.js";
import type {
  BuildBlockSchema,
  BuildMaterialSubstitutionSchema,
  CollectBlocksTaskSchema,
  ContainerTransferOperationSchema,
  ExploreTaskSchema,
  LoadoutRequirementSchema,
} from "./generated/soulfire/task_pb.js";
import { TaskInputError } from "./errors.js";
import { blockSelectors } from "./selectors.js";

// Hand-written helpers for generated task methods. A task field names an
// adapter when its SDK parameter does not map to the field one to one. A task
// names a validator for rules that span several fields. Each adapter and
// validator returns an Effect so generated builders can yield it.

export type FollowEntityTarget = Pick<EntityReference, "connectionEpoch" | "networkId"> | number;

export type AttackEntityTarget =
  | (Pick<EntityReference, "networkId"> &
      Partial<Pick<EntityReference, "connectionEpoch" | "uuid">>)
  | number;

export interface ContainerTransferSpec {
  selector: MessageInitShape<typeof ItemSelectorSchema>;
  count: number;
  /**
   * Moves what it can instead of failing when there are fewer items, or less
   * room, than `count`.
   */
  allowPartial?: boolean;
}

/**
 * Below `minimumCount`, the bot withdraws up to `targetCount`; above
 * `maximumCount`, it deposits down to `targetCount`.
 */
export interface LoadoutRequirementSpec {
  selector: MessageInitShape<typeof ItemSelectorSchema>;
  minimumCount: number;
  targetCount: number;
  /**
   * Omitted or 0: never deposits.
   */
  maximumCount?: number;
}

export interface SchematicBlock {
  offset: {
    x: number;
    y: number;
    z: number;
  };
  blockId: string;
  properties?: Readonly<Record<string, string>>;
}

function requireNetworkId(networkId: number): Effect.Effect<number, TaskInputError> {
  return !Number.isInteger(networkId) || networkId <= 0
    ? Effect.fail(new TaskInputError({ message: "target networkId must be positive" }))
    : Effect.succeed(networkId);
}

export function entityGoal(
  target: FollowEntityTarget,
  distance: number,
): Effect.Effect<MessageInitShape<typeof PathfindGoal_EntityGoalSchema>, TaskInputError> {
  return Effect.map(
    requireNetworkId(typeof target === "number" ? target : target.networkId),
    (entityId) => ({
      entityId,
      radius: distance,
      ...(typeof target === "number" || target.connectionEpoch.length === 0
        ? {}
        : { connectionEpoch: target.connectionEpoch }),
    }),
  );
}

export function entityReference(
  target: AttackEntityTarget,
): Effect.Effect<MessageInitShape<typeof EntityReferenceSchema>, TaskInputError> {
  if (typeof target === "number") {
    return Effect.map(requireNetworkId(target), (networkId) => ({ networkId }));
  }
  return Effect.map(requireNetworkId(target.networkId), (networkId) => ({
    networkId,
    ...(target.connectionEpoch === undefined || target.connectionEpoch.length === 0
      ? {}
      : { connectionEpoch: target.connectionEpoch }),
    ...(target.uuid === undefined || target.uuid.length === 0 ? {} : { uuid: target.uuid }),
  }));
}

export function selectorBlockIds(
  blockIds: string | readonly string[],
): Effect.Effect<string[], TaskInputError> {
  return Effect.map(blockSelectors(blockIds), (selectors) => selectors.blockIds);
}

export function selectorTags(
  tags: readonly string[],
  blockIds: string | readonly string[],
): Effect.Effect<string[], TaskInputError> {
  return Effect.map(blockSelectors(blockIds), (selectors) => [...selectors.tags, ...tags]);
}

export function validateCollectBlocksTask(
  input: MessageInitShape<typeof CollectBlocksTaskSchema>,
): Effect.Effect<void, TaskInputError> {
  return (input.blockIds?.length ?? 0) === 0 && (input.tags?.length ?? 0) === 0
    ? Effect.fail(
        new TaskInputError({ message: "blockIds or tags must contain at least one selector" }),
      )
    : Effect.void;
}

export function validateExploreTask(
  input: MessageInitShape<typeof ExploreTaskSchema>,
): Effect.Effect<void, TaskInputError> {
  const radius = input.radius ?? 0;
  const spacing = Math.min(input.waypointSpacing ?? 0, radius);
  return Math.ceil(radius / spacing) > 32
    ? Effect.fail(new TaskInputError({ message: "radius must span at most 32 waypoint intervals" }))
    : Effect.void;
}

export function containerTransferOperations(
  operations: readonly ContainerTransferSpec[],
): Effect.Effect<MessageInitShape<typeof ContainerTransferOperationSchema>[], TaskInputError> {
  return Effect.forEach(
    operations,
    (operation) =>
      !Number.isInteger(operation.count) || operation.count < 1 || operation.count > 1_000_000
        ? Effect.fail(
            new TaskInputError({ message: "transfer count must be between 1 and 1,000,000" }),
          )
        : Effect.succeed({
            selector: operation.selector,
            count: operation.count,
            allowPartial: operation.allowPartial ?? false,
          }),
    { concurrency: 1 },
  );
}

export function loadoutRequirements(
  requirements: readonly LoadoutRequirementSpec[],
): Effect.Effect<MessageInitShape<typeof LoadoutRequirementSchema>[], TaskInputError> {
  return Effect.forEach(
    requirements,
    (requirement) => {
      const maximumCount = requirement.maximumCount ?? 0;
      return !EffectNumber.between(requirement.minimumCount, {
        minimum: 0,
        maximum: requirement.targetCount,
      }) ||
        (maximumCount > 0 && maximumCount < requirement.targetCount)
        ? Effect.fail(
            new TaskInputError({
              message:
                "Each requirement needs minimumCount <= targetCount <= maximumCount when maximumCount is set",
            }),
          )
        : Effect.succeed({
            selector: requirement.selector,
            minimumCount: requirement.minimumCount,
            targetCount: requirement.targetCount,
            maximumCount,
          });
    },
    { concurrency: 1 },
  );
}

export function buildBlocks(
  blocks: readonly SchematicBlock[],
): Effect.Effect<MessageInitShape<typeof BuildBlockSchema>[]> {
  return Effect.succeed(
    blocks.map((block) => ({
      offset: block.offset,
      blockId: block.blockId,
      properties: { ...block.properties },
    })),
  );
}

export function buildSubstitutions(
  substitutions: Readonly<Record<string, readonly string[]>> | undefined,
): Effect.Effect<MessageInitShape<typeof BuildMaterialSubstitutionSchema>[]> {
  return Effect.succeed(
    EffectRecord.toEntries(substitutions ?? {}).map(([sourceBlockId, replacementBlockIds]) => ({
      sourceBlockId,
      replacementBlockIds: [...replacementBlockIds],
    })),
  );
}
