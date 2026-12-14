import type { MessageInitShape } from "@bufbuild/protobuf";
import type { SoulFireBot, SoulFireClient } from "@soulfiremc/sdk";
import type { PovFrame, PovInputEventSchema } from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { PovInputEvent_Kind as Kind, PovService } from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { Clock, Duration, Effect, Semaphore, Stream } from "effect";
import { randomUuid, CheckFailed, present } from "./harness.ts";

/** Input for a native screen. Each action is sent after the ones before it. */
export interface NativeInput {
  readonly click: (x: number, y: number) => Effect.Effect<void, CheckFailed>;
  readonly type: (text: string) => Effect.Effect<void, CheckFailed>;
  /** Sends Escape and waits until the game view is back. */
  readonly escape: Effect.Effect<void, CheckFailed>;
}

const inputFailed = (cause: unknown) =>
  CheckFailed.make({
    message: `Native input failed: ${String(cause)}`,
  });

// Each native screen uses GUI scale 3 and logical dimensions 427x240.
export const nativeInput = <E, R>(
  client: SoulFireClient,
  bot: SoulFireBot,
  action: (input: NativeInput) => Effect.Effect<void, E, R>,
): Effect.Effect<void, E | CheckFailed, R> =>
  Effect.scoped(
    Effect.gen(function* () {
      const service = client.service(PovService);
      const sessionId = randomUuid();
      const signal = yield* Effect.abortSignal;
      // The frame stream updates `latest` while the checks below wait for it.
      let latest: PovFrame | undefined;
      let streamError: unknown;
      let sequence = 0n;
      const recordError = (cause: unknown) =>
        Effect.sync(() => {
          if (!signal.aborted) streamError ??= cause;
        });

      yield* Stream.fromAsyncIterable(
        service.watch(
          {
            instanceId: bot.instanceId,
            botId: bot.id,
            sessionId,
            width: 1280,
            height: 720,
            maxFps: 15,
          },
          { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) },
        ),
        (cause) => cause,
      ).pipe(
        Stream.runForEach((frame) =>
          Effect.sync(() => {
            latest = frame;
          }),
        ),
        Effect.catch(recordError),
        Effect.forkScoped,
      );

      // Inputs must reach SoulFire in sequence order, so one runs at a time.
      const sending = yield* Semaphore.make(1);
      const send = (events: MessageInitShape<typeof PovInputEventSchema>[] = [], escape = false) =>
        sending.withPermit(
          Effect.flatMap(present(latest, "Expected a POV frame to be present"), (frame) =>
            Effect.tryPromise({
              try: () =>
                service.input({
                  sessionId,
                  inputToken: frame.inputToken,
                  sequence: ++sequence,
                  captured: true,
                  width: 1280,
                  height: 720,
                  events,
                  escape,
                }),
              catch: inputFailed,
            }),
          ),
        );

      const streamFailed = Effect.suspend(() =>
        streamError === undefined ? Effect.void : Effect.fail(inputFailed(streamError)),
      );
      const until = Effect.fn("nativeInput.until")(function* (
        ready: () => boolean,
        timeout: Duration.Duration,
        message: string,
      ) {
        const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(timeout);
        while (!ready()) {
          yield* streamFailed;
          if ((yield* Clock.currentTimeMillis) > deadline) {
            return yield* inputFailed(message);
          }
          yield* Effect.sleep(25);
        }
        return undefined;
      });

      yield* Effect.sleep(500).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            latest === undefined ? Effect.void : send().pipe(Effect.catch(recordError)),
          ),
        ),
        Effect.forever,
        Effect.forkScoped,
      );

      yield* until(
        () => latest?.screenOpen === true,
        Duration.seconds(10),
        "The native inventory did not render",
      );
      yield* action({
        click: (x, y) =>
          send([
            { kind: Kind.MOVE, x: x / 427, y: y / 240 },
            { kind: Kind.BUTTON, code: 0, action: 1 },
            { kind: Kind.BUTTON, code: 0, action: 0 },
          ]),
        type: (text) =>
          Effect.forEach(
            Array.from(text, (character) => character.codePointAt(0)),
            (code) => present(code, "Expected a code point to be present"),
            { concurrency: 1 },
          ).pipe(
            Effect.flatMap((codes) => send(codes.map((code) => ({ kind: Kind.CHARACTER, code })))),
          ),
        escape: send([], true).pipe(
          Effect.andThen(
            until(
              () => latest?.screenOpen === false,
              Duration.seconds(5),
              "Escape did not return to the game view",
            ),
          ),
        ),
      });
      yield* streamFailed;
    }),
  );
