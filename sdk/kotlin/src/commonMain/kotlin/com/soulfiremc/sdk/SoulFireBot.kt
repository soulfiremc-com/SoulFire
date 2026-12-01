package com.soulfiremc.sdk

import com.soulfiremc.grpc.generated.AcquireBotControlRequest
import com.soulfiremc.grpc.generated.AcquireBotControlResponse
import com.soulfiremc.grpc.generated.BotControlLease
import com.soulfiremc.grpc.generated.BotDesiredState
import com.soulfiremc.grpc.generated.BotStatus
import com.soulfiremc.grpc.generated.ReleaseBotControlRequest
import com.soulfiremc.grpc.generated.ReleaseBotControlResponse
import com.soulfiremc.grpc.generated.RenewBotControlRequest
import com.soulfiremc.grpc.generated.RenewBotControlResponse
import com.soulfiremc.grpc.generated.RestartBotsRequest
import com.soulfiremc.grpc.generated.RestartBotsResponse
import com.soulfiremc.grpc.generated.SetBotsDesiredStateRequest
import com.soulfiremc.grpc.generated.SetBotsDesiredStateResponse
import kotlin.concurrent.Volatile
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

private const val CONTROL_TOKEN_HEADER = "X-SoulFire-Control-Token"
private const val BOT_SERVICE = "soulfire.v1.BotService/"
private const val BOT_LIVE_SERVICE = "soulfire.v1.BotLiveService/"

/**
 * One bot's lifecycle, actions, live state, and server tasks.
 *
 * Get a handle from [SoulFireInstance.bot] or [SoulFireInstance.getOrCreateBot].
 * Actions throw [SoulFireActionException] when the server rejects them.
 */
