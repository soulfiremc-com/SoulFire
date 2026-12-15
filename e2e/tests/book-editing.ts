import { rpcStream } from "@soulfiremc/sdk";
import { Hand } from "@soulfiremc/sdk/generated/soulfire/bot_live_pb";
import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  PovInputEvent_Kind as Kind,
  type PovInputEventSchema,
  PovService,
} from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { Effect, Stream } from "effect";
import {
  randomUuid,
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

type PovInputEventInit = MessageInitShape<typeof PovInputEventSchema>;

const PAGE = "Book page before signing";
const SECOND_PAGE = "Second page before signing";
const EDITED_SECOND_PAGE = `X${SECOND_PAGE.slice(1)}`;
const TITLE = "Book QA";
const text = (value: string) =>
  Array.from(value, (character) => ({
    kind: Kind.CHARACTER,
    code: required(character.codePointAt(0), "a code point"),
  }));
const key = (code: number, modifiers = 0, logicalKey?: string) => [
  { kind: Kind.KEY, code, modifiers, key: logicalKey, action: 1 },
  { kind: Kind.KEY, code, modifiers, key: logicalKey, action: 0 },
];

export default {
  name: "book-editing",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      yield* rcon("forceload add 1344 -16 1376 16");
      yield* rcon("fill 1358 63 -2 1362 63 2 stone");
      yield* rcon("fill 1358 64 -2 1362 67 2 air");
      yield* rcon(`gamemode creative ${BOT_NAME}`);
      yield* placeBot(bot, { x: 1360.5, y: 64, z: 0.5 });
      yield* rcon(`item replace entity ${BOT_NAME} weapon.mainhand with minecraft:writable_book`);
      yield* bot.useItem({ hand: Hand.MAIN });
      yield* Effect.gen(function* () {
        const sessionId = randomUuid();
        const pov = client.service(PovService);
        let sequence = 0n;
        const nextSequence = () => ++sequence;
        let phase = 0;
        let signOpened = 0n;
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
              const input = (
                events: PovInputEventInit[],
                width = 640,
                height = 480,
                clipboard?: string,
              ) =>
                call((signal) =>
                  pov.input(
                    {
                      sessionId,
                      sequence: nextSequence(),
                      captured: true,
                      width,
                      height,
                      inputToken: frame.inputToken,
                      events,
                      clipboard,
                    },
                    { signal },
                  ),
                );
              if (phase === 0 && frame.screenOpen) {
                yield* input(
                  [
                    ...text("Replace"),
                    ...key(81, 2, "a"),
                    ...text(PAGE.slice(0, -1)),
                    ...key(268),
                    ...key(321, 0, "End"),
                    ...key(75, 2, "v"),
                    ...key(267),
                    ...text(SECOND_PAGE),
                    ...key(268, 2),
                    ...key(262, 1),
                  ],
                  640,
                  480,
                  PAGE.slice(-1),
                );
                yield* input([], 320, 240);
                phase = 1;
              } else if (phase === 1 && frame.width === 320 && frame.height === 240) {
                yield* input([...text("X"), ...key(258, 1), ...key(258, 1), ...key(257)], 320, 240);
                signOpened = frame.sequence;
                phase = 2;
              } else if (phase === 2 && frame.sequence >= signOpened + 2n) {
                yield* input([...text(TITLE), ...key(268), ...key(262, 1)], 320, 240);
                yield* input([]);
                phase = 3;
              } else if (phase === 3 && frame.width === 640 && frame.height === 480) {
                yield* input([...text("X"), ...key(257)]);
                phase = 4;
              } else if (phase === 4 && !frame.screenOpen) {
                phase = 5;
                return false;
              }
              return true;
            }),
          ),
        );
        yield* check(phase === 5, "The native book signing screen did not close");
      }).pipe(
        Effect.mapError((error) =>
          CheckFailed.make({ message: `Native book editing failed: ${error.message}` }),
        ),
      );
      yield* eventually(
        rcon(`data get entity ${BOT_NAME} SelectedItem`).pipe(
          Effect.flatMap((book) =>
            check(
              book.includes("minecraft:written_book") &&
                book.includes(`X${TITLE.slice(1)}`) &&
                book.includes(PAGE) &&
                book.includes(EDITED_SECOND_PAGE),
              `POV resize lost the book title, selection, or pages: ${book}`,
            ),
          ),
        ),
        "5 seconds",
      );
    }),
} satisfies E2ETest;
