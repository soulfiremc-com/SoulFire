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

import com.google.protobuf.ByteString;
import com.linecorp.armeria.common.websocket.WebSocket;
import com.linecorp.armeria.common.websocket.WebSocketFrame;
import com.linecorp.armeria.common.websocket.WebSocketFrameType;
import com.linecorp.armeria.common.websocket.WebSocketWriter;
import com.linecorp.armeria.server.ServiceRequestContext;
import com.linecorp.armeria.server.websocket.WebSocketService;
import com.mojang.blaze3d.platform.InputConstants;
import com.soulfiremc.grpc.generated.InstancePermission;
import com.soulfiremc.grpc.generated.PovFrame;
import com.soulfiremc.grpc.generated.PovInputEvent;
import com.soulfiremc.grpc.generated.PovInputRequest;
import com.soulfiremc.grpc.generated.PovInputResponse;
import com.soulfiremc.grpc.generated.PovServiceGrpc;
import com.soulfiremc.grpc.generated.PovStreamFeedback;
import com.soulfiremc.grpc.generated.PovWatchRequest;
import com.soulfiremc.server.SoulFireServer;
import com.soulfiremc.server.api.SoulFireAPI;
import com.soulfiremc.server.api.event.UserPermissionsChangedEvent;
import com.soulfiremc.server.api.event.UserSessionsInvalidatedEvent;
import com.soulfiremc.server.api.event.bot.BotDisconnectedEvent;
import com.soulfiremc.server.bot.BotConnection;
import com.soulfiremc.server.bot.BotControlLeaseManager;
import com.soulfiremc.server.bot.PovInputCodes;
import com.soulfiremc.server.renderer.AdaptivePovQuality;
import com.soulfiremc.server.renderer.PovAudioStream;
import com.soulfiremc.server.renderer.PovClientActions;
import com.soulfiremc.server.renderer.PovVideoEncoder;
import com.soulfiremc.server.renderer.VulkanRenderer;
import com.soulfiremc.server.user.PermissionContext;
import com.soulfiremc.server.user.SoulFireUser;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.stub.ServerCallStreamObserver;
import io.grpc.stub.StreamObserver;
import io.netty.channel.ChannelFuture;
import io.netty.channel.ChannelFutureListener;
import lombok.RequiredArgsConstructor;
import net.minecraft.client.input.KeyEvent;
import org.reactivestreams.Subscriber;
import org.reactivestreams.Subscription;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

/// Authenticated live video over gRPC-Web with ordered, session-scoped WebSocket input.
@RequiredArgsConstructor
public final class PovServiceImpl extends PovServiceGrpc.PovServiceImplBase {
  private static final Duration CONTROL_LEASE_TTL = Duration.ofSeconds(10);

  private final SoulFireServer server;
  private final ConcurrentHashMap<UUID, Session> sessions = new ConcurrentHashMap<>();

  @Override
  public void watch(PovWatchRequest request, StreamObserver<PovFrame> response) {
    try {
      var instanceId = UUID.fromString(request.getInstanceId());
      var botId = UUID.fromString(request.getBotId());
      var sessionId = UUID.fromString(request.getSessionId());
      var user = ServerRPCConstants.USER_CONTEXT_KEY.get();
      user.hasPermissionOrThrow(PermissionContext.instance(InstancePermission.READ_BOT_INFO, instanceId));
      user.hasPermissionOrThrow(PermissionContext.instance(InstancePermission.CONTROL_BOT_ACTIONS, instanceId));
      var instance = server.getInstance(instanceId).orElseThrow(() -> Status.NOT_FOUND.asRuntimeException());
      var bot = instance.botConnections().get(botId);
      if (bot == null || bot.isDisconnecting()) throw Status.FAILED_PRECONDITION.withDescription("Bot is offline").asRuntimeException();
      dimensions(request.getWidth(), request.getHeight());
      var leases = instance.botControlLeaseManager();
      var lease = leases.acquire(botId, user.getUniqueId(), PovSessionHeartbeat.STARTUP_TIMEOUT.plus(CONTROL_LEASE_TTL));
      var observer = (ServerCallStreamObserver<PovFrame>) response;
      var requestContext = ServiceRequestContext.current();
      var channel = requestContext.log().partial().channel();
      var session = new Session(sessionId, bot, user, leases, lease.token(), observer,
        request.getWidth(), request.getHeight(), request.getMaxFps(), request.getCodecsList(), channel == null ? null : channel.closeFuture());
      if (sessions.putIfAbsent(sessionId, session) != null) {
        leases.release(botId, user.getUniqueId(), lease.token());
        throw Status.ALREADY_EXISTS.asRuntimeException();
      }
      // The input heartbeat owns this long-lived stream's timeout.
      requestContext.clearRequestTimeout();
      session.registerCancellation();
      session.schedule(0);
    } catch (Throwable error) { response.onError(rpcError(error)); }
  }