public class SoulFireBot internal constructor(
  override val rpc: SoulFireRpc,
  /** Project ID. The protocol calls projects instances. */
  public val instanceId: String,
  /** Bot ID. */
  public val id: String,
) : GeneratedSoulFireBot() {
  @Volatile
  private var controlToken: String? = null

  override fun scopeValue(source: String): String =
    when (source) {
      "bot_id" -> id
      "instance_id" -> instanceId
      else -> throw IllegalArgumentException("Unknown scope $source")
    }

  override fun controlHeaders(): Map<String, String> =
    controlToken?.let { mapOf(CONTROL_TOKEN_HEADER to it) } ?: emptyMap()

  /** Server tasks for this bot, such as walking somewhere or collecting blocks. */
  public val tasks: SoulFireTasks get() = SoulFireTasks(rpc, instanceId, id, ::controlHeaders)

  /** Chat and commands. */
  public val chat: SoulFireChat get() = SoulFireChat(this)

  /** Inventory and container actions. */
  public val inventory: SoulFireInventory get() = SoulFireInventory(this)

  /** Recipes the bot can craft. */
  public val recipes: SoulFireRecipes get() = SoulFireRecipes(this)

  /** Block, item, and entity data of the server's game version. */
  public val registry: SoulFireRegistry get() = SoulFireRegistry(this)

  /** Blocks and entities around the bot. */
  public val world: SoulFireWorld get() = SoulFireWorld(this)

  /** Raw protocol access. */
  public val protocol: SoulFireProtocol get() = SoulFireProtocol(this)

  /** Sets the bot's desired state to running. The server connects it in the background. */
  public suspend fun start(): BotStatus = setDesiredState("SoulFireBot.start", BotDesiredState.BOT_DESIRED_STATE_RUNNING)

  /** Sets the bot's desired state to stopped and disconnects it. */
  public suspend fun stop(): BotStatus = setDesiredState("SoulFireBot.stop", BotDesiredState.BOT_DESIRED_STATE_STOPPED)

  /** Reconnects the bot and leaves its desired state set to running. */
  public suspend fun restart(): BotStatus =
    requiredStatus(
      rpc
        .unary(
          "SoulFireBot.restart",
          BOT_SERVICE + "RestartBots",
          RestartBotsRequest(instance_id = instanceId, bot_ids = listOf(id)),
          RestartBotsResponse.ADAPTER,
        ).bots,
    )

  /**
   * Starts the bot if it is stopped, and waits until the server has its player state.
   *
   * @param readyTimeout How long to wait. Defaults to 30 seconds.
   * @return Whether this call started the bot. [connected] uses it to stop only a bot it started.
   * @throws SoulFireRpcException with [GrpcCode.DEADLINE_EXCEEDED] when the bot is not ready in time.
   */
  public suspend fun connect(readyTimeout: Duration = 30.seconds): Boolean {
    require(readyTimeout.isPositive() && readyTimeout.isFinite()) {
      "readyTimeout must be a positive finite duration"
    }
    var started = false
    try {
      withTimeout(readyTimeout) {
        if (info().status?.desired_state != BotDesiredState.BOT_DESIRED_STATE_RUNNING) {
          start()
          started = true
        }
        while (info().live_state == null) {
          delay(250.milliseconds)
        }
      }
    } catch (exception: TimeoutCancellationException) {
      throw SoulFireRpcException(
        "SoulFireBot.connect",
        GrpcCode.DEADLINE_EXCEEDED,
        "Timed out waiting for the bot's initial player state",
        exception,
      )
    }
    return started
  }

  /**
   * Runs [block] with the bot connected. If [connect] started the bot, the bot
   * stops when [block] ends, also on failure or cancellation. A bot that was
   * already running keeps running.
   */
  public suspend fun <T> connected(readyTimeout: Duration = 30.seconds, block: suspend (SoulFireBot) -> T): T {
    var started = false
    try {
      started = connect(readyTimeout)
      return block(this)
    } finally {
      if (started) {
        withContext(NonCancellable) { stop() }
      }
    }
  }

  /**
   * Acquires exclusive action control. Actions from this handle then send the
   * lease token. Renew the lease before it expires, and release it when done.
   *
   * @param ttlSeconds Lease lifetime in seconds, from 5 to 300.
   * @see withControl to release the lease automatically.
   */
  public suspend fun acquireControl(ttlSeconds: Int = 30): SoulFireBotControlLease {
    if (controlToken != null) {
      throw SoulFireException("Bot $id control is already leased by this client")
    }
    val lease =
      rpc
        .unary(
          "SoulFireBot.acquireControl",
          BOT_LIVE_SERVICE + "AcquireBotControl",
          AcquireBotControlRequest(instance_id = instanceId, bot_id = id, ttl_seconds = ttlSeconds),
          AcquireBotControlResponse.ADAPTER,
        ).lease ?: throw SoulFireException("SoulFire did not return the acquired control lease")
    controlToken = lease.token
    return SoulFireBotControlLease(this, lease)
  }

  /** Runs [block] with exclusive action control, and releases it when [block] ends. */
  public suspend fun <T> withControl(ttlSeconds: Int = 30, block: suspend (SoulFireBotControlLease) -> T): T {
    val lease = acquireControl(ttlSeconds)
    try {
      return block(lease)
    } finally {
      withContext(NonCancellable) { lease.release() }
    }
  }

  internal suspend fun renewControl(lease: BotControlLease, ttlSeconds: Int): BotControlLease {
    val renewed =
      rpc
        .unary(
          "SoulFireBot.renewControl",
          BOT_LIVE_SERVICE + "RenewBotControl",
          RenewBotControlRequest(instance_id = instanceId, bot_id = id, token = lease.token, ttl_seconds = ttlSeconds),
          RenewBotControlResponse.ADAPTER,
        ).lease ?: throw SoulFireException("SoulFire did not return the renewed control lease")
    controlToken = renewed.token
    return renewed
  }

  internal suspend fun releaseControl(lease: BotControlLease) {
    rpc.unary(
      "SoulFireBot.releaseControl",
      BOT_LIVE_SERVICE + "ReleaseBotControl",
      ReleaseBotControlRequest(instance_id = instanceId, bot_id = id, token = lease.token),
      ReleaseBotControlResponse.ADAPTER,
    )
    if (controlToken == lease.token) {
      controlToken = null
    }
  }

  private suspend fun setDesiredState(operation: String, state: BotDesiredState): BotStatus =
    requiredStatus(
      rpc
        .unary(
          operation,
          BOT_SERVICE + "SetBotsDesiredState",
          SetBotsDesiredStateRequest(instance_id = instanceId, bot_ids = listOf(id), desired_state = state),
          SetBotsDesiredStateResponse.ADAPTER,
        ).bots,
    )

  private fun requiredStatus(statuses: List<BotStatus>): BotStatus =
    statuses.firstOrNull { it.profile_id == id }
      ?: throw SoulFireException("SoulFire did not return status for bot $id")
}

