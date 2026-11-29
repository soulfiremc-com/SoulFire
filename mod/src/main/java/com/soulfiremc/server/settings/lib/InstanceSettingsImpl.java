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
package com.soulfiremc.server.settings.lib;

import com.google.gson.*;
import com.soulfiremc.grpc.generated.InstanceConfig;
import com.soulfiremc.server.account.AuthType;
import com.soulfiremc.server.account.MinecraftAccount;
import com.soulfiremc.server.account.service.AccountData;
import com.soulfiremc.server.proxy.SFProxy;
import com.soulfiremc.server.settings.property.Property;
import com.soulfiremc.server.util.SFHelpers;
import com.soulfiremc.server.util.SocketAddressHelper;
import com.soulfiremc.server.util.structs.GsonInstance;
import lombok.With;
import lombok.extern.slf4j.Slf4j;
import org.checkerframework.checker.nullness.qual.Nullable;

import java.lang.reflect.Type;
import java.net.SocketAddress;
import java.util.*;

@With
@Slf4j
public record InstanceSettingsImpl(Stem stem, Map<UUID, MinecraftAccount> mappedAccounts, ServerSettingsSource serverSettings) implements InstanceSettingsSource {
  public InstanceSettingsImpl(Stem stem, ServerSettingsSource serverSettings) {
    this(stem, stem.accounts().stream().collect(
      LinkedHashMap::new,
      (map, account) -> map.put(account.profileId(), account),
      Map::putAll
    ), serverSettings);
  }

  @Override
  public Optional<JsonElement> get(Property<SettingsSource.Instance> property) {
    return this.stem.get(property);
  }

  @Override
  public Map<UUID, MinecraftAccount> accounts() {
    return this.mappedAccounts;
  }

  @Override
  public List<SFProxy> proxies() {
    return this.stem.proxies();
  }

  @With
  public record Stem(Map<String, Map<String, JsonElement>> settings,
                     List<MinecraftAccount> accounts,
                     List<SFProxy> proxies,
                     Map<String, Map<String, JsonElement>> persistentMetadata) implements SettingsSource.Stem<SettingsSource.Instance> {
    public static final Stem EMPTY = new Stem(Map.of(), List.of(), List.of(), Map.of());
    private static final Gson PROXY_GSON =
      GsonInstance.CONFIG_GSON.newBuilder()
        .registerTypeAdapter(SocketAddress.class, SocketAddressHelper.TYPE_ADAPTER)
        .create();
    private static final Gson PROFILE_GSON =
      GsonInstance.CONFIG_GSON.newBuilder()
        .registerTypeAdapter(MinecraftAccount.class, new MinecraftAccountAdapter())
        .registerTypeAdapter(SFProxy.class, new ProxyDeserializer())
        .registerTypeAdapter(SocketAddress.class, SocketAddressHelper.TYPE_ADAPTER)
        .create();

    public Stem {
      // Remove duplicate accounts
      var newAccounts = new LinkedHashMap<UUID, MinecraftAccount>();
      for (var account : accounts) {
        newAccounts.put(account.profileId(), account);
      }

      accounts = List.copyOf(newAccounts.values());
      // Stored proxies that could not be read are null; drop them so one bad entry cannot break the instance.
      proxies = proxies == null ? List.of() : proxies.stream().filter(Objects::nonNull).toList();
      persistentMetadata = SFHelpers.nullToEmptyMap(persistentMetadata);
    }

    public static Stem deserialize(JsonElement json) {
      return PROFILE_GSON.fromJson(json, Stem.class);
    }

    public static Stem fromProto(InstanceConfig request) {
      return
        new Stem(
          SettingsSource.Stem.settingsFromProto(request.getSettingsList()),
          request.getAccountsList().stream().map(MinecraftAccount::fromProto).toList(),
          request.getProxiesList().stream().map(SFProxy::fromProto).toList(),
          SettingsSource.Stem.settingsFromProto(request.getPersistentMetadataList())
        );
    }

    public JsonObject serializeToTree() {
      return PROFILE_GSON.toJsonTree(this).getAsJsonObject();
    }

    public InstanceConfig toProto() {
      return InstanceConfig.newBuilder()
        .addAllSettings(this.settingsToProto())
        .addAllAccounts(this.accounts.stream().map(MinecraftAccount::toProto).toList())
        .addAllProxies(this.proxies.stream().map(SFProxy::toProto).toList())
        .addAllPersistentMetadata(SettingsSource.Stem.mapToSettingsNamespaceProto(this.persistentMetadata))
        .build();
    }

    /// Reads a stored proxy, or returns null when it is invalid, for example when its type
    /// is missing or unknown. Gson would otherwise leave the enum field null.
    private static class ProxyDeserializer implements JsonDeserializer<SFProxy> {
      @Override
      public @Nullable SFProxy deserialize(JsonElement json, Type typeOfT, JsonDeserializationContext context) {
        try {
          return PROXY_GSON.fromJson(json, SFProxy.class);
        } catch (RuntimeException e) {
          log.warn("Ignoring invalid stored proxy: {}", e.getMessage());
          return null;
        }
      }
    }

    private static class MinecraftAccountAdapter
      implements JsonDeserializer<MinecraftAccount>, JsonSerializer<MinecraftAccount> {
      @Override
      public MinecraftAccount deserialize(
        JsonElement json, Type typeOfT, JsonDeserializationContext context)
        throws JsonParseException {
        var authType =
          context.<AuthType>deserialize(json.getAsJsonObject().get("authType"), AuthType.class);

        return createGson(authType).fromJson(json, MinecraftAccount.class);
      }

      @Override
      public JsonElement serialize(
        MinecraftAccount src, Type typeOfSrc, JsonSerializationContext context) {
        return createGson(src.authType()).toJsonTree(src, MinecraftAccount.class);
      }

      private Gson createGson(AuthType authType) {
        return GsonInstance.CONFIG_GSON.newBuilder()
          .registerTypeAdapter(AccountData.class, new AccountDataAdapter(authType))
          .create();
      }

      private record AccountDataAdapter(AuthType authType)
        implements JsonDeserializer<AccountData>, JsonSerializer<AccountData> {
        @Override
        public AccountData deserialize(
          JsonElement json, Type typeOfT, JsonDeserializationContext context)
          throws JsonParseException {
          return PROFILE_GSON.fromJson(json, authType.accountDataClass());
        }

        @Override
        public JsonElement serialize(
          AccountData src, Type typeOfSrc, JsonSerializationContext context) {
          return PROFILE_GSON.toJsonTree(src, authType.accountDataClass());
        }
      }
    }
  }
}
