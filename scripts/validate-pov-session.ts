// Opt-in live test, invoked by validate-vulkan-container.py --interactive.
import assert from "node:assert/strict";
import { createClient } from "@connectrpc/connect";
import { createGrpcWebTransport } from "@connectrpc/connect-web";
import { create } from "@bufbuild/protobuf";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Cause,
  Clock,
  Config,
  Console,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { WorldService } from "../sdk/typescript/src/generated/soulfire/world_pb";
import { BotService } from "../sdk/typescript/src/generated/soulfire/bot_pb";
import {
  PovService,
  PovFrame_CursorShape as CursorShape,
  PovInputEventSchema,
  PovInputEvent_Kind as Kind,
  type PovFrame,
} from "../sdk/typescript/src/generated/soulfire/pov_pb";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class PovSessionFailed extends Schema.TaggedError<
  PovSessionFailed,
  { readonly brand: unique symbol }
>()("PovSessionFailed", { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) }) {}

// Usage: validate-pov-session.ts <url> <instance-id> <bot-id> <other-bot-id> <output-dir> [mode]
const args = process.argv.slice(2);
function argument(index: number, name: string): string {
  const value = args[index];
  assert.ok(value, `The ${name} argument is required`);
  return value;
}
const url = argument(0, "url");
const instanceId = argument(1, "instance ID");
const botId = argument(2, "bot ID");
const otherBotId = argument(3, "other bot ID");
const output = argument(4, "output directory");
const mode = args[5];
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const printJson = (value: unknown) => encodeJson(value).pipe(Effect.flatMap(Console.log));

let token: string | undefined;
const transport = createGrpcWebTransport({
  baseUrl: url,
  interceptors: [
    (next) => (request) => {
      request.header.set("Authorization", `Bearer ${token}`);
      return next(request);
    },
  ],
});
const bots = createClient(BotService, transport);
const pov = createClient(PovService, transport);
let sessionId: string;
let latest: PovFrame | undefined;
let latestKey: PovFrame | undefined;
let frameCount = 0;
let encodedBytes = 0;
let keyFrames = 0;
let streamError: unknown;
let sequence = 0n;
let captured = false;
let height = 360,
  width = 640;
// The heartbeat skips its input while another input is running.
let busy = false;
let deliveryDelayMs = 0;
let inputs: Semaphore.Semaphore;

