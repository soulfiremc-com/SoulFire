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

import com.viaversion.viaversion.api.scheduler.Task;
import com.viaversion.viaversion.api.scheduler.TaskStatus;
import lombok.extern.slf4j.Slf4j;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/// Runs repeating tasks that have the same period on one timer.
///
/// ViaVersion gives each tick task its own fixed-rate timer. About ten of them repeat every tick,
/// each at a different moment, so Via's scheduler thread woke about 200 times per second.
/// Via's scheduler has one thread, so the tasks already ran one at a time.
@Slf4j
public final class SharedRepeatingTasks {
  private final ScheduledExecutorService executor;
  private final Map<Long, Group> groups = new HashMap<>();

  public SharedRepeatingTasks(ScheduledExecutorService executor) {
    this.executor = executor;
  }

  /// Runs the task every period, starting one period from now.
  public Task schedule(Runnable runnable, long period, TimeUnit unit) {
    var periodNanos = unit.toNanos(period);
    synchronized (this) {
      var group = groups.computeIfAbsent(periodNanos, Group::new);
      var entry = new Entry(group, runnable);
      group.entries.add(entry);
      if (group.future == null) {
        group.future = executor.scheduleAtFixedRate(group::run, periodNanos, periodNanos, TimeUnit.NANOSECONDS);
      }
      return entry;
    }
  }

  private synchronized void remove(Entry entry) {
    var group = entry.group;
    if (!group.entries.remove(entry) || !group.entries.isEmpty()) {
      return;
    }

    group.future.cancel(false);
    groups.remove(group.periodNanos, group);
  }

  private final class Group {
    private final long periodNanos;
    private final CopyOnWriteArrayList<Entry> entries = new CopyOnWriteArrayList<>();
    private ScheduledFuture<?> future;

    private Group(long periodNanos) {
      this.periodNanos = periodNanos;
    }

    private void run() {
      for (var entry : entries) {
        if (entry.stopped) {
          continue;
        }

        try {
          entry.runnable.run();
        } catch (RuntimeException | Error t) {
          // A fixed-rate timer stops a task that throws. Keep that, but say so.
          log.warn("Stopping a repeating ViaVersion task after it failed", t);
          entry.cancel();
        }
      }
    }
  }

  private final class Entry implements Task {
    private final Group group;
    private final Runnable runnable;
    private volatile boolean stopped;

    private Entry(Group group, Runnable runnable) {
      this.group = group;
      this.runnable = runnable;
    }

    @Override
    public TaskStatus status() {
      return stopped || group.future.isDone() ? TaskStatus.STOPPED : TaskStatus.SCHEDULED;
    }

    @Override
    public void cancel() {
      stopped = true;
      remove(this);
    }
  }
}
