"""Hand-written helpers for generated task methods.

A task field names an adapter when its SDK parameter does not map to the field
one to one. A task names a validator for rules that span several fields.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Protocol

from .bot_live_pb2 import PathfindGoal
from .domain_pb2 import EntityReference
from .inventory_pb2 import ItemSelector
from .selectors import block_selectors
from .task_pb2 import (
    BuildBlock,
    BuildMaterialSubstitution,
    BuildOffset,
    CollectBlocksTask,
    ContainerTransferOperation,
    ExploreTask,
    LoadoutRequirement,
)


class EntityTargetLike(Protocol):
    @property
    def network_id(self) -> int: ...

    @property
    def connection_epoch(self) -> str: ...


type FollowEntityTarget = EntityTargetLike | int
type AttackEntityTarget = EntityTargetLike | int


@dataclass(frozen=True, slots=True)
class ContainerTransferSpec:
    selector: ItemSelector
    count: int
    allow_partial: bool = False


@dataclass(frozen=True, slots=True)
class LoadoutRequirementSpec:
    selector: ItemSelector
    minimum_count: int
    target_count: int
    maximum_count: int = 0


@dataclass(frozen=True, slots=True)
class SchematicBlock:
    x: int
    y: int
    z: int
    block_id: str
    properties: Mapping[str, str] = field(default_factory=dict[str, str])


def _network_id(target: EntityTargetLike | int) -> tuple[int, str]:
    if isinstance(target, int):
        network_id = target
        connection_epoch = ""
    else:
        network_id = target.network_id
        connection_epoch = target.connection_epoch
    if network_id <= 0:
        raise ValueError("target network_id must be positive")
    return network_id, connection_epoch


def entity_goal(target: FollowEntityTarget, distance: float) -> PathfindGoal.EntityGoal:
    network_id, connection_epoch = _network_id(target)
    return PathfindGoal.EntityGoal(
        entity_id=network_id, radius=distance, connection_epoch=connection_epoch
    )


def entity_reference(target: AttackEntityTarget) -> EntityReference:
    network_id, connection_epoch = _network_id(target)
    reference = EntityReference(network_id=network_id, connection_epoch=connection_epoch)
    uuid: object = getattr(target, "uuid", None)
    if isinstance(uuid, str) and uuid:
        reference.uuid = uuid
    return reference


def selector_block_ids(block_ids: str | Iterable[str]) -> tuple[str, ...]:
    return block_selectors(block_ids)[0]


def selector_tags(tags: Iterable[str], block_ids: str | Iterable[str]) -> tuple[str, ...]:
    return (*block_selectors(block_ids)[1], *tags)


def validate_collect_blocks_task(task: CollectBlocksTask) -> None:
    if not task.block_ids and not task.tags:
        raise ValueError("block_ids or tags must contain at least one selector")


def validate_explore_task(task: ExploreTask) -> None:
    spacing = min(task.waypoint_spacing, task.radius)
    if (task.radius + spacing - 1) // spacing > 32:
        raise ValueError("radius must span at most 32 waypoint intervals")


def container_transfer_operations(
    operations: Iterable[ContainerTransferSpec | ContainerTransferOperation],
) -> tuple[ContainerTransferOperation, ...]:
    normalized: list[ContainerTransferOperation] = []
    for operation in operations:
        if not 1 <= operation.count <= 1_000_000:
            raise ValueError("transfer count must be between 1 and 1,000,000")
        normalized.append(
            ContainerTransferOperation(
                selector=operation.selector,
                count=operation.count,
                allow_partial=operation.allow_partial,
            )
        )
    return tuple(normalized)


def loadout_requirements(
    requirements: Iterable[LoadoutRequirementSpec | LoadoutRequirement],
) -> tuple[LoadoutRequirement, ...]:
    normalized: list[LoadoutRequirement] = []
    for requirement in requirements:
        if (
            requirement.minimum_count < 0
            or requirement.target_count < requirement.minimum_count
            or (
                requirement.maximum_count > 0
                and requirement.maximum_count < requirement.target_count
            )
        ):
            raise ValueError(
                "Each requirement needs minimum_count <= target_count <= maximum_count "
                "when maximum_count is set"
            )
        normalized.append(
            LoadoutRequirement(
                selector=requirement.selector,
                minimum_count=requirement.minimum_count,
                target_count=requirement.target_count,
                maximum_count=requirement.maximum_count,
            )
        )
    return tuple(normalized)


def build_blocks(blocks: Iterable[SchematicBlock]) -> tuple[BuildBlock, ...]:
    return tuple(
        BuildBlock(
            offset=BuildOffset(x=block.x, y=block.y, z=block.z),
            block_id=block.block_id,
            properties=dict(block.properties),
        )
        for block in blocks
    )


def build_substitutions(
    substitutions: Mapping[str, Iterable[str]] | None,
) -> tuple[BuildMaterialSubstitution, ...]:
    return tuple(
        BuildMaterialSubstitution(source_block_id=source, replacement_block_ids=tuple(replacements))
        for source, replacements in (substitutions or {}).items()
    )