  @Override
  public void input(PovInputRequest request, StreamObserver<PovInputResponse> response) {
    try {
      applyInput(sessions.get(UUID.fromString(request.getSessionId())), request, ServerRPCConstants.USER_CONTEXT_KEY.get());
      response.onNext(PovInputResponse.getDefaultInstance());
      response.onCompleted();
    } catch (Throwable error) { response.onError(rpcError(error)); }
  }

  private void applyInput(Session session, PovInputRequest request, SoulFireUser user) throws Exception {
    if (session == null || session.closed.get()) throw Status.NOT_FOUND.withDescription("POV session ended").asRuntimeException();
    if (!session.owner.equals(user.getUniqueId())) throw Status.PERMISSION_DENIED.asRuntimeException();
    user.hasPermissionOrThrow(PermissionContext.instance(
      InstancePermission.CONTROL_BOT_ACTIONS, session.bot.instanceManager().id()));
    dimensions(request.getWidth(), request.getHeight());
    if (request.getMaxFps() != 0 && (request.getMaxFps() < 15 || request.getMaxFps() > 120)) throw new IllegalArgumentException("Invalid target FPS");
    if (request.getEventsCount() > 128) throw new IllegalArgumentException("Too many input events");
    for (var event : request.getEventsList()) validate(event);
    if (request.hasFeedback()) {
      var feedback = request.getFeedback();
      if (!Double.isFinite(feedback.getDeliveryDelayMs()) || feedback.getDeliveryDelayMs() < 0
        || feedback.getDecoderQueueSize() < 0 || feedback.getDecoderRecoveries() < 0
        || feedback.getReceivedSequence() < 0) throw new IllegalArgumentException("Invalid stream feedback");
    }
    if (request.hasClipboard() && request.getClipboard().length() > 16_384) throw new IllegalArgumentException("Clipboard too large");
    synchronized (session) {
      if (request.getSequence() <= session.inputSequence) throw Status.ABORTED.withDescription("Stale input batch").asRuntimeException();
      session.leases.renew(session.bot.accountProfileId(), session.owner, session.token, CONTROL_LEASE_TTL);
      session.bot.minecraft().submit(() -> {
        if (session.closed.get()) return;

        if (request.hasClipboard()) {
          var minecraft = session.bot.minecraft();
          minecraft.keyboardHandler.setClipboard(request.getClipboard());
        }
        var actions = new PovClientActions(text -> session.clipboard.set(new ClipboardUpdate(0, text)), session.openUrl::set);
        ScopedValue.where(PovClientActions.CURRENT, actions).run(() -> {
          if (request.getEscape()) {
            var minecraft = session.bot.minecraft();
            minecraft.keyboardHandler.keyPress(minecraft.getWindow().handle(), 1, new KeyEvent(InputConstants.KEY_ESCAPE, 27, 0, false));
            minecraft.keyboardHandler.keyPress(minecraft.getWindow().handle(), 0, new KeyEvent(InputConstants.KEY_ESCAPE, 27, 0, false));
          }
          session.bot.povInput().capture(request.getCaptured());
          for (var event : request.getEventsList()) session.bot.povInput().accept(event);
          // Clipboard-only pastes follow the input queued before the browser's paste event.
          // Explicit paste keys keep their own position in the batch and must run only once.
          if (request.hasClipboard() && request.getCaptured() && request.getEventsList().stream().noneMatch(PovServiceImpl::isPasteKeyPress)) {
            var minecraft = session.bot.minecraft();
            if (minecraft.gui.screen() != null) {
              minecraft.keyboardHandler.keyPress(minecraft.getWindow().handle(), 1, new KeyEvent(InputConstants.KEY_V, 'v', InputConstants.MOD_CONTROL, false));
              minecraft.keyboardHandler.keyPress(minecraft.getWindow().handle(), 0, new KeyEvent(InputConstants.KEY_V, 'v', InputConstants.MOD_CONTROL, false));
            }
          }
        });
        if (request.getReadClipboard()) {
          session.clipboard.set(new ClipboardUpdate(request.getSequence(), session.bot.minecraft().keyboardHandler.getClipboard()));
        }
      }).get(5, TimeUnit.SECONDS);
      session.audioEnabled = request.getAudioEnabled();
      session.inputSequence = request.getSequence();
      session.width = even(request.getWidth());
      session.height = even(request.getHeight());
      if (request.getMaxFps() != 0) session.maxFps = request.getMaxFps();
      if (request.getRequestKeyFrame()) session.keyFrameRequested.set(true);
      session.feedback = request.hasFeedback() ? request.getFeedback() : null;
      session.heartbeat.inputReceived(System.nanoTime());
    }
  }

