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
package com.soulfiremc.shared;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;

final class Base64HelpersTest {
  @Test
  void noArgumentsStayEmpty() {
    assertArrayEquals(new String[0], Base64Helpers.splitBase64(Base64Helpers.joinBase64(new String[0])));
  }

  @Test
  void preservesExplicitEmptyOptionValues() {
    var args = new String[]{"--name", "a,b", "--value", ""};
    assertArrayEquals(args, Base64Helpers.splitBase64(Base64Helpers.joinBase64(args)));
  }
}
