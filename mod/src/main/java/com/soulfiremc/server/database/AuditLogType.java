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
package com.soulfiremc.server.database;

import java.util.Arrays;
import java.util.Optional;

/// Audit log types stored by name in `instance_audit_logs.type`.
/// Removed types stay in old rows, so read stored names with [#fromStoredName(String)].
public enum AuditLogType {
  EXECUTE_COMMAND,
  BOT_DESIRED_STATE_CHANGE,
  BOT_RESTART,
  PLUGIN_RPC;

  /// Returns the type for a stored name, or empty when the name belongs to a removed
  /// type (such as the old `AUTOMATION_*` types) or to a newer server version.
  public static Optional<AuditLogType> fromStoredName(String name) {
    return Arrays.stream(values())
      .filter(type -> type.name().equals(name))
      .findFirst();
  }
}
