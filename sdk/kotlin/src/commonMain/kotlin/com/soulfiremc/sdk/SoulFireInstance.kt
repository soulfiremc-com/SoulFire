package com.soulfiremc.sdk

import com.soulfiremc.grpc.generated.AccountTypeDeviceCode
import com.soulfiremc.grpc.generated.BotAuthentication
import com.soulfiremc.grpc.generated.DeviceCode
import com.soulfiremc.grpc.generated.DeviceCodeAuthRequest
import com.soulfiremc.grpc.generated.InstanceGetOrCreateBotRequest
import com.soulfiremc.grpc.generated.InstanceGetOrCreateBotResponse
import com.soulfiremc.grpc.generated.MinecraftAccountProto
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.onEach

/**
 * A project, which holds bots, configuration, scripts, and access. The
 * protocol calls projects instances, and a project ID is an instance ID.
 *
 * Get a handle from [SoulFireClient.instance] or [SoulFireClient.getOrCreateInstance].
 */
public class SoulFireInstance internal constructor(
  override val rpc: SoulFireRpc,
  /** Project ID. */
  public val id: String,
) : GeneratedSoulFireInstance() {
  override fun scopeValue(source: String): String = id

  /** A handle for an existing bot, without a network request. */
  public fun bot(botId: String): SoulFireBot = SoulFireBot(rpc, id, botId)

  /**
   * Finds or creates a bot by name. Repeated calls with the same name return
   * the same bot.
   *
   * @param name Bot name in this project.
   * @param username Minecraft username. Defaults to [name].
   * @param auth Offline or Microsoft authentication. For Microsoft, a bot
   *   without a stored account starts the device code login and passes the code
   *   to [onDeviceCode].
   */
  public suspend fun getOrCreateBot(
    name: String,
    username: String? = null,
    auth: BotAuthentication = BotAuthentication.BOT_AUTHENTICATION_OFFLINE,
    onDeviceCode: suspend (DeviceCode) -> Unit = {},
  ): SoulFireBot {
    suspend fun provision(account: MinecraftAccountProto?): InstanceGetOrCreateBotResponse =
      rpc.unary(
        "SoulFireInstance.getOrCreateBot",
        "soulfire.v1.InstanceService/GetOrCreateBot",
        InstanceGetOrCreateBotRequest(id = id, name = name, auth = auth, username = username, account = account),
        InstanceGetOrCreateBotResponse.ADAPTER,
      )
    val response =
      try {
        provision(null)
      } catch (exception: SoulFireRpcException) {
        if (auth != BotAuthentication.BOT_AUTHENTICATION_MICROSOFT || exception.code != GrpcCode.NOT_FOUND) {
          throw exception
        }
        val account =
          loginDeviceCode(DeviceCodeAuthRequest(service = AccountTypeDeviceCode.MICROSOFT_JAVA_DEVICE_CODE))
            .onEach { event -> event.device_code?.let { onDeviceCode(it) } }
            .mapNotNull { it.account }
            .first()
        provision(account)
      }
    return bot(response.bot_id)
  }
}
