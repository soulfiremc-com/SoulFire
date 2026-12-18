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
package com.soulfiremc.server.util.netty;

import com.soulfiremc.mod.mixin.soulfire.NetherNetClientChannelAccessor;
import com.soulfiremc.server.proxy.ProxyType;
import com.soulfiremc.server.proxy.SFProxy;
import com.soulfiremc.server.util.ReactorHttpHelper;
import io.netty.channel.group.DefaultChannelGroup;
import io.netty.handler.codec.http.HttpHeaderNames;
import io.netty.handler.ssl.NotSslRecordException;
import io.netty.util.NetUtil;
import net.raphimc.viabedrock.netty.nethernet.BedrockHttpSignaling;
import org.cloudburstmc.netty.channel.nethernet.NetherNetClientChannel;
import org.cloudburstmc.netty.channel.nethernet.NetherNetConstants;
import org.cloudburstmc.netty.channel.nethernet.config.NetherChannelOption;
import org.cloudburstmc.netty.channel.nethernet.signaling.IceServerInfo;
import org.cloudburstmc.netty.channel.nethernet.signaling.NetherNetClientSignaling;
import reactor.core.publisher.Mono;
import reactor.netty.http.client.HttpClient;
import reactor.netty.http.client.HttpClientResponse;

import java.net.InetSocketAddress;
import java.net.SocketAddress;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.stream.Collectors;

/// NetherNet performs signaling outside the Minecraft pipeline. Bind the native peer
/// to loopback and give it only local SOCKS5 forwarders as remote ICE candidates.
final class NetherNetProxy implements NetherNetClientSignaling {
  private static final Duration TIMEOUT = Duration.ofSeconds(10);
  private final SFProxy proxy;
  private final String networkId;
  private final HttpClient http;
  private final DefaultChannelGroup channels;
  private volatile boolean closed;
  private volatile String joinUrl;
  private volatile String connectionId;
  private volatile SignalHandler handler;
  private volatile FailureHandler failure;
  private CompletableFuture<?> pending;

  static void install(NetherNetClientChannel client, SFProxy proxy) {
    if (proxy.type() != ProxyType.SOCKS5) {
      throw new IllegalArgumentException("NetherNet requires a SOCKS5 proxy with UDP support");
    }
    var access = (NetherNetClientChannelAccessor) client;
    if (!(access.soulfire$getSignaling() instanceof BedrockHttpSignaling original)) {
      throw new IllegalArgumentException("SOCKS5 requires a nethernet:// server address");
    }
    var option = NetherChannelOption.NETHER_PEER_CONNECTION_CONFIG;
    var config = client.config().getOption(option);
    client.config().setOption(option, config.withBindAddress(NetUtil.LOCALHOST4).withIceServers(List.of()));
    var signaling = new NetherNetProxy(client, proxy, original.getLocalNetworkId());
    access.soulfire$setSignaling(signaling);
    original.close();
    client.closeFuture().addListener(_ -> signaling.close());
  }

  private NetherNetProxy(NetherNetClientChannel client, SFProxy proxy, String networkId) {
    this.proxy = proxy;
    this.networkId = networkId;
    channels = new DefaultChannelGroup(client.eventLoop(), true);
    http = ReactorHttpHelper.createProxiedClient(proxy).responseTimeout(TIMEOUT);
  }

  @Override
  public synchronized CompletableFuture<List<IceServerInfo>> connect(SocketAddress remote) {
    if (closed || !(remote instanceof InetSocketAddress address)) {
      return CompletableFuture.failedFuture(new IllegalStateException("Expected a NetherNet HTTP endpoint"));
    }
    var endpoint = NetUtil.toSocketAddressString(address.getHostString(), address.getPort()) + "/v1/join";
    var result = probe("https://" + endpoint)
      .onErrorResume(NetherNetProxy::isPlaintext, _ -> probe("http://" + endpoint))
      .map(url -> {
        joinUrl = url;
        return List.<IceServerInfo>of();
      }).toFuture();
    pending = result;
    return result;
  }

  private static boolean isPlaintext(Throwable error) {
    for (var cause = error; cause != null; cause = cause.getCause()) {
      if (cause instanceof NotSslRecordException) {
        return true;
      }
    }
    return false;
  }

  private Mono<String> probe(String url) {
    return http.get().uri(url).responseSingle((response, body) ->
      checkStatus(response).thenReturn(url)).timeout(TIMEOUT);
  }

  private static Mono<Void> checkStatus(HttpClientResponse response) {
    return response.status().code() / 100 == 2 ? Mono.empty()
      : Mono.error(new IllegalStateException("NetherNet signaling returned " + response.status()));
  }

  @Override
  public synchronized void sendDescription(String target, String offer) {
    if (closed) {
      return;
    }
    var id = connectionId;
    // A server cannot dial our loopback address. Let ICE learn the proxy's
    // external address from the relayed connectivity checks.
    var description = offer.lines()
      .filter(line -> !line.startsWith("a=candidate:") && !line.equals("a=end-of-candidates"))
      .collect(Collectors.joining("\r\n", "", "\r\n"));
    var result = http.headers(headers -> {
      headers.set(HttpHeaderNames.CONTENT_TYPE, "application/sdp");
      headers.set(HttpHeaderNames.ACCEPT, "application/sdp");
    }).post().uri(joinUrl + "/" + networkId)
      .send((_, out) -> out.sendString(Mono.just(description)))
      .responseSingle((response, body) -> checkStatus(response).then(body.asString()))
      .switchIfEmpty(Mono.error(new IllegalStateException("Missing NetherNet answer")))
      .flatMap(answer -> NetherNetRelay.route(answer, proxy, channels))
      .timeout(TIMEOUT).toFuture();
    pending = result;
    result.whenComplete((answer, error) -> {
      var listener = handler;
      if (closed || listener == null || !id.equals(connectionId)) {
        return;
      }
      if (error != null) {
        failure.onFailure("NetherNet proxy failed: " + error.getMessage());
      } else {
        listener.onSignal(NetherNetConstants.buildSignalConnectResponse(id, answer));
      }
    });
  }

  @Override
  public boolean usesTrickleIce() {
    return false;
  }

  @Override
  public void setSignalHandler(String id, SignalHandler listener) {
    connectionId = id;
    handler = listener;
  }

  @Override
  public void removeSignalHandler(String id) {
    if (id.equals(connectionId)) {
      handler = null;
    }
  }

  @Override
  public void setFailureHandler(FailureHandler listener) {
    failure = listener;
  }

  @Override
  public String getLocalNetworkId() {
    return networkId;
  }

  @Override
  public boolean isActive() {
    return !closed;
  }

  @Override
  public synchronized void close() {
    closed = true;
    if (pending != null) {
      pending.cancel(false);
    }
    channels.close();
  }
}
