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

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.LongConsumer;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class HeadlessFrameLimiterTest {
  private static final long TICK = millis(50);

  private static long millis(long millis) {
    return TimeUnit.MILLISECONDS.toNanos(millis);
  }

  private static LongConsumer advancingPark(AtomicLong now, List<Long> waits) {
    return nanos -> {
      waits.add(nanos);
      now.addAndGet(nanos);
    };
  }

  @Test
  void idleFramesWaitForTheNextGameTickInsteadOfTheFrameRateLimit() {
    var now = new AtomicLong();
    var waits = new ArrayList<Long>();
    var limiter = new HeadlessFrameLimiter(now::get, advancingPark(now, waits));

    limiter.awaitNextFrame(120, TICK, () -> false);

    assertEquals(millis(50), now.get());
  }

  @Test
  void pendingWorkStartsTheFrameAsSoonAsTheFrameRateLimitAllows() {
    var now = new AtomicLong();
    var waits = new ArrayList<Long>();
    var limiter = new HeadlessFrameLimiter(now::get, advancingPark(now, waits));

    limiter.awaitNextFrame(100, TICK, () -> true);

    assertEquals(List.of(millis(10)), waits);
    assertEquals(millis(10), now.get());
  }

  @Test
  void workQueuedDuringAnIdleWaitWakesTheFrameEarly() {
    var now = new AtomicLong();
    var waits = new ArrayList<Long>();
    var workPending = new AtomicBoolean();
    var limiter = new HeadlessFrameLimiter(now::get, nanos -> {
      waits.add(nanos);
      if (now.get() < millis(10)) {
        now.addAndGet(nanos);
      } else {
        // Scheduling a task unparks the game thread before the tick is due.
        now.addAndGet(millis(5));
        workPending.set(true);
      }
    });

    limiter.awaitNextFrame(100, TICK, workPending::get);

    assertEquals(List.of(millis(10), millis(40)), waits);
    assertEquals(millis(15), now.get());
  }

  @Test
  void aLowFrameRateLimitDelaysTicksAndWork() {
    var now = new AtomicLong();
    var waits = new ArrayList<Long>();
    var limiter = new HeadlessFrameLimiter(now::get, advancingPark(now, waits));

    limiter.awaitNextFrame(10, TICK, () -> true);

    assertEquals(millis(100), now.get());
  }

  @Test
  void frameWorkCountsTowardsTheNextTick() {
    var now = new AtomicLong();
    var waits = new ArrayList<Long>();
    var limiter = new HeadlessFrameLimiter(now::get, advancingPark(now, waits));
    now.addAndGet(millis(6));

    limiter.awaitNextFrame(120, TICK, () -> false);

    assertEquals(millis(50), now.get());
  }

  @Test
  void anotherBotCannotResetTheFrameBudget() {
    var now = new AtomicLong();
    var waits = new ArrayList<Long>();
    var park = advancingPark(now, waits);
    var first = new HeadlessFrameLimiter(now::get, park);
    var second = new HeadlessFrameLimiter(now::get, park);
    now.addAndGet(millis(6));

    first.awaitNextFrame(100, TICK, () -> true);
    second.awaitNextFrame(100, TICK, () -> true);

    assertEquals(List.of(millis(4)), waits);
    assertEquals(millis(10), now.get());
  }

  @Test
  void overBudgetFramesDoNotAccumulateSleepDebt() {
    var now = new AtomicLong();
    var waits = new ArrayList<Long>();
    var limiter = new HeadlessFrameLimiter(now::get, advancingPark(now, waits));
    now.addAndGet(millis(70));
    limiter.awaitNextFrame(100, TICK, () -> false);
    now.addAndGet(millis(5));

    limiter.awaitNextFrame(100, TICK, () -> false);

    assertEquals(List.of(millis(5), millis(40)), waits);
    assertEquals(millis(120), now.get());
  }

  @Test
  void interruptionEndsTheWaitWithoutClearingTheInterruptFlag() {
    var now = new AtomicLong();
    var waits = new ArrayList<Long>();
    var limiter = new HeadlessFrameLimiter(now::get, nanos -> {
      waits.add(nanos);
      Thread.currentThread().interrupt();
    });
    try {
      limiter.awaitNextFrame(100, TICK, () -> false);

      assertTrue(Thread.currentThread().isInterrupted());
      assertEquals(List.of(millis(10)), waits);
    } finally {
      Thread.interrupted();
    }
  }
}
