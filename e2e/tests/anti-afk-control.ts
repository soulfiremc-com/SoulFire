import { fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { PovService } from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { rpcStream } from "@soulfiremc/sdk";
import { Effect, Stream } from "effect";
import {
  cleanupAfterTest,
  randomUuid,
  BOT_NAME,
  call,
  check,
  type E2ETest,
  eventually,
  placeBot,
  present,
  rcon,
  serverPosition,
} from "../harness.ts";

export default {
  name: "anti-afk-control",
  run: ({ bot, client }) => {
    const instance = client.instance(bot.instanceId);
    const setting = (key: string, value: boolean | { min: number; max: number }) =>
      instance.setConfigEntry({ namespace: "anti-afk", key, value: fromJson(ValueSchema, value) });
    return Effect.gen(function* () {
      yield* rcon(`gamemode creative ${BOT_NAME}`);
      yield* rcon("forceload add 2080 0 2111 31");
      yield* rcon("fill 2080 63 0 2110 63 30 stone");
      yield* placeBot(bot, { x: 2096.5, y: 64, z: 16.5 });
      yield* rcon(`gamemode survival ${BOT_NAME}`);
      yield* setting("delay", { min: 1, max: 1 });
      yield* setting("distance", { min: 2, max: 2 });
      const origin = yield* serverPosition;
      yield* setting("enabled", true);
      // The first timer may still use the default 15-30 second interval.
      yield* eventually(
        serverPosition.pipe(
          Effect.flatMap((position) =>
            check(
              Math.hypot(position.x - origin.x, position.z - origin.z) > 0.25,
              "Anti AFK never moved the idle bot",
            ),
          ),
        ),
        "35 seconds",
        "100 millis",
      );
      yield* setting("enabled", false);
      const service = client.service(PovService);
      const sessionId = randomUuid();
      let sequence = 0n;
      let token = "";
      let captured = false;
      const input = (value = true) =>
        call((signal) =>
          service.input(
            {
              sessionId,
              inputToken: token,
              sequence: ++sequence,
              captured: value,
              width: 640,
              height: 480,
            },
            { signal },
          ),
        );
      // The first frame supplies the input token. Stopping after it closes the stream.
      yield* rpcStream("pov.watch", (signal) =>
        service.watch(
          {
            sessionId,
            instanceId: bot.instanceId,
            botId: bot.id,
            width: 640,
            height: 480,
            maxFps: 15,
          },
          { signal, timeoutMs: 15_000 },
        ),
      ).pipe(
        Stream.runForEachWhile((frame) =>
          Effect.gen(function* () {
            token = frame.inputToken;
            yield* input();
            captured = true;
            yield* Effect.sleep(500);
            const start = yield* serverPosition;
            for (const enabled of [false, true]) {
              yield* setting("enabled", enabled);
              for (let sample = 0; sample < 30; sample++) {
                yield* input();
                yield* Effect.sleep(100);
                const info = yield* bot.info();
                const live = yield* present(info.liveState, "The controlled bot went offline");
                const distance = Math.hypot(live.x - start.x, live.z - start.z);
                yield* check(
                  distance <= 0.05,
                  `Captured bot moved ${distance} blocks with Anti AFK enabled=${enabled}`,
                );
              }
            }
            const native = yield* serverPosition;
            const distance = Math.hypot(native.x - start.x, native.z - start.z);
            yield* check(
              distance <= 0.05,
              `Vanilla observed the controlled bot move ${distance} blocks`,
            );
            return false;
          }),
        ),
        Effect.andThen(
          Effect.suspend(() => check(captured, "The POV stream ended without taking control")),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            yield* setting("enabled", false).pipe(cleanupAfterTest);
            if (token) {
              // Reclaim control if the plugin stole it, so cleanup also stops its path.
              yield* input().pipe(cleanupAfterTest);
              yield* input(false).pipe(cleanupAfterTest);
            }
          }),
        ),
      );
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          for (const cleanup of [
            setting("enabled", false),
            setting("delay", { min: 15, max: 30 }),
            setting("distance", { min: 10, max: 30 }),
            rcon(`gamemode creative ${BOT_NAME}`),
            rcon("fill 2080 63 0 2110 63 30 air"),
            rcon("forceload remove 2080 0 2111 31"),
          ])
            yield* cleanup.pipe(cleanupAfterTest);
        }),
      ),
    );
  },
} satisfies E2ETest;
