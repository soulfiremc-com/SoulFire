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

import java.time.Duration;
import java.util.Objects;
import java.util.function.LongSupplier;

/// Detects when a progress value stops changing for longer than a set time.
///
/// Each call to [#observe] passes the current progress. The stall timer
/// restarts every time the value differs from the previous one, so slow but
/// steady work never counts as a stall.
public final class ProgressStallDetector<T> {
  private final long stallTimeoutNanos;
  private final LongSupplier nanoTime;
  private T lastProgress;
  private long lastChangeNanos;

  public ProgressStallDetector(Duration stallTimeout, LongSupplier nanoTime, T initialProgress) {
    this.stallTimeoutNanos = stallTimeout.toNanos();
    this.nanoTime = nanoTime;
    this.lastProgress = initialProgress;
    this.lastChangeNanos = nanoTime.getAsLong();
  }

  /// Records the current progress and returns true when it has not changed for the stall timeout.
  public boolean observe(T progress) {
    var now = nanoTime.getAsLong();
    if (!Objects.equals(progress, lastProgress)) {
      lastProgress = progress;
      lastChangeNanos = now;
      return false;
    }

    return now - lastChangeNanos >= stallTimeoutNanos;
  }
}
