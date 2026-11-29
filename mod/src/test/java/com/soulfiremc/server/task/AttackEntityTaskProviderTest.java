/*
 * SoulFire
 * Copyright (C) 2026  AlexProgrammerDE
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
package com.soulfiremc.server.task;

import com.soulfiremc.grpc.generated.AttackEntityTask;
import com.soulfiremc.server.bot.ControlResource;
import com.soulfiremc.server.pathfinding.goals.CloseToWorldBoxGoal;
import net.minecraft.core.BlockPos;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class AttackEntityTaskProviderTest {
  @Test
  void approachesCloserThanTheRequestedAttackRange() {
    assertEquals(2.5F, AttackEntityTaskProvider.pathfindingApproachRange(3.0F));
    assertEquals(5.5F, AttackEntityTaskProvider.pathfindingApproachRange(6.0F));
    assertEquals(1.0F, AttackEntityTaskProvider.pathfindingApproachRange(1.5F));
  }

  @Test
  void closesInOnATargetInReachBehindBlocks() {
    // As in a live run: blazes stood on a spawner room floor within reach of
    // the bot below it, and every swing went into the floor.
    assertTrue(AttackEntityTaskProvider.shouldCloseInForSight(true, false));
    assertFalse(AttackEntityTaskProvider.shouldCloseInForSight(true, true));
    assertFalse(AttackEntityTaskProvider.shouldCloseInForSight(false, false));
  }

  @Test
  void measuresReachFromTheNearestPointOnTheEntity() {
    var entity = new AABB(2.5, 0, -0.5, 3.5, 1, 0.5);

    assertEquals(
      Math.hypot(2.5, 0.62),
      AttackEntityTaskProvider.distanceToBoundingBox(
        new Vec3(0, 1.62, 0),
        entity
      ),
      0.000_001
    );
    assertEquals(
      0,
      AttackEntityTaskProvider.distanceToBoundingBox(
        new Vec3(3, 0.5, 0),
        entity
      )
    );
  }

  @Test
  void directlyPursuesVisibleNearbyTargetsOnReachableTerrain() {
    assertTrue(AttackEntityTaskProvider.shouldPursueDirectly(
      12,
      2.5,
      true,
      false,
      true
    ));
    assertFalse(AttackEntityTaskProvider.shouldPursueDirectly(
      12.01,
      2,
      true,
      false,
      true
    ));
    assertFalse(AttackEntityTaskProvider.shouldPursueDirectly(
      8,
      2.51,
      true,
      false,
      true
    ));
    assertFalse(AttackEntityTaskProvider.shouldPursueDirectly(
      8,
      1,
      false,
      false,
      true
    ));
    assertFalse(AttackEntityTaskProvider.shouldPursueDirectly(
      8,
      1,
      true,
      false,
      false
    ));
  }

  @Test
  void directlyPursuesVisibleNearbyTargetsThroughFluidInThreeDimensions() {
    assertTrue(AttackEntityTaskProvider.shouldPursueDirectly(
      8,
      6,
      true,
      true,
      false
    ));
    assertFalse(AttackEntityTaskProvider.shouldPursueDirectly(
      12.01,
      6,
      true,
      true,
      false
    ));

    assertTrue(AttackEntityTaskProvider.shouldAscendInFluid(0.36));
    assertFalse(AttackEntityTaskProvider.shouldAscendInFluid(0.35));
    assertFalse(AttackEntityTaskProvider.shouldAscendInFluid(-0.36));
  }

  @Test
  void directlyPursuesOnlyAcrossPassableSupportedTerrain() {
    assertTrue(AttackEntityTaskProvider.hasDirectPursuitSupport(
      Blocks.AIR.defaultBlockState(),
      Blocks.AIR.defaultBlockState(),
      Blocks.STONE.defaultBlockState()
    ));
    assertFalse(AttackEntityTaskProvider.hasDirectPursuitSupport(
      Blocks.AIR.defaultBlockState(),
      Blocks.AIR.defaultBlockState(),
      Blocks.AIR.defaultBlockState()
    ));
    assertFalse(AttackEntityTaskProvider.hasDirectPursuitSupport(
      Blocks.STONE.defaultBlockState(),
      Blocks.AIR.defaultBlockState(),
      Blocks.STONE.defaultBlockState()
    ));
  }

  @Test
  void recognizesAnAlreadySatisfiedStableApproachGoal() {
    var goal = new CloseToWorldBoxGoal(
      new AABB(-2, 61, -2, 2, 62, 2),
      2.5,
      1.62
    );

    assertTrue(AttackEntityTaskProvider.isPathGoalSatisfied(
      goal,
      new BlockPos(3, 62, -2)
    ));
    assertFalse(AttackEntityTaskProvider.isPathGoalSatisfied(
      goal,
      new BlockPos(12, 62, -2)
    ));
  }

  @Test
  void claimsOffhandControlOnlyWhenShieldingIsRequested() {
    var provider = new AttackEntityTaskProvider();

    assertFalse(provider.resources(
      AttackEntityTask.getDefaultInstance()
    ).contains(ControlResource.OFF_HAND));
    assertTrue(provider.resources(
      AttackEntityTask.newBuilder().setUseOffhandShield(true).build()
    ).contains(ControlResource.OFF_HAND));
  }
}
