import { describe, expect } from "bun:test";
import { Cause, Deferred, Effect, Fiber, Stream } from "effect";

import { effectTest } from "./effect-test.js";
import { aborted, serveStream } from "./fake-rpc.js";

describe("aborted", () => {
  effectTest("completes when the signal aborts", () => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const completed = yield* Deferred.make<undefined>();
      const fiber = yield* aborted(controller.signal).pipe(
        Effect.ensuring(Deferred.succeed(completed, undefined)),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      const finished = yield* Deferred.isDone(completed);
      expect(finished).toBe(false);
      controller.abort();
      yield* Fiber.join(fiber);
    });
  });

  effectTest("completes at once for an aborted signal", () =>
    aborted(AbortSignal.abort()).pipe(Effect.timeout("1 second")),
  );
});

describe("serveStream", () => {
  effectTest("yields every element of the stream", () =>
    Effect.gen(function* () {
      const values = yield* Stream.fromAsyncIterable(
        serveStream(Stream.make(1, 2, 3)),
        (cause) => new Cause.UnknownError(cause),
      ).pipe(Stream.runCollect);
      expect(values).toStrictEqual([1, 2, 3]);
    }),
  );

  effectTest("ends the stream and runs its finalizers when the signal aborts", () => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const released = yield* Deferred.make<undefined>();
      const iterator = serveStream(
        Stream.make(1).pipe(
          Stream.concat(Stream.never),
          Stream.ensuring(Deferred.succeed(released, undefined)),
        ),
        controller,
      )[Symbol.asyncIterator]();
      const first = yield* Effect.promise(() => iterator.next());
      expect(first).toStrictEqual({ done: false, value: 1 });
      // Read while the stream waits, as Connect does until the client cancels.
      const pending = yield* Effect.forkChild(
        Effect.promise(() => iterator.next()),
        {
          startImmediately: true,
        },
      );
      controller.abort();
      const last = yield* Fiber.join(pending);
      expect(last).toStrictEqual({ done: true, value: undefined });
      yield* Deferred.await(released);
    });
  });
});
