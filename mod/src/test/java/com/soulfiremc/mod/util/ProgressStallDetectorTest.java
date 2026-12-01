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
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;

final class ProgressStallDetectorTest {
  private static final Duration TIMEOUT = Duration.ofMinutes(5);

  private final AtomicLong clock = new AtomicLong();

  private void advance(Duration duration) {
    clock.addAndGet(duration.toNanos());
  }

  @Test
  void slowSteadyProgressNeverStalls() {
    var detector = new ProgressStallDetector<>(TIMEOUT, clock::get, 0F);

    // Thirty minutes in total, far longer than the stall timeout, but progress moves every four minutes.
    for (var step = 1; step <= 8; step++) {
      advance(Duration.ofMinutes(4));
      assertFalse(detector.observe(step / 8F));
    }
  }

  @Test
  void unchangedProgressStallsAfterTimeout() {
    var detector = new ProgressStallDetector<>(TIMEOUT, clock::get, 0.5F);

    advance(TIMEOUT.minusNanos(1));
    assertFalse(detector.observe(0.5F));

    advance(Duration.ofNanos(1));
    assertTrue(detector.observe(0.5F));
  }

  @Test
  void progressChangeRestartsStallTimer() {
    var detector = new ProgressStallDetector<>(TIMEOUT, clock::get, 0.1F);

    advance(Duration.ofMinutes(4));
    assertFalse(detector.observe(0.2F));

    advance(Duration.ofMinutes(4));
    assertFalse(detector.observe(0.2F));

    advance(Duration.ofMinutes(1));
    assertTrue(detector.observe(0.2F));
  }

  @Test
  void retriedReloadCountsAsProgress() {
    var failedReload = mock(ReloadInstance.class);
    var retriedReload = mock(ReloadInstance.class);
    var detector = new ProgressStallDetector<>(
      TIMEOUT, clock::get, new InitialLoadProgress(failedReload, 0.5F, false, false));

    advance(Duration.ofMinutes(4));
    assertFalse(detector.observe(new InitialLoadProgress(retriedReload, 0.5F, false, false)));

    advance(Duration.ofMinutes(4));
    assertFalse(detector.observe(new InitialLoadProgress(retriedReload, 0.5F, false, false)));
  }

  @Test
  void finishingReloadCountsAsProgress() {
    var reload = mock(ReloadInstance.class);
    var detector = new ProgressStallDetector<>(
      TIMEOUT, clock::get, new InitialLoadProgress(reload, 1F, false, false));

    advance(Duration.ofMinutes(4));
    assertFalse(detector.observe(new InitialLoadProgress(null, 0F, true, false)));

    advance(Duration.ofMinutes(5));
    assertTrue(detector.observe(new InitialLoadProgress(null, 0F, true, false)));
  }
}
