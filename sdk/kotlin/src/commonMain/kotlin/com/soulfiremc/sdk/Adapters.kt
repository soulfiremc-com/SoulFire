package com.soulfiremc.sdk

import com.soulfiremc.grpc.generated.BotActionResult
import com.soulfiremc.grpc.generated.BotActionStatus
import com.soulfiremc.grpc.generated.BuildBlock
import com.soulfiremc.grpc.generated.BuildMaterialSubstitution
import com.soulfiremc.grpc.generated.CollectBlocksTask
import com.soulfiremc.grpc.generated.ContainerTransferOperation
import com.soulfiremc.grpc.generated.EntityReference
import com.soulfiremc.grpc.generated.ExploreTask
import com.soulfiremc.grpc.generated.LoadoutRequirement
import com.soulfiremc.grpc.generated.PathfindGoal
import kotlin.math.ceil
import kotlin.math.min

// Hand-written helpers for generated methods, like task-adapters.ts and
// rpc-adapters.ts in the TypeScript SDK. A task field names an adapter when
// its SDK parameter does not map to the field one to one. A task names a
// validator for rules that span several fields. An RPC names a check when its
// response reports failure in a field instead of an error status.

/** An entity reference for task targets, from the entity's network ID. */
public fun entityReference(networkId: Int, connectionEpoch: String = ""): EntityReference =
  EntityReference(network_id = networkId, connection_epoch = connectionEpoch)

private fun requireNetworkId(networkId: Int): Int {
  require(networkId > 0) { "target networkId must be positive" }
  return networkId
}

internal fun entityGoal(target: EntityReference, distance: Double): PathfindGoal.EntityGoal =
  PathfindGoal.EntityGoal(
    entity_id = requireNetworkId(target.network_id),
    radius = distance.toFloat(),
    connection_epoch = target.connection_epoch.ifEmpty { null },
  )

internal fun entityReference(target: EntityReference): EntityReference =
  EntityReference(
    network_id = requireNetworkId(target.network_id),
    connection_epoch = target.connection_epoch,
    uuid = target.uuid?.ifEmpty { null },
  )

private val RESOURCE_ID = Regex("^[a-z0-9_.-]+:[a-z0-9/._-]+$")

private fun resourceId(value: String): String {
  val id = if (':' in value) value else "minecraft:$value"
  require(RESOURCE_ID.matches(id)) { "Invalid Minecraft resource ID: $value" }
  return id
}

/** Block IDs from a list that mixes block IDs and tags prefixed with `#`. */
internal fun selectorBlockIds(blockIds: List<String>): List<String> =
  blockIds.filterNot { it.startsWith("#") }.map(::resourceId)

/** Tags from a list that mixes block IDs and tags, followed by [tags]. */
internal fun selectorTags(tags: List<String>, blockIds: List<String>): List<String> =
  blockIds.filter { it.startsWith("#") }.map { resourceId(it.substring(1)) } + tags

internal fun validateCollectBlocksTask(input: CollectBlocksTask) {
  require(input.block_ids.isNotEmpty() || input.tags.isNotEmpty()) {
    "blockIds or tags must contain at least one selector"
  }
}

internal fun validateExploreTask(input: ExploreTask) {
  val spacing = min(input.waypoint_spacing, input.radius)
  require(ceil(input.radius.toDouble() / spacing) <= 32) {
    "radius must span at most 32 waypoint intervals"
  }
}

internal fun containerTransferOperations(
  operations: List<ContainerTransferOperation>,
): List<ContainerTransferOperation> =
  operations.onEach { operation ->
    require(operation.count in 1..1_000_000) { "transfer count must be between 1 and 1,000,000" }
  }

internal fun loadoutRequirements(requirements: List<LoadoutRequirement>): List<LoadoutRequirement> =
  requirements.onEach { requirement ->
    val maximumCount = requirement.maximum_count
    require(
      requirement.minimum_count >= 0 &&
        requirement.target_count >= requirement.minimum_count &&
        (maximumCount <= 0 || maximumCount >= requirement.target_count),
    ) {
      "Each requirement needs minimumCount <= targetCount <= maximumCount when maximumCount is set"
    }
  }

internal fun buildBlocks(blocks: List<BuildBlock>): List<BuildBlock> = blocks

internal fun buildSubstitutions(substitutions: Map<String, List<String>>?): List<BuildMaterialSubstitution> =
  substitutions.orEmpty().map { (sourceBlockId, replacementBlockIds) ->
    BuildMaterialSubstitution(source_block_id = sourceBlockId, replacement_block_ids = replacementBlockIds)
  }

/** Returns [result] if the action completed, and throws [SoulFireActionException] otherwise. */
internal fun requireCompletedAction(result: BotActionResult?): BotActionResult {
  if (result == null) {
    throw SoulFireException("SoulFire did not return a bot action result")
  }
  if (result.status != BotActionStatus.BOT_ACTION_STATUS_COMPLETED) {
    throw SoulFireActionException(result)
  }
  return result
}

internal fun requireSuccess(success: Boolean, error: String?, fallback: String) {
  if (!success) {
    throw SoulFireException(error?.ifEmpty { null } ?: fallback)
  }
}