  /// The capability comes only from the authenticated Watch stream and expires with it.
  public WebSocketService inputChannel() {
    return WebSocketService.builder((ctx, incoming) -> {
      var outgoing = WebSocket.streaming();
      incoming.subscribe(new Subscriber<WebSocketFrame>() {
        private Subscription subscription;
        private Session bound;
        private boolean ended;
        @Override public void onSubscribe(Subscription value) { subscription = value; value.request(1); }
        @Override public void onNext(WebSocketFrame frame) {
          try {
            if (frame.type() == WebSocketFrameType.CLOSE) { onComplete(); return; }
            // Keep reading the peer's closing handshake after server-side revocation.
            if (bound != null && bound.closed.get()) { subscription.request(1); return; }
            if (frame.type() == WebSocketFrameType.PING) {
              if (!outgoing.tryWrite(WebSocketFrame.ofPong(frame.array()))) { onComplete(); return; }
              subscription.request(1);
              return;
            }
            if (frame.type() == WebSocketFrameType.PONG) { subscription.request(1); return; }
            if (frame.type() != WebSocketFrameType.BINARY) throw new IllegalArgumentException("Binary input required");
            var request = PovInputRequest.parseFrom(frame.array());
            var session = sessions.get(UUID.fromString(request.getSessionId()));
            if (session == null || !MessageDigest.isEqual(session.inputToken.getBytes(StandardCharsets.UTF_8),
              request.getInputToken().getBytes(StandardCharsets.UTF_8))) throw Status.PERMISSION_DENIED.asRuntimeException();
            if (bound == null) {
              synchronized (session) {
                if (session.inputChannel != null || session.closed.get()) throw Status.ALREADY_EXISTS.asRuntimeException();
                session.inputChannel = outgoing;
              }
              bound = session;
            }
            if (bound != session) throw Status.PERMISSION_DENIED.asRuntimeException();
            ctx.blockingTaskExecutor().execute(() -> {
              try {
                applyInput(session, request, session.user);
                ctx.eventLoop().execute(() -> {
                  if (session.closed.get()) { if (!ended) subscription.request(1); return; }
                  if (!outgoing.tryWrite(WebSocketFrame.ofText(Long.toString(request.getSequence())))) { onComplete(); return; }
                  subscription.request(1);
                });
              } catch (Throwable error) {
                ctx.eventLoop().execute(() -> {
                  if (session.closed.get()) { if (!ended) subscription.request(1); }
                  else onError(error);
                });
              }
            });
          } catch (Throwable error) { onError(error); }
        }
        @Override public void onError(Throwable error) {
          if (ended) return;
          ended = true;
          subscription.cancel();
          if (bound != null && bound.close()) {
            synchronized (bound.observerLock) {
              if (!bound.observer.isCancelled()) bound.observer.onCompleted();
            }
          }
          outgoing.close(error);
        }
        @Override public void onComplete() {
          if (ended) return;
          ended = true;
          if (bound != null && bound.close()) {
            synchronized (bound.observerLock) {
              if (!bound.observer.isCancelled()) bound.observer.onCompleted();
            }
          }
          outgoing.close();
        }
      }, ctx.eventLoop());
      return outgoing;
    }).allowedOrigins("*").aggregateContinuation(true).maxFramePayloadLength(65_536)
      .streamTimeout(Duration.ofSeconds(5)).build();
  }

