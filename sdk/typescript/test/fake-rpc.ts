import { Effect, Stream } from "effect";

/** Completes when `signal` aborts, at once when it already has. */
export const aborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback((resume) => {
    const onAbort = () => {
      resume(Effect.void);
    };
    if (signal.aborted) {
      onAbort();
      return Effect.void;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });

/**
 * Serves `stream` from a fake server-streaming method, which must return an `AsyncIterable`.
 * When `signal` aborts, as Connect does when the client cancels the call, the stream ends
 * and its finalizers run.
 */
export const serveStream = <A, E>(
  stream: Stream.Stream<A, E>,
  { signal }: { readonly signal?: AbortSignal } = {},
): AsyncIterable<A> =>
  Stream.toAsyncIterable(
    signal === undefined ? stream : stream.pipe(Stream.interruptWhen(aborted(signal))),
  );
