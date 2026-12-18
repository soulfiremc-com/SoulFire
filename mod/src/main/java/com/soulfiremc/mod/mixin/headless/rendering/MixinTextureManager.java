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
package com.soulfiremc.mod.mixin.headless.rendering;

import com.llamalad7.mixinextras.injector.wrapmethod.WrapMethod;
import com.llamalad7.mixinextras.injector.wrapoperation.Operation;
import com.soulfiremc.mod.access.ITextureManager;
import net.minecraft.client.renderer.texture.TextureHandle;
import net.minecraft.client.renderer.texture.TextureManager;
import net.minecraft.resources.Identifier;
import org.jspecify.annotations.Nullable;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.Unique;

import java.util.Map;

@Mixin(TextureManager.class)
public class MixinTextureManager implements ITextureManager {
  @Shadow
  @Final
  private Map<Identifier, ?> byPath;

  @Unique
  private @Nullable TextureManager soulfire$sharedTextureManager;

  @Override
  public void soulfire$initializeBotCopy(TextureManager sharedTextureManager) {
    soulfire$sharedTextureManager = sharedTextureManager;
  }

  @WrapMethod(method = "getTexture")
  private TextureHandle resolveSharedTexture(Identifier location, Operation<TextureHandle> original) {
    // Keep shared entries out of the bot registry so closing a bot only releases its own textures.
    if (soulfire$sharedTextureManager != null && !byPath.containsKey(location)
      && soulfire$sharedTextureManager.byPath.containsKey(location)) {
      return soulfire$sharedTextureManager.getTexture(location);
    }
    return original.call(location);
  }
}
