import { fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { rpcStream } from "@soulfiremc/sdk";
import { PovService } from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { Effect, Stream } from "effect";
import {
  cleanupAfterTest,
  randomUuid,
  BOT_NAME,
  check,
  type E2ETest,
  eventually,
  placeBot,
  rcon,
  serverPosition,
  call,
} from "../harness.ts";

export default {
  name: "auto-jump",
  run: ({ bot, client }) => {
    const instance = client.instance(bot.instanceId);
    const enabled = (value: boolean) =>
      instance.setConfigEntry({
        namespace: "auto-jump",
        key: "enabled",
        value: fromJson(ValueSchema, value),
      });
    return Effect.gen(function* () {
      yield* rcon(`gamemode creative ${BOT_NAME}`);
      yield* rcon("forceload add 2016 0");
      yield* rcon("fill 2016 63 0 2020 63 4 stone");
      yield* placeBot(bot, { x: 2018.5, y: 64, z: 2.5 });
      yield* rcon(`gamemode survival ${BOT_NAME}`);
      yield* instance.setConfigEntry({
        namespace: "auto-jump",
        key: "delay",
        value: fromJson(ValueSchema, { min: 0, max: 0 }),
      });
      yield* enabled(true);
      yield* eventually(
        bot
          .info()
          .pipe(
            Effect.flatMap((info) =>
              check((info.liveState?.y ?? 0) > 64.1, "Automatic jumping never started"),
            ),
          ),
        "8 seconds",
        "25 millis",
      );
      let maximumY = 64;
      let landed = false;
      for (let sample = 0; sample < 80; sample++) {
        const info = yield* bot.info();
        maximumY = Math.max(maximumY, info.liveState?.y ?? 64);
        landed ||= Math.abs((info.liveState?.y ?? 0) - 64) < 0.01;
        yield* Effect.sleep("25 millis");
      }
      const native = yield* serverPosition;
      yield* enabled(false);
      yield* check(
        maximumY <= 65.5 && native.y <= 65.5 && landed,
        `Automatic jumping bypassed native jump physics: max Y=${maximumY}, server Y=${native.y}, landed=${landed}`,
      );
      yield* eventually(
        bot
          .info()
          .pipe(
            Effect.flatMap((info) =>
              check(Math.abs((info.liveState?.y ?? 0) - 64) < 0.01, "The bot did not land"),
            ),
          ),
        "3 seconds",
        "25 millis",
      );
      const service = client.service(PovService);
      const sessionId = randomUuid();
      let sequence = 0n;
      let token = "";
      let captured = false;
      const input = (value: boolean) =>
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
          { signal, timeoutMs: 10_000 },
        ),
      ).pipe(
        Stream.runForEachWhile((frame) =>
          Effect.gen(function* () {
            token = frame.inputToken;
            yield* input(true);
            captured = true;
            yield* enabled(true);
            for (let sample = 0; sample < 60; sample++) {
              if (sample % 10 === 0) yield* input(true);
              const info = yield* bot.info();
              yield* check(
                info.liveState !== undefined && Math.abs(info.liveState.y - 64) < 0.01,
                `Automatic jumping moved a captured bot to Y=${info.liveState?.y}`,
              );
              yield* Effect.sleep(25);
            }
            const nativePosition = yield* serverPosition;
            yield* check(
              Math.abs(nativePosition.y - 64) < 0.01,
              `Vanilla observed a captured bot jumping to Y=${nativePosition.y}`,
            );
            return false;
          }),
        ),
        Effect.andThen(
          Effect.suspend(() => check(captured, "The POV stream ended without taking control")),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            yield* enabled(false).pipe(cleanupAfterTest);
            if (token) yield* input(false).pipe(cleanupAfterTest);
          }),
        ),
      );
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          for (const cleanup of [
            enabled(false),
            instance.setConfigEntry({
              namespace: "auto-jump",
              key: "delay",
              value: fromJson(ValueSchema, { min: 2, max: 5 }),
            }),
            rcon(`gamemode creative ${BOT_NAME}`),
            rcon("fill 2016 63 0 2020 63 4 air"),
            rcon("forceload remove 2016 0"),
          ])
            yield* cleanup.pipe(cleanupAfterTest);
        }),
      ),
    );
  },
} satisfies E2ETest;
