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

import org.bytedeco.ffmpeg.avutil.AVDictionary;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Random;

import static org.bytedeco.ffmpeg.global.avcodec.AV_CODEC_ID_H264;
import static org.bytedeco.ffmpeg.global.avcodec.av_new_packet;
import static org.bytedeco.ffmpeg.global.avcodec.av_packet_alloc;
import static org.bytedeco.ffmpeg.global.avcodec.av_packet_free;
import static org.bytedeco.ffmpeg.global.avcodec.av_packet_unref;
import static org.bytedeco.ffmpeg.global.avcodec.avcodec_alloc_context3;
import static org.bytedeco.ffmpeg.global.avcodec.avcodec_find_decoder;
import static org.bytedeco.ffmpeg.global.avcodec.avcodec_flush_buffers;
import static org.bytedeco.ffmpeg.global.avcodec.avcodec_free_context;
import static org.bytedeco.ffmpeg.global.avcodec.avcodec_open2;
import static org.bytedeco.ffmpeg.global.avcodec.avcodec_receive_frame;
import static org.bytedeco.ffmpeg.global.avcodec.avcodec_send_packet;
import static org.bytedeco.ffmpeg.global.avutil.av_frame_alloc;
import static org.bytedeco.ffmpeg.global.avutil.av_frame_free;
import static org.bytedeco.ffmpeg.global.avutil.av_frame_unref;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PovVideoEncoderTest {
  @Test
  void highProfileEncodesMappedMemoryWithoutTakingOwnership() {
    var pixels = java.nio.ByteBuffer.allocateDirect(320 * 180 * 4);
    try (var encoder = new PovVideoEncoder(320, 180, 120, PovVideoEncoder.Format.HIGH, "libx264")) {
      for (var i = 0; i < 150; i++) {
        pixels.put(0, (byte) i);
        var encoded = encoder.encode(pixels, i * 8_333L, false);
        assertEquals(i * 8_333L, encoded.timestampUs());
        assertEquals(i == 0 || i == 120, encoded.keyFrame());
        assertEquals(0, pixels.position());
        assertTrue(encoded.data().length > 0);
      }
    }
    pixels.put(0, (byte) 42);
    assertEquals(42, pixels.get(0));
  }

  @Test
  @org.junit.jupiter.api.condition.EnabledIfSystemProperty(named = "sf.pov.test.hardware", matches = "true")
  void hardwareFormatsReturnEveryFrameWithoutReordering() {
    var pixels = java.nio.ByteBuffer.allocateDirect(1280 * 720 * 4);
    for (var format : new PovVideoEncoder.Format[]{PovVideoEncoder.Format.HIGH, PovVideoEncoder.Format.AV1}) {
      var name = format == PovVideoEncoder.Format.AV1 ? "av1_nvenc" : "h264_nvenc";
      try (var encoder = new PovVideoEncoder(1280, 720, 120, format, name)) {
        for (var i = 0; i < 30; i++) {
          var encoded = encoder.encode(pixels, i * 8_333L, false);
          assertEquals(i * 8_333L, encoded.timestampUs());
          assertTrue(encoded.data().length > 0);
        }
      }
    }
  }

  @Test
  void bitrateChangesProduceImmediateKeyframesWithContinuousTimestamps() {
    try (var encoder = new PovVideoEncoder(320, 180, "libx264")) {
      var pixels = new byte[320 * 180 * 4];
      encoder.encode(pixels, 0, false);
      encoder.bitrate(1_000_000);
      var increased = encoder.encode(pixels, 16_667, false);
      assertTrue(increased.keyFrame());
      assertEquals(16_667, increased.timestampUs());
      assertEquals(1_000_000, encoder.bitrate());
      encoder.bitrate(300_000);
      assertTrue(encoder.encode(pixels, 33_334, false).keyFrame());
      assertEquals(300_000, encoder.bitrate());
    }
  }

  @Test
  void encodesImmediateAccessUnitsWithRecoverableKeyframesAndCorrectOrientation() {
    verifyAccessUnits("");
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "SF_TEST_FFMPEG", matches = ".+")
  void externalFfmpegStreamsDecodableFramesAndRestartsOnDemand() {
    var executable = System.getenv("SF_TEST_FFMPEG");
    verifyAccessUnits(executable);
    // A noisy frame crosses pipe buffer boundaries on both input and output.
    var noise = new byte[1280 * 720 * 4];
    new Random(42).nextBytes(noise);
    var pixels = ByteBuffer.allocateDirect(noise.length + 8).position(8).put(noise).position(8);
    try (var encoder = new PovVideoEncoder(1280, 720, 60, PovVideoEncoder.Format.HIGH, "auto", executable)) {
      assertEquals("libx264", encoder.name());
      var first = encoder.encode(pixels, 0, true);
      assertTrue(first.keyFrame());
      assertTrue(first.data().length > 65_536);
      assertEquals(16_667, encoder.encode(pixels, 16_667, false).timestampUs());
      encoder.bitrate(1_000_000);
      var frame = encoder.encode(pixels, 33_334, false);
      assertTrue(frame.keyFrame());
      assertEquals(33_334, frame.timestampUs());
      assertEquals(8, pixels.position());
    }
  }

  @Test
  @EnabledOnOs({OS.LINUX, OS.MAC})
  void delayedEncoderKeepsOriginalTimestampsAndDiscardsPendingFramesOnRestart(@TempDir Path directory) throws IOException {
    // Each 2x2 RGBA frame ends in a newline. Return an SPS and IDR only after two inputs.
    var wrapper = Files.writeString(directory.resolve("delayed encoder"), """
      #!/bin/sh
      read -r first
      while read -r next; do
        printf '11\\n\\000\\000\\001gB\\200 \\000\\000\\001e'
      done
      """);
    assertTrue(wrapper.toFile().setExecutable(true));
    var pixels = ByteBuffer.allocateDirect(16).put(15, (byte) '\n');
    try (var encoder = new PovVideoEncoder(2, 2, 60, PovVideoEncoder.Format.BASELINE, "h264_mediacodec", wrapper.toString())) {
      assertTrue(encoder.encodeStreaming(pixels, 10, false).isEmpty());
      assertEquals(10, nextPacket(encoder, pixels, 20).timestampUs());
      assertTrue(encoder.encodeStreaming(pixels, 30, true).isEmpty());
      var recovered = nextPacket(encoder, pixels, 40);
      assertEquals(30, recovered.timestampUs());
      assertEquals("avc1.428020", recovered.codec());
      assertTrue(recovered.keyFrame());
    }
  }

  private static PovVideoEncoder.EncodedFrame nextPacket(PovVideoEncoder encoder, ByteBuffer pixels, long timestamp) {
    for (var i = 0; i < 5; i++) {
      var result = encoder.encodeStreaming(pixels, timestamp + i, false);
      if (result.isPresent()) return result.orElseThrow();
    }
    throw new AssertionError("Encoder did not return a packet");
  }

  @Test
  @EnabledOnOs({OS.LINUX, OS.MAC})
  void discoversOnlyExecutableFilesInAbsolutePathEntries(@TempDir Path directory) throws IOException {
    var binary = Files.createFile(directory.resolve("ffmpeg"));
    assertTrue(PovVideoEncoder.findFfmpeg(null).isEmpty());
    assertTrue(PovVideoEncoder.findFfmpeg(directory.toString()).isEmpty());
    assertTrue(binary.toFile().setExecutable(true));
    assertEquals(binary, Path.of(PovVideoEncoder.findFfmpeg(":.:relative:" + directory).orElseThrow()));
  }

  @Test
  @EnabledOnOs({OS.LINUX, OS.MAC})
  void missingNativeLibrariesUseSystemFfmpegAcrossBitrateChanges(@TempDir Path directory) throws IOException {
    var binary = Files.writeString(directory.resolve("ffmpeg"), """
      #!/bin/sh
      case " $* " in
        *" -c:v libx264 "*) ;;
        *) exit 1 ;;
      esac
      while read -r frame; do
        printf '11\\n\\000\\000\\001gB\\200 \\000\\000\\001e'
      done
      """);
    assertTrue(binary.toFile().setExecutable(true));
    var pixels = ByteBuffer.allocateDirect(16).put(15, (byte) '\n');
    for (var android : new boolean[]{false, true}) {
      try (var encoder = new PovVideoEncoder(2, 2, 60, PovVideoEncoder.Format.BASELINE, "auto", "",
        directory.toString(), android, (_, _, _, _, _, _) -> { throw new UnsatisfiedLinkError("missing FFmpeg"); })) {
        assertEquals(android ? "h264_mediacodec" : "libx264", encoder.name());
        assertEquals(10, encoder.encode(pixels, 10, true).timestampUs());
        assertEquals("libx264", encoder.name());
        encoder.bitrate(500_000);
        assertEquals(20, encoder.encode(pixels, 20, false).timestampUs());
      }
    }
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "SF_TEST_FFMPEG", matches = ".+")
  void installedFfmpegEncodesWhenBundledCodecCannotLoad() {
    var directory = Path.of(System.getenv("SF_TEST_FFMPEG")).toAbsolutePath().getParent();
    try (var encoder = new PovVideoEncoder(320, 180, 60, PovVideoEncoder.Format.BASELINE, "libx264", "",
      directory.toString(), false, (_, _, _, _, _, _) -> { throw new NoClassDefFoundError("avcodec"); })) {
      assertTrue(encoder.encode(new byte[320 * 180 * 4], 0, true).keyFrame());
    }
  }

  @Test
  void missingExternalFfmpegDoesNotSilentlyUseNativeEncoder() {
    try (var encoder = new PovVideoEncoder(320, 180, 60, PovVideoEncoder.Format.BASELINE, "auto", "missing-ffmpeg-for-test")) {
      assertThrows(IllegalStateException.class, () -> encoder.encode(new byte[320 * 180 * 4], 0, false));
    }
  }

  private static void verifyAccessUnits(String executable) {
    var width = 320;
    var height = 180;
    var rgba = new byte[width * height * 4];
    // Readback is bottom-up: white at the top, black at the bottom.
    for (var y = height / 2; y < height; y++) {
      for (var x = 0; x < width; x++) {
        var index = (y * width + x) * 4;
        rgba[index] = rgba[index + 1] = rgba[index + 2] = (byte) 255;
      }
    }
    var decoder = avcodec_alloc_context3(avcodec_find_decoder(AV_CODEC_ID_H264));
    var frame = av_frame_alloc();
    var packet = av_packet_alloc();
    try (var encoder = new PovVideoEncoder(width, height, 60, PovVideoEncoder.Format.BASELINE, "libx264", executable)) {
      assertEquals(0, avcodec_open2(decoder, avcodec_find_decoder(AV_CODEC_ID_H264), (AVDictionary) null));
      var total = 0;
      for (var index = 0; index < 80; index++) {
        var encoded = encoder.encode(rgba, index * 16_667L, index == 17);
        assertEquals(index * 16_667L, encoded.timestampUs());
        assertEquals(index == 0 || index == 17 || index == (executable.isEmpty() ? 60 : 77), encoded.keyFrame());
        assertNotNull(encoded.codec());
        if (index == 17) avcodec_flush_buffers(decoder);
        assertEquals(0, av_new_packet(packet, encoded.data().length));
        packet.data().put(encoded.data());
        assertEquals(0, avcodec_send_packet(decoder, packet));
        av_packet_unref(packet);
        assertEquals(0, avcodec_receive_frame(decoder, frame), "Every access unit must decode without buffering");
        assertEquals(width, frame.width());
        assertEquals(height, frame.height());
        assertTrue((frame.data(0).get(20L * frame.linesize(0) + 20) & 255) > 220);
        assertTrue((frame.data(0).get(160L * frame.linesize(0) + 20) & 255) < 25);
        av_frame_unref(frame);
        total += encoded.data().length;
      }
      assertTrue(total < rgba.length, "Temporal compression must avoid resending independent images");
    } finally {
      av_packet_free(packet);
      av_frame_free(frame);
      avcodec_free_context(decoder);
    }
  }

  @Test
  void rejectsDimensionsThatCannotRepresent420Chroma() {
    assertThrows(IllegalArgumentException.class, () -> new PovVideoEncoder(321, 180, "libx264"));
    assertThrows(IllegalArgumentException.class, () -> new PovVideoEncoder(0, 180, "libx264"));
  }
}
