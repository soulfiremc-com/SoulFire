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

import com.soulfiremc.server.proxy.ProxyType;
import com.soulfiremc.server.proxy.SFProxy;
import io.netty.buffer.ByteBuf;
import io.netty.buffer.Unpooled;
import io.netty.channel.ChannelHandlerContext;
import io.netty.channel.MultiThreadIoEventLoopGroup;
import io.netty.channel.SimpleChannelInboundHandler;
import io.netty.channel.nio.NioIoHandler;
import io.netty.util.NetUtil;
import net.raphimc.viabedrock.netty.nethernet.BedrockHttpSignaling;
import org.cloudburstmc.netty.channel.nethernet.NetherNetClientChannel;
import org.cloudburstmc.netty.channel.nethernet.NetherNetPacket;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import tel.schich.libdatachannel.DataChannelCallback;
import tel.schich.libdatachannel.GatheringState;
import tel.schich.libdatachannel.LibDataChannel;
import tel.schich.libdatachannel.PeerConnection;
import tel.schich.libdatachannel.PeerConnectionConfiguration;
import tel.schich.libdatachannel.SessionDescriptionType;

import java.io.BufferedReader;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

@Timeout(25)
final class NetherNetProxyIT {
  @Test
  void exchangesReliableDataThroughSocks5() throws Exception {
    LibDataChannel.initialize();
    var group = new MultiThreadIoEventLoopGroup(1, NioIoHandler.newFactory());
    var client = new NetherNetClientChannel(new BedrockHttpSignaling());
    try (var listener = new ServerSocket(0, 4, NetUtil.LOCALHOST4);
         var relay = new DatagramSocket(new InetSocketAddress(NetUtil.LOCALHOST4, 0));
         var server = PeerConnection.createPeer(PeerConnectionConfiguration.DEFAULT.withBindAddress(NetUtil.LOCALHOST4))) {
      listener.setSoTimeout(6000);
      var answer = new CompletableFuture<String>();
      server.onGatheringStateChange.register((peer, state) -> {
        if (state == GatheringState.RTC_GATHERING_COMPLETE) {
          answer.complete(peer.localDescription());
        }
      });
      server.onDataChannel.register((_, channel) -> channel.onMessage.register(
        DataChannelCallback.Message.handleBinary((source, data) -> source.sendMessage(data))));
      var received = new CompletableFuture<byte[]>();
      client.pipeline().addLast(new SimpleChannelInboundHandler<ByteBuf>() {
        @Override
        protected void channelRead0(ChannelHandlerContext ctx, ByteBuf message) {
          var bytes = new byte[message.readableBytes()];
          message.readBytes(bytes);
          received.complete(bytes);
        }
      });
      group.register(client).sync();
      NettyHelper.addProxy(new SFProxy(ProxyType.SOCKS5, listener.getLocalSocketAddress(), null, null), client, true);
      var connection = client.connect(new InetSocketAddress("192.0.2.1", 19132));
      try (var tls = accept(listener, 1, 0)) {
        assertEquals(22, tls.getInputStream().read());
        respond(tls, "");
      }
      try (var probe = accept(listener, 1, 0)) {
        assertEquals("GET /v1/join ", new String(probe.getInputStream().readNBytes(13), StandardCharsets.US_ASCII));
        respond(probe, "{}");
      }
      try (var join = accept(listener, 1, 0)) {
        var input = new BufferedReader(new InputStreamReader(join.getInputStream(), StandardCharsets.US_ASCII));
        assertTrue(input.readLine().startsWith("POST /v1/join/"));
        var length = 0;
        for (var line = input.readLine(); !line.isEmpty(); line = input.readLine()) {
          if (line.toLowerCase(Locale.ROOT).startsWith("content-length:")) {
            length = Integer.parseInt(line.substring(15).trim());
          }
        }
        var offer = new char[length];
        for (var offset = 0; offset < length;) {
          var read = input.read(offer, offset, length - offset);
          assertTrue(read > 0);
          offset += read;
        }
        var description = new String(offer);
        assertFalse(description.contains("a=candidate:"));
        server.setRemoteDescription(description, SessionDescriptionType.OFFER);
        respond(join, answer.get(4, TimeUnit.SECONDS));
      }
      try (var control = accept(listener, 3, relay.getLocalPort())) {
        var forwarded = new CompletableFuture<Integer>();
        var pump = Thread.startVirtualThread(() -> forward(relay, forwarded));
        assertTrue(forwarded.get(4, TimeUnit.SECONDS) > 0);
        assertTrue(connection.await(6, TimeUnit.SECONDS));
        assertTrue(connection.isSuccess(), () -> String.valueOf(connection.cause()));
        var request = new byte[]{7, 13, 29, 41};
        client.writeAndFlush(new NetherNetPacket(Unpooled.wrappedBuffer(request), true)).sync();
        assertArrayEquals(request, received.get(4, TimeUnit.SECONDS));
        client.close().sync();
        assertEquals(-1, control.getInputStream().read());
        pump.interrupt();
      }
    } finally {
      client.close().sync();
      group.shutdownGracefully(0, 1, TimeUnit.SECONDS).sync();
    }
  }

  private static Socket accept(ServerSocket listener, int command, int port) throws IOException {
    var socket = listener.accept();
    socket.setSoTimeout(5000);
    var input = new DataInputStream(socket.getInputStream());
    assertEquals(5, input.readUnsignedByte());
    input.skipNBytes(input.readUnsignedByte());
    socket.getOutputStream().write(new byte[]{5, 0});
    assertArrayEquals(new byte[]{5, (byte) command, 0}, input.readNBytes(3));
    var type = input.readUnsignedByte();
    input.skipNBytes(type == 3 ? input.readUnsignedByte() : 4);
    assertEquals(command == 3 ? 0 : 19132, input.readUnsignedShort());
    socket.getOutputStream().write(new byte[]{5, 0, 0, 1, 127, 0, 0, 1, (byte) (port >> 8), (byte) port});
    return socket;
  }

  private static void respond(Socket socket, String body) throws IOException {
    var response = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: " + body.length() + "\r\n\r\n" + body;
    socket.getOutputStream().write(response.getBytes(StandardCharsets.US_ASCII));
  }

  private static void forward(DatagramSocket socket, CompletableFuture<Integer> forwarded) {
    var buffer = new byte[65536];
    var header = new byte[10];
    InetSocketAddress client = null;
    try {
      while (!socket.isClosed()) {
        var packet = new DatagramPacket(buffer, 10, buffer.length - 10);
        socket.receive(packet);
        if (client == null) {
          client = (InetSocketAddress) packet.getSocketAddress();
        }
        if (packet.getSocketAddress().equals(client)) {
          System.arraycopy(buffer, 10, header, 0, 10);
          var port = (header[8] & 255) * 256 + (header[9] & 255);
          forwarded.complete(port);
          socket.send(new DatagramPacket(buffer, 20, packet.getLength() - 10, NetUtil.LOCALHOST4, port));
        } else {
          System.arraycopy(header, 0, buffer, 0, 10);
          socket.send(new DatagramPacket(buffer, packet.getLength() + 10, client));
        }
      }
    } catch (IOException e) {
      if (!socket.isClosed()) {
        throw new AssertionError(e);
      }
    }
  }
}
