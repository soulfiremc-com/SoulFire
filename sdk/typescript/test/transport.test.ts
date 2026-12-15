import { Deferred, Effect, Fiber, FiberSet, Stream } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "./effect-test.js";
import { aborted } from "./fake-rpc.js";
import { rpc, rpcStream } from "../src/transport.js";

describe("RPC interruption", () => {
  effectTest("aborts a pending unary call", () =>
    Effect.gen(function* () {
      // The SDK calls the fake with a Promise API. The fibers end with the test scope.
      const runPromise = yield* FiberSet.makeRuntimePromise();
      const started = yield* Deferred.make<undefined>();
      let interrupted = false;
      const fiber = yield* rpc("pending", (signal) =>
        runPromise(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true;
              }),
            ),
          ),
          { signal },
        ),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(interrupted).toBe(true);
    }),
  );

  effectTest("aborts a pending stream read before closing its async iterator", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<undefined>();
      const cleanup: string[] = [];
      const source = rpcStream("pending", (signal) =>
        Stream.toAsyncIterable(
          Stream.make(1).pipe(
            Stream.concat(
              Stream.fromEffectDrain(
                reading.pipe(
                  Deferred.succeed(undefined),
                  Effect.andThen(aborted(signal)),
                  Effect.andThen(Effect.sync(() => cleanup.push("abort"))),
                  Effect.andThen(Effect.never),
                ),
              ),
            ),
            // Runs when the SDK closes the async iterator.
            Stream.ensuring(Effect.sync(() => cleanup.push("return"))),
          ),
        ),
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
        Stream.toAsyncIterable(
          Stream.suspend(() => {
            opened += 1;
            return Stream.make(opened, -1);
          }).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                closed += 1;
              }),
            ),
          ),
        ),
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
