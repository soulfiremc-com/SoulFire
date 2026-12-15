import {
  BotProtocolService,
  PacketDirection,
} from "@soulfiremc/sdk/generated/soulfire/protocol_pb";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { CheckFailed, check, type E2ETest } from "../harness.ts";

const observationFailed = (cause: unknown) =>
  CheckFailed.make({ message: `Reconnect observation failed: ${String(cause)}` });

export default {
  name: "protocol-reconnect",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      const service = client.service(BotProtocolService);
      const scope = { instanceId: bot.instanceId, botId: bot.id };
      const observed = yield* Effect.gen(function* () {
        const abort = yield* Effect.acquireRelease(
          Effect.sync(() => new AbortController()),
          (controller) =>
            Effect.sync(() => {
              controller.abort();
            }),
        );
        const ready = yield* Deferred.make<undefined, CheckFailed>();
        // The stream below sets these flags while the bot restarts.
        const seen = { information: false, encoded: false };
        const watcher = yield* Stream.fromAsyncIterable(
          service.watchPackets(
            {
              ...scope,
              directions: [PacketDirection.SERVERBOUND],
              names: ["minecraft:client_information", "minecraft:client_tick_end"],
              includeEncodedPacket: true,
            },
            { signal: abort.signal },
          ),
          observationFailed,
        ).pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (
                event.protocolState === "configuration" &&
                event.name === "minecraft:client_information"
              ) {
                seen.information = true;
                seen.encoded = event.encodedPacket.length > 1 && !event.encodedPacketTruncated;
              }
            }).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
          ),
          Stream.takeUntil((event) => seen.information && event.protocolState === "play"),
          Stream.interruptWhen(Effect.sleep("15 seconds")),
          Stream.runDrain,
          Effect.tapError((cause) => Deferred.fail(ready, cause)),
          Effect.forkScoped,
        );
        yield* Deferred.await(ready).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.fail(observationFailed("Packet observation never became ready")),
          }),
        );
        yield* bot.restart().pipe(Effect.mapError(observationFailed));
        yield* Fiber.join(watcher);
        return seen.information && seen.encoded;
      }).pipe(Effect.scoped);
      yield* bot.connect({ readyTimeoutMs: 15_000 });
      yield* check(
        observed,
        "Packet observation lost the new connection's encoded configuration packets",
      );
    }).pipe(Effect.scoped),
} satisfies E2ETest;