  private static int even(int size) { return (size + 1) & ~1; }

  private static void dimensions(int width, int height) {
    if (width < 1 || height < 1 || width > 3840 || height > 2160) throw new IllegalArgumentException("Invalid POV dimensions");
  }

  private static boolean isPasteKeyPress(PovInputEvent event) {
    // Resolve the logical shortcut before deciding whether to synthesize paste.
    return event.getKind() == PovInputEvent.Kind.KEY && PovInputCodes.keycode(event.getCode(), event.getKey()) == 'v'
      && event.getAction() != 0 && (event.getModifiers() & 2) != 0;
  }

  static void validate(PovInputEvent event) {
    if (!Double.isFinite(event.getX()) || !Double.isFinite(event.getY())
      || Math.abs(event.getX()) > 10_000 || Math.abs(event.getY()) > 10_000
      || event.getAction() < 0 || event.getAction() > 2 || event.getModifiers() < 0 || event.getModifiers() > 63
      || event.getKey().length() > 64 || event.hasKey() && event.getKind() != PovInputEvent.Kind.KEY) {
      throw new IllegalArgumentException("Invalid input values");
    }
    switch (event.getKind()) {
      case KEY -> { if (event.getCode() < 32 || event.getCode() > 348) throw new IllegalArgumentException("Invalid key"); }
      case BUTTON -> { if (event.getCode() < 0 || event.getCode() > 7) throw new IllegalArgumentException("Invalid button"); }
      case CHARACTER -> { if (!Character.isValidCodePoint(event.getCode()) || event.getCode() < 32
        || event.getCode() >= Character.MIN_SURROGATE && event.getCode() <= Character.MAX_SURROGATE) throw new IllegalArgumentException("Invalid character"); }
      case MOVE -> {
        if (!event.getRelative() && (event.getX() < 0 || event.getX() > 1 || event.getY() < 0 || event.getY() > 1)) {
          throw new IllegalArgumentException("Invalid cursor position");
        }
      }
      case SCROLL -> { }
      case UNRECOGNIZED -> throw new IllegalArgumentException("Unknown input kind");
    }
  }

  private static RuntimeException rpcError(Throwable error) {
    if (error instanceof StatusRuntimeException status) return status;
    if (error instanceof IllegalArgumentException) return Status.INVALID_ARGUMENT.withDescription(error.getMessage()).asRuntimeException();
    if (error instanceof BotControlLeaseManager.LeaseUnavailableException) return Status.RESOURCE_EXHAUSTED.withDescription(error.getMessage()).asRuntimeException();
    return Status.INTERNAL.withDescription("POV session failed").withCause(error).asRuntimeException();
  }

  private final class Session {
    private final UUID id;
    private final BotConnection bot;
    private final UUID owner;
    private volatile SoulFireUser user;
    private final String inputToken = UUID.randomUUID().toString() + UUID.randomUUID();
    private volatile WebSocketWriter inputChannel;
    private final BotControlLeaseManager leases;
    private final String token;
    private final ServerCallStreamObserver<PovFrame> observer;
    private final ChannelFuture transportClosed;
    private final ChannelFutureListener onTransportClosed = _ -> close();
    private final Consumer<BotDisconnectedEvent> onBotDisconnected;
    private final Consumer<UserSessionsInvalidatedEvent> onSessionsInvalidated;
    private final Consumer<UserPermissionsChangedEvent> onPermissionsChanged;
    private final Object authorizationLock = new Object();
    private final Object lifecycleLock = new Object();
    private final Object observerLock = new Object();
    private final AtomicBoolean rendering = new AtomicBoolean();
    private final AtomicBoolean closed = new AtomicBoolean();
    private final Object encoderLock = new Object();
    private final AtomicBoolean keyFrameRequested = new AtomicBoolean(true);
    private final long startedAt = System.nanoTime();
    private PovVideoEncoder encoder;
    private final ArrayDeque<PovFrame.Builder> pendingFrames = new ArrayDeque<>();
    private final PovAudioStream audio = new PovAudioStream();
    private volatile boolean audioEnabled;
    private boolean previousScreenOpen;
    private PovFrame.CursorShape previousCursor = PovFrame.CursorShape.ARROW;
    private long previousTimestamp;
    private final VulkanRenderer.LiveReadback readback = new VulkanRenderer.LiveReadback();
    private AdaptivePovQuality adaptation;
    private volatile PovStreamFeedback feedback;
    private final PovSessionHeartbeat heartbeat = new PovSessionHeartbeat(startedAt);
    private long inputSequence;
    private final AtomicReference<String> openUrl = new AtomicReference<>();
    private final AtomicReference<ClipboardUpdate> clipboard = new AtomicReference<>();
    private long frameSequence;
    private volatile int width;
    private volatile int height;
    private volatile int maxFps;
    private int targetFps;
    private final PovVideoEncoder.Format format;
    private int targetWidth;
    private int targetHeight;