const rpc = <A>(call: () => Promise<A>) =>
  Effect.tryPromise({
    try: call,
    catch: (cause) =>
      PovSessionFailed.make({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

const until = Effect.fn("until")(function* (check: () => boolean, message: string) {
  const deadline = (yield* Clock.currentTimeMillis) + 15_000;
  while (!check()) {
    if (streamError !== undefined) {
      return yield* PovSessionFailed.make({
        message: streamError instanceof Error ? streamError.message : "The POV stream failed",
        cause: streamError,
      });
    }
    assert.ok((yield* Clock.currentTimeMillis) < deadline, message);
    yield* Effect.sleep(50);
  }
  return undefined;
});

const watch = (signal: AbortSignal) =>
  Stream.fromAsyncIterable(
    pov.watch({ instanceId, botId, sessionId, width, height }, { signal }),
    (cause) => cause,
  ).pipe(
    Stream.runForEach((frame) =>
      Effect.sync(() => {
        assert.ok(frame.data.length > 0, "Encoded access unit must not be empty");
        if (!latest || frame.width !== latest.width || frame.height !== latest.height)
          assert.ok(frame.keyFrame, "New dimensions must start with a keyframe");
        if (latest)
          assert.ok(
            frame.timestampUs > latest.timestampUs,
            "Video timestamps must increase across resize",
          );
        latest = frame;
        frameCount++;
        encodedBytes += frame.data.length;
        if (frame.keyFrame) {
          keyFrames++;
          latestKey = frame;
        }
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        if (!signal.aborted) streamError = Cause.squash(cause);
      }),
    ),
  );

const input = (
  events: Parameters<typeof create<typeof PovInputEventSchema>>[1][] = [],
  requestKeyFrame = false,
) =>
  inputs.withPermit(
    Effect.suspend(() => {
      busy = true;
      return rpc(() =>
        pov.input({
          sessionId,
          sequence: ++sequence,
          captured,
          feedback:
            mode === "adaptive"
              ? {
                  receivedSequence: latest?.sequence ?? 0n,
                  deliveryDelayMs,
                  decoderQueueSize: 0,
                  decoderRecoveries: 0,
                }
              : undefined,
          requestKeyFrame,
          width,
          height,
          events: events.map((event) => create(PovInputEventSchema, event)),
        }),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          busy = false;
        }),
      ),
    ),
  );

const liveState = Effect.fn("liveState")(function* (id: string = botId) {
  const { liveState: state } = yield* rpc(() => bots.getBotInfo({ instanceId, botId: id }));
  assert.ok(state, "Bot info must include the live state");
  return state;
});

function currentFrame() {
  assert.ok(latest, "A POV frame must have arrived");
  return latest;
}

const saveFrame = Effect.fn("saveFrame")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const before = currentFrame().sequence;
  yield* input([], true);
  yield* until(
    () => !!latestKey && latestKey.sequence > before,
    "Requested recovery keyframe must arrive",
  );
  const encodedPath = `${output}/${name}.h264`;
  assert.ok(latestKey, "A recovery keyframe must have arrived");
  yield* fs.writeFile(encodedPath, latestKey.data);
  // Decode independently on the validation host. The container needs no FFmpeg packages.
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(
      "ffmpeg",
      ["-v", "error", "-y", "-i", encodedPath, "-frames:v", "1", `${output}/${name}.jpg`],
      { stderr: "inherit" },
    ),
  );
  if (exitCode !== 0) {
    return yield* PovSessionFailed.make({ message: `ffmpeg exited with ${exitCode}` });
  }
  return undefined;
});

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* until(() => !!latest, "No first frame");
  const heartbeat = yield* Effect.sleep(500).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        busy
          ? Effect.void
          : input().pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  streamError = error;
                }),
              ),
            ),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  if (mode === "transition") {
    yield* fs.writeFileString(`${output}/transition-ready`, "");
    const deadline = (yield* Clock.currentTimeMillis) + 60_000;
    while (
      (yield* rpc(() => bots.getBotInfo({ instanceId, botId }))).liveState?.dimension !==
      "minecraft:the_nether"
    ) {
      assert.equal(streamError, undefined, "World transfer must not end the stream");
      assert.ok((yield* Clock.currentTimeMillis) < deadline, "Dimension transfer did not complete");
      yield* Effect.sleep(100);
    }
    const framesAtTransfer = frameCount;
    yield* until(
      () => frameCount > framesAtTransfer + 10,
      "Frames must continue in the new dimension",
    );
    yield* saveFrame("interactive-nether");
    assert.equal(streamError, undefined, "Dimension changes must preserve the session");
    yield* printJson({
      dimensionTransfer: true,
      framesAfterTransfer: frameCount - framesAtTransfer,
    });
  } else if (mode === "adaptive") {
    const initial = currentFrame().targetBitrate;
    assert.ok(initial > 0);
    yield* until(
      () => currentFrame().targetBitrate > initial,
      "Healthy delivery must increase target bitrate",
    );
    const raised = currentFrame().targetBitrate;
    deliveryDelayMs = 250;
    yield* until(
      () => currentFrame().targetBitrate < raised,
      "Delivery backlog must lower target bitrate",
    );
    const lowered = currentFrame().targetBitrate;
    deliveryDelayMs = 0;
    yield* saveFrame("interactive-adaptive-bitrate");
    yield* until(
      () => currentFrame().targetBitrate > lowered,
      "Healthy delivery must recover target bitrate",
    );
    yield* printJson({
      adaptiveBitrate: true,
      initial,
      raised,
      lowered,
      recovered: currentFrame().targetBitrate,
    });
  } else if (mode === "cursor") {
    captured = true;
    yield* input([
      { kind: Kind.KEY, code: 256, action: 1 },
      { kind: Kind.KEY, code: 256, action: 0 },
    ]);
    yield* until(() => !!latest?.screenOpen, "Escape must open the pause menu");
    for (let y = 0.2; y <= 0.8 && latest?.cursorShape !== CursorShape.POINTER; y += 0.05) {
      const before = currentFrame().sequence;
      yield* input([{ kind: Kind.MOVE, x: 0.5, y }]);
      yield* until(() => currentFrame().sequence > before + 2n, "Cursor hover must render");
    }
    assert.equal(
      latest?.cursorShape,
      CursorShape.POINTER,
      "Pause buttons must request a pointing hand",
    );
    yield* saveFrame("interactive-pointer-cursor");
    yield* input([
      { kind: Kind.KEY, code: 256, action: 1 },
      { kind: Kind.KEY, code: 256, action: 0 },
    ]);
    yield* until(() => latest?.screenOpen === false, "Escape must close the pause menu");
    yield* input([
      { kind: Kind.KEY, code: 84, action: 1 },
      { kind: Kind.KEY, code: 84, action: 0 },
    ]);
    yield* until(() => !!latest?.screenOpen, "Chat must open");
    yield* input([{ kind: Kind.MOVE, x: 0.3, y: 0.975 }]);
    yield* until(
      () => latest?.cursorShape === CursorShape.TEXT,
      "Chat input must request a text cursor",
    );
    yield* saveFrame("interactive-text-cursor");
    yield* rpc(() =>
      pov.input({
        sessionId,
        sequence: ++sequence,
        width,
        height,
        captured,
        clipboard: "SoulFire clipboard validation",
      }),
    );
    yield* input([
      { kind: Kind.KEY, code: 257, action: 1 },
      { kind: Kind.KEY, code: 257, action: 0 },
    ]);
    yield* until(() => latest?.screenOpen === false, "Closing chat must hide the cursor");
    yield* printJson({ pointingCursor: true, textCursor: true, hiddenInWorld: true });
  } else if (mode === "world") {
    captured = true;
    yield* input([{ kind: Kind.SCROLL, y: 1 }]);
    yield* Effect.sleep(200);
    assert.equal(
      (yield* liveState()).selectedHotbarSlot,
      8,
      "Wheel must select the previous hotbar slot",
    );
    yield* input([
      { kind: Kind.KEY, code: 49, action: 1 },
      { kind: Kind.KEY, code: 49, action: 0 },
    ]);
    yield* Effect.sleep(100);
    yield* input([
      { kind: Kind.BUTTON, code: 2, action: 1 },
      { kind: Kind.BUTTON, code: 2, action: 0 },
    ]);
    yield* Effect.sleep(250);
    const selected = (yield* liveState()).selectedHotbarSlot;
    const inventory = yield* rpc(() => bots.getInventoryState({ instanceId, botId }));
    assert.equal(
      inventory.slots.find((slot) => slot.slot === 36 + selected)?.itemId,
      "minecraft:chest",
      "Middle click must pick the target block",
    );
    yield* input([
      { kind: Kind.BUTTON, code: 1, action: 1 },
      { kind: Kind.BUTTON, code: 1, action: 0 },
    ]);
    yield* until(() => !!latest?.screenOpen, "Right click must open a chest");
    yield* saveFrame("interactive-chest");
    yield* input([
      { kind: Kind.KEY, code: 256, action: 1 },
      { kind: Kind.KEY, code: 256, action: 0 },
    ]);
    yield* until(() => latest?.screenOpen === false, "Escape must close the chest");
    yield* input([
      { kind: Kind.BUTTON, code: 0, action: 1 },
      { kind: Kind.BUTTON, code: 0, action: 0 },
    ]);
    yield* Effect.sleep(250);
    const world = createClient(WorldService, transport);
    const block = yield* rpc(() =>
      world.getWorldBlock({
        instanceId,
        botId,
        position: { x: 0, y: -60, z: 4 },
      }),
    );
    assert.equal(block.block?.blockId, "minecraft:air", "Left click must break the target block");
    yield* rpc(() =>
      pov.input({
        sessionId,
        sequence: ++sequence,
        width,
        height,
        captured: false,
        escape: true,
      }),
    );
    captured = false;
    yield* until(() => !!latest?.screenOpen, "Escape must open the pause menu from the world");
    yield* rpc(() =>
      pov.input({
        sessionId,
        sequence: ++sequence,
        width,
        height,
        captured: false,
        escape: true,
      }),
    );
    yield* until(() => latest?.screenOpen === false, "Escape must close the pause menu");
    captured = true;
    const tapJump = () =>
      Effect.gen(function* () {
        yield* input([{ kind: Kind.KEY, code: 32, action: 1 }]);
        yield* Effect.sleep(80);
        yield* input([{ kind: Kind.KEY, code: 32, action: 0 }]);
        yield* Effect.sleep(80);
      });
    yield* tapJump();
    yield* tapJump();
    yield* Effect.sleep(400);
    yield* input([{ kind: Kind.KEY, code: 32, action: 1 }]);
    yield* Effect.sleep(600);
    yield* input([{ kind: Kind.KEY, code: 32, action: 0 }]);
    yield* Effect.sleep(600);
    const airborne = yield* liveState();
    yield* Effect.sleep(600);
    const hovering = yield* liveState();
    assert.ok(hovering.y > -58, "Double jump must enable flight and Space must ascend");
    assert.ok(Math.abs(hovering.y - airborne.y) < 0.1, "Flying must hover after releasing Space");
    yield* tapJump();
    yield* tapJump();
    yield* Effect.sleep(1500);
    const landed = yield* liveState();
    assert.ok(landed.y < hovering.y - 1, "Double jump must disable flight");
    yield* printJson({
      escapeMenu: true,
      doubleJumpFlight: true,
      middleClick: true,
      rightClick: true,
      leftClick: true,
      hotbarScroll: true,
    });
  } else {
    const before = yield* liveState();
    const otherBefore = yield* liveState(otherBotId);
    captured = true;
    yield* input([{ kind: Kind.KEY, code: 87, action: 1 }]);
    yield* Effect.sleep(1100);
    yield* input([{ kind: Kind.KEY, code: 87, action: 0 }]);
    const after = yield* liveState();
    const otherAfter = yield* liveState(otherBotId);
    assert.ok(
      Math.hypot(after.x - before.x, after.z - before.z) > 0.5,
      "W must move the controlled bot",
    );
    assert.ok(
      Math.hypot(otherAfter.x - otherBefore.x, otherAfter.z - otherBefore.z) < 0.05,
      "Input must not move another bot",
    );
    yield* input([{ kind: Kind.MOVE, relative: true, x: 100, y: 30 }]);
    yield* Effect.sleep(250);
    const rotated = yield* liveState();
    assert.notEqual(rotated.yRot, after.yRot, "Relative mouse movement must rotate the bot");
    yield* input([
      { kind: Kind.KEY, code: 69, action: 1 },
      { kind: Kind.KEY, code: 69, action: 0 },
    ]);
    yield* until(() => !!latest?.screenOpen, "E must open the inventory");
    yield* saveFrame("interactive-inventory");
    // At GUI scale 1, the first hotbar slot is at the inventory's (8, 142) offset.
    yield* input([
      { kind: Kind.MOVE, x: 248 / 640, y: 247 / 360 },
      { kind: Kind.BUTTON, code: 0, action: 1 },
      { kind: Kind.BUTTON, code: 0, action: 0 },
    ]);
    yield* Effect.sleep(200);
    assert.ok(
      (yield* rpc(() => bots.getInventoryState({ instanceId, botId }))).carriedItem,
      "Native inventory clicks must pick up an item",
    );
    yield* input([
      { kind: Kind.BUTTON, code: 0, action: 1 },
      { kind: Kind.BUTTON, code: 0, action: 0 },
    ]);
    yield* input([
      { kind: Kind.KEY, code: 69, action: 1 },
      { kind: Kind.KEY, code: 69, action: 0 },
    ]);
    yield* until(() => latest?.screenOpen === false, "E must close the inventory");
    const afterInventory = yield* liveState();
    assert.equal(
      afterInventory.yRot,
      rotated.yRot,
      "Inventory interaction must not turn the camera",
    );
    assert.equal(
      afterInventory.xRot,
      rotated.xRot,
      "Inventory interaction must not tilt the camera",
    );
    width = 800;
    height = 450;
    yield* input();
    yield* until(
      () => latest?.width === 800 && latest.height === 450,
      "Live resize must change the encoded frame dimensions",
    );
    yield* saveFrame("interactive-world");
    // Losing capture while W is held must release it even without a keyup event.
    yield* input([{ kind: Kind.KEY, code: 87, action: 1 }]);
    captured = false;
    yield* input();
    yield* Effect.sleep(300);
    const stopped = yield* liveState();
    yield* Effect.sleep(500);
    const still = yield* liveState();
    assert.ok(
      Math.hypot(still.x - stopped.x, still.z - stopped.z) < 0.05,
      "Release must stop held movement",
    );
    assert.ok(frameCount > 10, "Continuous frame delivery");
    // Keep the stream alive beyond the HTTP server's normal request timeout.
    yield* Effect.sleep(11_000);
    assert.equal(streamError, undefined, "An active session must not hit the ordinary RPC timeout");
    yield* saveFrame("interactive-world-settled");
    yield* Fiber.interrupt(heartbeat);
    captured = true;
    yield* input([{ kind: Kind.KEY, code: 87, action: 1 }]);
    yield* until(() => !!streamError, "Missing heartbeats must terminate the stream");
    yield* Effect.sleep(300);
    const timedOut = yield* liveState();
    yield* Effect.sleep(500);
    const afterTimeout = yield* liveState();
    assert.ok(
      timedOut.health > 0 && afterTimeout.health > 0,
      "The timeout probe must remain alive",
    );
    assert.equal(
      afterTimeout.health,
      timedOut.health,
      "Damage must not interfere with the movement check",
    );
    const positions = yield* encodeJson(
      [timedOut, afterTimeout].map(({ x, y, z, health }) => ({ x, y, z, health })),
    );
    assert.ok(
      Math.hypot(afterTimeout.x - timedOut.x, afterTimeout.z - timedOut.z) < 0.05,
      `Heartbeat timeout must release held movement: ${positions}`,
    );
    yield* printJson({
      frameCount,
      encodedBytes,
      keyFrames,
      bytesPerFrame: Math.round(encodedBytes / frameCount),
      movement: true,
      isolatedBots: true,
      mouseLook: true,
      inventoryClick: true,
      liveResize: true,
      releaseHeldKeys: true,
      heartbeatTimeout: true,
      longSession: true,
    });
  }
});

const main = Effect.gen(function* () {
  inputs = yield* Semaphore.make(1);
  sessionId = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
  const configuredToken = yield* Config.option(Config.String("SF_POV_TEST_TOKEN"));
  token = Option.getOrUndefined(configuredToken);
  assert.ok(token);
  const signal = yield* Effect.abortSignal;
  yield* Effect.forkScoped(watch(signal));
  yield* program;
});

NodeRuntime.runMain(
  main.pipe(Effect.scoped, Effect.provide([NodeServices.layer, SecureRandom.layerWebCrypto])),
);
