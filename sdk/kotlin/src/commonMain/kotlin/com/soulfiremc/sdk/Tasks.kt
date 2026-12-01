package com.soulfiremc.sdk

import com.soulfiremc.grpc.generated.BotTask
import com.soulfiremc.grpc.generated.BotTaskConflictPolicy
import com.soulfiremc.grpc.generated.BotTaskDisconnectPolicy
import com.soulfiremc.grpc.generated.BotTaskEvent
import com.soulfiremc.grpc.generated.BotTaskPriority
import com.soulfiremc.grpc.generated.BotTaskReconnectPolicy
import com.soulfiremc.grpc.generated.BotTaskStatus
import com.soulfiremc.grpc.generated.CancelBotTaskRequest
import com.soulfiremc.grpc.generated.GetBotTaskRequest
import com.soulfiremc.grpc.generated.ListBotTasksRequest
import com.soulfiremc.grpc.generated.ListBotTasksResponse
import com.soulfiremc.grpc.generated.StartBotTaskRequest
import com.soulfiremc.grpc.generated.WatchBotTaskRequest
import com.squareup.wire.AnyMessage
import com.squareup.wire.Instant
import com.squareup.wire.Message
import com.squareup.wire.ProtoAdapter
import kotlin.concurrent.Volatile
import kotlinx.coroutines.flow.Flow

/**
 * Settings and scheduling for a task.
 *
 * @property conflictPolicy What to do when another task holds the resources this task needs.
 * @property reconnectPolicy What to do when the bot reconnects while the task runs.
 * @property disconnectPolicy What to do when the call that started the task ends. `run`
 *   methods default to cancelling the task with the call.
 * @property priority Priority among the bot's tasks.
 * @property deadline Time after which the server stops the task.
 * @property parentTaskId Task that started this task.
 * @property causationId Free-form identifier of what caused the task.
 * @property idempotencyKey Key that makes a repeated submission return the first task.
 */
public data class TaskStartOptions(
  public val conflictPolicy: BotTaskConflictPolicy =
    BotTaskConflictPolicy.BOT_TASK_CONFLICT_POLICY_UNSPECIFIED,
  public val reconnectPolicy: BotTaskReconnectPolicy =
    BotTaskReconnectPolicy.BOT_TASK_RECONNECT_POLICY_UNSPECIFIED,
  public val disconnectPolicy: BotTaskDisconnectPolicy? = null,
  public val priority: BotTaskPriority = BotTaskPriority.BOT_TASK_PRIORITY_UNSPECIFIED,
  public val deadline: Instant? = null,
  public val parentTaskId: String? = null,
  public val causationId: String? = null,
  public val idempotencyKey: String? = null,
)

/** Whether [status] is completed, cancelled, failed, or timed out. */
public fun isTerminalTaskStatus(status: BotTaskStatus): Boolean =
  status == BotTaskStatus.BOT_TASK_STATUS_COMPLETED ||
    status == BotTaskStatus.BOT_TASK_STATUS_CANCELLED ||
    status == BotTaskStatus.BOT_TASK_STATUS_FAILED ||
    status == BotTaskStatus.BOT_TASK_STATUS_TIMED_OUT

/**
 * A server task, with a result of type [R].
 *
 * Observing or waiting for the task does not take ownership of it: cancelling
 * a coroutine that waits does not cancel the task. Call [cancel], or use a
 * `run` method, whose flow cancels the task when its collector stops.
 */