/**
 * Exclusive action control of a bot. Get it from [SoulFireBot.acquireControl]
 * or [SoulFireBot.withControl].
 */
public class SoulFireBotControlLease internal constructor(
  private val bot: SoulFireBot,
  lease: BotControlLease,
) {
  @Volatile
  private var current: BotControlLease? = lease

  /** The lease, as the server last returned it. */
  public val value: BotControlLease
    get() = current ?: throw IllegalStateException("The bot control lease has been released")

  /** Extends the lease and returns the updated lease. */
  public suspend fun renew(ttlSeconds: Int = 30): BotControlLease {
    val renewed = bot.renewControl(value, ttlSeconds)
    current = renewed
    return renewed
  }

  /** Releases the lease. Calls after the first successful release do nothing. */
  public suspend fun release() {
    val lease = current ?: return
    bot.releaseControl(lease)
    current = null
  }
}

/** Chat and commands of one bot. Get it from [SoulFireBot.chat]. */
public class SoulFireChat internal constructor(private val bot: SoulFireBot) : GeneratedSoulFireChat() {
  override val rpc: SoulFireRpc get() = bot.rpc

  override fun scopeValue(source: String): String = bot.scopeValue(source)

  override fun controlHeaders(): Map<String, String> = bot.controlHeaders()
}

/** Inventory and container actions of one bot. Get it from [SoulFireBot.inventory]. */
public class SoulFireInventory internal constructor(private val bot: SoulFireBot) : GeneratedSoulFireInventory() {
  override val rpc: SoulFireRpc get() = bot.rpc

  override fun scopeValue(source: String): String = bot.scopeValue(source)

  override fun controlHeaders(): Map<String, String> = bot.controlHeaders()
}

/** Recipes of one bot. Get it from [SoulFireBot.recipes]. */
public class SoulFireRecipes internal constructor(private val bot: SoulFireBot) : GeneratedSoulFireRecipes() {
  override val rpc: SoulFireRpc get() = bot.rpc

  override fun scopeValue(source: String): String = bot.scopeValue(source)
}

/** Game data for one bot's connection. Get it from [SoulFireBot.registry]. */
public class SoulFireRegistry internal constructor(private val bot: SoulFireBot) : GeneratedSoulFireRegistry() {
  override val rpc: SoulFireRpc get() = bot.rpc

  override fun scopeValue(source: String): String = bot.scopeValue(source)
}

/** World queries of one bot. Get it from [SoulFireBot.world]. */
public class SoulFireWorld internal constructor(private val bot: SoulFireBot) : GeneratedSoulFireWorld() {
  override val rpc: SoulFireRpc get() = bot.rpc

  override fun scopeValue(source: String): String = bot.scopeValue(source)
}

/** Raw protocol access of one bot. Get it from [SoulFireBot.protocol]. */
public class SoulFireProtocol internal constructor(private val bot: SoulFireBot) : GeneratedSoulFireProtocol() {
  override val rpc: SoulFireRpc get() = bot.rpc

  override fun scopeValue(source: String): String = bot.scopeValue(source)
}
