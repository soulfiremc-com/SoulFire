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
package com.soulfiremc.server;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class SoulFireSchedulerTest {
  @Test
  void delayedTasksRunInDeadlineOrder() throws InterruptedException {
    var scheduler = new SoulFireScheduler(runnable -> runnable);
    var order = new CopyOnWriteArrayList<String>();
    var done = new CountDownLatch(3);
    try {
      scheduler.schedule(() -> { order.add("late"); done.countDown(); }, 150, TimeUnit.MILLISECONDS);
      scheduler.schedule(() -> { order.add("middle"); done.countDown(); }, 80, TimeUnit.MILLISECONDS);
      scheduler.schedule(() -> { order.add("early"); done.countDown(); }, 10, TimeUnit.MILLISECONDS);

      assertTrue(done.await(5, TimeUnit.SECONDS));
      assertEquals(List.of("early", "middle", "late"), order);
    } finally {
      scheduler.shutdown();
    }
  }

  @Test
  void anEarlierTaskDoesNotWaitForAQueuedLaterTask() throws Exception {
    var scheduler = new SoulFireScheduler(runnable -> runnable);
    try {
      scheduler.schedule(() -> {}, 10, TimeUnit.SECONDS);
      var started = System.nanoTime();
      var early = new CompletableFuture<Long>();
      scheduler.schedule(() -> early.complete(System.nanoTime()), 20, TimeUnit.MILLISECONDS);

      var elapsed = early.get(5, TimeUnit.SECONDS) - started;
      assertTrue(elapsed < TimeUnit.SECONDS.toNanos(2), "the early task waited " + elapsed + " ns");
    } finally {
      scheduler.shutdown();
    }
  }

  @Test
  void recurringTasksKeepRunningAfterTheQueueEmpties() throws InterruptedException {
    var scheduler = new SoulFireScheduler(runnable -> runnable);
    var runs = new CountDownLatch(3);
    try {
      scheduler.scheduleWithFixedDelay(runs::countDown, 0, 20, TimeUnit.MILLISECONDS);

      assertTrue(runs.await(5, TimeUnit.SECONDS));
    } finally {
      scheduler.shutdown();
    }
  }

  @Test
  void shutdownFinalizesQueuedTasksWithoutRunningThem() throws InterruptedException {
    var scheduler = new SoulFireScheduler(runnable -> runnable);
    var ran = new CountDownLatch(1);
    var finalized = new CountDownLatch(1);
    scheduler.schedule(SoulFireScheduler.FinalizableRunnable.withFinalizer(ran::countDown, finalized::countDown), 50, TimeUnit.MILLISECONDS);

    scheduler.shutdown();

    assertTrue(finalized.await(1, TimeUnit.SECONDS));
    assertFalse(ran.await(200, TimeUnit.MILLISECONDS));
  }
}