    private Session(UUID id, BotConnection bot, SoulFireUser user, BotControlLeaseManager leases, String token,
                    ServerCallStreamObserver<PovFrame> observer, int width, int height, int maxFps, List<String> codecs,
                    ChannelFuture transportClosed) {
      this.id = id; this.bot = bot; this.user = user; this.owner = user.getUniqueId(); this.leases = leases; this.token = token;
      this.transportClosed = transportClosed;
      this.onBotDisconnected = event -> { if (event.connection() == bot) disconnected(); };
      this.onSessionsInvalidated = event -> {
        if (event.soulFireServer() == server && event.userId().equals(owner)
          && user.getSessionVersion() < event.minimumSessionVersion()) {
          fail(Status.UNAUTHENTICATED.withDescription("POV authorization was invalidated"));
        }
      };
      this.onPermissionsChanged = event -> {
        if (event.soulFireServer() == server && event.userId().equals(owner)) refreshAuthorization();
      };
      this.observer = observer; this.width = even(width); this.height = even(height);
      this.format = codecs.contains("av1") ? PovVideoEncoder.Format.AV1 : codecs.contains("h264-high") ? PovVideoEncoder.Format.HIGH : PovVideoEncoder.Format.BASELINE;
      this.maxFps = Math.clamp(maxFps == 0 ? 60 : maxFps, 15, 120);
    }

    private void schedule(long delay) { server.scheduler().schedule(this::frame, delay, TimeUnit.NANOSECONDS); }

    private void registerCancellation() {
      try {
        synchronized (lifecycleLock) {
          SoulFireAPI.registerListener(BotDisconnectedEvent.class, onBotDisconnected);
          SoulFireAPI.registerListener(UserSessionsInvalidatedEvent.class, onSessionsInvalidated);
          SoulFireAPI.registerListener(UserPermissionsChangedEvent.class, onPermissionsChanged);
          // HTTP/1 defers request cancellation after disconnect to finish responses.
          // A disconnected POV must release control without that grace period.
          if (transportClosed != null) transportClosed.addListener(onTransportClosed);
          observer.setOnCancelHandler(this::close);
        }
        // Catch revocation or role changes between request authentication and listener registration.
        refreshAuthorization();
        // Disconnection may have begun before the listener was registered.
        if (bot.isDisconnecting()) disconnected();
      } catch (RuntimeException | Error error) {
        close();
        throw error;
      }
    }

    private void refreshAuthorization() {
      // Serialize refreshes so an older lookup cannot overwrite a newer permission snapshot.
      synchronized (authorizationLock) {
        if (closed.get()) return;
        var authenticated = server.authSystem().authenticateBySubject(owner, user.getIssuedAt(), user.getSessionVersion());
        if (authenticated.isEmpty()) {
          fail(Status.UNAUTHENTICATED.withDescription("POV authorization was invalidated"));
          return;
        }
        var current = authenticated.orElseThrow();
        var instanceId = bot.instanceManager().id();
        if (!current.hasPermission(PermissionContext.instance(InstancePermission.READ_BOT_INFO, instanceId))
          || !current.hasPermission(PermissionContext.instance(InstancePermission.CONTROL_BOT_ACTIONS, instanceId))) {
          fail(Status.PERMISSION_DENIED.withDescription("POV access was revoked"));
          return;
        }
        user = current;
      }
    }

