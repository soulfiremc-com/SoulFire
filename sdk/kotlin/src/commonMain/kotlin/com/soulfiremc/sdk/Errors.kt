package com.soulfiremc.sdk

import com.soulfiremc.grpc.generated.BotActionResult
import com.soulfiremc.grpc.generated.BotTask

/** Base class of the errors that the SDK throws. */
public open class SoulFireException(message: String, cause: Throwable? = null) :
  RuntimeException(message, cause)

/** gRPC status codes. */
public enum class GrpcCode(public val value: Int) {
  OK(0),
  CANCELLED(1),
  UNKNOWN(2),
  INVALID_ARGUMENT(3),
  DEADLINE_EXCEEDED(4),
  NOT_FOUND(5),
  ALREADY_EXISTS(6),
  PERMISSION_DENIED(7),
  RESOURCE_EXHAUSTED(8),
  FAILED_PRECONDITION(9),
  ABORTED(10),
  OUT_OF_RANGE(11),
  UNIMPLEMENTED(12),
  INTERNAL(13),
  UNAVAILABLE(14),
  DATA_LOSS(15),
  UNAUTHENTICATED(16),
  ;

  public companion object {
    /** The code with this number, or [UNKNOWN] for a number that gRPC does not define. */
    public fun of(value: Int): GrpcCode = entries.firstOrNull { it.value == value } ?: UNKNOWN
  }
}

/**
 * An RPC failed: the server returned an error status, or the request did not
 * reach the server.
 *
 * @property operation SDK method that made the call, such as `SoulFireBot.info`.
 * @property code gRPC status code.
 * @property detail Status message from the server.
 */
public class SoulFireRpcException(
  public val operation: String,
  public val code: GrpcCode,
  public val detail: String,
  cause: Throwable? = null,
) : SoulFireException("$operation failed with $code${if (detail.isEmpty()) "" else ": $detail"}", cause)

/** The server did not complete a bot action, such as placing a block. */
public class SoulFireActionException(public val result: BotActionResult) :
  SoulFireException(result.error ?: "Bot action ${result.action_id} did not complete")

/** A task ended without a result: it failed, was cancelled, or timed out. */
public class SoulFireTaskException(public val task: BotTask, message: String = taskMessage(task)) :
  SoulFireException(message)

private fun taskMessage(task: BotTask): String {
  val failure = task.failure
  return if (failure == null) {
    "Task ${task.task_id} ended with ${task.status}"
  } else {
    "Task ${task.task_id} ended with ${task.status}: ${failure.message}"
  }
}

/** The server does not offer a capability that the SDK needs. */
public class SoulFireCapabilityException(public val capability: String) :
  SoulFireException("SoulFire capability is unavailable: $capability")

/** The server and the SDK do not support a common API version. */
public class SoulFireCompatibilityException(message: String) : SoulFireException(message)
