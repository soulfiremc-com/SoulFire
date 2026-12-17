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
import io.netty.bootstrap.Bootstrap;
import io.netty.buffer.ByteBufHolder;
import io.netty.buffer.Unpooled;
import io.netty.channel.Channel;
import io.netty.channel.ChannelFuture;
import io.netty.channel.ChannelHandlerContext;
import io.netty.channel.ChannelInitializer;
import io.netty.channel.MultiThreadIoEventLoopGroup;
import io.netty.channel.SimpleChannelInboundHandler;
import io.netty.channel.nio.NioIoHandler;
import io.netty.channel.socket.nio.NioDatagramChannel;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.stream.IntStream;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

@Timeout(15)
final class Socks5UdpRelayHandlerIT {
  private static final InetSocketAddress DESTINATION = new InetSocketAddress("127.0.0.1", 19132);
  private static final byte[] REQUEST = {7, 13, 29, 41};
  private static final byte[] RESPONSE = {43, 31, 17, 11};

  private static Stream<Arguments> credentials() {
    return Stream.of(
      Arguments.of(null, null),
      Arguments.of("proxy-user", null),
      Arguments.of("proxy-user", ""),
      Arguments.of("proxy-user", "proxy-password")
    );
  }

  @ParameterizedTest
  @MethodSource("credentials")
  void authenticatesAndRelaysDatagrams(@Nullable String username, @Nullable String password) throws Exception {
    try (var session = new ProxySession(username, password)) {
      session.readAssociationRequest(username, password);
      session.replyToAssociation(0);
      assertTrue(session.connection.await(5, TimeUnit.SECONDS));
      assertTrue(session.connection.isSuccess(), () -> String.valueOf(session.connection.cause()));
      session.channel.writeAndFlush(Unpooled.wrappedBuffer(REQUEST)).sync();
      var packet = new DatagramPacket(new byte[256], 256);
      session.relay.receive(packet);
      var received = new DataInputStream(new ByteArrayInputStream(packet.getData(), 0, packet.getLength()));
      assertEquals(0, received.readUnsignedShort());
      assertEquals(0, received.readUnsignedByte());
      assertEquals(1, received.readUnsignedByte());
      assertArrayEquals(DESTINATION.getAddress().getAddress(), received.readNBytes(4));
      assertEquals(DESTINATION.getPort(), received.readUnsignedShort());
      assertArrayEquals(REQUEST, received.readAllBytes());
      var response = new byte[10 + RESPONSE.length];
      System.arraycopy(packet.getData(), 0, response, 0, 10);
      System.arraycopy(RESPONSE, 0, response, 10, RESPONSE.length);
      session.relay.send(new DatagramPacket(response, response.length, packet.getSocketAddress()));
      assertArrayEquals(RESPONSE, session.received.get(5, TimeUnit.SECONDS));
      session.channel.close().sync();
      session.assertControlClosed();
    }
  }

  @Test
  void closesControlSocketWhenUnboundDatagramChannelCloses() throws Exception {
    try (var session = new ProxySession(null, null)) {
      session.readAssociationRequest(null, null);
      assertFalse(session.channel.isActive());
      session.channel.close().sync();
      session.assertControlClosed();
      assertTrue(session.connection.await(5, TimeUnit.SECONDS));
      assertFalse(session.connection.isSuccess());
    }
  }

  @Test
  void closesControlSocketWhenPendingConnectionIsCanceled() throws Exception {
    try (var session = new ProxySession(null, null)) {
      session.readAssociationRequest(null, null);
      assertTrue(session.connection.cancel(false));
      session.assertControlClosed();
      assertTrue(session.channel.closeFuture().await(5, TimeUnit.SECONDS));
    }
  }

  @Test
  void closesControlSocketWhenAssociationIsRejected() throws Exception {
    try (var session = new ProxySession(null, null)) {
      session.readAssociationRequest(null, null);
      session.replyToAssociation(7);
      assertTrue(session.connection.await(5, TimeUnit.SECONDS));
      assertFalse(session.connection.isSuccess());
      session.assertControlClosed();
      assertTrue(session.channel.closeFuture().await(5, TimeUnit.SECONDS));
    }
  }

  @Test
  void closesDatagramChannelWhenEstablishedControlConnectionCloses() throws Exception {
    try (var session = new ProxySession(null, null)) {
      session.readAssociationRequest(null, null);
      session.replyToAssociation(0);
      assertTrue(session.connection.await(5, TimeUnit.SECONDS));
      assertTrue(session.connection.isSuccess());
      session.control().close();
      assertTrue(session.channel.closeFuture().await(5, TimeUnit.SECONDS));
    }
  }

