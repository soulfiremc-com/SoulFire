import { Cause, Context, Effect, type Scope } from "effect";
import type { SoulFireOperationError } from "./errors.js";

// Scope finalizers cannot fail. A SoulFire scope collects their RPC failures
// and reports them after every finalizer has run.
const CleanupReporter = Context.Reference<((error: SoulFireOperationError) => void) | undefined>(
  "@soulfiremc/sdk/CleanupReporter",
  { defaultValue: () => undefined },
);

export const reportCleanupFailure =
  (message: string): ((error: SoulFireOperationError) => Effect.Effect<void>) =>
  (error) =>
    CleanupReporter.pipe(
      Effect.flatMap((report) =>
        report === undefined
          ? Effect.logError(message, error._tag)
          : Effect.sync(() => {
              report(error);
            }),
      ),
    );

/** Close SDK resources and include cleanup failures in the workflow's error channel. */
export function scoped<A, E, R>(
  workflow: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SoulFireOperationError, Exclude<R, Scope.Scope>> {
  return Effect.suspend(() => {
    let failures: Cause.Cause<SoulFireOperationError> = Cause.empty;
    return workflow.pipe(
      Effect.provideService(CleanupReporter, (error) => {
        failures = Cause.combine(failures, Cause.fail(error));
      }),
      Effect.scoped,
      Effect.onExit(() => (Cause.hasFails(failures) ? Effect.failCause(failures) : Effect.void)),
    );
  });
}