    private void disconnected() {
      fail(Status.UNAVAILABLE.withDescription("Bot disconnected"));
    }

    private void fail(Status status) {
      if (!close()) return;
      synchronized (observerLock) {
        if (!observer.isCancelled()) observer.onError(status.asRuntimeException());
      }
    }

    private void frame() {
      if (closed.get()) return;
      rendering.set(true);
      var started = System.nanoTime();
      try {
        if (observer.isCancelled()) { close(); return; }
        heartbeat.check(started);
        if (adaptation == null || targetWidth != width || targetHeight != height || targetFps != maxFps) {
          targetWidth = width; targetHeight = height; targetFps = maxFps;
          var fps = Math.min(maxFps, (int) (530_000_000L / ((long) width * height)) / 5 * 5);
          adaptation = new AdaptivePovQuality(width, height, fps, started);
        }
        adaptation.update(feedback, observer.isReady(), started);
        if (!observer.isReady()) return;
        var captureFuture = bot.povFrameTasks().submit(() -> {
          if (closed.get()) return null;
          var minecraft = bot.minecraft();
          // A respawn or dimension transfer temporarily removes the world and player.
          if (minecraft.player == null || minecraft.level == null) return null;
          var image = VulkanRenderer.renderInteractive(minecraft, adaptation.width(), adaptation.height(), targetWidth, targetHeight, readback);
          try {
            var cursorShape = switch (minecraft.getWindow().currentCursor.toString()) {
              case "ibeam" -> PovFrame.CursorShape.TEXT;
              case "crosshair" -> PovFrame.CursorShape.CROSSHAIR;
              case "pointing_hand" -> PovFrame.CursorShape.POINTER;
              case "resize_ns" -> PovFrame.CursorShape.RESIZE_NS;
              case "resize_ew" -> PovFrame.CursorShape.RESIZE_EW;
              case "resize_all" -> PovFrame.CursorShape.RESIZE_ALL;
              case "not_allowed" -> PovFrame.CursorShape.NOT_ALLOWED;
              default -> PovFrame.CursorShape.ARROW;
            };
            var timestamp = (started - startedAt) / 1000;
            var captured = new Captured(image, readback.pipelined() ? previousScreenOpen : minecraft.gui.screen() != null,
              readback.pipelined() ? previousCursor : cursorShape, readback.pipelined() ? previousTimestamp : timestamp,
              audio.capture(minecraft, audioEnabled, (System.nanoTime() - startedAt) / 1000));
            previousScreenOpen = minecraft.gui.screen() != null;
            previousCursor = cursorShape;
            previousTimestamp = timestamp;
            return image == null ? null : captured;
          } catch (Throwable failure) {
            if (image != null) image.close();
            throw failure;
          }
        });
        Captured frame;
        try { frame = captureFuture.get(30, TimeUnit.SECONDS); }
        catch (Throwable error) {
          captureFuture.thenAccept(late -> { if (late != null) late.image.close(); });
          throw error;
        }
        if (frame == null) return;
        try (var image = frame.image) {
          synchronized (encoderLock) {
            if (closed.get()) return;
            if (encoder == null || encoder.width() != image.width() || encoder.height() != image.height() || encoder.fps() != adaptation.fps()) {
              if (encoder != null) encoder.close();
              encoder = null;
              pendingFrames.clear();
              encoder = new PovVideoEncoder(image.width(), image.height(), adaptation.fps(), format);
            }
            if (closed.get()) return;
            var requestKeyFrame = keyFrameRequested.getAndSet(false);
            if (requestKeyFrame || encoder.bitrate() != adaptation.bitrate()) pendingFrames.clear();
            encoder.bitrate(adaptation.bitrate());
            // Retain metadata only. The encoder consumes mapped pixels before returning.
            pendingFrames.addLast(PovFrame.newBuilder().setTimestampUs(frame.timestampUs)
              .addAllAudio(frame.audio.packets()).setAudioEnabled(frame.audio.enabled()).setAudioError(frame.audio.error())
              .setWidth(image.width()).setHeight(image.height()).setScreenOpen(frame.screenOpen).setCursorShape(frame.cursorShape));
            var result = encoder.encodeStreaming(image.pixels(), frame.timestampUs, requestKeyFrame);
            if (result.isEmpty()) return;
            var encoded = result.orElseThrow();
            // A failed encoder discards buffered inputs when its replacement starts.
            while (pendingFrames.size() > 1 && pendingFrames.getFirst().getTimestampUs() != encoded.timestampUs()) {
              pendingFrames.removeFirst();
            }
            var builder = pendingFrames.removeFirst()
              .setTargetFps(adaptation.fps()).setInputToken(inputToken).setData(ByteString.copyFrom(encoded.data())).setTimestampUs(encoded.timestampUs())
              .setKeyFrame(encoded.keyFrame()).setCodec(encoded.codec())
              .setTargetBitrate((int) encoder.bitrate()).setSequence(++frameSequence);
            var url = openUrl.getAndSet(null);
            if (url != null) builder.setOpenUrl(url);
            var clipboardUpdate = clipboard.getAndSet(null);
            if (clipboardUpdate != null) builder.setClipboard(clipboardUpdate.text).setClipboardSequence(clipboardUpdate.sequence);
            if (!closed.get() && !observer.isCancelled()) {
              synchronized (this) {
                var now = System.nanoTime();
                heartbeat.check(now);
                // The browser can open its input channel only after receiving this capability.
                if (frameSequence == 1) leases.renew(bot.accountProfileId(), owner, token, CONTROL_LEASE_TTL);
                heartbeat.frameSent(now);
              }
              synchronized (observerLock) {
                if (!closed.get() && !observer.isCancelled()) observer.onNext(builder.build());
              }
            }
          }
        }
      } catch (Throwable error) {
        if (close()) {
          synchronized (observerLock) {
            if (!observer.isCancelled()) observer.onError(rpcError(error));
          }
        }
      } finally {
        rendering.set(false);
        if (closed.get()) {
          try { closeEncoder(); }
          finally { releaseReadback(); }
        }
        if (adaptation != null) adaptation.recordFrame(System.nanoTime() - started);
        if (!closed.get()) schedule(Math.max(0, 1_000_000_000L / (adaptation == null ? 60 : adaptation.fps()) - (System.nanoTime() - started)));
      }
    }

