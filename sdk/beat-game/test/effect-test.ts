// Load only the `bun:test` declarations. The full Bun types would add Bun globals to the SDK
// sources, which also run in browsers and Node.js.
/// <reference types="bun-types/test.d.ts" />
import { onTestFinished, test } from "bun:test";

import { Cause, Effect, Exit, Layer, type Scope } from "effect";
import { TestClock, TestConsole } from "effect/testing";

type TestServices = TestClock.TestClock | TestConsole.TestConsole;

interface EffectTestOptions<ROut, LE, T extends boolean> {
  /** Built for each test and released when the test ends. */
  readonly layer?: Layer.Layer<ROut, LE>;
  /** Provides `TestClock` and `TestConsole`. Time then moves only through `TestClock.adjust`. */
  readonly testServices?: T;
  /** Overrides Bun's per-test timeout in milliseconds. */
  readonly timeout?: number;
}

type EffectTestBody<A, E, ROut, T extends boolean> = () => Effect.Effect<
  A,
  E,
  Scope.Scope | ROut | (T extends true ? TestServices : never)
>;

const testServices = Layer.mergeAll(TestConsole.layer, TestClock.layer());

// Throw the original error when there is one, so Bun prints its message and stack.
function toError(cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause);
  if (cause.reasons.length === 1 && error instanceof Error) return error;
  return new Error(Cause.pretty(cause), { cause });
}

/** Runs an Effect test body in a scope. Bun's timeout or the test end interrupts it. */
export async function runEffectTest<A, E, ROut = never, LE = never, T extends boolean = false>(
  self: EffectTestBody<A, E, ROut, T>,
  options: EffectTestOptions<ROut, LE, T> = {},
) {
  const layer = Layer.merge(
    options.layer ?? Layer.empty,
    options.testServices === true ? testServices : Layer.empty,
  );
  const program = Effect.suspend(self).pipe(Effect.scoped, Effect.provide(layer));
  const controller = new AbortController();
  const exit = Effect.runPromiseExit(
    // The body type only allows services that the scope and the layers provide.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion, effecttsgo/unsafe-effect-type-assertion -- TypeScript cannot reduce the excluded generic services to never.
    program as Effect.Effect<A, E | LE>,
    { signal: controller.signal },
  );
  // Bun stops waiting for a test that timed out. Interrupt it and wait for its finalizers.
  onTestFinished(async () => {
    controller.abort();
    await exit;
  });
  const result = await exit;
  // After a timeout Bun already failed the test, so the interruption is not reported again.
  if (Exit.isFailure(result) && !controller.signal.aborted) throw toError(result.cause);
}

function register(base: typeof test) {
  return <A, E, ROut = never, LE = never, T extends boolean = false>(
    name: string,
    self: EffectTestBody<A, E, ROut, T>,
    options: EffectTestOptions<ROut, LE, T> = {},
  ) => {
    base(name, () => runEffectTest(self, options), options.timeout);
  };
}

/** Registers a `bun:test` test whose body is an Effect. */
export const effectTest = Object.assign(register(test), {
  only: register(test.only),
  skip: register(test.skip),
});