public class SoulFireTask<R : Any> internal constructor(
  private val rpc: SoulFireRpc,
  snapshot: BotTask,
  private val result: ProtoAdapter<R>?,
  private val controlHeaders: () -> Map<String, String>,
) {
  @Volatile
  private var current: BotTask = snapshot

  /** Task identifier, for later lookup, observation, or cancellation. */
  public val id: String get() = current.task_id

  /** The last task state that this handle fetched. [refresh], [wait], and [cancel] update it. */
  public val snapshot: BotTask get() = current

  /** Whether the cached state is terminal. This does not fetch the current state. */
  public val terminal: Boolean get() = isTerminalTaskStatus(current.status)

  /** Fetches the current state and updates [snapshot]. */
  public suspend fun refresh(): BotTask {
    current =
      rpc.unary("SoulFireTask.refresh", TASK_SERVICE + "GetBotTask", GetBotTaskRequest(task_id = id), BotTask.ADAPTER)
    return current
  }

  /**
   * Streams the task's revisions until it ends. Collecting this flow does not
   * update [snapshot], and stopping the collector does not cancel the task.
   *
   * @param afterRevision Revision to resume after. Defaults to the cached revision.
   */
  public fun events(afterRevision: Long = current.revision): Flow<BotTaskEvent> =
    rpc.stream(
      "SoulFireTask.events",
      TASK_SERVICE + "WatchBotTask",
      WatchBotTaskRequest(task_id = id, after_revision = afterRevision, follow = true),
      BotTaskEvent.ADAPTER,
    )

  /**
   * Waits for a terminal state, such as completion or failure, and returns it.
   * Use [result] to require success.
   */
  public suspend fun wait(): BotTask {
    if (terminal) {
      return current
    }
    events().collect { event -> event.task?.let { current = it } }
    // The stream can end before it reports the terminal state.
    if (!terminal) {
      refresh()
    }
    return current
  }

  /**
   * Requests cancellation and returns the updated state. Check its status if
   * the task can complete before the server cancels it.
   */
  public suspend fun cancel(reason: String = ""): BotTask {
    current =
      rpc.unary(
        "SoulFireTask.cancel",
        TASK_SERVICE + "CancelBotTask",
        CancelBotTaskRequest(task_id = id, reason = reason),
        BotTask.ADAPTER,
        controlHeaders(),
      )
    return current
  }

  /**
   * Waits for the task to complete and returns its result.
   *
   * @throws SoulFireTaskException if the task fails, is cancelled, or times out, or if its
   *   result is missing or has another type.
   */
  public suspend fun result(): R {
    val task = wait()
    if (task.status != BotTaskStatus.BOT_TASK_STATUS_COMPLETED) {
      throw SoulFireTaskException(task)
    }
    val adapter = result ?: throw SoulFireTaskException(task, "Task ${task.task_id} has no result type")
    val payload = task.result ?: throw SoulFireTaskException(task, "Completed task did not return a result")
    return payload.unpackOrNull(adapter)
      ?: throw SoulFireTaskException(task, "Task returned ${payload.typeUrl}, expected ${adapter.typeUrl}")
  }
}

private const val TASK_SERVICE = "soulfire.v1.BotTaskService/"

/**
 * Starts and observes server tasks for one bot. Get it from [SoulFireBot.tasks].
 *
 * Methods such as [goTo] return a [SoulFireTask] once the server accepts the
 * task. Methods such as [runGoTo] return a flow of task events instead, and
 * stopping its collector cancels the task.
 */
public class SoulFireTasks internal constructor(
  private val rpc: SoulFireRpc,
  private val instanceId: String,
  private val botId: String,
  private val controlHeaders: () -> Map<String, String>,
) : GeneratedSoulFireTasks() {
  override suspend fun <R : Any> start(
    input: Message<*, *>,
    result: ProtoAdapter<R>,
    options: TaskStartOptions,
  ): SoulFireTask<R> {
    val task =
      rpc.unary(
        "SoulFireTasks.start",
        TASK_SERVICE + "StartBotTask",
        startRequest(input, options, options.disconnectPolicy),
        BotTask.ADAPTER,
        controlHeaders(),
      )
    return SoulFireTask(rpc, task, result, controlHeaders)
  }

  override fun run(input: Message<*, *>, options: TaskStartOptions): Flow<BotTaskEvent> =
    rpc.stream(
      "SoulFireTasks.run",
      TASK_SERVICE + "RunBotTask",
      startRequest(
        input,
        options,
        options.disconnectPolicy ?: BotTaskDisconnectPolicy.BOT_TASK_DISCONNECT_POLICY_CANCEL_WITH_CALL,
      ),
      BotTaskEvent.ADAPTER,
      controlHeaders(),
    )

  /** A handle for an existing task, without a network request. */
  public fun <R : Any> get(taskId: String, result: ProtoAdapter<R>): SoulFireTask<R> =
    SoulFireTask(rpc, BotTask(task_id = taskId), result, controlHeaders)

  /** This bot's tasks, optionally only those with one of [statuses]. */
  public suspend fun list(statuses: List<BotTaskStatus> = emptyList()): List<BotTask> =
    rpc
      .unary(
        "SoulFireTasks.list",
        TASK_SERVICE + "ListBotTasks",
        ListBotTasksRequest(instance_id = instanceId, bot_id = botId, statuses = statuses),
        ListBotTasksResponse.ADAPTER,
      ).tasks

  private fun startRequest(
    input: Message<*, *>,
    options: TaskStartOptions,
    disconnectPolicy: BotTaskDisconnectPolicy?,
  ): StartBotTaskRequest =
    StartBotTaskRequest(
      instance_id = instanceId,
      bot_id = botId,
      input = AnyMessage.pack(input),
      conflict_policy = options.conflictPolicy,
      reconnect_policy = options.reconnectPolicy,
      disconnect_policy =
        disconnectPolicy ?: BotTaskDisconnectPolicy.BOT_TASK_DISCONNECT_POLICY_UNSPECIFIED,
      priority = options.priority,
      deadline = options.deadline,
      parent_task_id = options.parentTaskId,
      causation_id = options.causationId,
      idempotency_key = options.idempotencyKey,
    )
}
