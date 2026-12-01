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
package com.soulfiremc.mod.util;

import net.minecraft.server.packs.resources.ReloadInstance;
import org.jspecify.annotations.Nullable;

/// A snapshot of how far the initial client resource load has come.
///
/// The reload instance is compared by identity, so a new reload (for example
/// after Minecraft drops broken resource packs and retries) counts as progress.
public record InitialLoadProgress(
  @Nullable ReloadInstance reload,
  float reloadProgress,
  boolean gameLoadFinished,
  boolean blockModelsInitialized) {
  @Override
  public String toString() {
    return "reload progress %.0f%%, game load finished: %s, block models ready: %s"
      .formatted(reloadProgress * 100, gameLoadFinished, blockModelsInitialized);
  }
}
