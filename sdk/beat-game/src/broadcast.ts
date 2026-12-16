import { TaggedError as TaggedFailure } from "effect/Schema";
import { Schema, type Cause, Effect, Queue, Semaphore, Stream } from "effect";

class ReplaySizeError extends TaggedFailure<ReplaySizeError, { readonly brand: unique symbol }>()(
  "ReplaySizeError",
  { message: Schema.String },
) {}

export class ReplayBroadcast<A> {
  private readonly replay: number;
  readonly #history: A[] = [];
  readonly #subscribers = new Set<Queue.Enqueue<A, Cause.Done>>();
  readonly #mutex: Semaphore.Semaphore;
  #ended = false;

  private constructor(replay: number, mutex: Semaphore.Semaphore) {
    this.#mutex = mutex;
    this.replay = replay;
  }

  public static make<A>(replay: number): Effect.Effect<ReplayBroadcast<A>, ReplaySizeError> {
    return !Number.isSafeInteger(replay) || replay < 0
      ? Effect.fail(ReplaySizeError.make({ message: "replay must be a non-negative safe integer" }))
      : Effect.map(Semaphore.make(1), (mutex) => new ReplayBroadcast<A>(replay, mutex));
  }

  public readonly stream: Stream.Stream<A> = Stream.unwrap(
    Effect.gen({ self: this }, function* () {
      const queue = yield* Queue.unbounded<A, Cause.Done>();
      const ended = yield* this.#mutex.withPermits(1)(
        Effect.gen({ self: this }, function* () {
          const alreadyEnded = this.#ended;
          if (!alreadyEnded) {
            this.#subscribers.add(queue);
          }
          yield* Queue.offerAll(queue, this.#history);
          if (alreadyEnded) {
            yield* Queue.end(queue);
          }
          return alreadyEnded;
        }),
      );
      if (!ended) {
        yield* Effect.addFinalizer(() =>
          this.#mutex
            .withPermits(1)(
              Effect.sync(() => {
                this.#subscribers.delete(queue);
              }),
            )
            .pipe(Effect.andThen(Queue.shutdown(queue))),
        );
      }
      return Stream.fromQueue(queue);
    }),
  );

  public publish(value: A): Effect.Effect<void> {
    return this.#mutex.withPermits(1)(
      Effect.gen({ self: this }, function* () {
        if (this.#ended) {
          return;
        }
        if (this.replay > 0) {
          this.#history.push(value);
          if (this.#history.length > this.replay) {
            this.#history.splice(0, this.#history.length - this.replay);
          }
        }
        yield* Effect.forEach(this.#subscribers, (subscriber) => Queue.offer(subscriber, value), {
          discard: true,
          concurrency: 1,
        });
      }),
    );
  }

  public end(): Effect.Effect<void> {
    return this.#mutex.withPermits(1)(
      Effect.gen({ self: this }, function* () {
        if (this.#ended) {
          return;
        }
        this.#ended = true;
        yield* Effect.forEach(this.#subscribers, Queue.end, { discard: true, concurrency: 1 });
        this.#subscribers.clear();
      }),
    );
  }
}
