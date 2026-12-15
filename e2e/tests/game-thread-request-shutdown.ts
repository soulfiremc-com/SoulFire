import { BotRuntimeState } from "@soulfiremc/sdk/generated/soulfire/bot_pb";
import { Duration, Effect, Fiber } from "effect";
import { check, type E2ETest, eventually } from "../harness.ts";

export default {
  name: "game-thread-request-shutdown",
  run: ({ bot }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const control = { polling: true };
        let slowestRequestMs = 0;
        let requests = 0;
        const poll = Effect.gen(function* () {
          while (control.polling) {
            // Reads may succeed or report that the connection is unavailable. Neither may hang.
            const [elapsed] = yield* bot.world
              .player({ timeoutMs: 15_000 })
              .pipe(Effect.result, Effect.timed);
            slowestRequestMs = Math.max(slowestRequestMs, Duration.toMillis(elapsed));
            requests++;
            yield* Effect.sleep(10);
          }
        });
        const readers = yield* Effect.forEach([1, 2, 3, 4], () => Effect.forkScoped(poll), {
          concurrency: "unbounded",
        });
        const finish = Effect.suspend(() => {
          control.polling = false;
          return Fiber.joinAll(readers);
        });
        yield* Effect.addFinalizer(() => finish);
        for (let cycle = 0; cycle < 6; cycle++) {
          const epoch = (yield* bot.world.player()).connectionEpoch;
          yield* bot.restart();
          yield* eventually(
            bot
              .status()
              .pipe(
                Effect.flatMap((status) =>
                  check(status.runtimeState === BotRuntimeState.RUNNING, "Bot has not restarted"),
                ),
              ),
            "30 seconds",
            "50 millis",
          );
          yield* eventually(
            bot.world
              .player()
              .pipe(
                Effect.flatMap((player) =>
                  check(player.connectionEpoch !== epoch, "Still observing the old game thread"),
                ),
              ),
            "5 seconds",
            "50 millis",
          );
        }
        yield* finish;
        yield* check(requests > 0, "No concurrent world requests completed");
        yield* check(
          slowestRequestMs < 2000,
          `A world request waited ${Math.round(slowestRequestMs)} ms during shutdown`,
        );
      }),
    ),
} satisfies E2ETest;
