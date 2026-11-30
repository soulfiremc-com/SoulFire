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
package com.soulfiremc.server.bot;

import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.LockSupport;
import java.util.function.BooleanSupplier;
import java.util.function.LongConsumer;
import java.util.function.LongSupplier;

/// Paces one bot's frames without the display limiter's shared state or busy spinning.
///
/// A headless frame draws nothing, so an idle bot only needs a frame when its next game tick is due.
/// Queued work, such as an API call or a POV capture, starts the frame early.
/// The frame rate limit still sets the shortest time between two frames.
public final class HeadlessFrameLimiter {
  private final LongSupplier nanoTime;
  private final LongConsumer parkNanos;
  private long lastFrameTime;

  public HeadlessFrameLimiter() {
    this(System::nanoTime, LockSupport::parkNanos);
  }

  HeadlessFrameLimiter(LongSupplier nanoTime, LongConsumer parkNanos) {
    this.nanoTime = nanoTime;
    this.parkNanos = parkNanos;
    this.lastFrameTime = nanoTime.getAsLong();
  }

  /// Waits until the next frame should start.
  ///
  /// @param framerateLimit the highest frame rate
  /// @param nextTickNanos the time from the start of the last frame until the next game tick is due
  /// @param workPending whether queued work needs a frame before the next game tick
  public void awaitNextFrame(int framerateLimit, long nextTickNanos, BooleanSupplier workPending) {
    var earliest = lastFrameTime + TimeUnit.SECONDS.toNanos(1) / framerateLimit;
    var idleDeadline = Math.max(earliest, lastFrameTime + nextTickNanos);
    while (!Thread.currentThread().isInterrupted()) {
      var now = nanoTime.getAsLong();
      if (now - idleDeadline >= 0) {
        break;
      }

      if (now - earliest < 0) {
        parkNanos.accept(earliest - now);
      } else if (workPending.getAsBoolean()) {
        break;
      } else {
        // Scheduling work on the game thread unparks it.
        parkNanos.accept(idleDeadline - now);
      }
    }
    lastFrameTime = nanoTime.getAsLong();
  }
}
