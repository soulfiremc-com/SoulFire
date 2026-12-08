import type { MessageInitShape } from "@bufbuild/protobuf";
import { Number as EffectNumber, Record as EffectRecord } from "effect";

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
import { blockSelectors } from "./selectors.js";

// Hand-written helpers for generated task methods. A task field names an
// adapter when its SDK parameter does not map to the field one to one. A task
// names a validator for rules that span several fields.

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

function requireNetworkId(networkId: number): number {
  if (!Number.isInteger(networkId) || networkId <= 0) {
    throw new RangeError("target networkId must be positive");
  }
  return networkId;
}

export function entityGoal(
  target: FollowEntityTarget,
  distance: number,
): MessageInitShape<typeof PathfindGoal_EntityGoalSchema> {
  return {
    entityId: requireNetworkId(typeof target === "number" ? target : target.networkId),
    radius: distance,
    ...(typeof target === "number" || target.connectionEpoch.length === 0
      ? {}
      : { connectionEpoch: target.connectionEpoch }),
  };
}

export function entityReference(
  target: AttackEntityTarget,
): MessageInitShape<typeof EntityReferenceSchema> {
  if (typeof target === "number") {
    return { networkId: requireNetworkId(target) };
  }
  return {
    networkId: requireNetworkId(target.networkId),
    ...(target.connectionEpoch === undefined || target.connectionEpoch.length === 0
      ? {}
      : { connectionEpoch: target.connectionEpoch }),
    ...(target.uuid === undefined || target.uuid.length === 0 ? {} : { uuid: target.uuid }),
  };
}

export function selectorBlockIds(blockIds: string | readonly string[]): string[] {
  return blockSelectors(blockIds).blockIds;
}

export function selectorTags(
  tags: readonly string[],
  blockIds: string | readonly string[],
): string[] {
  return [...blockSelectors(blockIds).tags, ...tags];
}

export function validateCollectBlocksTask(
  input: MessageInitShape<typeof CollectBlocksTaskSchema>,
): void {
  if ((input.blockIds?.length ?? 0) === 0 && (input.tags?.length ?? 0) === 0) {
    throw new RangeError("blockIds or tags must contain at least one selector");
  }
}

export function validateExploreTask(input: MessageInitShape<typeof ExploreTaskSchema>): void {
  const radius = input.radius ?? 0;
  const spacing = Math.min(input.waypointSpacing ?? 0, radius);
  if (Math.ceil(radius / spacing) > 32) {
    throw new RangeError("radius must span at most 32 waypoint intervals");
  }
}

export function containerTransferOperations(
  operations: readonly ContainerTransferSpec[],
): MessageInitShape<typeof ContainerTransferOperationSchema>[] {
  return operations.map((operation) => {
    if (!Number.isInteger(operation.count) || operation.count < 1 || operation.count > 1_000_000) {
      throw new RangeError("transfer count must be between 1 and 1,000,000");
    }
    return {
      selector: operation.selector,
      count: operation.count,
      allowPartial: operation.allowPartial ?? false,
    };
  });
}

export function loadoutRequirements(
  requirements: readonly LoadoutRequirementSpec[],
): MessageInitShape<typeof LoadoutRequirementSchema>[] {
  return requirements.map((requirement) => {
    const maximumCount = requirement.maximumCount ?? 0;
    if (
      !EffectNumber.between(requirement.minimumCount, {
        minimum: 0,
        maximum: requirement.targetCount,
      }) ||
      (maximumCount > 0 && maximumCount < requirement.targetCount)
    ) {
      throw new RangeError(
        "Each requirement needs minimumCount <= targetCount <= maximumCount when maximumCount is set",
      );
    }
    return {
      selector: requirement.selector,
      minimumCount: requirement.minimumCount,
      targetCount: requirement.targetCount,
      maximumCount,
    };
  });
}

export function buildBlocks(
  blocks: readonly SchematicBlock[],
): MessageInitShape<typeof BuildBlockSchema>[] {
  return blocks.map((block) => ({
    offset: block.offset,
    blockId: block.blockId,
    properties: { ...block.properties },
  }));
}

export function buildSubstitutions(
  substitutions: Readonly<Record<string, readonly string[]>> | undefined,
): MessageInitShape<typeof BuildMaterialSubstitutionSchema>[] {
  return EffectRecord.toEntries(substitutions ?? {}).map(
    ([sourceBlockId, replacementBlockIds]) => ({
      sourceBlockId,
      replacementBlockIds: [...replacementBlockIds],
    }),
  );
}
