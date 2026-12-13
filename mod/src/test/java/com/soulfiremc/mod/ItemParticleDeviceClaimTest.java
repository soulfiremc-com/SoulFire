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
package com.soulfiremc.mod;

import com.soulfiremc.mod.util.SFConstants;
import com.soulfiremc.server.renderer.VulkanRenderer;
import com.soulfiremc.test.utils.TestBootstrap;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.particle.BreakingItemParticle;
import net.minecraft.client.particle.Particle;
import net.minecraft.core.particles.SimpleParticleType;
import net.minecraft.util.RandomSource;
import net.minecraft.world.item.ItemStackTemplate;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.mockito.Answers;

import static com.soulfiremc.server.renderer.VulkanRenderer.DEVICE_LOCK;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;

final class ItemParticleDeviceClaimTest {
  @BeforeAll
  static void bootstrapMinecraft() {
    TestBootstrap.bootstrapForTest();
  }

  @AfterEach
  void cleanUp() {
    SFConstants.MINECRAFT_INSTANCE.remove();
    while (DEVICE_LOCK.isHeldByCurrentThread()) DEVICE_LOCK.unlock();
  }

  @Test
  void itemParticleSpritesClaimTheDeviceDuringATick() {
    var provider = new SpriteProbe();
    SFConstants.MINECRAFT_INSTANCE.set(mock(Minecraft.class, Answers.RETURNS_DEEP_STUBS));
    DEVICE_LOCK.lock();

    VulkanRenderer.runWithoutDeviceLock(() -> {
      assertFalse(DEVICE_LOCK.isHeldByCurrentThread());
      provider.sprite(mock(ItemStackTemplate.class));
      assertTrue(DEVICE_LOCK.isHeldByCurrentThread());
    });

    assertEquals(1, DEVICE_LOCK.getHoldCount());
  }

  /// Bots share item particle providers and, with them, one scratch render state per provider.
  private static final class SpriteProbe extends BreakingItemParticle.ItemParticleProvider<SimpleParticleType> {
    @Override
    public Particle createParticle(SimpleParticleType options, ClientLevel level, double x, double y, double z,
                                   double xAux, double yAux, double zAux, RandomSource random) {
      throw new UnsupportedOperationException();
    }

    void sprite(ItemStackTemplate item) {
      getSprite(item, null, RandomSource.create());
    }
  }
}
