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
import io.netty.channel.embedded.EmbeddedChannel;
import io.netty.channel.group.DefaultChannelGroup;
import io.netty.util.concurrent.ImmediateEventExecutor;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.InetSocketAddress;

import static org.junit.jupiter.api.Assertions.assertThrows;

final class NettyHelperTest {
  private static final SFProxy PROXY = new SFProxy(ProxyType.SOCKS5, new InetSocketAddress("127.0.0.1", 1080), "user", "pass");

  @ParameterizedTest
  @ValueSource(strings = {
    "invalid",
    "v=0\r\n",
    "v=0\r\na=candidate:1 1 TCP 42 192.0.2.1 19132 typ host\r\n",
    "v=0\r\na=candidate:1 1 UDP 42 invalid 19132 typ host\r\n"
  })
  void rejectsAnswersWithoutUsableUdpCandidates(String answer) {
    var channels = new DefaultChannelGroup(ImmediateEventExecutor.INSTANCE);
    assertThrows(IllegalArgumentException.class, () -> NetherNetRelay.route(answer, PROXY, channels).block());
  }

  @Test
  void rejectsUnexpectedBedrockTransport() {
    var channel = new EmbeddedChannel();
    try {
      assertThrows(IllegalStateException.class, () -> NettyHelper.addProxy(PROXY, channel, true));
    } finally {
      channel.finishAndReleaseAll();
    }
  }
}
