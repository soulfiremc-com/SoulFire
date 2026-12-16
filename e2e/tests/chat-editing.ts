import { rpcStream } from "@soulfiremc/sdk";
import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  PovInputEvent_Kind as Kind,
  type PovInputEventSchema,
  PovService,
} from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { Effect, Stream } from "effect";
import {
  cleanupAfterTest,
  randomUuid,
  BOT_NAME,
  CheckFailed,
  check,
  type E2ETest,
  eventually,
  rcon,
  required,
  call,
} from "../harness.ts";

type PovInputEventInit = MessageInitShape<typeof PovInputEventSchema>;

const OBJECTIVE = "sf_e2e_chat";
const text = (value: string) =>
  Array.from(value, (character) => ({
    kind: Kind.CHARACTER,
    code: required(character.codePointAt(0), "a code point"),
  }));
const key = (code: number, modifiers = 0) => [
  { kind: Kind.KEY, code, modifiers, action: 1 },
  { kind: Kind.KEY, code, modifiers, action: 0 },
];

export default {
  name: "chat-editing",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      yield* rcon(`scoreboard objectives add ${OBJECTIVE} trigger`);
      yield* rcon(`scoreboard players set ${BOT_NAME} ${OBJECTIVE} 0`);
      yield* rcon(`scoreboard players enable ${BOT_NAME} ${OBJECTIVE}`);
      yield* Effect.gen(function* () {
        const sessionId = randomUuid();
        const pov = client.service(PovService);
        let sequence = 0n;
        const nextSequence = () => ++sequence;
        let phase = 0;
        const input = (events: PovInputEventInit[], width = 640, height = 480) =>
          call((signal) =>
            pov.input(
              {
                sessionId,
                sequence: nextSequence(),
                captured: true,
                width,
                height,
                events,
              },
              { signal },
            ),
          );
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
            { signal, timeoutMs: 15_000 },
          ),
        ).pipe(
          Stream.runForEachWhile((frame) =>
            Effect.gen(function* () {
              if (phase === 0 && !frame.screenOpen) {
                yield* input(key(84));
                phase = 1;
              } else if (phase === 1 && frame.screenOpen) {
                yield* input([
                  ...text(`/trigger ${OBJECTIVE} set 13`),
                  ...key(269),
                  ...key(263),
                  ...key(263),
                  ...key(262, 1),
                ]);
                yield* input([], 320, 240);
                phase = 2;
              } else if (phase === 2 && frame.width === 320 && frame.height === 240) {
                yield* input([...text("2"), ...key(257)], 320, 240);
                phase = 3;
              } else if (phase === 3 && !frame.screenOpen) {
                phase = 4;
                return false;
              }
              return true;
            }),
          ),
        );
        yield* check(phase === 4, "The chat screen did not submit and close");
      }).pipe(
        Effect.mapError((error) =>
          CheckFailed.make({ message: `Native chat editing failed: ${error.message}` }),
        ),
      );
      yield* eventually(
        rcon(`scoreboard players get ${BOT_NAME} ${OBJECTIVE}`).pipe(
          Effect.flatMap((score) =>
            check(/has 23 \[/u.test(score), `POV resize changed the edited command: ${score}`),
          ),
        ),
        "5 seconds",
      );
    }).pipe(
      Effect.ensuring(
        rcon(`scoreboard objectives remove ${OBJECTIVE}`, { check: false }).pipe(cleanupAfterTest),
      ),
    ),
} satisfies E2ETest;