  private static final class ProxySession implements AutoCloseable {
    private final ServerSocket listener = new ServerSocket(0, 1, InetAddress.getLoopbackAddress());
    private final DatagramSocket relay = new DatagramSocket(new InetSocketAddress("127.0.0.1", 0));
    private final ExecutorService worker = Executors.newVirtualThreadPerTaskExecutor();
    private final MultiThreadIoEventLoopGroup group = new MultiThreadIoEventLoopGroup(1, NioIoHandler.newFactory());
    private final Future<Socket> accepted;
    private final CompletableFuture<byte[]> received = new CompletableFuture<>();
    private final Channel channel;
    private final ChannelFuture connection;

    private ProxySession(@Nullable String username, @Nullable String password) throws Exception {
      listener.setSoTimeout(5_000);
      relay.setSoTimeout(5_000);
      accepted = worker.submit(() -> {
        var socket = listener.accept();
        socket.setSoTimeout(5_000);
        return socket;
      });
      var bootstrap = new Bootstrap().group(group);
      bootstrap.channel(NioDatagramChannel.class);
      channel = bootstrap.handler(new ChannelInitializer<Channel>() {
        @Override
        protected void initChannel(Channel channel) {
          var proxy = new SFProxy(ProxyType.SOCKS5, new InetSocketAddress(listener.getInetAddress(), listener.getLocalPort()), username, password);
          channel.pipeline().addLast(new Socks5UdpRelayHandler((InetSocketAddress) proxy.address(), proxy.username(), proxy.password()));
          channel.pipeline().addLast(new SimpleChannelInboundHandler<ByteBufHolder>() {
            @Override
            protected void channelRead0(ChannelHandlerContext ctx, ByteBufHolder packet) {
              var bytes = new byte[packet.content().readableBytes()];
              packet.content().readBytes(bytes);
              received.complete(bytes);
            }

            @Override
            public void exceptionCaught(ChannelHandlerContext ctx, Throwable cause) {
              received.completeExceptionally(cause);
              ctx.close();
            }
          });
        }
      }).register().sync().channel();
      connection = channel.connect(DESTINATION);
    }

    private Socket control() throws Exception {
      return accepted.get(5, TimeUnit.SECONDS);
    }

    private void readAssociationRequest(@Nullable String username, @Nullable String password) throws Exception {
      var input = new DataInputStream(control().getInputStream());
      var output = control().getOutputStream();
      assertEquals(5, input.readUnsignedByte());
      var methods = input.readNBytes(input.readUnsignedByte());
      var method = username == null ? 0 : 2;
      assertTrue(IntStream.range(0, methods.length).anyMatch(index -> methods[index] == method));
      output.write(new byte[]{5, (byte) method});
      output.flush();
      if (username != null) {
        assertEquals(1, input.readUnsignedByte());
        assertEquals(username, readSocksString(input));
        assertEquals(password == null ? "" : password, readSocksString(input));
        output.write(new byte[]{1, 0});
        output.flush();
      }
      assertArrayEquals(new byte[]{5, 3, 0, 1, 0, 0, 0, 0, 0, 0}, input.readNBytes(10));
    }

    private void replyToAssociation(int status) throws Exception {
      var port = relay.getLocalPort();
      control().getOutputStream().write(new byte[]{5, (byte) status, 0, 1, 0, 0, 0, 0, (byte) (port >> 8), (byte) port});
      control().getOutputStream().flush();
    }

    private void assertControlClosed() throws Exception {
      control().setSoTimeout(2_000);
      assertEquals(-1, control().getInputStream().read());
    }

    @Override
    public void close() throws Exception {
      channel.close().sync();
      connection.cancel(false);
      relay.close();
      listener.close();
      worker.close();
      if (accepted.isDone() && !accepted.isCancelled()) {
        try {
          accepted.get().close();
        } catch (ExecutionException ignored) {
          // Closing the listener interrupts an outstanding accept during cleanup.
        }
      }
      group.shutdownGracefully(0, 1, TimeUnit.SECONDS).sync();
    }
  }

  private static String readSocksString(DataInputStream input) throws IOException {
    return new String(input.readNBytes(input.readUnsignedByte()), StandardCharsets.US_ASCII);
  }
}
