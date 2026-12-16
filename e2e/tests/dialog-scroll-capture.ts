import { rpcStream } from "@soulfiremc/sdk";
import { BotService } from "@soulfiremc/sdk/generated/soulfire/bot_pb";
import { PovInputEvent_Kind as Kind, PovService } from "@soulfiremc/sdk/generated/soulfire/pov_pb";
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
  call,
} from "../harness.ts";

const OBJECTIVE = "sf_scroll";
// At 320x240, nine rows overflow the body. This point is inside
// the last visible button after scrolling to the bottom.
const click = [
  { kind: Kind.MOVE, x: 0.5, y: 194 / 240 },
  { kind: Kind.BUTTON, code: 0, action: 1 },
  { kind: Kind.BUTTON, code: 0, action: 0 },
];
const scroll = (y: number) => [
  { kind: Kind.MOVE, x: 0.5, y: 0.5 },
  { kind: Kind.SCROLL, y },
];
const resetScore = Effect.gen(function* () {
  yield* rcon(`scoreboard players set ${BOT_NAME} ${OBJECTIVE} 0`);
  yield* rcon(`scoreboard players enable ${BOT_NAME} ${OBJECTIVE}`);
});
const expectScore = (value: number) =>
  eventually(
    rcon(`scoreboard players get ${BOT_NAME} ${OBJECTIVE}`).pipe(
      Effect.flatMap((score) =>
        check(
          score.includes(`has ${value} [`),
          `The native dialog selected the wrong row: expected ${value}, got ${score}`,
        ),
      ),
    ),
    "5 seconds",
  );

export default {
  name: "dialog-scroll-capture",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      yield* rcon("forceload add 2496 0 2511 15");
      yield* rcon("fill 2496 63 0 2511 63 15 stone");
      yield* placeBot(bot, { x: 2504.5, y: 64, z: 8.5 });
      yield* rcon(`scoreboard objectives add ${OBJECTIVE} trigger`, { check: false });
      yield* resetScore;
      yield* rcon(
        `dialog show ${BOT_NAME} ${yield* encodeJson({
          type: "multi_action",
          title: "Scroll QA",
          pause: false,
          after_action: "none",
          columns: 1,
          actions: Array.from({ length: 9 }, (_, index) => ({
            label: `Row ${index + 1}`,
            action: { type: "run_command", command: `trigger ${OBJECTIVE} set ${index + 1}` },
          })),
          exit_action: { label: "Close" },
        })}`,
      );
      const scope = { instanceId: bot.instanceId, botId: bot.id };
      const service = client.service(BotService);
      yield* eventually(
        Effect.tryPromise({
          try: () => service.getDialog(scope),
          catch: (cause) => CheckFailed.make({ message: `Dialog read failed: ${String(cause)}` }),
        }).pipe(Effect.flatMap((state) => check(!!state.dialog, "The scroll dialog did not open"))),
        "5 seconds",
      );
      yield* Effect.gen(function* () {
        const pov = client.service(PovService);
        const sessionId = randomUuid();
        let sequence = 0n;
        let scrolledAt: bigint | undefined;
        const input = (events: NonNullable<Parameters<typeof pov.input>[0]["events"]>) =>
          call((signal) =>
            pov.input(
              {
                sessionId,
                sequence: ++sequence,
                captured: true,
                width: 320,
                height: 240,
                events,
              },
              { signal },
            ),
          );
        let done = false;
        yield* rpcStream("pov.watch", (signal) =>
          pov.watch(
            { ...scope, sessionId, width: 320, height: 240, maxFps: 15 },
            { signal, timeoutMs: 20_000 },
          ),
        ).pipe(
          Stream.runForEachWhile((frame) =>
            Effect.gen(function* () {
              if (!frame.screenOpen) {
                yield* input([]);
                return true;
              }
              if (scrolledAt === undefined) {
                yield* input(scroll(-100));
                scrolledAt = frame.sequence;
                return true;
              }
              if (frame.sequence < scrolledAt + 2n) {
                yield* input([]);
                return true;
              }
              yield* input(click);
              yield* expectScore(9);
              yield* resetScore;
              yield* expectScore(0);
              yield* bot.renderPov({ width: 320, height: 1000, maxDistance: 32, includeHud: true });
              yield* input(click);
              yield* expectScore(9);
              yield* resetScore;
              yield* expectScore(0);
              yield* input([...scroll(100), ...click]);
              yield* expectScore(8);
              done = true;
              return false;
            }),
          ),
        );
        yield* check(done, "The scroll dialog viewer ended early");
      }).pipe(
        Effect.mapError((error) =>
          CheckFailed.make({ message: `Dialog scroll capture failed: ${error.message}` }),
        ),
      );
    }).pipe(
      Effect.ensuring(
        rcon(`dialog clear ${BOT_NAME}`, { check: false }).pipe(
          cleanupAfterTest,
          Effect.andThen(
            rcon(`scoreboard objectives remove ${OBJECTIVE}`, { check: false }).pipe(
              cleanupAfterTest,
            ),
          ),
        ),
      ),
    ),
} satisfies E2ETest;
