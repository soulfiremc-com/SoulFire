import { afterAll, beforeAll, describe, onTestFinished, test } from "bun:test";

import { Cause, Context, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { TestClock, TestConsole } from "effect/testing";

type TestServices = TestClock.TestClock | TestConsole.TestConsole;

type Requirements<RS, ROut, T extends boolean> =
  | Scope.Scope
  | RS
  | ROut
  | (T extends true ? TestServices : never);

type EffectTestOptions<ROut, LE, RS, T extends boolean> = Readonly<{
  /** Built for each test and released when it ends. It may use the services of `effectDescribe`. */
  layer?: Layer.Layer<ROut, LE, RS>;
  /** Provides `TestClock` and `TestConsole`. Time then moves only through `TestClock.adjust`. */
  testServices?: T;
  /** Overrides Bun's per-test timeout in milliseconds. */
  timeout?: number;
}>;

type Register<RS, Args extends readonly unknown[]> = <
  A,
  E,
  ROut = never,
  LE = never,
  T extends boolean = false,
>(
  name: string,
  self: (...args: Args) => Effect.Effect<A, E, Requirements<RS, ROut, T>>,
  options?: EffectTestOptions<ROut, LE, RS, T>,
) => void;

type Services<RS, ES> = Effect.Effect<Context.Context<RS>, ES>;

const testServices = Layer.mergeAll(TestConsole.layer, TestClock.layer());
const noServices: Services<never, never> = Effect.succeed(Context.empty());

// Throw the original error when there is one, so Bun prints its message and stack.
function toError(cause: Cause.Cause<unknown>): Error {
  const error = Cause.squash(cause);
  if (cause.reasons.length === 1 && error instanceof Error) return error;
  return new Error(Cause.pretty(cause), { cause });
}

// bun:test only accepts test bodies and hooks that return a Promise, so every Effect in this
// file runs here. The Promise rejects with the squashed failure.
function toPromise<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  // oxlint-disable-next-line eslint/no-restricted-properties -- bun:test test bodies and hooks must return a Promise.
  return Effect.runPromise(effect);
}

function run<A, E, RS, ES, ROut, LE, T extends boolean>(
  services: Services<RS, ES>,
  self: () => Effect.Effect<A, E, Requirements<RS, ROut, T>>,
  options: EffectTestOptions<ROut, LE, RS, T>,
): Promise<void> {
  const layer = Layer.merge(
    options.layer ?? Layer.empty,
    options.testServices === true ? testServices : Layer.empty,
  );
  const program = Effect.gen(function* () {
    const shared = yield* services;
    const local = yield* Layer.build(layer).pipe(Effect.provideContext(shared));
    // A per-test layer replaces a shared service with the same key.
    return yield* Effect.suspend(self).pipe(Effect.provideContext(Context.merge(shared, local)));
  }).pipe(Effect.scoped);
  let body: Fiber.Fiber<A, E | ES | LE> | undefined;
  let finished = false;
  // Bun stops waiting for a test that timed out. Interrupt it and wait for its finalizers.
  onTestFinished(() => {
    finished = true;
    return toPromise(body === undefined ? Effect.void : Fiber.interrupt(body));
  });
  return toPromise(
    Effect.gen(function* () {
      body = yield* Effect.forkChild(
        // The body type only allows services that the scope, the shared layer and the test layers provide.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion, effecttsgo/unsafe-effect-type-assertion -- TypeScript cannot reduce the excluded generic services to never.
        program as Effect.Effect<A, E | ES | LE>,
        // Start now, so a test that ends at once still interrupts a running body.
        { startImmediately: true },
      );
      const exit = yield* Fiber.await(body);
      // After a timeout Bun already failed the test, so the interruption is not reported again.
      return yield* Exit.isFailure(exit) && !finished
        ? exit.cause.pipe(toError, Effect.fail)
        : Effect.void;
    }),
  );
}

/** Runs a Promise and returns the value it rejects with, or `undefined` when it resolves. */
export function rejectionOf(evaluate: () => Promise<unknown>): Effect.Effect<unknown> {
  return Effect.promise(evaluate).pipe(
    Effect.exit,
    Effect.map((exit) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined)),
  );
}

/** Runs an Effect test body in a scope. Bun's timeout or the test end interrupts it. */
export function runEffectTest<A, E, ROut = never, LE = never, T extends boolean = false>(
  self: () => Effect.Effect<A, E, Requirements<never, ROut, T>>,
  options: EffectTestOptions<ROut, LE, never, T> = {},
): Promise<void> {
  return run(noServices, self, options);
}

function register<RS, ES, Args extends readonly unknown[]>(
  services: Services<RS, ES>,
  define: (name: string, fn: (...args: Args) => Promise<void>, timeout?: number) => void,
): Register<RS, Args> {
  return (name, self, options = {}) => {
    define(name, (...args) => run(services, () => self(...args), options), options.timeout);
  };
}

function make<RS, ES>(services: Services<RS, ES>) {
  // The same overloads as `test.each`: Bun passes the items of an array case as separate arguments.
  function each<Case extends Readonly<[unknown, ...unknown[]]>>(
    cases: readonly Case[],
  ): Register<RS, [...Case]>;
  function each<Case extends readonly unknown[]>(cases: readonly Case[]): Register<RS, [...Case]>;
  function each<Case>(cases: readonly Case[]): Register<RS, [Case]>;
  function each(cases: readonly unknown[]): Register<RS, readonly unknown[]> {
    return register(services, test.each([...cases]));
  }
  return Object.assign(register<RS, ES, []>(services, test), {
    // Bun throws when `test.only` is read in CI, so read it only when a test uses `.only`.
    only: register<RS, ES, []>(services, (name, fn, timeout) => {
      test.only(name, fn, timeout);
    }),
    skip: register<RS, ES, []>(services, test.skip),
    /** Registers one test for each case, with names formatted like `test.each`. */
    each,
  });
}

type EffectTest<RS, ES = never> = ReturnType<typeof make<RS, ES>>;

/** Registers a `bun:test` test whose body is an Effect. */
export const effectTest: EffectTest<never> = make(noServices);

/**
 * Groups tests that share one layer. The layer is built once before the first test and
 * released after the last one. If it fails to build, each test fails with its error.
 *
 * Prefer the per-test `layer` option, which keeps tests isolated. Use this block only for
 * expensive setup or for state that the tests share on purpose.
 */
export function effectDescribe<RS, E>(
  name: string,
  layer: Layer.Layer<RS, E>,
  body: (it: EffectTest<RS, E>) => void,
): void {
  describe(name, () => {
    let release: Effect.Effect<void> = Effect.void;
    let services: Services<RS, E | Cause.NoSuchElementError> = Effect.fail(
      new Cause.NoSuchElementError(`The layer of "${name}" is not built.`),
    );
    beforeAll(() =>
      toPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          release = Scope.close(scope, Exit.void);
          services = yield* layer.pipe(Layer.buildWithScope(scope), Effect.exit);
        }),
      ),
    );
    afterAll(() => toPromise(release));
    body(make(Effect.suspend(() => services)));
  });
}