    private boolean close() {
      synchronized (lifecycleLock) {
        if (!closed.compareAndSet(false, true)) return false;
        sessions.remove(id, this);
        SoulFireAPI.unregisterListener(BotDisconnectedEvent.class, onBotDisconnected);
        SoulFireAPI.unregisterListener(UserSessionsInvalidatedEvent.class, onSessionsInvalidated);
        SoulFireAPI.unregisterListener(UserPermissionsChangedEvent.class, onPermissionsChanged);
        if (transportClosed != null) transportClosed.removeListener(onTransportClosed);
      }
      if (inputChannel != null) inputChannel.close();
      // Queue input/audio cleanup before another owner can acquire control.
      // Encoder startup and encoding may block; their frame owns final cleanup.
      bot.minecraft().execute(() -> {
        bot.povInput().capture(false);
        bot.minecraft().keyboardHandler.setClipboard("");
        try { audio.close(); }
        finally { if (!rendering.get()) closeReadback(); }
      });
      try { leases.release(bot.accountProfileId(), owner, token); }
      catch (BotControlLeaseManager.InvalidLeaseException ignored) { /* Expired leases already release ownership. */ }
      if (!rendering.get()) closeEncoder();
      return true;
    }

    private void releaseReadback() {
      // An encoder may finish after the bot's game loop has stopped.
      if (bot.isDisconnecting()) closeReadback();
      else bot.minecraft().execute(this::closeReadback);
    }

    private void closeReadback() {
      VulkanRenderer.DEVICE_LOCK.lock();
      try { readback.close(); }
      finally { VulkanRenderer.DEVICE_LOCK.unlock(); }
    }

    private void closeEncoder() {
      synchronized (encoderLock) {
        var previous = encoder;
        encoder = null;
        if (previous != null) previous.close();
      }
    }
  }

  private record ClipboardUpdate(long sequence, String text) {}

  private record Captured(VulkanRenderer.RgbaFrame image, boolean screenOpen, PovFrame.CursorShape cursorShape, long timestampUs, PovAudioStream.Batch audio) {}
}
