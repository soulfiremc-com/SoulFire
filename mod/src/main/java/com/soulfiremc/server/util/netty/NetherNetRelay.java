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

import com.soulfiremc.server.proxy.SFProxy;
import io.netty.bootstrap.Bootstrap;
import io.netty.channel.Channel;
import io.netty.channel.ChannelFuture;
import io.netty.channel.ChannelFutureListener;
import io.netty.channel.ChannelHandlerContext;
import io.netty.channel.SimpleChannelInboundHandler;
import io.netty.channel.group.ChannelGroup;
import io.netty.channel.socket.DatagramPacket;
import io.netty.channel.socket.nio.NioDatagramChannel;
import io.netty.util.NetUtil;
import net.minecraft.server.network.EventLoopGroupHolder;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

import java.net.InetSocketAddress;
import java.util.stream.Collectors;

/// One loopback socket per ICE candidate keeps the native peer's selected path
/// stable and lets each SOCKS5 association use a single fixed destination.
final class NetherNetRelay extends SimpleChannelInboundHandler<DatagramPacket> {
  private final Channel upstream;
  private InetSocketAddress peer;

  private NetherNetRelay(Channel upstream) {
    this.upstream = upstream;
  }

  static Mono<String> route(String answer, SFProxy proxy, ChannelGroup channels) {
    if (!answer.startsWith("v=0\r\n") && !answer.startsWith("v=0\n")) {
      return Mono.error(new IllegalArgumentException("Invalid NetherNet SDP answer"));
    }
    var lines = answer.lines().toList();
    var count = lines.stream().filter(line -> line.startsWith("a=candidate:")).count();
    if (count == 0 || count > 32) {
      return Mono.error(new IllegalArgumentException("Invalid NetherNet candidate count"));
    }
    return Flux.fromIterable(lines).flatMapSequential(line -> {
      if (!line.startsWith("a=candidate:")) {
        return Mono.just(line);
      }
      var fields = line.split(" +");
      if (fields.length < 8 || !fields[2].equalsIgnoreCase("udp")) {
        return Mono.empty();
      }
      var address = NetUtil.createInetAddressFromIpAddressString(fields[4]);
      if (address == null) {
        return Mono.empty();
      }
      var remote = new InetSocketAddress(address, Integer.parseInt(fields[5]));
      return open(remote, proxy, channels).map(port ->
        String.join(" ", fields[0], fields[1], "UDP", fields[3], "127.0.0.1", port.toString(), "typ host"));
    }).collect(Collectors.joining("\r\n", "", "\r\n")).map(sdp -> {
      if (!sdp.contains("\r\na=candidate:")) {
        throw new IllegalArgumentException("No UDP candidates in NetherNet answer");
      }
      return sdp;
    });
  }

  private static Mono<Integer> open(InetSocketAddress remote, SFProxy proxy, ChannelGroup channels) {
    var bootstrap = new Bootstrap().group(EventLoopGroupHolder.remote(false).eventLoopGroup())
      .channel(NioDatagramChannel.class)
      .handler(new Socks5UdpRelayHandler((InetSocketAddress) proxy.address(), proxy.username(), proxy.password()));
    return track(bootstrap.connect(remote), channels).flatMap(upstream -> {
      var relay = new NetherNetRelay(upstream);
      var local = new Bootstrap().group(upstream.eventLoop()).channel(NioDatagramChannel.class)
        .handler(relay).bind(NetUtil.LOCALHOST4, 0);
      upstream.pipeline().addLast(new SimpleChannelInboundHandler<DatagramPacket>() {
        @Override
        protected void channelRead0(ChannelHandlerContext ctx, DatagramPacket packet) {
          if (relay.peer != null) {
            local.channel().writeAndFlush(new DatagramPacket(packet.content().retain(), relay.peer));
          }
        }
      });
      upstream.closeFuture().addListener(_ -> local.channel().close());
      local.channel().closeFuture().addListener(_ -> upstream.close());
      return track(local, channels).map(channel -> ((InetSocketAddress) channel.localAddress()).getPort());
    });
  }

  private static Mono<Channel> track(ChannelFuture future, ChannelGroup channels) {
    channels.add(future.channel());
    return Mono.create(sink -> future.addListener((ChannelFutureListener) result -> {
      if (result.isSuccess()) {
        sink.success(result.channel());
      } else {
        sink.error(result.cause());
      }
    }));
  }

  @Override
  protected void channelRead0(ChannelHandlerContext ctx, DatagramPacket packet) {
    if (peer == null) {
      peer = packet.sender();
    }
    if (peer.equals(packet.sender())) {
      upstream.writeAndFlush(packet.content().retain());
    }
  }
}
