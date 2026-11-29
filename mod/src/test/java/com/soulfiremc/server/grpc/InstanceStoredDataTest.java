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
package com.soulfiremc.server.grpc;

import com.google.gson.JsonParser;
import com.soulfiremc.grpc.generated.InstanceAddProxyRequest;
import com.soulfiremc.grpc.generated.InstanceAuditLogRequest;
import com.soulfiremc.grpc.generated.InstanceAuditLogResponse;
import com.soulfiremc.grpc.generated.ProxyProto;
import com.soulfiremc.server.SoulFireServer;
import com.soulfiremc.server.database.generated.Tables;
import com.soulfiremc.server.proxy.ProxyType;
import com.soulfiremc.server.proxy.SFProxy;
import com.soulfiremc.server.settings.lib.InstanceSettingsImpl;
import com.soulfiremc.server.user.SoulFireUser;
import com.soulfiremc.server.util.structs.GsonInstance;
import io.grpc.Context;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.stub.StreamObserver;
import org.flywaydb.core.Flyway;
import org.jooq.SQLDialect;
import org.jooq.impl.DSL;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.sqlite.SQLiteDataSource;

import java.net.InetSocketAddress;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/// Stored instance data written by other server versions must not break reads.
final class InstanceStoredDataTest {
  private final SoulFireServer server = mock();
  private final InstanceServiceImpl service = new InstanceServiceImpl(server);
  private final Context context = Context.current().withValue(ServerRPCConstants.USER_CONTEXT_KEY, mock(SoulFireUser.class));
  private final String ownerId = UUID.randomUUID().toString();
  private final String instanceId = UUID.randomUUID().toString();

  @BeforeEach
  void setUp(@TempDir Path directory) {
    var dataSource = new SQLiteDataSource();
    dataSource.setUrl("jdbc:sqlite:" + directory.resolve("instances.sqlite"));
    Flyway.configure().dataSource(dataSource).locations("classpath:db/migration").load().migrate();
    when(server.dsl()).thenReturn(DSL.using(dataSource, SQLDialect.SQLITE));
    server.dsl().execute("INSERT INTO users (id, username, email, role, min_issued_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)",
      ownerId, "owner", "owner@example.com", "ADMIN");
    server.dsl().insertInto(Tables.INSTANCES)
      .set(Tables.INSTANCES.ID, instanceId)
      .set(Tables.INSTANCES.FRIENDLY_NAME, "farm")
      .set(Tables.INSTANCES.OWNER_ID, ownerId)
      .set(Tables.INSTANCES.ICON, "pickaxe")
      .set(Tables.INSTANCES.SETTINGS, GsonInstance.CONFIG_GSON.toJson(InstanceSettingsImpl.Stem.EMPTY.serializeToTree()))
      .execute();
  }

  @Test
  void auditLogSkipsEntriesOfRemovedTypes() {
    insertAuditLog("AUTOMATION_RESET_MEMORY", null);
    insertAuditLog("EXECUTE_COMMAND", "help");

    var responses = new ArrayList<InstanceAuditLogResponse>();
    var request = InstanceAuditLogRequest.newBuilder().setId(instanceId).build();
    context.run(() -> service.getAuditLog(request, collecting(responses)));

    assertEquals(1, responses.size());
    var entries = responses.getFirst().getEntryList();
    assertEquals(1, entries.size());
    assertEquals(InstanceAuditLogResponse.AuditLogEntryType.EXECUTE_COMMAND, entries.getFirst().getType());
    assertEquals("help", entries.getFirst().getData());
  }

  @Test
  void storedProxiesWithoutAValidTypeAreIgnored() {
    var stem = InstanceSettingsImpl.Stem.deserialize(JsonParser.parseString("""
      {
        "settings": {},
        "accounts": [],
        "proxies": [
          {"address": "inet://127.0.0.1:1080"},
          {"type": "SOCKS6", "address": "inet://127.0.0.1:1081"},
          {"type": null, "address": "inet://127.0.0.1:1082"},
          {"type": "SOCKS5", "address": "inet://127.0.0.1:1083", "username": "user", "password": "pass"}
        ],
        "persistentMetadata": {}
      }
      """));

    var expected = new SFProxy(ProxyType.SOCKS5, new InetSocketAddress("127.0.0.1", 1083), "user", "pass");
    assertEquals(List.of(expected), stem.proxies());
    assertEquals(List.of(expected.toProto()), stem.toProto().getProxiesList());
  }

  @Test
  void proxyWithoutTypeIsRejected() {
    assertThrows(IllegalArgumentException.class,
      () -> new SFProxy(null, new InetSocketAddress("127.0.0.1", 1080), null, null));
  }

  @Test
  void addingAProxyWithAnUnknownTypeIsInvalid() {
    var request = InstanceAddProxyRequest.newBuilder()
      .setId(instanceId)
      .setProxy(ProxyProto.newBuilder().setTypeValue(99).setAddress("inet://127.0.0.1:1080"))
      .build();

    var error = assertThrows(StatusRuntimeException.class,
      () -> context.run(() -> service.addInstanceProxy(request, mock())));

    assertEquals(Status.Code.INVALID_ARGUMENT, error.getStatus().getCode());
  }

  private void insertAuditLog(String type, String data) {
    server.dsl().insertInto(Tables.INSTANCE_AUDIT_LOGS)
      .set(Tables.INSTANCE_AUDIT_LOGS.ID, UUID.randomUUID().toString())
      .set(Tables.INSTANCE_AUDIT_LOGS.TYPE, type)
      .set(Tables.INSTANCE_AUDIT_LOGS.DATA, data)
      .set(Tables.INSTANCE_AUDIT_LOGS.INSTANCE_ID, instanceId)
      .set(Tables.INSTANCE_AUDIT_LOGS.USER_ID, ownerId)
      .execute();
  }

  private static <T> StreamObserver<T> collecting(List<T> values) {
    return new StreamObserver<>() {
      @Override
      public void onNext(T value) {
        values.add(value);
      }

      @Override
      public void onError(Throwable error) {
        throw new AssertionError(error);
      }

      @Override
      public void onCompleted() {
      }
    };
  }
}
