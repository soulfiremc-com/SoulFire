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
package com.soulfiremc.server.renderer;

import com.soulfiremc.server.renderer.PovVideoEncoder.EncodedFrame;
import com.soulfiremc.server.renderer.PovVideoEncoder.Format;

import java.io.DataInputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.Channels;
import java.nio.channels.WritableByteChannel;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/// One external H.264 process per stream. Wrappers must exec FFmpeg and reserve stdout for video.
final class ExternalPovEncoder extends PovVideoEncoder.Encoder {
  private static final int MAX_PACKET_SIZE = 64 * 1024 * 1024;
  private static final ScheduledThreadPoolExecutor TIMEOUTS = new ScheduledThreadPoolExecutor(
    1, Thread.ofPlatform().daemon().name("pov-ffmpeg-timeout").factory());

  static {
    TIMEOUTS.setRemoveOnCancelPolicy(true);
  }

  private final ProcessBuilder builder;
  private final int frameSize;
  private Process process;
  private WritableByteChannel input;
  private record Pending(long timestampUs, Future<byte[]> packet) {}

  private final ArrayDeque<Pending> pending = new ArrayDeque<>();
  private ExecutorService reader;
  private String codec;

  ExternalPovEncoder(String executable, String name, int width, int height, long bitrate, int fps, Format format) {
    super(name);
    if (!name.equals("libx264") && !name.startsWith("h264_")) {
      throw new IllegalArgumentException("External POV encoding requires an H.264 encoder");
    }
    frameSize = Math.multiplyExact(Math.multiplyExact(width, height), 4);
    var args = new ArrayList<>(List.of(executable, "-nostdin", "-loglevel", "error",
      "-f", "rawvideo", "-pixel_format", "rgba", "-video_size", width + "x" + height,
      "-framerate", Integer.toString(fps), "-probesize", "32", "-analyzeduration", "1", "-i", "pipe:0",
      "-vf", "vflip,scale=out_color_matrix=bt709", "-pix_fmt", "nv12",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
      "-c:v", name, "-profile:v", format == Format.BASELINE ? "baseline" : "high",
      "-bf", "0", "-g", Integer.toString(fps), "-b:v", Long.toString(bitrate)));
    if (name.equals("libx264")) {
      args.addAll(List.of("-preset", "veryfast", "-tune", "zerolatency", "-sc_threshold", "0"));
    }
    // Both writers flush to the same pipe in mux order: decimal packet length, newline, Annex B bytes.
    args.addAll(List.of("-stats_mux_pre", "pipe:1", "-stats_mux_pre_fmt", "{size}",
      "-flush_packets", "1", "-f", "h264", "pipe:1"));
    builder = new ProcessBuilder(args).redirectError(ProcessBuilder.Redirect.INHERIT);
  }

  @Override
  EncodedFrame encode(byte[] rgba, long timestampUs, boolean keyFrame) {
    return submit(ByteBuffer.wrap(rgba), timestampUs, keyFrame, false).orElseThrow();
  }

  @Override
  EncodedFrame encode(ByteBuffer rgba, long timestampUs, boolean keyFrame) {
    if (!rgba.isDirect()) throw new IllegalArgumentException("Invalid mapped RGBA frame");
    return submit(rgba.duplicate(), timestampUs, keyFrame, false).orElseThrow();
  }

  Optional<EncodedFrame> encodeStreaming(ByteBuffer rgba, long timestampUs, boolean keyFrame) {
    if (!rgba.isDirect()) throw new IllegalArgumentException("Invalid mapped RGBA frame");
    return submit(rgba.duplicate(), timestampUs, keyFrame, true);
  }

  private Optional<EncodedFrame> submit(ByteBuffer pixels, long timestampUs, boolean keyFrame, boolean streaming) {
    if (pixels.remaining() != frameSize) throw new IllegalArgumentException("Incorrect RGBA frame size");
    // The CLI has no per-frame force-IDR input. Reopen only on an explicit recovery request.
    if (keyFrame) close();
    try {
      if (process == null) {
        process = builder.start();
        input = Channels.newChannel(process.getOutputStream());
        reader = Executors.newSingleThreadExecutor(Thread.ofVirtual().name("pov-ffmpeg-reader").factory());
      }
      var timeout = TIMEOUTS.schedule(process.toHandle()::destroyForcibly, 5, TimeUnit.SECONDS);
      try {
        var output = process.getInputStream();
        pending.addLast(new Pending(timestampUs, reader.submit(() -> readPacket(new DataInputStream(output)))));
        while (pixels.hasRemaining()) input.write(pixels);
        process.getOutputStream().flush();
        // MediaCodec can require another input to drain its output. Bound latency and
        // keep draining stdout while writing large RGBA frames to avoid pipe deadlock.
        var oldest = pending.getFirst();
        var canBuffer = streaming && pending.size() < 5;
        var bytes = oldest.packet().get(canBuffer ? 16 : 5000, TimeUnit.MILLISECONDS);
        pending.removeFirst();
        var idr = containsIdr(bytes);
        if (idr) codec = PovVideoEncoder.codecFromSps(bytes);
        if (codec == null) throw new IOException("Missing initial H.264 IDR");
        return Optional.of(new EncodedFrame(bytes, oldest.timestampUs(), idr, codec));
      } catch (TimeoutException timeoutError) {
        if (streaming && pending.size() < 5) return Optional.empty();
        throw new IOException("Timed out waiting for an FFmpeg packet", timeoutError);
      } finally {
        timeout.cancel(false);
      }
    } catch (InterruptedException interrupted) {
      close();
      Thread.currentThread().interrupt();
      throw new IllegalStateException("Interrupted waiting for FFmpeg", interrupted);
    } catch (IOException | ExecutionException error) {
      close();
      throw new IllegalStateException("External FFmpeg failed to encode with " + name, error);
    }
  }

  private static byte[] readPacket(DataInputStream output) throws IOException {
    var size = 0;
    for (var c = output.readUnsignedByte(); c != '\n'; c = output.readUnsignedByte()) {
      if (c < '0' || c > '9') throw new IOException("Invalid FFmpeg packet length");
      size = size * 10 + c - '0';
      if (size > MAX_PACKET_SIZE) throw new IOException("Oversized FFmpeg packet");
    }
    if (size == 0) throw new IOException("Empty FFmpeg packet");
    var bytes = new byte[size];
    output.readFully(bytes);
    return bytes;
  }

  private static boolean containsIdr(byte[] bytes) {
    for (var i = 0; i + 3 < bytes.length; i++) {
      if (bytes[i] == 0 && bytes[i + 1] == 0 && bytes[i + 2] == 1 && (bytes[i + 3] & 31) == 5) return true;
    }
    return false;
  }

  @Override
  public void close() {
    if (process == null) return;
    try {
      process.destroyForcibly().waitFor(1, TimeUnit.SECONDS);
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
    }
    reader.shutdownNow();
    pending.clear();
    process = null;
    codec = null;
  }
}
