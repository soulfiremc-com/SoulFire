import { Deferred, Effect, Fiber, Stream } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "./effect-test.js";
import { rpc, rpcStream } from "../src/transport.js";

describe("RPC interruption", () => {
  effectTest("aborts a pending unary call", () =>
    Effect.gen(function* () {
      const services = yield* Effect.context();
      const runPromise = Effect.runPromiseWith(services);
      const started = yield* Deferred.make<undefined>();
      let aborted = false;
      const fiber = yield* rpc("pending", (signal) =>
        runPromise(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                aborted = true;
              }),
            ),
          ),
          { signal },
        ),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(aborted).toBe(true);
    }),
  );

  effectTest("aborts a pending stream read before closing its async iterator", () =>
    Effect.gen(function* () {
      const services = yield* Effect.context();
      const runPromise = Effect.runPromiseWith(services);
      const reading = yield* Deferred.make<undefined>();
      const cleanup: string[] = [];
      const source = rpcStream("pending", (signal) =>
        (async function* () {
          try {
            yield 1;
            await runPromise(
              Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    cleanup.push("abort");
                  }),
                ),
              ),
              { signal },
            );
          } finally {
            cleanup.push("return");
          }
        })(),
      );
      const fiber = yield* source.pipe(Stream.runDrain, Effect.forkScoped);
      yield* Deferred.await(reading);
      yield* Fiber.interrupt(fiber).pipe(Effect.timeout("1 second"));
      expect(cleanup).toStrictEqual(["abort", "return"]);
    }),
  );

  effectTest("opens a fresh RPC for each stream consumer and closes early readers", () =>
    Effect.gen(function* () {
      let opened = 0;
      let closed = 0;
      const source = rpcStream("repeat", () =>
        (async function* () {
          opened += 1;
          try {
            yield opened;
            yield -1;
          } finally {
            closed += 1;
          }
        })(),
      );
      const result = yield* source.pipe(Stream.take(1), Stream.runCollect);
      const first = [...result];
      const result1 = yield* source.pipe(Stream.take(1), Stream.runCollect);
      const second = [...result1];
      expect(first).toStrictEqual([1]);
      expect(second).toStrictEqual([2]);
      expect(closed).toBe(2);
    }),
  );
});
