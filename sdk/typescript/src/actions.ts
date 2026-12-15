import { Effect } from "effect";
import { ResponseError, SoulFireActionError } from "./errors.js";
import { BotActionStatus, type BotActionResult } from "./generated/soulfire/bot_live_pb.js";

/**
 * Succeeds with `result` if the action completed, and fails with
 * `SoulFireActionError` otherwise.
 */
export function requireCompletedAction(
  result: BotActionResult | undefined,
): Effect.Effect<BotActionResult, SoulFireActionError | ResponseError> {
  if (result === undefined) {
    return Effect.fail(
      new ResponseError({ message: "SoulFire did not return a bot action result" }),
    );
  }
  return result.status === BotActionStatus.COMPLETED
    ? Effect.succeed(result)
    : Effect.fail(new SoulFireActionError(result));
}
