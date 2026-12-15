import { PovService } from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { rpcStream } from "@soulfiremc/sdk";
import { Effect, Number as EffectNumber, Stream } from "effect";
import {
  randomUuid,
  BOT_NAME,
  check,
  CheckFailed,
  type E2ETest,
  eventually,
  placeBot,
  rcon,
} from "../harness.ts";

export default {
  name: "pov-audio",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      yield* rcon("forceload add 1200 -16 1248 16");
      yield* rcon("fill 1218 219 -3 1226 219 3 glass");
      yield* rcon("fill 1218 220 -3 1226 224 3 air");
      yield* placeBot(bot, { x: 1222.5, y: 220, z: 0.5 });
      yield* rcon(`stopsound ${BOT_NAME}`);
      const service = client.service(PovService);
      const sessionId = randomUuid();
      let sequence = 0n;
      let enabled = false;
      let frames = 0;
      let audioEnabled = false;
      let audioError = "";
      let failure: string | undefined;
      const sizes: number[] = [];
      const timestamps: bigint[] = [];
      const recordFailure = (cause: { readonly message: string }) =>
        Effect.sync(() => {
          failure = cause.message;
        });
      const watching = Stream.runForEach(
        rpcStream("pov.watch", (signal) =>
          service.watch(
            {
              instanceId: bot.instanceId,
              botId: bot.id,
              sessionId,
              width: 320,
              height: 180,
              maxFps: 15,
            },
            { signal },
          ),
        ),
        (frame) =>
          Effect.sync(() => {
            frames++;
            audioEnabled = frame.audioEnabled === true;
            audioError = frame.audioError;
            for (const packet of frame.audio) {
              sizes.push(packet.data.length);
              timestamps.push(packet.timestampUs);
            }
          }),
      ).pipe(Effect.matchEffect({ onFailure: recordFailure, onSuccess: Effect.succeed }));
      // Sends input every 250 milliseconds once frames arrive, one request at a time.
      const heartbeat = Effect.suspend(() =>
        frames === 0
          ? Effect.void
          : Effect.tryPromise({
              try: (signal) =>
                service.input(
                  {
                    sessionId,
                    sequence: ++sequence,
                    width: 320,
                    height: 180,
                    audioEnabled: enabled,
                  },
                  { signal },
                ),
              catch: (cause) =>
                CheckFailed.make({
                  message: cause instanceof Error ? cause.message : String(cause),
                }),
            }).pipe(Effect.matchEffect({ onFailure: recordFailure, onSuccess: Effect.succeed })),
      ).pipe(Effect.delay("250 millis"), Effect.forever);
      const ready = (condition: () => boolean, message: string) =>
        eventually(
          Effect.suspend(() =>
            check(
              failure === undefined && !audioError && condition(),
              failure ?? (audioError || message),
            ),
          ),
          "15 seconds",
        );
      yield* Effect.gen(function* () {
        // Closing the scope interrupts both fibers, which aborts their requests.
        yield* Effect.forkScoped(watching);
        yield* Effect.forkScoped(heartbeat);
        yield* ready(() => frames >= 5, "The POV video did not start");
        yield* check(!audioEnabled && sizes.length === 0, "POV audio starts without opt-in");
        enabled = true;
        yield* ready(() => audioEnabled && sizes.length >= 10, "Opt-in audio did not start");
        const rateStart = timestamps.length;
        yield* Effect.sleep("1 second");
        yield* check(
          timestamps.length - rateStart >= 35,
          `POV audio stalled at a 15 FPS video target (${timestamps.length - rateStart} packets/s)`,
        );
        const silentPeak = sizes.reduce(
          (highest, value) => EffectNumber.max(highest, value),
          Number.NEGATIVE_INFINITY,
        );
        sizes.length = 0;
        for (let note = 0; note < 5; note++) {
          yield* rcon(
            `playsound minecraft:block.note_block.pling master ${BOT_NAME} 1222.5 220 0.5 4 1`,
          );
          yield* Effect.sleep("100 millis");
        }
        yield* ready(
          () => sizes.some((size) => size > silentPeak + 50),
          "Server sound never reached the POV audio stream",
        );
        yield* check(
          timestamps.every((timestamp, index) => timestamp > (timestamps[index - 1] ?? -Infinity)),
          "POV audio timestamps regressed",
        );
        enabled = false;
        yield* ready(() => !audioEnabled, "Mute did not stop server audio");
        const mutedCount = sizes.length;
        const mutedFrame = frames;
        yield* ready(() => frames >= mutedFrame + 5, "Video stopped when audio was muted");
        yield* check(sizes.length === mutedCount, "Muted POV continues transmitting audio");
        sizes.length = 0;
        enabled = true;
        yield* ready(() => audioEnabled && sizes.length >= 3, "Audio could not restart after mute");
      }).pipe(Effect.scoped);
    }),
} satisfies E2ETest;
