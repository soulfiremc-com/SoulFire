import { rpcStream } from "@soulfiremc/sdk";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { BlockFace, Hand } from "@soulfiremc/sdk/generated/soulfire/bot_live_pb";
import {
  PovInputEvent_Kind as Kind,
  type PovInputEventSchema,
  PovService,
} from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { Effect, Stream } from "effect";
import {
  cleanupAfterTest,
  randomUuid,
  encodeJson,
  BOT_NAME,
  CheckFailed,
  check,
  type E2ETest,
  eventually,
  placeBot,
  rcon,
  required,
  call,
} from "../harness.ts";

const key = (code: number, modifiers = 0) => [
  { kind: Kind.KEY, code, modifiers, action: 1 },
  { kind: Kind.KEY, code, modifiers, action: 0 },
];
const text = (value: string) =>
  Array.from(value, (character) => ({
    kind: Kind.CHARACTER,
    code: required(character.codePointAt(0), "a code point"),
  }));

export default {
  name: "sign-editing",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      yield* rcon("forceload add 2464 -16 2496 16");
      yield* rcon("fill 2478 63 -2 2483 63 2 stone");
      yield* rcon("fill 2478 64 -2 2483 68 2 air");
      yield* rcon(`gamemode creative ${BOT_NAME}`);
      for (const hanging of [false, true]) {
        const y = hanging ? 65 : 64;
        if (hanging) yield* rcon("setblock 2481 66 0 stone");
        yield* rcon(
          `setblock 2481 ${y} 0 ${hanging ? "oak_hanging_sign" : "oak_sign"}[rotation=4]`,
        );
        for (const side of ["front", "back"]) {
          yield* placeBot(
            bot,
            { x: side === "front" ? 2480.5 : 2482.5, y: 64, z: 0.5 },
            side === "front" ? -90 : 90,
          );
          yield* bot.interactBlock({
            position: { x: 2481, y, z: 0 },
            face: side === "front" ? BlockFace.WEST : BlockFace.EAST,
            hand: Hand.MAIN,
          });
          const width = side === "front" ? 320 : 200;
          const height = side === "front" ? 180 : 300;
          // Native minimum layouts are 427x240 and 320x480, respectively.
          const guiHeight = side === "front" ? 240 : 480;
          yield* Effect.gen(function* () {
            const sessionId = randomUuid();
            const pov = client.service(PovService);
            let sequence = 0n;
            const nextSequence = () => ++sequence;
            let phase = 0;
            let clicked = 0n;
            yield* rpcStream("pov.watch", (signal) =>
              pov.watch(
                {
                  instanceId: bot.instanceId,
                  botId: bot.id,
                  sessionId,
                  width: 640,
                  height: 480,
                  maxFps: 15,
                },
                { signal, timeoutMs: 25_000 },
              ),
            ).pipe(
              Stream.runForEachWhile((frame) =>
                Effect.gen(function* () {
                  const input = (
                    events: MessageInitShape<typeof PovInputEventSchema>[],
                    w = 640,
                    h = 480,
                  ) =>
                    call((signal) =>
                      pov.input(
                        {
                          sessionId,
                          inputToken: frame.inputToken,
                          sequence: nextSequence(),
                          captured: true,
                          width: w,
                          height: h,
                          events,
                        },
                        { signal },
                      ),
                    );
                  if (phase === 0 && frame.screenOpen) {
                    yield* input([
                      ...text(side),
                      ...key(257),
                      ...text("1234"),
                      ...key(268),
                      ...key(262),
                      ...key(262, 1),
                      ...key(262, 1),
                    ]);
                    yield* input([], width, height);
                    phase = 1;
                  } else if (phase === 1 && frame.width === width && frame.height === height) {
                    yield* input(
                      [
                        ...text("X"),
                        ...key(257),
                        ...text("third"),
                        ...key(264),
                        ...text("last"),
                        ...key(265),
                        ...key(268),
                        ...key(269, 1),
                      ],
                      width,
                      height,
                    );
                    yield* input([]);
                    phase = 2;
                  } else if (phase === 2 && frame.width === 640 && frame.height === 480) {
                    yield* input(text("final"));
                    yield* input([], width, height);
                    phase = 3;
                  } else if (phase === 3 && frame.width === width && frame.height === height) {
                    yield* input(
                      [
                        { kind: Kind.MOVE, x: 0.5, y: (guiHeight / 4 + 154) / guiHeight },
                        { kind: Kind.BUTTON, code: 0, action: 1 },
                        { kind: Kind.BUTTON, code: 0, action: 0 },
                      ],
                      width,
                      height,
                    );
                    clicked = frame.sequence;
                    phase = 4;
                  } else if (phase === 4) {
                    if (!frame.screenOpen) {
                      phase = 5;
                      return false;
                    }
                    yield* check(
                      frame.sequence <= clicked + 15n,
                      "The native Done button did not close the sign editor",
                    );
                    yield* input([], width, height);
                  }
                  return true;
                }),
              ),
            );
            yield* check(phase === 5, "The native sign editor did not close after clicking Done");
          }).pipe(
            Effect.mapError((error) =>
              CheckFailed.make({
                message: `${hanging ? "Hanging" : "Standing"} sign ${side}: ${error.message}`,
              }),
            ),
          );
          yield* eventually(
            rcon(`data get block 2481 ${y} 0 ${side}_text.messages`).pipe(
              Effect.flatMap((response) =>
                Effect.gen(function* () {
                  const expected = yield* encodeJson([side, "1X4", "final", "last"]);
                  yield* check(
                    response.slice(response.indexOf("[")).replaceAll(", ", ",") === expected,
                    `Sign editing or resize changed the saved lines: ${response}`,
                  );
                }),
              ),
            ),
            "5 seconds",
          );
        }
        yield* rcon(`setblock 2481 ${y} 0 air`);
      }
    }).pipe(
      Effect.ensuring(
        rcon("fill 2478 64 -2 2483 68 2 air", { check: false }).pipe(
          cleanupAfterTest,
          Effect.andThen(
            rcon("forceload remove 2464 -16 2496 16", { check: false }).pipe(cleanupAfterTest),
          ),
        ),
      ),
    ),
} satisfies E2ETest;
