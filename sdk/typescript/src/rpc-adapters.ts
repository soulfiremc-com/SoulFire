// Hand-written checks for generated RPC methods. An RPC names a check when its
// response reports failure in a field instead of an error status.

import { Effect } from "effect";
import { ResponseError } from "./errors.js";

export { requireCompletedAction } from "./actions.js";

export function requireSuccess(
  response: { success: boolean; error?: string | undefined },
  fallback: string,
): Effect.Effect<void, ResponseError> {
  return response.success
    ? Effect.void
    : Effect.fail(new ResponseError({ message: response.error ?? fallback }));
}
