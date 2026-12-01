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
package com.soulfiremc.server.util;

import com.viaversion.viaversion.api.scheduler.TaskStatus;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class SharedRepeatingTasksTest {
  private final ScheduledThreadPoolExecutor executor = (ScheduledThreadPoolExecutor) Executors.newScheduledThreadPool(1);
  private final SharedRepeatingTasks tasks = new SharedRepeatingTasks(executor);

  @AfterEach
  void shutdown() {
    executor.shutdownNow();
  }

  @Test
  void tasksWithTheSamePeriodShareOneTimer() throws InterruptedException {
    var first = new CountDownLatch(3);
    var second = new CountDownLatch(3);

    tasks.schedule(first::countDown, 10, TimeUnit.MILLISECONDS);
    tasks.schedule(second::countDown, 10, TimeUnit.MILLISECONDS);
    tasks.schedule(() -> {}, 1, TimeUnit.SECONDS);

    assertEquals(2, executor.getQueue().size());
    assertTrue(first.await(5, TimeUnit.SECONDS));
    assertTrue(second.await(5, TimeUnit.SECONDS));
  }

  @Test
  void cancellingTheLastTaskStopsTheTimer() throws InterruptedException {
    var runs = new AtomicInteger();
    var first = tasks.schedule(runs::incrementAndGet, 10, TimeUnit.MILLISECONDS);
    var second = tasks.schedule(() -> {}, 10, TimeUnit.MILLISECONDS);

    first.cancel();
    assertEquals(TaskStatus.STOPPED, first.status());
    assertEquals(TaskStatus.SCHEDULED, second.status());
    second.cancel();
    executor.purge();

    assertEquals(0, executor.getQueue().size());
    var runsAfterCancel = runs.get();
    Thread.sleep(50);
    assertEquals(runsAfterCancel, runs.get());
  }

  @Test
  void aFailingTaskStopsWithoutStoppingTheOthers() throws InterruptedException {
    var failures = new AtomicInteger();
    var healthy = new CountDownLatch(3);
    var failing = tasks.schedule(() -> {
      failures.incrementAndGet();
      throw new IllegalStateException("broken task");
    }, 10, TimeUnit.MILLISECONDS);
    tasks.schedule(healthy::countDown, 10, TimeUnit.MILLISECONDS);

    assertTrue(healthy.await(5, TimeUnit.SECONDS));
    assertEquals(1, failures.get());
    assertEquals(TaskStatus.STOPPED, failing.status());
  }
}
