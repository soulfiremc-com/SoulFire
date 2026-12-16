import { Effect } from "effect";

/**
 * Continue after a failed recovery step. The next observation determines
 * whether it worked. Keep the error for debugging without masking a
 * primary failure or catching a defect or interruption.
 */
export const attemptRecovery =
  (step: string) =>
  <E, R>(action: Effect.Effect<unknown, E, R>) =>
    action.pipe(
      Effect.asVoid,
      Effect.catch((error) => Effect.logDebug(step, error)),
    );
